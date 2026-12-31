/** Shared JSDoc typedefs for the gateway. No runtime exports. */

/**
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies       Reverse proxies in front of the gateway (`TRUSTED_PROXIES`), canonical; [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {string} routesFile
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} ratelimit   Ratelimit service for route policies; null = off.
 * @property {{ url: string, apiKey: string, timeoutMs: number, cacheSec: number }|null} geo   Geo service for X-Geo-* headers; null = off.
 * @property {{ url: string, apiKey: string, sampleSec: number }|null} audit   Audit service for refusals and route reloads; null = off.
 * @property {number} rateLimitMax          Default requests per minute per client IP.
 * @property {number} bodyLimit             Default request body limit in bytes.
 * @property {number} upstreamTimeoutMs     Time to first response byte.
 * @property {number} auditDrainMs          Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {number} bodyIdleTimeoutMs     Longest silence of the sender inside a request or response body (`BODY_IDLE_TIMEOUT_MS`).
 * @property {number} clientIdleTimeoutMs   Longest time a client may take nothing of a response that waits for it (`CLIENT_IDLE_TIMEOUT_MS`).
 * @property {number} requestBudgetMs       Longest one proxied exchange may run, retries included (`REQUEST_BUDGET_MS`).
 * @property {string} dataDir               Directory for runtime state such as breakers.json (`DATA_DIR`).
 * @property {number} upstreamConnectTimeoutMs
 * @property {number} upstreamCooldownMs    How long a failed upstream is skipped.
 * @property {number} upstreamBreakerThreshold  Consecutive failures before the breaker opens.
 * @property {number} upstreamHealthIntervalMs  Active health check period per upstream; 0 = off.
 * @property {string|null} metricsToken     Bearer token for /metrics; null disables the endpoint.
 * @property {number} hstsMaxAge            0 disables HSTS.
 * @property {string} serverName            Value of the Via / Server headers.
 */

/** @typedef {import('./config.js').Config} Config */

/**
 * One entry of routes.json after validation and secret resolution.
 * @typedef {object} Route
 * @property {string} id
 * @property {string|null} host            Exact host to match (lower-case, no port), null = any.
 * @property {string} pathPrefix           Must start with "/". "/" matches everything.
 * @property {boolean} exact               true = only `pathPrefix` itself matches, byte for byte; no children, no trailing slash.
 * @property {string|null} stripPrefix     Removed from the path before forwarding.
 * @property {string[]} upstreams          Origins like http://10.0.0.3:3003.
 * @property {Record<string, UpstreamTls>} tls  TLS options per https upstream origin (PEM contents already read).
 * @property {string[]|null} methods       Allowed methods, null = any.
 * @property {'none'|'user'} auth          "user" = a valid end-user JWT is required.
 * @property {string|null} injectApiKey    Secret forwarded as Authorization: Bearer to the upstream.
 * @property {string[]|null} cors          Allowed origins ("*" allowed), null = no CORS headers.
 * @property {number|null} rateLimit       Per-IP requests per minute override.
 * @property {number|null} bodyLimit       Bytes override.
 * @property {number|null} timeoutMs       Upstream timeout override.
 * @property {string} healthPath           Upstream path polled by /ready.
 * @property {boolean} failFast             With every upstream open and no probe due, answer 503 at once instead of riding along on a dead host.
 * @property {RoutePolicy|null} policy     Central rate limit policy checked through the ratelimit service.
 * @property {boolean} geo                 Add X-Geo-Country / X-Geo-Timezone / X-Geo-Continent from the geo service.
 * @property {HeaderRules|null} headers    Request/response header rewrite rules.
 * @property {RetryPolicy|null} retry      Retry rules for idempotent requests; null = the built-in single retry.
 * @property {boolean} websocket           Forward HTTP Upgrade (WebSocket) handshakes to the upstream.
 * @property {number|null} maxConcurrent   Most exchanges in flight on this route; above it 503 ROUTE_BUSY.
 */

/**
 * @typedef {object} UpstreamTls
 * @property {string|null} ca               PEM bundle trusted for this upstream (file contents).
 * @property {string|null} cert             Client certificate PEM (mutual TLS).
 * @property {string|null} key              Client key PEM (mutual TLS).
 * @property {string|null} servername       SNI / certificate name to expect.
 * @property {boolean} rejectUnauthorized   false only with ALLOW_INSECURE_URLS=true.
 */

/**
 * @typedef {object} HeaderRules
 * @property {{ set: [string, string][], remove: string[], append: [string, string][] }} request
 * @property {{ set: [string, string][], remove: string[] }} response
 */

/**
 * @typedef {object} RetryPolicy
 * @property {number} attempts             Retries after the first attempt, 1..3.
 * @property {Set<number|'connect'>} on    502/503/504 responses and connect failures that trigger one.
 * @property {number} budgetPercent        Share of the route's requests per minute that may be retries.
 */

/**
 * The parts of an inbound request the pipeline reads; a Fastify request satisfies it, and the
 * WebSocket upgrade path builds one from the raw handshake.
 * @typedef {object} EdgeRequest
 * @property {import('node:http').IncomingHttpHeaders} headers
 * @property {string} ip
 * @property {string} protocol
 * @property {string} hostname
 * @property {string} id
 * @property {string} method
 * @property {string} url
 * @property {import('./trace-context.js').TraceContext} trace
 */

/**
 * @typedef {object} RoutePolicy
 * @property {string} name                 Policy name in the ratelimit service.
 * @property {'ip'|'user'|'key'} subject   What is limited: client IP, authenticated user id, or the verified token's session; `user` and `key` need `auth: "user"`.
 * @property {number} cost
 * @property {boolean} failOpen            Let the request through when the ratelimit service is unavailable.
 */

/**
 * @typedef {object} JwtSettings
 * @property {string} jwksUrl
 * @property {string} issuer
 * @property {string} audience
 */

/**
 * @typedef {object} RoutesDocument
 * @property {Route[]} routes
 * @property {JwtSettings|null} jwt
 */

/** @typedef {import('fastify').FastifyBaseLogger} Logger */

export {};
