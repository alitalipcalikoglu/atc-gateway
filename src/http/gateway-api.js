import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { Address } from '../address.js';
import { JwtError } from '../jwt-verifier.js';
import { RateLimitUnavailable } from '../rate-limit-client.js';
import { Metrics } from '../metrics.js';
import { ProxyChain } from '../proxy-chain.js';
import { TraceContext } from '../trace-context.js';
import { BreakerStore } from '../breaker-store.js';
import { Proxy, ProxyError } from '../proxy.js';
import { RateLimiter } from '../rate-limiter.js';
import { RetryBudget } from '../retry-budget.js';
import { RouteTable } from '../route-table.js';
import { UpstreamPool } from '../upstream-pool.js';
import { WebSocketProxy } from '../websocket-proxy.js';
import { LogFields } from '../log-fields.js';

/** @typedef {import('../config.js').Config} Config */
/** @typedef {import('../types.js').Route} Route */
/** @typedef {import('fastify').FastifyInstance} FastifyInstance */
/** @typedef {import('fastify').FastifyRequest} FastifyRequest */
/** @typedef {import('fastify').FastifyReply} FastifyReply */

// Stage 7: gateway is the one service with no @atc-web/atc-service-core dependency (a deliberate,
// long-standing choice — see service-core's own test/exports.test.js comment on why a `context`
// subpath was removed rather than ever adopted here). So /v1/info's `version` is read the same
// way service-core's own `readServiceVersion` would, just inlined; `serviceCore` is `null` since
// there genuinely is no such dependency to report a version for.
const GATEWAY_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const OPENAPI_DOCUMENT = readFileSync(new URL('../../openapi.yaml', import.meta.url));

/**
 * The edge: matches a route, enforces rate limit, CORS, method and authentication, then hands
 * the exchange to {@link Proxy}. Own endpoints: /health, /ready, /metrics, /v1/info.
 */
export class GatewayApi {
  static READY_CACHE_MS = 15_000;
  static RESERVED = RouteTable.RESERVED;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {RouteTable} deps.routes
   * @param {import('../rate-limit-client.js').RateLimitClient|null} [deps.policies]
   * @param {import('../geo-client.js').GeoClient|null} [deps.geo]
   * @param {import('../jwt-verifier.js').JwtVerifier|null} deps.jwt
   * @param {import('../types.js').Logger} [deps.logger]
   * @param {string|null} [deps.routesRevision]  Stage 9: file mtime + content hash, see `/v1/info`.
   * @param {import('../denial-audit.js').DenialAudit|null} [deps.denials]  Audit trail of refusals; null = none.
   * @param {import('../audit-client.js').AuditClient|null} [deps.audit]  Only for its metrics here.
   * @param {BreakerStore|null} [deps.breakerStore]  Persists breaker states; null = in memory only.
   */
  constructor({ config, routes, jwt, logger, policies = null, geo = null, routesRevision = null, denials = null, audit = null, breakerStore = null }) {
    this.denials = denials;
    this.audit = audit;
    this.policies = policies;
    this.geo = geo;
    this.config = config;
    this.proxies = new ProxyChain(config.trustedProxies);
    this.routes = routes;
    this.jwt = jwt;
    this.logger = logger;
    this.routesRevision = routesRevision;
    this.budget = new RetryBudget();
    this.proxy = new Proxy({ serverName: config.serverName, defaultTimeoutMs: config.upstreamTimeoutMs, defaultBodyLimit: config.bodyLimit, bodyIdleTimeoutMs: config.bodyIdleTimeoutMs, clientIdleTimeoutMs: config.clientIdleTimeoutMs, budget: this.budget });
    this.limiter = new RateLimiter();
    this.metrics = new Metrics();
    this.ws = new WebSocketProxy(this.proxy, this.metrics);
    /** Exchanges (and open WebSockets) in flight per route id, for `maxConcurrent` and the inflight gauge. @type {Map<string, number>} */
    this.inflight = new Map();
    /** @type {Map<string, UpstreamPool>} */
    this.pools = GatewayApi.#buildPools(routes, config);
    this.breakerStore = breakerStore;
    if (breakerStore) {
      // Restore what the previous process saved: an open breaker keeps the rest of its cooldown.
      this.restoredBreakers = BreakerStore.restore(this.pools, breakerStore.load());
      breakerStore.source = () => this.pools;
    }
    /** @type {FastifyInstance|null} */
    this.app = null;
    this.closing = false;
    this.readyCache = { at: 0, ok: false, detail: /** @type {Record<string, string>} */ ({}) };
    /** @type {ReturnType<typeof setInterval>|null} */
    this.healthTimer = null;
  }

  /**
   * @param {RouteTable} routes
   * @param {Config} config
   * @returns {Map<string, UpstreamPool>}
   */
  static #buildPools(routes, config) {
    return new Map(routes.routes.map((r) => [r.id, new UpstreamPool(r.upstreams, { connectTimeoutMs: config.upstreamConnectTimeoutMs, cooldownMs: config.upstreamCooldownMs, breakerThreshold: config.upstreamBreakerThreshold, tls: r.tls })]));
  }

  /**
   * Stage 9 atomic reload: builds a brand-new `RouteTable` + pools (already validated by the
   * caller — `Application`'s SIGHUP handler — before this is ever called) and swaps them in with
   * one synchronous assignment. Deliberately does NOT destroy the outgoing pools: an in-flight
   * request holds its own local reference to the `route`/`pool` it already picked (see `#handle`
   * below), completely unaffected by `this.routes`/`this.pools` being reassigned out from under
   * it — destroying the old pools' agents here would forcibly kill those still-in-flight sockets.
   * The old agents' own idle-socket timeout (`connectTimeoutMs`, the same value used to build
   * them) reclaims them shortly after they go idle; only final process shutdown forcibly destroys
   * whatever pools are current at that moment (`destroy()` below).
   * The JWT verifier belongs to the same document, so it is swapped in the same step.
   * @param {RouteTable} routes
   * @param {string} revision
   * @param {import('../jwt-verifier.js').JwtVerifier|null} jwt  Verifier for `routes.jwt`.
   */
  applyReload(routes, revision, jwt) {
    const pools = GatewayApi.#buildPools(routes, this.config);
    // Breaker states carry over by route id + upstream origin (the same keys breakers.json uses), so
    // a reload does not hand a failing upstream fresh traffic; new upstreams start closed.
    BreakerStore.restore(pools, BreakerStore.capture(this.pools));
    this.routes = routes;
    this.pools = pools;
    this.jwt = jwt;
    this.routesRevision = revision;
    this.readyCache.at = 0; // /ready answers for the new routes, not from the old ones' cache
    const ids = new Set(routes.routes.map((r) => r.id));
    this.budget.retain(ids);
    for (const id of this.inflight.keys()) if (!ids.has(id) && !this.inflight.get(id)) this.inflight.delete(id);
    this.#syncUpgradeListener();
    this.breakerStore?.changed();
  }

  /**
   * Stage 9: a route with no central policy is a process-local guard only — nothing to warn about.
   * A route WITH a policy that is public (no `auth: "user"`), rate-limits by IP and fails open
   * means abuse protection silently disappears the moment the ratelimit service is unavailable —
   * worth an operator's attention at startup, but not a reason to refuse to start.
   * @param {import('../types.js').Logger} log
   */
  #warnFailOpenIp(log) {
    for (const r of this.routes.routes) {
      if (!r.policy || r.auth === 'user' || r.policy.subject !== 'ip' || !r.policy.failOpen) continue;
      log.warn({ route: r.id, subject: r.policy.subject, failOpen: r.policy.failOpen, dependency: 'ratelimit' }, 'public route rate-limited by IP with failOpen:true — abuse protection is lost while ratelimit is unavailable');
    }
  }

  /** @returns {Promise<FastifyInstance>} */
  async build() {
    const { config } = this;
    const { proxies } = this;
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      loggerInstance: this.logger,
      logger: this.logger ? undefined : { level: config.logLevel, redact: ['req.headers.authorization', 'req.headers.cookie'], serializers: /** @type {any} */ (LogFields.serializers), hooks: { logMethod: LogFields.logMethod } },
      trustProxy: proxies.trustProxy(),
      disableRequestLogging: true,
      // The framework refuses a path it cannot decode before any handler runs; same answer as RouteTable.pathProblem.
      frameworkErrors: (error, request, reply) => {
        const undecodable = error.code === 'FST_ERR_BAD_URL';
        /** @type {import('fastify').FastifyReply} */ (/** @type {unknown} */ (reply)).code(error.statusCode ?? 400).send({ error: { code: undecodable ? 'INVALID_PATH' : 'BAD_REQUEST', message: undecodable ? 'path has malformed percent-encoding' : 'bad request' } });
      },
      requestIdHeader: false,
      // Only from one of the TRUSTED_PROXIES, which set these faithfully (the same list that decides
      // X-Forwarded-*), is an inbound X-Request-Id honoured; anyone else's request id is discarded and a fresh one generated,
      // exactly as for X-Forwarded-For today. Same trust boundary applies to `traceparent` below.
      // The id is generated before anything else looks at a request, so its forwarding headers are cut
      // down to what our proxies wrote here.
      genReqId: (req) => {
        const peer = req.socket?.remoteAddress;
        proxies.normalize(req.headers, peer);
        return GatewayApi.#inboundRequestId(req.headers['x-request-id'], proxies.trusts(peer)) ?? randomUUID();
      },
      bodyLimit: Number.MAX_SAFE_INTEGER, // bodies are streamed and limited by the proxy, never buffered
      exposeHeadRoutes: false,
    });
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', (_request, payload, done) => done(null, payload));
    app.decorateRequest('trace', /** @type {any} */ (null));
    app.addHook('onRequest', async (request) => {
      request.trace = TraceContext.forRequest(/** @type {string|undefined} */ (request.headers.traceparent), proxies.trusts(request.raw.socket?.remoteAddress));
    });
    app.setErrorHandler(this.#errorHandler);
    app.addHook('onSend', async (_request, reply) => this.#securityHeaders(reply));
    // Upgraded sockets are not HTTP connections any more, so server.close() would wait on them forever:
    // stop accepting handshakes and close every open WebSocket before Fastify closes the server.
    app.addHook('preClose', async () => {
      this.closing = true;
      this.ws.closeAll();
    });
    this.#warnFailOpenIp(app.log);
    this.app = app;
    this.#syncUpgradeListener();

    app.get('/health', async () => ({ status: 'ok' }));
    app.get('/openapi.yaml', { logLevel: 'warn' }, async (_request, reply) => {
      reply.type('text/yaml; charset=utf-8');
      return reply.send(OPENAPI_DOCUMENT);
    });
    app.get('/ready', async (_request, reply) => {
      const ready = await this.#readiness();
      return reply.code(ready.ok ? 200 : 503).send({ status: ready.ok ? 'ok' : 'unavailable', upstreams: ready.detail });
    });
    app.get('/v1/info', { logLevel: 'warn' }, async () => ({
      service: 'atc-gateway',
      version: GATEWAY_VERSION,
      apiVersion: 'v1',
      capabilities: ['jwt-auth', 'rate-limit-policy', 'upstream-health-tracking', 'geo-headers', 'cors', 'trace-propagation', 'denial-audit', 'header-rewrite', 'retry-budget', 'websocket', 'upstream-tls', 'route-concurrency', 'breaker-persistence', 'exact-routes'],
      schemaVersion: null,
      serviceCore: null,
      routesRevision: this.routesRevision,
    }));
    app.get('/metrics', async (request, reply) => {
      if (!config.metricsToken) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'metrics disabled' } });
      const given = (request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!GatewayApi.#equal(given, config.metricsToken)) {
        reply.header('www-authenticate', 'Bearer');
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'invalid metrics token' } });
      }
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return this.metrics.render(this.pools, this.inflight) + (this.audit ? `${this.audit.metricLines().join('\n')}\n` : '');
    });
    app.all('/*', this.#handle);
    app.all('/', this.#handle);
    return app;
  }

  /**
   * @param {string} a
   * @param {string} b
   */
  static #equal(a, b) {
    return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
  }

  /** Printable ASCII, no whitespace or control characters, capped at a sane length. */
  static #REQUEST_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

  /**
   * @param {string|string[]|undefined} header
   * @param {boolean} trusted
   * @returns {string|undefined}
   */
  static #inboundRequestId(header, trusted) {
    if (!trusted) return undefined;
    const value = Array.isArray(header) ? header[0] : header;
    return typeof value === 'string' && GatewayApi.#REQUEST_ID_PATTERN.test(value) ? value : undefined;
  }

  /** @param {FastifyReply} reply */
  #securityHeaders(reply) {
    if (!reply.hasHeader('x-content-type-options')) reply.header('x-content-type-options', 'nosniff');
    if (!reply.hasHeader('referrer-policy')) reply.header('referrer-policy', 'strict-origin-when-cross-origin');
    if (this.config.hstsMaxAge > 0) reply.header('strict-transport-security', `max-age=${this.config.hstsMaxAge}; includeSubDomains`);
    reply.header('server', this.config.serverName);
  }

  /** @type {FastifyInstance['errorHandler']} */
  #errorHandler = (rawErr, request, reply) => {
    const err = /** @type {Error & { statusCode?: number, code?: string }} */ (rawErr);
    if (err instanceof ProxyError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    }
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) request.log.error({ err, reqId: request.id }, 'unhandled error');
    return reply.code(status).send({ error: { code: status >= 500 ? 'INTERNAL_ERROR' : (err.code ?? 'REQUEST_ERROR'), message: status >= 500 ? 'internal error' : err.message } });
  };

  /**
   * @param {FastifyRequest} request
   * @param {FastifyReply} reply
   */
  #handle = async (request, reply) => {
    const started = process.hrtime.bigint();
    const path = request.url.split('?')[0];
    // Never forward a path an upstream could resolve to another one than the table matched: outside
    // the route's prefix, or under a narrower route whose guards the spelling would skip.
    const problem = RouteTable.pathProblem(path);
    const route = problem ? undefined : this.routes.match(request.hostname, path);
    const log = request.log;
    const finish = (/** @type {string} */ routeId, /** @type {number} */ status, /** @type {{ upstream?: string, bytesIn?: number, bytesOut?: number, upstreamMs?: number, aborted?: string, retries?: number }} */ extra = {}) => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      this.metrics.observe(routeId, status, durationMs, extra);
      if (extra.upstreamMs !== undefined) this.metrics.observeUpstreamLatency(routeId, extra.upstreamMs);
      log.info({ route: routeId, method: request.method, path: LogFields.path(route, path), status, durationMs: Math.round(durationMs * 10) / 10, upstreamMs: extra.upstreamMs !== undefined ? Math.round(extra.upstreamMs * 10) / 10 : undefined, ip: request.ip, upstream: extra.upstream, aborted: extra.aborted, retries: extra.retries || undefined, ua: request.headers['user-agent'], reqId: request.id, traceId: request.trace.traceId }, 'access');
    };

    if (problem) {
      finish('-', 400);
      return reply.code(400).send({ error: { code: 'INVALID_PATH', message: problem } });
    }
    if (!route) {
      this.metrics.gateway.noRoute += 1;
      finish('-', 404);
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'no route' } });
    }

    // CORS preflight is answered here; other requests get the headers on the way out.
    const origin = request.headers.origin;
    const corsOk = GatewayApi.#corsAllows(route, origin);
    // Also without an Origin or with a refused one: a cache must not reuse that answer for an allowed origin.
    if (Proxy.variesByOrigin(route)) reply.header('vary', 'Origin');
    if (corsOk) {
      reply.header('access-control-allow-origin', route.cors?.includes('*') ? '*' : /** @type {string} */ (origin));
      reply.header('access-control-expose-headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, Location, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After');
    }
    if (request.method === 'OPTIONS' && route.cors !== null && request.headers['access-control-request-method']) {
      if (corsOk) {
        reply.header('access-control-allow-methods', (route.methods ?? ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).join(', '));
        reply.header('access-control-allow-headers', request.headers['access-control-request-headers'] ?? 'Authorization, Content-Type');
        reply.header('access-control-max-age', '600');
      }
      finish(route.id, 204);
      return reply.code(204).send();
    }

    if (route.methods && !route.methods.includes(request.method)) {
      reply.header('allow', route.methods.join(', '));
      finish(route.id, 405);
      return reply.code(405).send({ error: { code: 'METHOD_NOT_ALLOWED', message: `${request.method} is not allowed on this route` } });
    }

    const admitted = await this.#admit(request, route, log);
    reply.headers(admitted.headers);
    if (!admitted.ok) {
      finish(route.id, admitted.status);
      return reply.code(admitted.status).send({ error: { code: admitted.code, message: admitted.message } });
    }
    const extra = admitted.extra;

    if (!this.#enter(route)) {
      this.metrics.gateway.routeBusy += 1;
      reply.header('retry-after', '1');
      finish(route.id, 503);
      return reply.code(503).send({ error: { code: 'ROUTE_BUSY', message: 'this route is at its concurrency limit, retry shortly' } });
    }
    const pool = /** @type {UpstreamPool} */ (this.pools.get(route.id));
    reply.header('x-request-id', request.id);
    reply.header('traceparent', request.trace.toString());
    try {
      const r = await this.proxy.forward(request, reply, route, pool, extra, {
        onUpstreamError: (u, err) => {
          this.metrics.upstreamError(route.id);
          log.warn({ route: route.id, upstream: u.origin, err: err.message, reqId: request.id }, 'upstream attempt failed');
        },
        onBreakerTransition: (u, from, to) => this.#breakerTransition(route.id, u.origin, from, to, log),
        onRetry: (reason) => this.metrics.retry(route.id, reason),
        onRetryBudgetExhausted: () => this.metrics.retryBudgetExhausted(route.id),
      });
      // A client that went away mid-body is logged as 499 (the status the upstream sent never reached it whole).
      finish(route.id, r.aborted === 'client' ? 499 : r.status, { upstream: r.upstream.origin, bytesIn: r.bytesIn, bytesOut: r.bytesOut, upstreamMs: r.upstreamMs, aborted: r.aborted, retries: r.retries });
      return reply;
    } catch (err) {
      const status = err instanceof ProxyError ? err.statusCode : 502;
      if (status === 413) this.denials?.denied('too_large', request, route, 413);
      finish(route.id, status);
      throw err;
    } finally {
      this.#leave(route);
    }
  };

  /**
   * @param {Route} route
   * @param {string|string[]|undefined} origin
   */
  static #corsAllows(route, origin) {
    return route.cors !== null && typeof origin === 'string' && (route.cors.includes('*') || route.cors.includes(origin.toLowerCase()));
  }

  /**
   * Takes a concurrency slot on the route; false when `maxConcurrent` slots are already taken.
   * Counted per route id, so a reload that keeps the id keeps the count of exchanges in flight.
   * @param {Route} route
   */
  #enter(route) {
    const n = this.inflight.get(route.id) ?? 0;
    if (route.maxConcurrent !== null && n >= route.maxConcurrent) return false;
    this.inflight.set(route.id, n + 1);
    return true;
  }

  /** @param {Route} route */
  #leave(route) {
    this.inflight.set(route.id, Math.max(0, (this.inflight.get(route.id) ?? 1) - 1));
  }

  /**
   * @param {string} routeId
   * @param {string} origin
   * @param {string} from
   * @param {string} to
   * @param {import('../types.js').Logger} log
   * @param {string} [cause]
   */
  #breakerTransition(routeId, origin, from, to, log, cause) {
    this.metrics.breakerTransition(routeId, origin, from, to);
    this.breakerStore?.changed();
    log.warn({ route: routeId, upstream: origin, from, to, ...(cause ? { cause } : {}) }, 'breaker transition');
  }

  /**
   * The guards every forwarded exchange passes, plain HTTP and WebSocket handshakes alike: local
   * rate limit, end-user JWT, central policy, geo headers. Returns the gateway-asserted headers for
   * the upstream, or the refusal; `headers` go on the client response either way.
   * @param {import('../types.js').EdgeRequest} request
   * @param {Route} route
   * @param {import('../types.js').Logger} log
   * @returns {Promise<{ ok: true, extra: Record<string, string>, headers: Record<string, string> } | { ok: false, status: number, code: string, message: string, headers: Record<string, string> }>}
   */
  async #admit(request, route, log) {
    /** @type {Record<string, string>} */
    const headers = {};
    const deny = (/** @type {number} */ status, /** @type {string} */ code, /** @type {string} */ message) => /** @type {const} */ ({ ok: false, status, code, message, headers });
    const limit = this.limiter.hit(`${route.id}:${Address.limitKey(request.ip)}`, route.rateLimit ?? this.config.rateLimitMax);
    headers['x-ratelimit-limit'] = String(route.rateLimit ?? this.config.rateLimitMax);
    headers['x-ratelimit-remaining'] = String(limit.remaining);
    if (!limit.allowed) {
      this.metrics.gateway.rateLimited += 1;
      headers['retry-after'] = String(limit.retryAfterSec);
      this.denials?.denied('rate_limited', request, route, 429);
      return deny(429, 'RATE_LIMITED', 'too many requests');
    }

    /** @type {Record<string, string>} */
    const extra = {};
    if (route.auth === 'user') {
      const header = request.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      try {
        if (!token || !this.jwt) throw new JwtError('MISSING', 'access token required');
        const claims = await this.jwt.verify(token);
        extra['x-user-id'] = claims.sub;
        extra['x-user-session'] = claims.sid;
        extra['x-user-email'] = claims.email ?? '';
        extra['x-user-email-verified'] = claims.email_verified ? 'true' : 'false';
      } catch (err) {
        const e = err instanceof JwtError ? err : new JwtError('INVALID', 'token invalid');
        if (e.code === 'JWKS_UNAVAILABLE') {
          log.error({ err, reqId: request.id }, 'JWKS unavailable');
          return deny(503, 'AUTH_UNAVAILABLE', 'authentication temporarily unavailable');
        }
        this.metrics.gateway.unauthorized += 1;
        headers['www-authenticate'] = `Bearer error="${e.code === 'MISSING' ? 'invalid_request' : 'invalid_token'}"`;
        this.denials?.denied('unauthorized', request, route, 401);
        return deny(401, e.code === 'MISSING' ? 'UNAUTHORIZED' : e.code, e.message);
      }
    }

    if (route.policy && this.policies) {
      const subject = GatewayApi.#subject(route.policy.subject, request, extra);
      try {
        const d = await this.policies.check({ policy: route.policy.name, subject, cost: route.policy.cost }, { 'x-request-id': request.id, traceparent: request.trace.toString() });
        headers['ratelimit-limit'] = String(d.limit);
        headers['ratelimit-remaining'] = String(d.remaining);
        headers['ratelimit-reset'] = String(Math.max(0, Math.ceil((Date.parse(d.resetAt) - Date.now()) / 1000)));
        if (!d.allowed) {
          this.metrics.gateway.policyDenied += 1;
          if (d.retryAfter !== null) headers['retry-after'] = String(d.retryAfter);
          this.denials?.denied(d.blocked ? 'blocked' : 'policy_limited', request, route, 429);
          return deny(429, d.blocked ? 'BLOCKED' : 'RATE_LIMITED', d.blocked ? 'this client is blocked' : 'too many requests');
        }
      } catch (err) {
        this.metrics.dependencies.ratelimit += 1;
        const code = err instanceof RateLimitUnavailable ? err.code : 'UNKNOWN';
        log.warn({ route: route.id, policy: route.policy.name, code, err: err instanceof Error ? err.message : String(err), reqId: request.id }, route.policy.failOpen ? 'ratelimit unavailable, failing open' : 'ratelimit unavailable, failing closed');
        if (!route.policy.failOpen) {
          this.metrics.gateway.policyUnavailable += 1;
          headers['retry-after'] = '5';
          return deny(503, 'RATE_LIMIT_UNAVAILABLE', 'rate limiting temporarily unavailable');
        }
      }
    }
    if (route.geo && this.geo) {
      const g = await this.geo.lookup(request.ip);
      if (g === null && this.geo.stats.errors) this.metrics.dependencies.geo = this.geo.stats.errors;
      extra['x-geo-country'] = g?.country ?? '';
      extra['x-geo-timezone'] = g?.timezone ?? '';
      extra['x-geo-continent'] = g?.continent ?? '';
    }
    return { ok: true, extra, headers };
  }

  /**
   * WebSocket handshake (`Upgrade`) on the raw server: the same path check, route match, CORS origin
   * check, guards and concurrency cap as a plain request, then {@link WebSocketProxy} connects the
   * upstream. Refusals are written to the socket as plain HTTP responses.
   * @param {import('node:http').IncomingMessage} raw
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   */
  #upgrade = async (raw, socket, head) => {
    socket.on('error', () => socket.destroy());
    const started = process.hrtime.bigint();
    const request = this.#edgeRequest(raw, socket);
    const log = this.app?.log ?? this.logger;
    const path = request.url.split('?')[0];
    const problem = RouteTable.pathProblem(path);
    const route = problem ? undefined : this.routes.match(request.hostname, path);
    /** @param {string} routeId @param {number} status @param {{ upstream?: string, aborted?: string }} [extra] */
    const finish = (routeId, status, extra = {}) => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      this.metrics.observe(routeId, status, durationMs);
      log?.info({ route: routeId, method: request.method, path: LogFields.path(route, path), status, websocket: true, durationMs: Math.round(durationMs * 10) / 10, ip: request.ip, upstream: extra.upstream, aborted: extra.aborted, ua: request.headers['user-agent'], reqId: request.id, traceId: request.trace.traceId }, 'access');
    };
    /** @param {string} routeId @param {number} status @param {string} code @param {string} message @param {Record<string, string>} [headers] */
    const refuse = (routeId, status, code, message, headers = {}) => {
      finish(routeId, status);
      this.ws.refuse(socket, status, { code, message }, { ...headers, 'x-request-id': request.id, server: this.config.serverName, 'x-content-type-options': 'nosniff' });
    };
    if (this.closing) return refuse('-', 503, 'SHUTTING_DOWN', 'the gateway is shutting down');
    if (problem) return refuse('-', 400, 'INVALID_PATH', problem);
    if (!route) {
      this.metrics.gateway.noRoute += 1;
      return refuse('-', 404, 'NOT_FOUND', 'no route');
    }
    if (!route.websocket || request.method !== 'GET' || String(raw.headers.upgrade ?? '').toLowerCase() !== 'websocket') {
      return refuse(route.id, 400, 'WEBSOCKET_NOT_ENABLED', 'only WebSocket GET handshakes on routes with websocket: true are forwarded');
    }
    // A browser always sends Origin on a WebSocket handshake; on a route with a CORS list it must be on it.
    if (route.cors !== null && request.headers.origin !== undefined && !GatewayApi.#corsAllows(route, request.headers.origin)) {
      return refuse(route.id, 403, 'ORIGIN_NOT_ALLOWED', 'this origin may not open a WebSocket on this route');
    }
    const admitted = await this.#admit(request, route, /** @type {import('../types.js').Logger} */ (log));
    if (!admitted.ok) return refuse(route.id, admitted.status, admitted.code, admitted.message, admitted.headers);
    if (!this.#enter(route)) {
      this.metrics.gateway.routeBusy += 1;
      return refuse(route.id, 503, 'ROUTE_BUSY', 'this route is at its concurrency limit, retry shortly', { 'retry-after': '1' });
    }
    const pool = /** @type {UpstreamPool} */ (this.pools.get(route.id));
    const result = await this.ws.connect({ request, socket, head, route, pool, extra: admitted.extra, timeoutMs: route.timeoutMs ?? this.config.upstreamTimeoutMs }, {
      onBreakerTransition: (u, from, to) => this.#breakerTransition(route.id, u.origin, from, to, /** @type {import('../types.js').Logger} */ (log)),
      onUpstreamError: (u, err) => {
        this.metrics.upstreamError(route.id);
        log?.warn({ route: route.id, upstream: u.origin, err: err.message, reqId: request.id }, 'upstream attempt failed');
      },
      onClose: () => this.#leave(route),
    });
    finish(route.id, result.status, { upstream: result.upstream });
  };

  /**
   * The {@link import('../types.js').EdgeRequest} view of a raw handshake, under the same
   * TRUSTED_PROXIES rules Fastify applies to plain requests (client address, protocol, host, request id).
   * @param {import('node:http').IncomingMessage} raw
   * @param {import('node:stream').Duplex} socket
   * @returns {import('../types.js').EdgeRequest}
   */
  #edgeRequest(raw, socket) {
    const remote = /** @type {import('node:net').Socket} */ (socket).remoteAddress ?? '';
    const trusted = this.proxies.trusts(remote);
    this.proxies.normalize(raw.headers, remote);
    // The nearest proxy's value, as Fastify reads a list in these headers.
    const last = (/** @type {string|string[]|undefined} */ h) => String(h ?? '').split(',').at(-1)?.trim() ?? '';
    const encrypted = Boolean(/** @type {import('node:tls').TLSSocket} */ (socket).encrypted);
    const host = (trusted && last(raw.headers['x-forwarded-host'])) || String(raw.headers.host ?? '');
    return {
      headers: raw.headers,
      ip: this.proxies.clientAddress(raw.headers['x-forwarded-for'], remote),
      protocol: (trusted && last(raw.headers['x-forwarded-proto'])) || (encrypted ? 'https' : 'http'),
      hostname: RouteTable.hostOf(host),
      id: GatewayApi.#inboundRequestId(raw.headers['x-request-id'], trusted) ?? randomUUID(),
      method: raw.method ?? 'GET',
      url: raw.url ?? '/',
      trace: TraceContext.forRequest(/** @type {string|undefined} */ (raw.headers.traceparent), trusted),
    };
  }

  /**
   * Node hands every `Upgrade` request to an `upgrade` listener once one exists, and a refused one
   * cannot fall back to the plain handler. So the listener is attached only while some route has
   * `websocket: true`; a deployment without WebSocket routes treats Upgrade headers as before.
   */
  #syncUpgradeListener() {
    const server = this.app?.server;
    if (!server) return;
    const wanted = this.routes.routes.some((r) => r.websocket);
    const attached = server.listeners('upgrade').includes(this.#upgrade);
    if (wanted && !attached) server.on('upgrade', this.#upgrade);
    if (!wanted && attached) server.off('upgrade', this.#upgrade);
  }

  /**
   * The string the policy counts: the client address ({@link Address.limitKey}: an IPv6 client is its /64), the authenticated user id, or the session of the
   * verified token (stable across refreshes, so a new token is not a new budget). Never anything the
   * client chose: `user` and `key` exist only on routes that verify the token (RouteTable).
   * @param {'ip'|'user'|'key'} kind
   * @param {import('../types.js').EdgeRequest} request
   * @param {Record<string, string>} identity  The verified token's headers, see `#admit`.
   */
  static #subject(kind, request, identity) {
    if (kind === 'user') return `user:${identity['x-user-id']}`;
    if (kind === 'key') return `key:${identity['x-user-session']}`;
    return `ip:${Address.limitKey(request.ip)}`;
  }

  /** Every route needs at least one upstream answering its health path. */
  async #readiness() {
    const now = Date.now();
    if (now - this.readyCache.at < GatewayApi.READY_CACHE_MS) return this.readyCache;
    /** @type {Record<string, string>} */
    const detail = {};
    let ok = true;
    await Promise.all(this.routes.routes.map(async (route) => {
      const pool = this.pools.get(route.id);
      // Probed through each upstream's own agent, so an upstream's TLS options (custom CA, client
      // certificate) apply to readiness exactly as to traffic.
      const results = await Promise.all((pool?.upstreams ?? []).map((u) => u.probe(route.healthPath, 2_000)));
      const healthy = results.filter(Boolean).length;
      detail[route.id] = `${healthy}/${route.upstreams.length}`;
      if (healthy === 0) ok = false;
    }));
    this.readyCache = { at: now, ok, detail };
    return this.readyCache;
  }

  /**
   * Starts the active health checks (no-op when `UPSTREAM_HEALTH_INTERVAL_MS` is 0). Each pass polls
   * every upstream of every current route once; a pass never overlaps the previous one.
   * @param {import('../types.js').Logger} log
   */
  startHealthChecks(log) {
    if (!this.config.upstreamHealthIntervalMs || this.healthTimer) return;
    let running = false;
    this.healthTimer = setInterval(() => {
      if (running) return;
      running = true;
      this.checkUpstreams(log).finally(() => { running = false; });
    }, this.config.upstreamHealthIntervalMs);
    this.healthTimer.unref();
  }

  /**
   * One health pass over the current routes' pools; returns the number of upstreams found healthy.
   * @param {import('../types.js').Logger} log
   */
  async checkUpstreams(log) {
    let healthy = 0;
    const timeoutMs = Math.min(2_000, this.config.upstreamConnectTimeoutMs);
    await Promise.all(this.routes.routes.map(async (route) => {
      const pool = this.pools.get(route.id);
      if (!pool) return;
      await Promise.all(pool.upstreams.map(async (u) => {
        const ok = await u.probe(route.healthPath, timeoutMs);
        if (ok) healthy += 1;
        pool.observe(u, ok, { onTransition: (_u, t) => this.#breakerTransition(route.id, u.origin, t.from, t.to, log, 'health-check') });
      }));
    }));
    return healthy;
  }

  destroy() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.ws.closeAll();
    for (const p of this.pools.values()) p.destroy();
  }
}
