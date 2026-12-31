import { Transform } from 'node:stream';
import { HeaderRewriter } from './header-rewriter.js';
import { RetryBudget } from './retry-budget.js';
import { RouteTable } from './route-table.js';

/** @typedef {import('./types.js').Route} Route */
/** @typedef {import('./upstream-pool.js').UpstreamPool} UpstreamPool */
/** @typedef {import('./upstream-pool.js').Upstream} Upstream */

export class ProxyError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} code
   * @param {string} message
   */
  constructor(statusCode, code, message) {
    super(message);
    this.name = 'ProxyError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Headers that must not travel end to end (RFC 9110 §7.6.1) plus ones the gateway owns. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection']);
// `content-length` too: the gateway frames the body it sends itself (see Proxy.framing).
const STRIP_FROM_CLIENT = new Set(['host', 'content-length', 'forwarded', 'x-real-ip', 'x-client-ip', 'x-client-user-agent', 'via', 'expect']);
const STRIP_FROM_UPSTREAM = new Set(['server', 'x-powered-by']);
const BODYLESS_STATUS = new Set([204, 205, 304]);

/**
 * Streams one HTTP exchange to an upstream: header hygiene and rewrite rules, forwarding headers,
 * body size limit, timeouts (first byte, body idle), circuit breaker failure/success reporting
 * (Stage 9) and retries: by default one retry on another upstream for safe methods, or the route's
 * `retry` policy (idempotent requests, listed triggers, per-route budget).
 */
export class Proxy {
  static RETRY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
  /** Held back by the client for this long in all, an answer that breaks off is not held against the upstream: it may have hit its own write timeout. */
  static HELD_MS = 1_000;
  static CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE']);
  static UPSTREAM_CODES = new Set(['UPSTREAM_UNREACHABLE', 'UPSTREAM_TIMEOUT', 'UPSTREAM_ERROR']);

  /**
   * @param {{ serverName: string, defaultTimeoutMs: number, defaultBodyLimit: number, bodyIdleTimeoutMs?: number, clientIdleTimeoutMs?: number, budget?: RetryBudget }} o
   */
  constructor(o) {
    this.serverName = o.serverName;
    this.defaultTimeoutMs = o.defaultTimeoutMs;
    this.defaultBodyLimit = o.defaultBodyLimit;
    this.bodyIdleTimeoutMs = o.bodyIdleTimeoutMs ?? 30_000;
    this.clientIdleTimeoutMs = o.clientIdleTimeoutMs ?? 120_000;
    this.budget = o.budget ?? new RetryBudget();
  }

  /**
   * Values the header rewrite placeholders resolve to for this request.
   * @param {import('./types.js').EdgeRequest} request
   * @param {Record<string, string>} extra
   * @returns {import('./header-rewriter.js').HeaderVars}
   */
  static vars(request, extra) {
    return { remoteAddr: request.ip, requestId: String(request.id), host: request.hostname, 'jwt.sub': extra['x-user-id'] ?? '' };
  }

  /**
   * Build the header set sent upstream, route rewrite rules applied last. Body framing is not part of it.
   * @param {import('./types.js').EdgeRequest} request
   * @param {Route} route
   * @param {Upstream} upstream
   * @param {Record<string, string>} extra  Gateway-asserted headers (X-User-*, injected auth).
   * @returns {Record<string, string|string[]>}
   */
  requestHeaders(request, route, upstream, extra) {
    /** @type {Record<string, string|string[]>} */
    const out = {};
    const connectionTokens = new Set((request.headers.connection ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    for (const [k, v] of Object.entries(request.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k) || STRIP_FROM_CLIENT.has(k) || connectionTokens.has(k) || k.startsWith('x-forwarded-') || k.startsWith('x-user-') || k.startsWith('x-geo-')) continue;
      if (k === 'authorization' && (route.injectApiKey || route.auth === 'user')) continue;
      out[k] = v;
    }
    const proto = request.protocol;
    out.host = upstream.url.host;
    // One entry, the client as this gateway determined it: an upstream lists the gateway in its own
    // TRUSTED_PROXIES and nothing in front of it, and nothing a client wrote into the header is passed on.
    out['x-forwarded-for'] = request.ip;
    out['x-forwarded-proto'] = proto;
    out['x-forwarded-host'] = request.hostname;
    out['x-real-ip'] = request.ip;
    out['x-client-ip'] = request.ip;
    if (request.headers['user-agent']) out['x-client-user-agent'] = request.headers['user-agent'];
    out['x-request-id'] = request.id;
    out.traceparent = request.trace.toString();
    out.via = `1.1 ${this.serverName}`;
    if (route.injectApiKey) out.authorization = `Bearer ${route.injectApiKey}`;
    Object.assign(out, extra);
    if (route.headers) HeaderRewriter.applyRequest(route.headers.request, out, Proxy.vars(request, extra));
    return out;
  }

  /**
   * The framing header of the body sent upstream, always explicit. Node adds none by itself to a GET,
   * HEAD, OPTIONS or DELETE, and a body without one is read by the upstream as the next request on the
   * shared keep-alive connection. It comes from the body as the gateway received it, never from what the
   * client's `Connection` header or a rewrite rule leaves over. (The HTTP parser refuses a request with
   * both headers, and one whose body does not match its content-length.)
   * @param {import('node:http').IncomingHttpHeaders} received
   * @param {{ hasBody: boolean, body: Buffer|null }} o  `body`: a replayable body that was read up front.
   * @returns {Record<string, string>}
   */
  static framing(received, { hasBody, body }) {
    if (!hasBody) return {};
    if (body) return { 'content-length': String(body.length) };
    if (received['transfer-encoding'] !== undefined) return { 'transfer-encoding': 'chunked' };
    return { 'content-length': received['content-length'] ?? '0' };
  }

  /** Whether the CORS headers of a route's answers depend on the request's Origin. @param {Route} route */
  static variesByOrigin(route) {
    return route.cors !== null && !route.cors.includes('*');
  }

  /** The upstream's `Vary` with `Origin` in it. @param {string|string[]|undefined} vary */
  static withOrigin(vary) {
    const fields = [vary ?? []].flat().join(',').split(',').map((s) => s.trim()).filter(Boolean);
    return fields.includes('*') || fields.some((f) => f.toLowerCase() === 'origin') ? fields.join(', ') : [...fields, 'Origin'].join(', ');
  }

  /**
   * Response headers to relay to the client.
   * @param {import('node:http').IncomingHttpHeaders} headers
   * @returns {Record<string, string|string[]>}
   */
  responseHeaders(headers) {
    /** @type {Record<string, string|string[]>} */
    const out = {};
    const connectionTokens = new Set((headers.connection ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || HOP_BY_HOP.has(k) || STRIP_FROM_UPSTREAM.has(k) || connectionTokens.has(k)) continue;
      out[k] = v;
    }
    out.via = out.via ? `${out.via}, 1.1 ${this.serverName}` : `1.1 ${this.serverName}`;
    return out;
  }

  /**
   * @param {import('fastify').FastifyRequest} request
   * @param {import('fastify').FastifyReply} reply
   * @param {Route} route
   * @param {UpstreamPool} pool
   * @param {Record<string, string>} extraHeaders
   * @param {{ onUpstreamError: (u: Upstream, err: Error) => void, onBreakerTransition?: (u: Upstream, from: string, to: string) => void, onRetry?: (reason: string) => void, onRetryBudgetExhausted?: () => void }} hooks
   * @returns {Promise<{ upstream: Upstream, status: number, bytesIn: number, bytesOut: number, upstreamMs: number, retries: number, aborted?: 'client'|'upstream'|'idle' }>}
   */
  async forward(request, reply, route, pool, extraHeaders, hooks) {
    const method = request.method;
    const hasBody = !(method === 'GET' || method === 'HEAD' || method === 'OPTIONS' || method === 'DELETE') || request.headers['content-length'] !== undefined || request.headers['transfer-encoding'] !== undefined;
    const bodyLimit = route.bodyLimit ?? this.defaultBodyLimit;
    const declared = Number(request.headers['content-length'] ?? 0);
    if (hasBody && declared > bodyLimit) throw new ProxyError(413, 'TOO_LARGE', `request body exceeds ${bodyLimit} bytes`);
    const timeoutMs = route.timeoutMs ?? this.defaultTimeoutMs;
    const path = RouteTable.rewrite(route, request.url.split('?')[0]) + (request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '');
    const onTransition = (/** @type {Upstream} */ u, /** @type {import('./upstream-pool.js').Transition} */ t) => hooks.onBreakerTransition?.(u, t.from, t.to);
    const vars = Proxy.vars(request, extraHeaders);

    // A route retry policy applies to idempotent requests only: safe methods, or a client that made
    // the request idempotent with Idempotency-Key. Such a request's body is read up front (within
    // the route's body limit) so it can be replayed.
    const policy = route.retry;
    const retrying = policy !== null && (Proxy.RETRY_METHODS.has(method) || request.headers['idempotency-key'] !== undefined);
    if (retrying) this.budget.request(route.id);
    const body = retrying && hasBody ? await this.#readBody(request, bodyLimit) : null;
    let retriesLeft = retrying ? /** @type {import('./types.js').RetryPolicy} */ (policy).attempts : 0;
    let retries = 0;
    const budgetAllows = () => {
      if (retriesLeft <= 0 || !policy) return false;
      if (this.budget.allows(route.id, policy.budgetPercent)) return true;
      hooks.onRetryBudgetExhausted?.();
      return false;
    };
    const spend = (/** @type {string} */ reason) => {
      retriesLeft -= 1;
      retries += 1;
      this.budget.spend(route.id);
      hooks.onRetry?.(reason);
    };
    /** @type {((status: number) => boolean)|null} */
    const retryStatus = retrying && policy ? (status) => policy.on.has(status) && budgetAllows() : null;

    /** @type {Upstream[]} */
    const tried = [];
    const upstreamStarted = process.hrtime.bigint();
    for (;;) {
      // With a retry policy a route with fewer upstreams than attempts tries the same ones again.
      const exclude = retrying && tried.length >= pool.upstreams.length ? [] : tried;
      const picked = pool.next({ exclude, onTransition, failFast: route.failFast });
      if (!picked) {
        reply.header('retry-after', String(Math.max(1, Math.ceil(pool.cooldownMs / 1000))));
        throw new ProxyError(503, 'NO_UPSTREAM', 'no upstream available');
      }
      const { upstream, attempt } = picked;
      tried.push(upstream);
      try {
        const result = await this.#attempt(request, reply, route, upstream, path, extraHeaders, { hasBody, bodyLimit, timeoutMs, body, retryStatus, vars });
        const upstreamMs = Number(process.hrtime.bigint() - upstreamStarted) / 1e6;
        // Stage 9: a response IS an answer, but a 5xx is still evidence the upstream is unhealthy —
        // unlike a connect failure/timeout it never throws, so it has to be classified here instead
        // of in the catch branch below. Anything else (2xx/3xx/4xx) is a normal, healthy exchange —
        // a client 4xx is never held against the upstream. Stage 9.1: `pool.fail`/`succeed` decide
        // for themselves whether `attempt` actually has authority to move the breaker — a
        // ride-along or a stale probe silently has no effect on breaker state, only on telemetry
        // (`onUpstreamError` below always fires regardless, since the attempt genuinely happened).
        // An answer that broke off or fell silent half way is a failure too (its status is 502 or 504 here);
        // one the client left, did not take or held back until the upstream gave up says nothing about the upstream.
        if (result.aborted === 'upstream' && result.held) {
          pool.release(upstream, attempt, { onTransition });
        } else if (result.status >= 500) {
          hooks.onUpstreamError(upstream, new Error(result.aborted === 'upstream' ? 'upstream closed mid-body' : result.aborted === 'idle' ? 'upstream body stalled' : `upstream responded ${result.status}`));
          pool.fail(upstream, attempt, { onTransition });
        } else if (result.aborted === 'client') {
          pool.release(upstream, attempt, { onTransition });
        } else {
          pool.succeed(upstream, attempt, { onTransition });
        }
        return { ...result, upstreamMs, retries };
      } catch (err) {
        const e = /** @type {ProxyError & { responded?: boolean, bodyStarted?: boolean, retryStatus?: number, clientStalled?: boolean }} */ (err);
        if (e instanceof ProxyError && e.retryStatus !== undefined) {
          // The upstream answered a retryable status and the policy has room: the answer was discarded unseen.
          hooks.onUpstreamError(upstream, new Error(`upstream responded ${e.retryStatus}`));
          pool.fail(upstream, attempt, { onTransition });
          spend(String(e.retryStatus));
          continue;
        }
        if (!(e instanceof ProxyError) || !Proxy.UPSTREAM_CODES.has(e.code)) {
          // The client left, stalled or sent too much, or the request could not be built: that says
          // nothing about the upstream, but a half-open probe has to be handed back.
          pool.release(upstream, attempt, { onTransition });
          throw e;
        }
        hooks.onUpstreamError(upstream, e);
        if (e.clientStalled) pool.release(upstream, attempt, { onTransition });
        else pool.fail(upstream, attempt, { onTransition });
        const failure = e;
        if (retrying && policy) {
          const trigger = failure.code === 'UPSTREAM_TIMEOUT' ? 504 : 'connect';
          if (policy.on.has(trigger) && !e.responded && budgetAllows()) { spend(String(trigger)); continue; }
          throw failure;
        }
        const retryable = Proxy.RETRY_METHODS.has(method) && !e.bodyStarted && !e.responded && tried.length < pool.upstreams.length;
        if (!retryable) throw failure;
      }
    }
  }

  /**
   * Reads a request body into memory (only for requests a retry policy may replay), enforcing the
   * body limit and the body idle timeout.
   * @param {import('fastify').FastifyRequest} request
   * @param {number} bodyLimit
   * @returns {Promise<Buffer>}
   */
  #readBody(request, bodyLimit) {
    return new Promise((resolve, reject) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      let done = false;
      const end = (/** @type {Error|null} */ err) => {
        if (done) return;
        done = true;
        clearTimeout(idle);
        request.raw.off('data', onData);
        if (err) { request.raw.resume(); reject(err); } else resolve(Buffer.concat(chunks));
      };
      const idle = setTimeout(() => end(new ProxyError(408, 'REQUEST_BODY_TIMEOUT', `request body sent no data for ${this.bodyIdleTimeoutMs}ms`)), this.bodyIdleTimeoutMs);
      idle.unref();
      const onData = (/** @type {Buffer} */ c) => {
        size += c.length;
        idle.refresh();
        if (size > bodyLimit) return end(new ProxyError(413, 'TOO_LARGE', `request body exceeds ${bodyLimit} bytes`));
        chunks.push(c);
      };
      request.raw.on('data', onData);
      request.raw.once('end', () => end(null));
      request.raw.once('error', (err) => end(new ProxyError(400, 'BODY_ERROR', `request body error: ${err.message}`)));
      request.raw.once('close', () => { if (!request.raw.complete) end(new ProxyError(499, 'CLIENT_ABORTED', 'client closed the connection')); });
    });
  }

  /**
   * One attempt against one upstream. Every way it can end settles the promise exactly once: a
   * response, a connect error, the first-byte timeout, a stalled or aborted request body, a client
   * that leaves before or during the response, an upstream that stalls or closes mid-body.
   * @param {import('fastify').FastifyRequest} request
   * @param {import('fastify').FastifyReply} reply
   * @param {Route} route
   * @param {Upstream} upstream
   * @param {string} path
   * @param {Record<string, string>} extraHeaders
   * @param {{ hasBody: boolean, bodyLimit: number, timeoutMs: number, body: Buffer|null, retryStatus: ((status: number) => boolean)|null, vars: import('./header-rewriter.js').HeaderVars }} o
   * @returns {Promise<{ upstream: Upstream, status: number, bytesIn: number, bytesOut: number, aborted?: 'client'|'upstream'|'idle', held: boolean }>} `held`: the client kept the response waiting.
   */
  #attempt(request, reply, route, upstream, path, extraHeaders, { hasBody, bodyLimit, timeoutMs, body, retryStatus, vars }) {
    return new Promise((resolve, reject) => {
      let bytesIn = 0;
      let settled = false;
      let bodyStarted = false;
      const idleMs = this.bodyIdleTimeoutMs;
      /** Client left before the upstream answered: stop waiting for it. */
      const onClientGone = () => { if (!settled) { req.destroy(); fail(new ProxyError(499, 'CLIENT_ABORTED', 'client closed the connection')); } };
      const fail = (/** @type {ProxyError & { bodyStarted?: boolean }} */ err) => {
        if (settled) return;
        settled = true;
        reply.raw.off('close', onClientGone);
        err.bodyStarted = bodyStarted;
        reject(err);
      };
      const req = upstream.request({ method: request.method, path, headers: { ...this.requestHeaders(request, route, upstream, extraHeaders), ...Proxy.framing(request.headers, { hasBody, body }) } });
      reply.raw.once('close', onClientGone);
      const timer = setTimeout(() => {
        const err = /** @type {ProxyError & { clientStalled?: boolean }} */ (new ProxyError(504, 'UPSTREAM_TIMEOUT', `upstream did not respond within ${timeoutMs}ms`));
        // Still uploading while the upstream takes everything it is given: the client used up the time.
        err.clientStalled = hasBody && !body && !request.raw.complete && req.socket?.connecting === false && !req.writableNeedDrain;
        req.destroy(err);
      }, timeoutMs);
      timer.unref();

      req.on('error', (err) => {
        clearTimeout(timer);
        if (err instanceof ProxyError) return fail(err);
        const code = /** @type {{ code?: string }} */ (err).code ?? '';
        const unreachable = Proxy.CONNECT_ERRORS.has(code) || /socket hang up/i.test(err.message);
        fail(new ProxyError(502, unreachable ? 'UPSTREAM_UNREACHABLE' : 'UPSTREAM_ERROR', `upstream error: ${err.message}`));
      });

      req.on('response', (res) => {
        clearTimeout(timer);
        if (settled) return res.destroy();
        const status = res.statusCode ?? 502;
        if (retryStatus?.(status)) {
          // Discarded unseen: the caller retries. The body is drained so the socket can be reused.
          res.resume();
          const e = /** @type {ProxyError & { retryStatus?: number }} */ (new ProxyError(502, 'UPSTREAM_ERROR', `upstream responded ${status}`));
          e.retryStatus = status;
          return fail(e);
        }
        settled = true;
        reply.raw.off('close', onClientGone);
        const headers = this.responseHeaders(res.headers);
        if (route.headers) HeaderRewriter.applyResponse(route.headers.response, headers, vars);
        if (Proxy.variesByOrigin(route)) headers.vary = Proxy.withOrigin(headers.vary);
        reply.code(status).headers(headers);
        let bytesOut = 0;
        let done = false;
        // Every way the exchange can end settles the promise exactly once: a hung promise would mean
        // no access log, no metrics, no breaker verdict and a leaked closure per aborted request.
        /** @param {'client'|'upstream'|'idle'} [aborted] */
        const finish = (aborted) => {
          if (done) return;
          done = true;
          clearTimeout(idle);
          clearTimeout(stall);
          reply.raw.off('close', onReplyClose);
          resolve({ upstream, status: aborted === 'idle' ? 504 : aborted === 'upstream' ? 502 : status, bytesIn, bytesOut, aborted, held: heldMs + (heldSince && holding() ? Date.now() - heldSince : 0) >= Proxy.HELD_MS });
        };
        // The client holds the response back while the gateway's buffers for it are full.
        const holding = () => counter.writableNeedDrain || counter.readableLength >= counter.readableHighWaterMark;
        let heldMs = 0;
        let heldSince = 0;
        // The timer above covered time-to-headers only; a body that sends nothing for
        // BODY_IDLE_TIMEOUT_MS is cut (UPSTREAM_IDLE). Reset on every chunk that arrives. While the client takes
        // nothing the upstream is held back, not silent: then only CLIENT_IDLE_TIMEOUT_MS runs.
        const idle = setTimeout(() => {
          if (holding()) return void idle.refresh();
          res.destroy();
          counter.destroy(new ProxyError(504, 'UPSTREAM_IDLE', `upstream body sent no data for ${idleMs}ms`));
          finish('idle');
        }, idleMs);
        idle.unref();
        const stall = setTimeout(() => {
          if (!holding()) return void stall.refresh();
          res.destroy();
          counter.destroy(new ProxyError(504, 'CLIENT_IDLE', `client took no data for ${this.clientIdleTimeoutMs}ms`));
          finish('client');
        }, this.clientIdleTimeoutMs);
        stall.unref();
        // The client leaving mid-response: the response socket closes before everything was written.
        const onReplyClose = () => { if (!reply.raw.writableFinished) { res.destroy(); finish('client'); } };
        reply.raw.on('close', onReplyClose);
        if (request.method === 'HEAD' || BODYLESS_STATUS.has(status)) {
          res.resume();
          reply.send();
          return finish();
        }
        const counter = new Transform({
          // Called when the client has room for the next chunk, not when the chunk arrives.
          transform(chunk, _e, cb) {
            bytesOut += chunk.length;
            stall.refresh();
            if (heldSince) heldMs += Date.now() - heldSince;
            cb(null, chunk);
            heldSince = holding() ? Date.now() : 0;
          },
        });
        res.on('data', () => { if (!done) idle.refresh(); });
        counter.on('drain', () => { if (!done) idle.refresh(); });
        res.on('error', (err) => { counter.destroy(err); finish('upstream'); });
        res.on('end', () => finish());
        res.on('close', () => { if (!res.complete) counter.destroy(new ProxyError(502, 'UPSTREAM_ERROR', 'upstream closed mid-body')); finish(res.complete ? undefined : 'upstream'); });
        reply.send(res.pipe(counter));
      });

      if (!hasBody) return req.end();
      if (body) {
        bodyStarted = true;
        bytesIn = body.length;
        return req.end(body);
      }
      // Streaming upload: counted against the limit as it passes; a client that sends nothing for
      // BODY_IDLE_TIMEOUT_MS gets 408, one that disconnects mid-body ends the attempt as 499.
      const uploadIdle = setTimeout(() => meter.destroy(new ProxyError(408, 'REQUEST_BODY_TIMEOUT', `request body sent no data for ${idleMs}ms`)), idleMs);
      uploadIdle.unref();
      const meter = new Transform({
        transform(chunk, _e, cb) {
          bodyStarted = true;
          bytesIn += chunk.length;
          uploadIdle.refresh();
          if (bytesIn > bodyLimit) return cb(new ProxyError(413, 'TOO_LARGE', `request body exceeds ${bodyLimit} bytes`));
          cb(null, chunk);
        },
        flush(cb) { clearTimeout(uploadIdle); cb(); },
      });
      meter.on('error', (err) => {
        clearTimeout(uploadIdle);
        req.destroy();
        fail(err instanceof ProxyError ? err : new ProxyError(400, 'BODY_ERROR', `request body error: ${err.message}`));
      });
      request.raw.on('error', (err) => meter.destroy(err));
      request.raw.on('close', () => { if (!request.raw.complete) meter.destroy(new ProxyError(499, 'CLIENT_ABORTED', 'client closed the connection')); });
      request.raw.pipe(meter).pipe(req);
    });
  }
}
