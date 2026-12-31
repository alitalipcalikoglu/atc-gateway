# atc-gateway

The single public entry point in front of the other services. It routes by host and path (prefix or exact), verifies end-user access tokens against the auth service's JWKS, injects per-service API keys, applies rate limits, CORS, method allow-lists, body limits and timeouts, and streams requests and responses without buffering.

Runtime dependencies: `fastify`, `jose`. No database; the only file written at runtime is `DATA_DIR/breakers.json` (circuit breaker states). The folder is self-contained: copy it to any host with Node 22 and run.

```
browser ──HTTPS──▶ gateway ──▶ auth   (POST /v1/auth/login …, service key injected)
                          ├──▶ media  (user JWT → X-User-*, service key injected)
                          ├──▶ media  (public /files/…, no auth)
                          └──▶ your web app / API
```

## Run

```bash
cp .env.example .env               # service keys, metrics token
cp routes.example.json routes.json # upstream addresses, prefixes, auth mode per route
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup
```

Production with Docker (routes mounted read-only):

```bash
docker build -t atc-gateway .
docker run -p 3000:3000 -v ./routes.json:/config/routes.json:ro --env-file .env atc-gateway
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Boundaries

**Purpose:** the single public entry point that routes, authenticates, rate-limits and observes traffic to every other service.

**Responsibilities:** route matching (`routes.json`); JWT verification; rate-limit policy enforcement (delegated to `atc-ratelimit`); geo header injection (delegated to `atc-geo`); CORS; trace propagation; per-upstream circuit breaker (closed/open/half-open); live `routes.json` reload via `SIGHUP`.

**Non-responsibilities:** gateway ≠ business logic — it forwards requests and headers, it does not implement or validate domain rules, and it owns no state of its own for rate limits or geolocation (both delegated to their owning service). One narrow exception worth naming: it does read the `email`/`email_verified` claims out of a verified JWT by name to set `x-user-email`/`x-user-email-verified` headers, a small, deliberate coupling to auth's token shape rather than a fully opaque claims pass-through. It does not queue failed requests; retries are limited to idempotent requests (the built-in single retry, or a route's `retry` policy with its budget).

## Routes

`routes.json` is validated at startup; a bad file stops the process with the exact problem. An `exact` route beats every prefix route, then the longest `pathPrefix` wins (`/a` and `/a/` count the same); a route with `host` beats one without for the same path. A path that differs from a narrower route only in letter case or by a trailing slash is not handed to a broader one: it answers `404`, unless a route at least as narrow is configured for that spelling. The path (and host) alone choose the route: a method the chosen route does not list answers `405`, a broader route is not tried.

| Field | Meaning |
|---|---|
| `id` | Lower-case identifier used in logs and metrics. |
| `host` | Optional exact host (no port; an IPv6 literal keeps its brackets, `[::1]`). Lets one gateway front several domains. |
| `pathPrefix` | `/api/media/` matches `/api/media` and `/api/media/...`; `/` matches everything. Letters, digits, `-`, `.`, `_`, `~` and single slashes only (these characters have one spelling in a request, see "Security notes"); letter case is significant, and `/API/media/x` answers `404` rather than reaching a broader route. `/a` and `/a/` are the same prefix and may not both be used. |
| `exact` | `true`: only the path `pathPrefix` itself matches, byte for byte. No children, and `/a` does not match `/a/` (nor the reverse): the other spelling answers `404` even when a broader route covers it, unless a route names it (`/shop` exact next to the prefix `/shop/`). The query does not take part. Everything else works as on a prefix route: `stripPrefix` (stripping the whole path forwards `/`), `methods`, `retry`, `websocket`, `host`. Refused at load on the gateway's own endpoints and when two exact routes share host and path. Default `false`. See [examples/routes-file.md](examples/routes-file.md). |
| `stripPrefix` | Removed from the path before forwarding. Must be `pathPrefix` itself or end at a `/` boundary inside it (`/api/med` is refused for `/api/media/`). |
| `upstreams` | One or more origins, `https://host:port` (`http://` only with `ALLOW_INSECURE_URLS=true`, the local-install exception). Round-robin; an origin that refuses connections is skipped for `UPSTREAM_COOLDOWN_MS`. An entry may also be `{ "url": "https://…", "tls": { "ca", "cert", "key", "servername", "rejectUnauthorized" } }` for an upstream with its own CA or a client certificate (mutual TLS): `ca`/`cert`/`key` are PEM file paths read at startup and again on every `SIGHUP`; `cert` and `key` go together; `rejectUnauthorized: false` is refused unless `ALLOW_INSECURE_URLS=true`. See [examples/upstream-tls.md](examples/upstream-tls.md). |
| `methods` | Allow-list; anything else gets `405`. |
| `auth` | `none` (default) or `user`: a valid access token from the auth service is required. |
| `injectApiKey` | Name of an environment variable whose value is sent upstream as `Authorization: Bearer …`. The client's `Authorization` header is dropped. |
| `cors` | Allowed browser origins (or `*`). Preflights are answered by the gateway. Omit for non-browser routes. |
| `rateLimit`, `bodyLimit`, `timeoutMs` | Per-route overrides of the defaults in `.env`. `timeoutMs` bounds the wait for response headers; pauses inside a body are bounded by `BODY_IDLE_TIMEOUT_MS`. |
| `failFast` | `true`: when every upstream of the route is open (cooling down) and no probe is due, answer `503 NO_UPSTREAM` with `Retry-After` at once instead of trying a known-dead host and waiting out its timeout. Default `false` (one request always rides along, so a route with one upstream recovers without waiting for the cooldown). |
| `healthPath` | Polled by `/ready` and the active health checks; default `/health`. |
| `policy` | `{ "name", "subject": "ip" \| "user" \| "key", "cost", "failOpen" }`: check the ratelimit service's policy per client IP, authenticated user or session (`user` and `key` need `auth: "user"`) before forwarding (`RATELIMIT_URL` / `RATELIMIT_API_KEY`). `failOpen` is **required** whenever `policy` is set — no default; decide explicitly per route whether traffic goes through (`true`) or gets `503` (`false`) when the ratelimit service is unavailable. A public route with `subject: "ip"` and `failOpen: true` logs a startup warning (not a startup failure) — it means abuse protection disappears while ratelimit is down. |
| `geo` | `true` adds `X-Geo-Country`, `X-Geo-Timezone`, `X-Geo-Continent` from the geo service (`GEO_URL` / `GEO_API_KEY`), cached per address; client-sent `X-Geo-*` headers are always dropped. |
| `headers` | Rewrite rules: `{ "request": { "set": {…}, "remove": […], "append": {…} }, "response": { "set": {…}, "remove": […] } }`. Values may use `${remoteAddr}`, `${requestId}`, `${host}` and `${jwt.sub}` (the last only on `auth: "user"` routes). Applied after the gateway's own header hygiene: remove, then set, then append. Framing headers (`content-length`, `host`, hop-by-hop) and, on the request side, gateway-owned ones (`x-forwarded-*`, `x-real-ip`, `x-client-ip`, `x-request-id`, `traceparent`, `via`, `x-user-*`, `x-geo-*`, and `authorization` on routes with `injectApiKey` or `auth: "user"`) are refused at load time. Response rules apply to upstream responses, not to the gateway's own error answers. See [examples/header-rewrite.md](examples/header-rewrite.md). |
| `retry` | `{ "attempts": 1..3, "on": [502, 503, 504, "connect"], "budgetPercent": 1..100 }` (defaults: all four triggers, 20 %). Replaces the built-in single retry for idempotent requests only: `GET`, `HEAD`, `OPTIONS`, or any method with an `Idempotency-Key` header (its body, within `bodyLimit`, is read before the first attempt so it can be replayed). `502`/`503`/`504` are upstream answers (discarded unseen when a retry follows), `504` also covers the gateway's own first-byte timeout, `connect` a refused or broken connection. Budget: per route and minute, retries ≤ ⌈requests × `budgetPercent` / 100⌉. Metrics `gateway_retries_total{route,reason}` and `gateway_retry_budget_exhausted_total{route}`. See [examples/retry-budget.md](examples/retry-budget.md). |
| `websocket` | `true` forwards WebSocket handshakes (`Upgrade: websocket`, `GET`) to the upstream and then pipes both sockets; when one end finishes, what it sent is still delivered and the tunnel closes within 30 s. The handshake passes the same checks as a request: path, method, rate limit, `auth: "user"` (bearer header), `policy`, `maxConcurrent`; on a route with `cors`, a handshake whose `Origin` is not listed gets `403 ORIGIN_NOT_ALLOWED`. Metric `gateway_ws_connections{route}` (open tunnels). See [examples/websockets.md](examples/websockets.md). |
| `maxConcurrent` | Most exchanges in flight on the route (open WebSockets included); above it `503 ROUTE_BUSY` with `Retry-After: 1`. Gauge `gateway_route_inflight{route}`. See [examples/route-concurrency.md](examples/route-concurrency.md). |

`jwt` (required when any route uses `auth: "user"`): `jwksUrl`, `issuer`, `audience` matching the auth service's configuration. Tokens are verified with 30 s of clock tolerance on `exp`/`nbf`. Unknown keys are refused at startup at every level of the file (root, `jwt`, routes, `policy`, `retry`, `headers`, upstream objects, `tls`): a typo never silently disables a limit.

### What happens to a request

1. Match a route, else `404`.
2. CORS: if the route has `cors` and the request is a preflight, answer `204` here. Otherwise remember to add `Access-Control-Allow-Origin` for allowed origins.
3. Method allow-list → `405`.
4. Rate limit per route and client IP (an IPv6 client counts by its /64) (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `Retry-After` on `429`).
5. `auth: "user"`: verify `Authorization: Bearer <jwt>` (ES256, issuer, audience, expiry) against the cached JWKS. On success the upstream receives `X-User-Id`, `X-User-Session`, `X-User-Email`, `X-User-Email-Verified`. Failure → `401` with `WWW-Authenticate`; JWKS unreachable → `503`.
6. `policy`: ask the ratelimit service (`RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`; `429 RATE_LIMITED` or `BLOCKED`; `503 RATE_LIMIT_UNAVAILABLE` when the service is down and `failOpen` is false). Runs strictly after `auth`, never before — a request that fails JWT verification never reaches the policy check.
7. `geo`: look up the client address in the geo service and set the `X-Geo-*` headers.
8. Concurrency cap (`maxConcurrent`) → `503 ROUTE_BUSY`.
9. Body limit: declared `Content-Length` checked up front, streamed bytes counted during upload → `413`. A request body that sends nothing for `BODY_IDLE_TIMEOUT_MS` → `408 REQUEST_BODY_TIMEOUT`.
10. Forward: hop-by-hop headers removed (including anything listed in `Connection`), client-supplied `X-Forwarded-*`, `Forwarded`, `X-Real-IP`, `X-Client-IP`, `X-User-*`, `X-Geo-*`, `Via` dropped and replaced with the gateway's own values, `Host` set to the upstream. `X-Request-Id` and `traceparent` are attached: a client-supplied value for either is honoured only from one of the `TRUSTED_PROXIES` (and, for `traceparent`, well-formed); otherwise a fresh one is generated. Both are echoed back on the response. Response is streamed back with `Server`/`X-Powered-By` removed and `Via` appended. Route `headers` rules are applied last on both sides. A response body that sends nothing for `BODY_IDLE_TIMEOUT_MS` is cut (`UPSTREAM_IDLE`, logged as `504` with `aborted: "idle"`; the client sees a truncated body because the status line was already sent).
11. Connection failures, timeouts and upstream `5xx` responses all count against that upstream's circuit breaker (a client `4xx` never does) and retry once on another upstream for `GET`, `HEAD` and `OPTIONS` (never after the request body started), unless the route has a `retry` policy, which then decides. Otherwise `502 UPSTREAM_UNREACHABLE`. No response headers within the timeout → `504 UPSTREAM_TIMEOUT`. See "Circuit breaker" below.

Errors the gateway answers itself are `{ "error": { "code", "message" } }`: `INVALID_PATH`, `BODY_ERROR`, `WEBSOCKET_NOT_ENABLED` (400); `UNAUTHORIZED` (no token or bad metrics token), `EXPIRED`, `INVALID` (401); `ORIGIN_NOT_ALLOWED` (403, WebSocket handshake); `NOT_FOUND` (404); `METHOD_NOT_ALLOWED` (405); `REQUEST_BODY_TIMEOUT` (408); `TOO_LARGE` (413); `RATE_LIMITED`, `BLOCKED` (429); `UPSTREAM_UNREACHABLE`, `UPSTREAM_ERROR` (502); `AUTH_UNAVAILABLE`, `RATE_LIMIT_UNAVAILABLE`, `NO_UPSTREAM`, `ROUTE_BUSY`, `SHUTTING_DOWN` (503, the last on WebSocket handshakes during shutdown); `UPSTREAM_TIMEOUT` (504). `UPSTREAM_IDLE` (504) and `CLIENT_ABORTED` (499) appear in the access log only: by then the client already has a status line, or is gone. Everything else comes from the upstream unchanged. Full contract of the gateway's own endpoints: [openapi.yaml](openapi.yaml).

Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Server: <SERVER_NAME>` and, with TLS, `Strict-Transport-Security`. Upstream-set values win.

### Circuit breaker

Each upstream (not each route) has its own breaker: **closed** (serving, counting consecutive failures), **open** (skipped for `UPSTREAM_COOLDOWN_MS`), **half-open** (cooldown elapsed, exactly one probe request let through — every other concurrent request keeps treating it as unavailable until that probe settles). `UPSTREAM_BREAKER_THRESHOLD` (default `1`) is how many consecutive failures open it; a probe success closes it and resets the count, a probe failure re-opens it and restarts the cooldown. A probe whose client leaves, stalls or sends too much proves nothing: the breaker is due again at once and the next request is the probe. A client that spends the route's timeout on a slow upload does not count against the upstream either. Active health checks (`UPSTREAM_HEALTH_INTERVAL_MS`, default 5 s, `0` off) poll every upstream's route `healthPath`: a failure opens its breaker before a client request reaches it, a pass closes it so a recovered upstream rejoins without waiting for traffic. If every upstream on a route is open, the gateway still sends the request somewhere deterministic rather than manufacture a `503` — never a deadlock — without ever sending a second concurrent probe to the same upstream. Structured log line (`route`, `upstream`, `from`, `to`) on every transition, never per request.

**Persistence:** every transition schedules a write of all breaker states to `DATA_DIR/breakers.json` (debounced to one write per second, temp file + rename, also flushed at shutdown). At startup the saved states are restored by route id and upstream origin with their `openedAt`: a breaker still inside its cooldown stays open for the rest of it, one whose cooldown ran out (or that was half-open, its probe lost with the old process) is due for a probe, so the next request is the half-open probe. A missing or unreadable file means every breaker starts closed; a write error is logged once and never stops the gateway. See [examples/breaker-persistence.md](examples/breaker-persistence.md).

**Attempt ownership (Stage 9.1):** only two kinds of attempt may ever decide the breaker's state — an ordinary closed-state request, or the one designated half-open probe (fenced by a per-episode generation, so even a very late/stale probe result can't resolve an episode the breaker has already moved past). Every "try anyway" fallback attempt (a ride-along sent alongside — or instead of — a pending probe, or a forced attempt on a still-cooling-down upstream) is deliberately non-authoritative: it still runs as a real request and shows up in ordinary latency/error telemetry, but its own success or failure can never flip the breaker or interfere with whichever attempt actually owns the decision.

### Live routes reload (`SIGHUP`)

`kill -HUP <pid>` (or `pm2 reload atc-gateway` style signal) re-reads, re-validates and atomically swaps in `routes.json` — a bad file (unreadable, invalid, or a route that newly needs an integration you haven't configured) is logged and changes nothing; the previous configuration keeps serving. A request already in flight always finishes against the route/pool it started with; only requests that arrive after a *successful* swap see the new configuration. Circuit breaker states carry over a reload by route id and upstream origin (the same rule as a restart); a new upstream or route starts `closed`. PEM files named in an upstream `tls` block are read again, so a rotated client certificate or CA takes effect with the reload. The `jwt` block is part of the document: changed settings verify the next request, unchanged ones keep the cached signing keys (see [docs/READINESS.md](docs/READINESS.md)). `GET /v1/info`'s `routesRevision` (file mtime + a content hash, never a secret) changes only on a successful reload — poll it to confirm a reload actually landed.

### Gateway's own endpoints

| Path | Purpose |
|---|---|
| `GET /health` | Process is up. |
| `GET /ready` | Every route has at least one upstream answering its `healthPath` (cached 15 s). Returns per-route `healthy/total`. |
| `GET /v1/info` | Identity, capabilities, `routesRevision`. |
| `GET /metrics` | Prometheus text: requests by route and status class, latency histogram, bytes, upstream errors, rejections, upstream latency histogram (per route), circuit breaker state/failures/transitions (per route+upstream), retries and retry-budget refusals, in-flight exchanges and open WebSockets per route. Needs `Authorization: Bearer $METRICS_TOKEN`; disabled when unset. |

These paths are reserved and never forwarded.

## Working with the other services

- Give the gateway its own key in each service (`AUTH_API_KEYS=gateway:…`, `MEDIA_API_KEYS=gateway:…:readwrite:enduser`) and reference them from `routes.json` via `injectApiKey`. Rotating a key is a `.env` change and a restart.
- Behind a route with `auth: "user"` every user shares the injected key, so the service must decide by `X-User-Id` whose data a request may touch. atc-media does for a key with the `enduser` flag. A service that only looks at the key would show every user everybody's data: do not put one behind such a route.
- The auth service reads the end user's address from `X-Client-IP`, which the gateway always sets from the real client (spoof-proof). `TRUSTED_PROXIES` (default empty) lists the proxies in front of the gateway: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. The forwarding headers of any other peer are ignored. From a listed peer `X-Forwarded-For` is read right to left over listed addresses, and the first one not listed is the client. Upstreams get that one address in `X-Forwarded-For`, never what the client wrote, so a service behind the gateway lists the gateway's address in its own `TRUSTED_PROXIES` and nothing in front of it. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start. A client that disconnects mid-response is logged with status `499` and `aborted: "client"`; a response body cut by the gateway carries `aborted: "idle"` (upstream stalled) or `"upstream"` (upstream closed early).
- Point the auth service's `JWT_ISSUER` at the gateway's public URL and expose `/.well-known/jwks.json` through a route (see the example), so any consumer can verify tokens.
- WebSockets are proxied on routes with `websocket: true`; HTTP/2 to upstreams is not. Upstream connections are HTTP/1.1 keep-alive (a WebSocket tunnel uses its own connection). While some route has `websocket: true`, every `Upgrade` request is handled by the WebSocket path, so an `Upgrade: h2c` request to another route gets `400 WEBSOCKET_NOT_ENABLED` instead of a plain answer; a deployment with no WebSocket route treats `Upgrade` headers as before.

## Audit trail

With `AUDIT_URL` and `AUDIT_API_KEY` set, the edge records what it refuses and what it reloads: `atc-gateway.request.denied` (outcome `denied`; meta `reason` = `unauthorized`, `rate_limited`, `policy_limited`, `blocked` or `too_large`, plus `status` and `suppressed`) and `atc-gateway.routes.reload` (`success` or `failure`). Refusals are sampled per route, reason and client IP (`AUDIT_SAMPLE_SEC`, default 10); the access log and `/metrics` still count every one. Events wait in memory (at most 5 000) while the audit service is down or refuses the key; only an event it finds invalid is dropped, alone. `/metrics` has `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses the gateway, for example 401 for a wrong key; 0 = none): alert on a rising `dropped`, a `pending` that does not drain or a non-zero `refused_status`. See [examples/audit-trail.md](examples/audit-trail.md).

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md).

## Configuration

See [.env.example](.env.example). Nothing is required except the environment variables named by `injectApiKey` entries in your routes. `METRICS_TOKEN` enables `/metrics`.

| Variable | Default | Meaning |
|---|---|---|
| `REQUEST_BUDGET_MS` | `150000` | Longest one proxied exchange may run, retries included. A route whose attempts × (`timeoutMs` + backoff) + `BODY_IDLE_TIMEOUT_MS` exceeds it is refused at startup and on reload (`route "…" may take … ms`). Attempts: `1 + retry.attempts` with a retry policy, otherwise one per upstream (the built-in retry of safe methods); backoff is 0, a retry goes out at once. 1000..900000. |
| `BODY_IDLE_TIMEOUT_MS` | `30000` | Longest silence inside a request body (then `408 REQUEST_BODY_TIMEOUT`) or a response body (then the body is cut, `UPSTREAM_IDLE`). 100..600000. See [examples/body-idle-timeout.md](examples/body-idle-timeout.md). |
| `CLIENT_IDLE_TIMEOUT_MS` | `120000` | Longest time a client may take nothing of a response that waits for it (a paused download). Then the exchange is cut and logged as `499`; the upstream's breaker is not touched. 100..3600000. |
| `DATA_DIR` | `./data` | Where `breakers.json` is kept; created when missing. In Docker `/data` (a volume). |

Shutdown budget: `AUDIT_DRAIN_MS` (default `5000`, milliseconds) is how long the refusal audit backlog may keep being delivered after SIGTERM. The force-exit budget is `REQUEST_BUDGET_MS` + `AUDIT_DRAIN_MS` + 5 000 = 160 000 ms by default; PM2's `kill_timeout` in `ecosystem.config.cjs` is 165 000 ms (Docker stop budget 165 s) and must stay above it when you raise either. Route `timeoutMs` and `retry` attempts cannot outgrow it: every route's budget is checked against `REQUEST_BUDGET_MS` on each load. See [docs/READINESS.md](docs/READINESS.md).

## Upgrading

For the general upgrade procedure (pull, `npm ci`, backup, restart, confirm readiness), see
`atc-stack/docs/UPGRADE.md`. This section covers gateway-specific concerns only.

**1.50**: per-client limits (the route `rateLimit` and policies with `subject: "ip"`) count an IPv6 client by its /64, so the subject sent to atc-ratelimit is now `ip:2001:db8:1:2::/64`; overrides of single IPv6 addresses must be set for that subject. An upstream that closes in the middle of a body counts as a breaker failure and is logged as `502`. New `CLIENT_IDLE_TIMEOUT_MS`: a client that pauses a download is no longer cut after `BODY_IDLE_TIMEOUT_MS`.

**1.42**: new `REQUEST_BUDGET_MS` (default 150 000). A `routes.json` with a route whose attempts × (`timeoutMs` + backoff) + `BODY_IDLE_TIMEOUT_MS` exceeds it now fails startup and reload; the force-exit timer is `REQUEST_BUDGET_MS` + `AUDIT_DRAIN_MS` + 5 000 (was `UPSTREAM_TIMEOUT_MS` + `BODY_IDLE_TIMEOUT_MS` + `AUDIT_DRAIN_MS` + 5 000). PM2 `kill_timeout` is 165 000 ms (was 75 000) and the Docker stop budget 165 s.

**1.39**: unknown keys anywhere in `routes.json` (not only in route objects) now fail startup, so check the file with a reload before upgrading. A response body's idle limit is now `BODY_IDLE_TIMEOUT_MS` (default 30 s) instead of the route `timeoutMs`. Breaker states persist in `DATA_DIR/breakers.json` and survive restarts and reloads. PM2 `kill_timeout` is 75 000 ms (was 45 000) and the Docker stop budget 75 s.

**1.34**: every outbound URL must be `https://`: the `upstreams` and `jwt.jwksUrl` of `routes.json` and the `RATELIMIT_URL`, `GEO_URL` and `AUDIT_URL` variables. An `http://` value fails startup validation unless `ALLOW_INSECURE_URLS=true` is set, which is what a local install (`atc-stack`) does; a production gateway in front of services on other hosts terminates TLS at those services or at a proxy in front of them.

**Stage 9**: any existing `routes.json` with a `policy` block that doesn't already set `failOpen`
now fails startup validation (`<route>.policy.failOpen is required when policy is set`) — there is
no default any more, on purpose (see "Routes" above). Before upgrading, add an explicit
`"failOpen": true` or `"failOpen": false` to every `policy` in your `routes.json`. Routes without a
`policy` are unaffected. `atc-stack`-generated `routes.json` files ship no `policy` block today and need
no change.

## Security notes

- Secrets never live in `routes.json`; it only names environment variables, so the file can be versioned.
- Paths are checked before route matching, on requests and WebSocket handshakes: a `.` or `..` segment, an empty segment (`//`), a literal backslash or `#`, a semicolon (`;` or `%3b`: servers with path parameters route `/users;x` as `/users`), an encoded control character, malformed percent-encoding, an encoded slash or backslash (`%2f`, `%5c`), or an encoded letter, digit, `-`, `.`, `_` or `~` (`%75sers` is `users` to the upstream; `%2e` is a dot), in either case of the hex digits, answers `400 INVALID_PATH` and is never forwarded; so does a request target that is not an absolute path. That leaves two spellings an upstream may treat as one path, letter case and a trailing slash: such a variant of a narrower route's path answers `404 NOT_FOUND` and never falls through to a broader route, unless a route at least as narrow is configured for exactly that spelling. A narrow route therefore cannot be skipped by writing its path differently. A semicolon in the query is not affected.
- Routes with `injectApiKey` and `auth: "none"` hand the service key to anonymous traffic. Use them only for endpoints designed for that (login, registration, public downloads), name single endpoints with `exact: true` and constrain `methods` and `rateLimit`.
- Request bodies are streamed, never buffered; limits are enforced while streaming so an oversized upload is cut, not stored.
- The local limiter's table is capped at 100,000 clients (expired entries first, then the oldest), so an address flood cannot exhaust memory. Rate limiting and cooldown state are per process. Behind a TCP balancer with several gateway instances, limits apply per instance.
- Metrics token compared in constant time. `Authorization` and `Cookie` are redacted from logs, the query string is never logged, and the access log shows a path as the route's `pathPrefix` plus generated ids only.
- Container runs as the unprivileged `node` user.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wiring, startup, graceful shutdown |
| `Config` | `src/config.js` | Validated environment |
| `RouteTable` | `src/route-table.js` | routes.json validation, secret resolution, matching, rewriting |
| `UpstreamPool`, `Upstream` | `src/upstream-pool.js` | Round-robin, keep-alive agents (with per-upstream TLS options), circuit breaker, health probe |
| `BreakerStore` | `src/breaker-store.js` | Debounced, atomic `breakers.json`; restore on start and reload |
| `Proxy` | `src/proxy.js` | Header hygiene, streaming, limits, first-byte and body idle timeouts, retries |
| `RetryBudget` | `src/retry-budget.js` | Per-route, per-minute share of requests that may be retries |
| `HeaderRewriter` | `src/header-rewriter.js` | `headers` rule validation and application, placeholders |
| `WebSocketProxy` | `src/websocket-proxy.js` | Upgrade forwarding, socket piping, tunnel tracking |
| `ProxyChain` | `src/proxy-chain.js` | `TRUSTED_PROXIES`: client address and the `X-Forwarded-For` entries that count |
| `JwtVerifier` | `src/jwt-verifier.js` | JWKS-backed access token verification |
| `RateLimiter` | `src/rate-limiter.js` | Fixed-window per-client counters |
| `AuditClient`, `DenialAudit` | `src/audit-client.js`, `src/denial-audit.js` | Buffered audit forwarding; sampled audit events for refusals and route reloads |
| `Metrics` | `src/metrics.js` | Counters, histograms, Prometheus rendering |
| `GatewayApi` | `src/http/gateway-api.js` | Request pipeline, CORS, probes, metrics endpoint |

## Out of scope by design

- gRPC proxying and WebSocket frame inspection (tunnels are byte pipes after the guarded handshake).
- Response caching and compression: keep them at the CDN or in the upstream.
- Shared (cross-instance) rate limiting: needs a shared store; add when running more than one gateway instance for the same clients.

## Scaling model

Stateless and horizontally scalable: any number of instances behind a load balancer works; the only
file written is each instance's own `DATA_DIR/breakers.json`. The local per-IP rate limiter, the passive upstream-cooldown state, the retry budget, the
`maxConcurrent` count and the geo lookup cache are per-instance, not shared — a route's local `rateLimit` is therefore not a hard
ceiling across instances. The central `policy` check (via ratelimit) is shared correctly by design.

## Observability

Accepts and generates `X-Request-Id` and `traceparent` under the same `TRUSTED_PROXIES` trust boundary
(honoured only above 0, generated fresh otherwise), forwards both to the matched upstream, and
echoes them on the response. Custom access-log line with `route`, `status`, `durationMs`,
`upstreamMs` (time spent talking to the upstream — connect through last response byte — omitted
when the request never reached a route/upstream), `reqId`, `traceId`. `/metrics` (bearer
`METRICS_TOKEN`) exposes per-route counters, a request duration histogram, an upstream latency
histogram (`gateway_upstream_latency_ms`, per route only — never per raw URL, user, IP or upstream
instance), circuit breaker state/failure-count/transition counters (per route+upstream — a small,
static, config-bounded set, not per-request data) and rejection/dependency-error counters — all
process-local, reset on restart. As of post-production Phase 5, the request's own `X-Request-Id`/
`traceparent` are also sent on gateway's internal call to `atc-ratelimit` for policy checks
(`src/rate-limit-client.js`), so an `atc-ratelimit` decision for this request is traceable back to it;
no public gateway behaviour changed — see [OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md).

## Backup / restore

No database. The only state to keep under version control is `routes.json` itself; restoring means
redeploying it and restarting. `stack backup`/`stack restore` from the workspace root (see
`atc-stack/docs/UPGRADE.md`) captures `routes.json` alongside the rest of the stack, for operators who
prefer that over version control alone.

See [docs/READINESS.md](docs/READINESS.md) for the full contract.

## License

MIT, see [LICENSE](LICENSE).
