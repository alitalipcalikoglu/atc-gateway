import http from 'node:http';
import https from 'node:https';

/** @typedef {{ from: BreakerState, to: BreakerState }} Transition */
/** @typedef {'closed'|'open'|'half-open'} BreakerState */

/**
 * What kind of decision-making power a particular attempt has over the breaker (Stage 9.1):
 * - `ordinary`: a plain closed-state pick. Always authoritative — records every success/failure
 *   exactly as it happens, same as before there was a breaker at all.
 * - `probe`: the ONE designated half-open probe for a specific half-open episode (`generation`
 *   pins it to that episode). Authoritative for that episode only — see {@link Upstream#generation}.
 * - `ride-along`: a "try anyway" fallback attempt (Pass 3) sent alongside — or instead of — a
 *   designated probe, purely so a request always gets a real answer. Never authoritative: it may
 *   still surface as ordinary latency/error telemetry, but it can never itself flip the breaker.
 * @typedef {{ kind: 'ordinary' }} OrdinaryAttempt
 * @typedef {{ kind: 'probe', generation: number }} ProbeAttempt
 * @typedef {{ kind: 'ride-along' }} RideAlongAttempt
 * @typedef {OrdinaryAttempt|ProbeAttempt|RideAlongAttempt} Attempt
 */

/**
 * One upstream origin with a keep-alive agent and a circuit breaker (Stage 9): closed (serving
 * normally, counting consecutive failures), open (skipped for `cooldownMs`, one exception below),
 * half-open (cooldown elapsed, exactly one probe request is let through — everyone else keeps
 * treating it as unavailable until that probe settles). `now` is always caller-supplied (from
 * `Date.now()` at the call site, never read internally) so tests can drive the state machine with
 * an injected clock instead of real timers.
 */
export class Upstream {
  /**
   * @param {string} origin
   * @param {{ connectTimeoutMs: number, tls?: import('./types.js').UpstreamTls|null }} o
   */
  constructor(origin, { connectTimeoutMs, tls = null }) {
    this.origin = origin;
    this.connectTimeoutMs = connectTimeoutMs;
    this.url = new URL(origin);
    this.tls = this.url.protocol === 'https:';
    /**
     * TLS options of an https upstream with its own trust store or client certificate (routes.json
     * `tls`); the keep-alive agent and every WebSocket handshake use them. Empty for the default
     * system trust store.
     * @type {{ ca?: string, cert?: string, key?: string, servername?: string, rejectUnauthorized?: boolean }}
     */
    this.tlsOptions = {};
    if (this.tls && tls) {
      if (tls.ca) this.tlsOptions.ca = tls.ca;
      if (tls.cert) this.tlsOptions.cert = tls.cert;
      if (tls.key) this.tlsOptions.key = tls.key;
      if (tls.servername) this.tlsOptions.servername = tls.servername;
      this.tlsOptions.rejectUnauthorized = tls.rejectUnauthorized;
    }
    this.agent = this.tls
      ? new https.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 32, timeout: connectTimeoutMs, scheduling: 'lifo', ...this.tlsOptions })
      : new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 32, timeout: connectTimeoutMs, scheduling: 'lifo' });
    /** @type {BreakerState} */
    this.state = 'closed';
    /** Epoch ms until which an `open` upstream is skipped (meaningless once `closed`). */
    this.downUntil = 0;
    /** Epoch ms the breaker last opened; persisted so a restart keeps the cooldown it was in. */
    this.openedAt = 0;
    /** Consecutive failures while `closed`; irrelevant once `open`/`half-open`. */
    this.failures = 0;
    /**
     * Stage 9.1: bumped every time {@link claimProbe} starts a new half-open episode. A
     * `ProbeAttempt`'s `generation` is only authoritative while it still matches this value — once
     * a NEWER episode has started (this upstream re-opened and was probed again), a straggling
     * result from an older episode is fenced out: it can never resolve a generation that has
     * already moved on. There is no other way for `state` to leave `half-open` except through the
     * matching probe's own `recordSuccess`/`recordFailure`/`releaseProbe`, so a mismatch can only
     * mean "stale".
     */
    this.generation = 0;
  }

  get client() {
    return this.tls ? https : http;
  }

  /**
   * Starts a request to this upstream, through its keep-alive agent unless `options` names another.
   * A new connection must be usable (TCP connected, for https the TLS handshake finished) within
   * `connectTimeoutMs`, or the request fails with `ETIMEDOUT`; a reused one already is.
   * @param {import('node:https').RequestOptions} options
   */
  request(options) {
    const req = this.client.request({ protocol: this.url.protocol, hostname: this.url.hostname, port: this.url.port || (this.tls ? 443 : 80), agent: this.agent, setHost: false, ...options });
    req.once('socket', (s) => {
      const socket = /** @type {import('node:tls').TLSSocket & { secureConnecting?: boolean }} */ (s);
      if (!socket.connecting && !(this.tls && socket.secureConnecting)) return;
      const timer = setTimeout(() => {
        req.destroy(Object.assign(new Error(`no connection to the upstream within ${this.connectTimeoutMs}ms`), { code: 'ETIMEDOUT' }));
      }, this.connectTimeoutMs);
      timer.unref();
      const done = () => clearTimeout(timer);
      socket.once(this.tls ? 'secureConnect' : 'connect', done);
      req.once('close', done);
    });
    return req;
  }

  /**
   * GET `path` through this upstream's own agent (so its TLS options apply) and report whether it
   * answered 2xx within `timeoutMs`. Used by `/ready` and the active health checks.
   * @param {string} path
   * @param {number} timeoutMs
   * @returns {Promise<boolean>}
   */
  probe(path, timeoutMs) {
    return new Promise((resolve) => {
      const req = this.request({ method: 'GET', path, headers: { host: this.url.host } });
      req.on('response', (res) => {
        res.resume();
        resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
      req.on('error', () => resolve(false));
      req.end();
    });
  }

  /**
   * `next()`'s cheapest check: usable without any special handling, i.e. genuinely healthy.
   * `half-open` is deliberately excluded — it is usable only via {@link claimProbe} or as the
   * last-resort "try anyway" fallback, never as an ordinary pick.
   */
  isClosed() {
    return this.state === 'closed';
  }

  /**
   * Claims the single half-open probe slot, if this upstream is `open` and its cooldown has
   * elapsed. Synchronous and side-effecting on success — the FIRST caller to observe this wins
   * the transition and receives the new episode's `generation`; every other concurrent caller
   * sees `state === 'half-open'` already and this returns `null` for them (no second probe, per
   * the breaker's single-probe invariant).
   * @param {number} now
   * @returns {{ transition: Transition, generation: number }|null}
   */
  claimProbe(now) {
    if (this.state !== 'open' || now < this.downUntil) return null;
    this.state = 'half-open';
    this.generation += 1;
    return { transition: { from: 'open', to: 'half-open' }, generation: this.generation };
  }

  /**
   * A successful attempt: always closes the breaker and clears its failure count, whether this
   * was the designated half-open probe or an ordinary closed-state request (idempotent either way).
   * Callers only reach this for an attempt already confirmed authoritative — see
   * {@link UpstreamPool#succeed}.
   * @returns {Transition|null}
   */
  recordSuccess() {
    const from = this.state;
    this.failures = 0;
    this.downUntil = 0;
    this.state = 'closed';
    return from === 'closed' ? null : { from, to: 'closed' };
  }

  /**
   * A failed attempt, already confirmed authoritative by the caller — see
   * {@link UpstreamPool#fail}.
   * - `half-open` (the designated probe failed): → `open`, cooldown restarts, per the breaker's
   *   "probe failure re-opens" rule.
   * - `closed`: counts toward `threshold`; opens once reached.
   * - `open` already: no-op transition-wise (still counts the failure for visibility).
   * @param {number} threshold
   * @param {number} cooldownMs
   * @param {number} now
   * @returns {Transition|null}
   */
  recordFailure(threshold, cooldownMs, now) {
    const from = this.state;
    this.failures += 1;
    if (from === 'half-open' || (from === 'closed' && this.failures >= threshold)) {
      this.state = 'open';
      this.openedAt = now;
      this.downUntil = now + cooldownMs;
      return { from, to: 'open' };
    }
    return null;
  }

  /**
   * The designated probe ended without a verdict (its client went away): back to `open`, due at once,
   * so the next request becomes the probe instead of the upstream staying `half-open` for ever.
   * @returns {Transition}
   */
  releaseProbe() {
    this.state = 'open';
    this.downUntil = 0;
    return { from: 'half-open', to: 'open' };
  }

  /** @returns {{ state: BreakerState, openedAt: number, failures: number }} */
  snapshot() {
    return { state: this.state, openedAt: this.openedAt, failures: this.failures };
  }

  /**
   * Restores a persisted or carried-over breaker. An open breaker keeps its `openedAt`, so it stays
   * skipped only for what is left of its cooldown; one whose cooldown has run out (or that was
   * half-open when saved, its probe lost with the old process) comes back due for a probe, so the
   * next request becomes the half-open probe. Returns the transition when the state changed.
   * @param {{ state: BreakerState, openedAt: number, failures: number }} saved
   * @param {number} cooldownMs
   * @param {number} now
   * @returns {Transition|null}
   */
  restore(saved, cooldownMs, now) {
    const from = this.state;
    if (saved.state === 'closed') {
      this.failures = Math.max(0, Math.floor(saved.failures) || 0);
      return null;
    }
    this.state = 'open';
    this.failures = Math.max(1, Math.floor(saved.failures) || 1);
    this.openedAt = Math.min(saved.openedAt, now);
    this.downUntil = saved.state === 'open' ? Math.max(0, this.openedAt + cooldownMs) : 0;
    if (this.downUntil <= now) this.downUntil = 0;
    return from === 'open' ? null : { from, to: 'open' };
  }

  destroy() {
    this.agent.destroy();
  }
}

/**
 * Round-robin over the upstreams of one route, breaker-aware (Stage 9/9.1). Selection order:
 * 1. an ordinary `closed` upstream — ordinary healthy traffic, always authoritative.
 * 2. failing that, an `open` upstream whose cooldown just elapsed — claims it as the one
 *    half-open probe for a brand-new episode; ITS result (and only its result) may resolve that
 *    episode.
 * 3. failing that too (every upstream is `open` and either still cooling down or already has a
 *    probe in flight) — the same deterministic "try anyway" fallback as before Stage 9: return one
 *    anyway so a request always gets a real answer instead of a guess, never a manufactured
 *    deadlock. This is a `ride-along` attempt: it may run, and its latency/error telemetry is
 *    real, but per {@link Upstream}'s ownership model it can never itself decide the breaker's
 *    state — only the matching `probe` (or an `ordinary` closed-state attempt) can.
 */
export class UpstreamPool {
  /**
   * @param {string[]} origins
   * @param {{ connectTimeoutMs: number, cooldownMs: number, breakerThreshold: number, tls?: Record<string, import('./types.js').UpstreamTls> }} o
   */
  constructor(origins, o) {
    this.upstreams = origins.map((origin) => new Upstream(origin, { connectTimeoutMs: o.connectTimeoutMs, tls: o.tls?.[origin] ?? null }));
    this.cooldownMs = o.cooldownMs;
    this.breakerThreshold = o.breakerThreshold;
    this.cursor = 0;
  }

  /**
   * @param {{ exclude?: Upstream[], now?: number, onTransition?: (u: Upstream, t: Transition) => void, failFast?: boolean }} [o]
   *   `failFast`: no pass-3 ride-along; when every upstream is open and no probe is due the answer is
   *   `undefined` (the caller fails at once instead of waiting a full timeout on a known-dead host).
   * @returns {{ upstream: Upstream, attempt: Attempt }|undefined}
   */
  next({ exclude = [], now = Date.now(), onTransition, failFast = false } = {}) {
    const n = this.upstreams.length;
    // Pass 1: an ordinary closed (healthy) upstream.
    for (let i = 0; i < n; i++) {
      const u = this.upstreams[(this.cursor + i) % n];
      if (exclude.includes(u)) continue;
      if (u.isClosed()) {
        this.cursor = (this.cursor + i + 1) % n;
        return { upstream: u, attempt: { kind: 'ordinary' } };
      }
    }
    // Pass 2: claim the single half-open probe on the first eligible (cooldown-elapsed, not
    // already probing) open upstream. This is the ONLY attempt kind carrying decision-making
    // power over this specific half-open episode.
    for (let i = 0; i < n; i++) {
      const u = this.upstreams[(this.cursor + i) % n];
      if (exclude.includes(u)) continue;
      const claim = u.claimProbe(now);
      if (claim) {
        onTransition?.(u, claim.transition);
        this.cursor = (this.cursor + i + 1) % n;
        return { upstream: u, attempt: { kind: 'probe', generation: claim.generation } };
      }
    }
    // Pass 3: all down (still cooling down, or their one probe is already in flight) — deterministic
    // fallback so the request always gets a real attempt, never a manufactured deadlock. Explicitly
    // non-authoritative: see `fail`/`succeed` below. Routes with `failFast` skip it.
    if (failFast) return undefined;
    for (let i = 0; i < n; i++) {
      const u = this.upstreams[(this.cursor + i) % n];
      if (exclude.includes(u)) continue;
      this.cursor = (this.cursor + 1) % n;
      return { upstream: u, attempt: { kind: 'ride-along' } };
    }
    return undefined;
  }

  /**
   * Records a failed attempt — but only actually mutates breaker state when `attempt` is
   * authoritative for it right now: `ordinary` always is; `probe` is only while its `generation`
   * still matches the upstream's current episode (a stale, superseded probe is silently fenced
   * out — see {@link Upstream#generation}); `ride-along` never is (still worth logging/measuring
   * elsewhere, just never worth letting it flip a breaker it was never the designated decider for).
   * @param {Upstream} u
   * @param {Attempt} attempt
   * @param {{ now?: number, onTransition?: (u: Upstream, t: Transition) => void }} [o]
   */
  fail(u, attempt, { now = Date.now(), onTransition } = {}) {
    if (!UpstreamPool.#authoritative(u, attempt)) return;
    const t = u.recordFailure(this.breakerThreshold, this.cooldownMs, now);
    if (t) onTransition?.(u, t);
  }

  /**
   * Records a successful attempt — same authority rule as {@link fail}.
   * @param {Upstream} u
   * @param {Attempt} attempt
   * @param {{ onTransition?: (u: Upstream, t: Transition) => void }} [o]
   */
  succeed(u, attempt, { onTransition } = {}) {
    if (!UpstreamPool.#authoritative(u, attempt)) return;
    const t = u.recordSuccess();
    if (t) onTransition?.(u, t);
  }

  /**
   * Ends an attempt that proved nothing about the upstream (the client went away, stalled or sent too
   * much). Every attempt handed out by {@link next} ends in exactly one of `fail`, `succeed` and
   * `release`; only the current half-open probe has anything to give back here.
   * @param {Upstream} u
   * @param {Attempt} attempt
   * @param {{ onTransition?: (u: Upstream, t: Transition) => void }} [o]
   */
  release(u, attempt, { onTransition } = {}) {
    if (attempt.kind !== 'probe' || u.state !== 'half-open' || !UpstreamPool.#authoritative(u, attempt)) return;
    onTransition?.(u, u.releaseProbe());
  }

  /**
   * Result of an active health check: a direct observation, so it is authoritative on its own. A
   * pass closes the breaker (the upstream rejoins), a failure counts like a failed request.
   * @param {Upstream} u
   * @param {boolean} healthy
   * @param {{ now?: number, onTransition?: (u: Upstream, t: Transition) => void }} [o]
   */
  observe(u, healthy, { now = Date.now(), onTransition } = {}) {
    // While a half-open probe is in flight that probe is the only decider; a health result landing
    // in the same window would otherwise flip the breaker under it (two deciders, one episode).
    if (u.state === 'half-open') return;
    const t = healthy ? u.recordSuccess() : u.recordFailure(this.breakerThreshold, this.cooldownMs, now);
    if (t) onTransition?.(u, t);
  }

  /**
   * @param {Upstream} u
   * @param {Attempt} attempt
   */
  static #authoritative(u, attempt) {
    if (attempt.kind === 'ride-along') return false;
    if (attempt.kind === 'probe') return u.generation === attempt.generation;
    return true; // 'ordinary'
  }

  destroy() {
    for (const u of this.upstreams) u.destroy();
  }
}
