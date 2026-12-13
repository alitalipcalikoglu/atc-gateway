import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** @typedef {import('./upstream-pool.js').UpstreamPool} UpstreamPool */
/** @typedef {{ state: import('./upstream-pool.js').BreakerState, openedAt: number, failures: number }} SavedBreaker */

/**
 * Keeps circuit breaker states in `DATA_DIR/breakers.json` so a restart does not send traffic
 * straight back to an upstream that was failing a moment ago. Writes are debounced (one write per
 * `debounceMs` however many transitions happen) and atomic (temp file + rename); `flush()` writes a
 * pending change synchronously and is part of the shutdown order. A missing or unreadable file means
 * "no saved state", never a startup failure; a write error is logged once per streak.
 */
export class BreakerStore {
  static VERSION = 1;
  static MAX_ENTRIES = 10_000;

  /**
   * @param {string} dataDir
   * @param {{ debounceMs?: number, logger?: import('./types.js').Logger|null, now?: () => number }} [o]
   */
  constructor(dataDir, { debounceMs = 1_000, logger = null, now = Date.now } = {}) {
    this.file = join(dataDir, 'breakers.json');
    this.debounceMs = debounceMs;
    this.logger = logger;
    this.now = now;
    /** @type {(() => Map<string, UpstreamPool>)|null} */
    this.source = null;
    /** @type {ReturnType<typeof setTimeout>|null} */
    this.timer = null;
    this.failing = false;
    this.writes = 0;
  }

  /** @param {string} routeId @param {string} origin */
  static key(routeId, origin) {
    return `${routeId}|${origin}`;
  }

  /**
   * Saved breakers keyed by `route|origin`; empty when the file is missing, unreadable or foreign.
   * @returns {Map<string, SavedBreaker>}
   */
  load() {
    /** @type {Map<string, SavedBreaker>} */
    const out = new Map();
    let doc;
    try { doc = JSON.parse(readFileSync(this.file, 'utf8')); } catch { return out; }
    if (!doc || doc.version !== BreakerStore.VERSION || typeof doc.breakers !== 'object' || doc.breakers === null) return out;
    for (const [k, b] of Object.entries(doc.breakers).slice(0, BreakerStore.MAX_ENTRIES)) {
      const v = /** @type {any} */ (b);
      if (!v || !['closed', 'open', 'half-open'].includes(v.state) || !Number.isFinite(v.openedAt) || !Number.isFinite(v.failures)) continue;
      out.set(k, { state: v.state, openedAt: v.openedAt, failures: v.failures });
    }
    return out;
  }

  /**
   * Applies saved states to freshly built pools (startup, or a reload carrying over the previous
   * pools' states). Returns how many breakers came back not closed.
   * @param {Map<string, UpstreamPool>} pools
   * @param {Map<string, SavedBreaker>} saved
   * @param {number} [now]
   */
  static restore(pools, saved, now = Date.now()) {
    let restored = 0;
    for (const [routeId, pool] of pools) {
      for (const u of pool.upstreams) {
        const s = saved.get(BreakerStore.key(routeId, u.origin));
        if (!s) continue;
        u.restore(s, pool.cooldownMs, now);
        if (u.state !== 'closed') restored += 1;
      }
    }
    return restored;
  }

  /**
   * Current states of `pools`, in the same shape `load()` returns.
   * @param {Map<string, UpstreamPool>} pools
   * @returns {Map<string, SavedBreaker>}
   */
  static capture(pools) {
    /** @type {Map<string, SavedBreaker>} */
    const out = new Map();
    for (const [routeId, pool] of pools) for (const u of pool.upstreams) out.set(BreakerStore.key(routeId, u.origin), u.snapshot());
    return out;
  }

  /** A breaker changed: schedule a write. */
  changed() {
    if (this.timer || !this.source) return;
    this.timer = setTimeout(() => { this.timer = null; this.write(); }, this.debounceMs);
    this.timer.unref();
  }

  /** Writes a pending change now (shutdown); no-op when nothing is pending. */
  flush() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.write();
  }

  /** Writes the current states of `source()` atomically. */
  write() {
    if (!this.source) return;
    const breakers = Object.fromEntries(BreakerStore.capture(this.source()));
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(tmp, `${JSON.stringify({ version: BreakerStore.VERSION, savedAt: new Date(this.now()).toISOString(), breakers })}\n`, { mode: 0o600 });
      renameSync(tmp, this.file);
      this.writes += 1;
      if (this.failing) this.logger?.info({ file: this.file }, 'breaker state file writable again');
      this.failing = false;
    } catch (err) {
      if (!this.failing) this.logger?.warn({ file: this.file, err: err instanceof Error ? err.message : String(err) }, 'cannot write breaker state file; states will not survive a restart');
      this.failing = true;
    }
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
