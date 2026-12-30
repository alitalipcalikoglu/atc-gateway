# gateway readiness contract

## Purpose

The public edge: matches incoming requests to routes, terminates (or forwards for) TLS, verifies
end-user JWTs against auth's JWKS, injects service credentials so browsers never see them, enforces
a local per-IP rate limit and an optional central one, adds geo headers, and streams the exchange
to an upstream. It is the only thing in this platform meant to be reachable from the open internet
besides the console.

## Dependencies

- Every upstream named in `routes.json` (required for that route to work; a route with no reachable
  upstream answers 502/504 for that request, `/ready` reports it unhealthy).
- auth's JWKS endpoint, when any route has `auth: "user"` (`jwt.jwksUrl` in `routes.json`; required
  at startup — `RouteTable.parse` throws if such a route exists with no `jwt` section). A JWKS
  fetch failure at request time answers `503 AUTH_UNAVAILABLE` for that request only.
- ratelimit (`RATELIMIT_URL`/`RATELIMIT_API_KEY`), optional: only used by routes that declare
  `policy`. Both env vars must be set together or neither (`Config.#service`).
- geo (`GEO_URL`/`GEO_API_KEY`), optional: only used by routes that declare `geo: true`. Same
  both-or-neither rule.
- audit (`AUDIT_URL`/`AUDIT_API_KEY`, a write-role key), optional, both-or-neither: refusals (401,
  413, rate-limit 429) and route reloads are forwarded in the background, sampled per route, reason
  and client IP every `AUDIT_SAMPLE_SEC` (0 = every refusal); never on the request path.
- Active upstream health checks (`UPSTREAM_HEALTH_INTERVAL_MS`, default 5000, 0 = off): every
  upstream's `healthPath` (default `/health`) is polled in the background; a failure opens that
  upstream's breaker before a client request reaches it, a pass closes it again (atc-stack README,
  "High availability").

## Persistence

One runtime file: `DATA_DIR/breakers.json` (default `./data`), the circuit breaker states, written
debounced (one write per second at most) and atomically (temp file + rename) on every transition and
flushed at shutdown; restored at startup (see "Circuit breaker and live reload"). A missing, corrupt
or foreign file means every breaker starts closed; a write failure is logged once and never stops
the process. Besides that, `routes.json` (path from `ROUTES_FILE`, default `./routes.json`) is read at
startup (`RouteTable.load`, `src/application.js`) and validated; a bad file stops the process with
the exact problem (`ConfigError`). No database. As of Stage 9 it is
also re-read on `SIGHUP` — see "Circuit breaker and live reload" below.

## Health endpoint

`GET /health`: always `{"status":"ok"}` if the process can answer HTTP at all. No dependency
checks (`src/http/gateway-api.js`).

## Readiness endpoint

`GET /ready`: for every route, probes one upstream's `healthPath` (default `/health`) with a 2 s
timeout; `200` only if every route has at least one healthy upstream, `503` with per-route detail
otherwise. The detail is `{ "<route id>": "<healthy>/<total>" }` counts only; no upstream address or
error text leaves the process, since the route needs no credentials. Cached 15 s
(`GatewayApi.READY_CACHE_MS`). Read-only: no side effects, no state mutated.

## Graceful shutdown

SIGTERM/SIGINT → `app.close()` (a `preClose` hook first refuses new WebSocket handshakes and closes
every open tunnel, half-closed ones included, and those still waiting for their upstream (`503
SHUTTING_DOWN`); a refused client that does not hang up is cut after 1 s. Then Fastify waits for in-flight proxied requests) → stop the health checks and
write pending breaker states (`BreakerStore.flush()`) → `auditClient.drain({
timeoutMs: AUDIT_DRAIN_MS })` (keeps delivering the buffered refusal events with backoff until the
buffer is empty, the budget is spent or the audit service refuses the key) → `auditClient.close()` (one last request per pending batch,
no backoff; what still fails is lost and logged once) → destroy the upstream connection-pool
keep-alive agents (`api.destroy()`) → exit 0. The force-exit timer is derived, not fixed:
`Config.forceExitMs` = `REQUEST_BUDGET_MS` (150 000) + `AUDIT_DRAIN_MS` (5 000) + 5 000 margin =
160 000 ms by default (`src/config.js`). `REQUEST_BUDGET_MS` is the longest one proxied exchange may
run, and every route is held to it on each load (startup and SIGHUP): a route's budget is attempts ×
(`timeoutMs` or `UPSTREAM_TIMEOUT_MS`, + retry backoff, which is 0) + `BODY_IDLE_TIMEOUT_MS`, with
attempts = `1 + retry.attempts` under a retry policy and one per upstream otherwise (the built-in
retry of safe methods). A route above the budget fails the load with its numbers in the message, so
a slow route or a retry policy can no longer outlast the force-exit timer. `unhandledRejection` runs
the same shutdown and exits 1; `uncaughtException` exits immediately (no drain). PM2 `kill_timeout`
is 165 000 ms (75 000 before 1.42) and must stay above the force-exit timer; the Dockerfile names the
same 165 s stop budget; `test/shutdown.test.js` checks the default and a route fixture
(`test/fixtures/routes-over-budget.json`). Raise `REQUEST_BUDGET_MS` and `kill_timeout` together.

## Resource limits

`BODY_LIMIT` per route (default from env, overridable per route in `routes.json`) — not actually
buffered: bodies are streamed through `Proxy` and only *counted* against the limit as bytes pass,
so a large upload does not sit in memory (`src/proxy.js`). `max_memory_restart` in
`ecosystem.config.cjs`: 300M.

## Timeouts

`UPSTREAM_TIMEOUT_MS` (default 30 000, per route overridable via `timeoutMs`): time to first byte
from the upstream, once connected. `BODY_IDLE_TIMEOUT_MS` (default 30 000): the longest pause allowed
inside a request body (`408 REQUEST_BODY_TIMEOUT`, the attempt settles) or a response body (the
stream is destroyed and the exchange recorded as `504` with `aborted: "idle"`, code `UPSTREAM_IDLE`).
A client that disconnects before or during the response settles the attempt at once (`499`). `UPSTREAM_CONNECT_TIMEOUT_MS` (default 5 000): until a new connection is
usable, TCP connect plus the TLS handshake of an `https` upstream; past it the attempt fails as
`502 UPSTREAM_UNREACHABLE` (retry trigger `connect`). It covers requests, WebSocket handshakes and health probes.
`RATELIMIT_TIMEOUT_MS` / `GEO_TIMEOUT_MS` (default 300 each): the two optional dependency calls.
JWKS fetch/cache timing is jose's own defaults (not configured here).

## Retry policy

One retry on the *next* upstream in the pool, only for `GET`/`HEAD`/`OPTIONS`, and only if no
response byte has been sent to the client yet (`Proxy.RETRY_METHODS`, `src/proxy.js`). No retry for
methods with a body, and no retry policy for the ratelimit/geo calls themselves (a single failed
call is treated as "unavailable" per the fail-open/closed rule below, not retried). Connection
failures, timeouts and upstream `5xx` responses all count as a breaker failure for that upstream
(Stage 9); a client `4xx` never does, and a client aborting the request is never held against the
upstream either (see "Circuit breaker and live reload" below).

A route `retry` policy (`routes.json`) replaces the rule above for idempotent requests (safe methods,
or any method carrying `Idempotency-Key`, whose body is then read up front within `bodyLimit` so it
can be replayed): up to `attempts` (≤ 3) retries on the listed upstream answers (`502`, `503`, `504`,
discarded before any byte reaches the client) or connect failures, while the route's retry budget
lasts (retries per minute ≤ ⌈requests × `budgetPercent` / 100⌉). With fewer upstreams than attempts
the same upstreams are tried again. Every retried failure still counts against that upstream's
breaker. Metrics: `gateway_retries_total{route,reason}`, `gateway_retry_budget_exhausted_total{route}`.

Audit forwarding (`src/audit-client.js`, off the request path) tries a batch up to 4 times with backoff
(1 s, 2 s, 4 s) on 408, 425, 429, 5xx, timeouts and connection errors, then keeps it for the next 2 s
tick. An event the audit service finds invalid (400, 413, 422) is isolated by halving the batch and
dropped alone. A 401, 403, 404 or redirect keeps every event and pauses the timer (5 s doubling to 5 min).

## Idempotency

The gateway itself performs no idempotent-vs-not distinction beyond the retry rule above; it has no
state of its own to be idempotent about. Idempotency of the underlying operation is the upstream
service's responsibility.

## Backup

Nothing to back up: no database; `routes.json` is operator-supplied (version control or deployment
config) and `DATA_DIR/breakers.json` is a cache of breaker states that may be lost at any time
(every breaker then starts closed).

## Restore

Redeploy `routes.json` and restart. No data recovery needed.

## Metrics

`GET /metrics` (bearer `METRICS_TOKEN`, disabled entirely — 404 — if that env var is empty):
`gateway_requests_total{route,status}`, `gateway_request_duration_ms` histogram,
`gateway_bytes_total{route,direction}`, `gateway_upstream_errors_total{route}`,
`gateway_rejected_total{reason}` (`rate_limited`, `unauthorized`, `no_route`, `policy`,
`policy_unavailable`, `route_busy`), `gateway_dependency_errors_total{dependency}` (`ratelimit`, `geo`), uptime.
1.39 adds `gateway_retries_total{route,reason}`, `gateway_retry_budget_exhausted_total{route}`,
`gateway_route_inflight{route}` (gauge, exchanges plus open WebSockets), `gateway_ws_connections{route}`
(gauge) and `gateway_ws_connections_total{route}`.
`audit_forward_enabled`, `audit_forward_events_total{result}`, `audit_forward_pending` and
`audit_forward_refused_status` (the status with which the audit service refuses the gateway, 0 = none)
cover audit forwarding.
Stage 9 adds `gateway_upstream_latency_ms` histogram (per route only — the time spent talking to
the upstream, never labeled by raw URL, IP, user or request id, so cardinality stays bounded by the
route count), and `gateway_upstream_breaker_state`/`gateway_upstream_breaker_failures` gauges plus
`gateway_breaker_transitions_total` counter, all labeled `route`+`upstream` — bounded because that
pair is the small, static set from `routes.json`, never per-request data. All process-local, reset
on restart — there is nowhere else for a stateless service to keep them.

## Logging

Custom access-log line (not Fastify's default; `disableRequestLogging: true`) with `route`,
`method`, `path`, `status`, `durationMs`, `upstreamMs` (Stage 9: time spent talking to the upstream,
connect through last response byte; omitted for a request that never reached a route/upstream —
404, rate-limited, unauthorized, etc.), `ip`, `upstream`, `ua`, `reqId`, and `traceId`. Stage 9 also
adds a one-off structured log line on every circuit breaker state transition (`route`, `upstream`,
`from`, `to`) — never per request. See [OBSERVABILITY.md](../../atc-stack/docs/OBSERVABILITY.md) for
the full target vocabulary and what is still missing (`service`, `version`, `spanId`).

`path` is the route's `pathPrefix` plus the platform's generated ids; every other segment is `…`, a
path without a route is `(no route)`, and the query string is never written (`LogFields.path`). Every
log call passes `LogFields.logMethod`: errors keep type, message, stack, cause and technical fields,
and their texts lose URLs beyond the host, addresses, bearer tokens and quoted parser input. The rules
allow what is known to be harmless, so a new route needs no entry.

## Tracing

The only service that implements the `X-Request-Id` trust boundary and `traceparent` propagation
described in [OBSERVABILITY.md](../../atc-stack/docs/OBSERVABILITY.md): both are honoured only when
the socket peer is one of the `TRUSTED_PROXIES`, generated fresh otherwise, and forwarded to whichever upstream handles the
request. Both are echoed back to the caller on the response.

## Security model

No inbound API key (public edge). `Authorization` from the client is dropped whenever a route
injects its own key or requires `auth: "user"`, so a service key or another user's token can never
leak through. `X-User-*`, `X-Client-IP`, `X-Forwarded-*`, `X-Real-IP` and `X-Geo-*` sent by a client
are always stripped and replaced with gateway-asserted values, regardless of `TRUSTED_PROXIES`. Forwarding
headers count only when the socket peer is on that list (addresses and CIDR ranges, never resolved names);
the client is the first address from the right that is not on it, and the only one forwarded. The list must
name proxies only: a listed address can name any client. `src/proxy-chain.js` is a copy of atc-service-core's
rules, held to them by one case table in both test suites, for HTTP and WebSocket handshakes alike. A request path is refused (`400 INVALID_PATH`) before matching when it could
be resolved as another path (dot or empty segments, backslash, `#`, `;`, encoded control characters, malformed encoding, encoded slashes or
unreserved characters), so the path matched is the path forwarded and a narrow route cannot be skipped by
spelling (`RouteTable.pathProblem`). A variant of a narrower route's path in letter case or by a trailing
slash answers `404` instead of reaching a broader route (`RouteTable.match`). `exact: true` opens one path without its children. A policy counts the address or the verified token (`user`, `key`), never a bearer
value nobody checked. `JWT`
verification is via JWKS (`kid`-based key selection); rotation is auth's responsibility (it can
serve a previous key alongside the current one). `METRICS_TOKEN` compared in constant time.
`injectApiKey` secrets and `METRICS_TOKEN` have no rotation mechanism of their own (change the env
var, restart). CORS is per-route allow-list, answered by the gateway itself for preflights. No
rotation for `RATELIMIT_API_KEY`/`GEO_API_KEY` beyond changing the env var and restarting.

## Scaling model

**A — stateless, horizontally scalable.** Any number of instances behind a load balancer works;
nothing here is written to disk. Per-instance state that does **not** need to be, and today is not,
shared across instances: the local per-IP rate limiter (`src/rate-limiter.js`, in-memory fixed
1-minute window — each instance enforces its own copy, so the *effective* limit across N instances
is up to N× the configured value), each instance's own circuit breaker state per upstream
(`UpstreamPool`/`Upstream`, Stage 9 — one instance's breaker opening for an upstream does not
inform the others; each independently discovers the same failure), and the geo lookup cache
(`GeoClient`, per instance, ≤20 000 entries). The optional central `policy` check (via ratelimit) is
shared correctly across instances by design — that is its purpose.

## Single-node / multi-node guarantees

Any number of gateway instances may run concurrently against the same `routes.json` and the same
upstreams safely; there is no shared state to corrupt. The three per-instance caches named above
mean each instance's *local* limits, upstream health, and geo cache diverge slightly from its
siblings — this is a known, accepted trade-off for a stateless edge, not a defect, but it means the
local `rateLimit` on a route is not a hard multi-instance ceiling.

## Known failure modes

- An upstream that is down: served 502/504 for that request; after `UPSTREAM_BREAKER_THRESHOLD`
  (default 1) consecutive failures its breaker opens for `UPSTREAM_COOLDOWN_MS` and it is skipped by
  that instance's pool (not other instances'). See "Circuit breaker and live reload" below.
- JWKS unreachable: every `auth: "user"` request gets `503 AUTH_UNAVAILABLE` until it recovers.
- ratelimit/geo unreachable: per-route `policy.failOpen` (Stage 9: **required, no default** —
  see below) decides — `true` lets the request through and increments
  `gateway_dependency_errors_total`; `false` answers `503 RATE_LIMIT_UNAVAILABLE`. `geo: true`
  routes always fail open (empty `X-Geo-*` headers), there is no fail-closed option for geo.
- audit unreachable or refusing the key: refusal events wait in memory (5 000 at most, then the oldest is
  dropped and counted); requests are unaffected.
- Process killed without SIGTERM (SIGKILL, OOM): in-flight requests are dropped mid-response;
  `breakers.json` is replaced atomically, so it holds either the previous or the latest states,
  never a torn file (at most the last second of transitions is lost).
- Misconfigured route referencing an `injectApiKey` env var that is unset, a `policy`/`geo` route
  with the corresponding service not configured, or (Stage 9) a `policy` block with no `failOpen`:
  caught at startup (`ConfigError`), the process refuses to start rather than serving broken routes.
  The same checks run again on every `SIGHUP` reload — a routes.json that newly fails any of them is
  refused (logged, previous configuration keeps serving), not a process restart.

## Circuit breaker and live reload (Stage 9)

**Circuit breaker** (`src/upstream-pool.js`): each `Upstream` (not each route) is `closed` (serving,
counting consecutive failures), `open` (skipped for `UPSTREAM_COOLDOWN_MS`) or `half-open` (cooldown
elapsed, exactly one probe request let through — every other concurrent selection keeps treating it
as unavailable, never as an ordinary healthy pick, until that probe settles). `now` is always
caller-supplied (never `Date.now()` read internally by the state machine itself), so the whole
transition table is exercised deterministically in tests without real timers. A probe success closes
the breaker and resets its failure count; a probe failure re-opens it and restarts the cooldown. Every
attempt ends in exactly one of `succeed`, `fail` and `release`: the last is for a client that left, stalled
or sent too much, which says nothing about the upstream, and puts a probe back to `open`, due at once. A
timeout that passed while the client was still uploading and the upstream read everything it was given is
released too, so slow uploads cannot open the breaker. If
every upstream on a route is `open`, the pool still returns one deterministically (round-robin
order) rather than manufacture a `503` — the pre-existing "no deadlock" guarantee — without that
ride-along attempt ever claiming a second concurrent probe on the same upstream. A route with
`failFast: true` opts out of the ride-along: it gets `503 NO_UPSTREAM` with `Retry-After` set to the
cooldown. Active health checks (`observe`) are ignored while an upstream is `half-open`: the probe in
flight is the single decider of that episode.

**Attempt ownership (Stage 9.1)**: `UpstreamPool#next()` returns not just an `Upstream` but an
`Attempt` descriptor — `{ kind: 'ordinary' }`, `{ kind: 'probe', generation }` or
`{ kind: 'ride-along' }` — and `fail()`/`succeed()` require it. This closes a real race the
original Stage 9 design missed: with only `Upstream` (no attempt kind) passed back to
`fail`/`succeed`, a Pass-3 "try anyway" ride-along sent alongside a pending half-open probe could
itself resolve that probe's episode — e.g. the ride-along succeeding first would close the breaker
out from under a probe that was still in flight and about to fail, corrupting the single-probe
contract. Only an `ordinary` attempt (always authoritative — the same simple counting as before
there was any breaker at all) or the `probe` attempt whose `generation` still matches the
upstream's *current* half-open episode may actually mutate `state`/`failures`/`downUntil`; a
`ride-along` is unconditionally a no-op for breaker purposes, and a `probe` whose generation has
since moved on (the episode it belonged to already resolved and a new one started) is fenced out
just as completely — both still run as real requests and still feed ordinary latency/error
telemetry, they just carry no authority over the breaker. See `test/breaker.test.js`'s "Stage 9.1"
tests for the deterministic reproduction (a ride-along resolving before its concurrent designated
probe, in both directions) and the fix's own tests (multiple ride-alongs, a stale probe generation).
One accepted, narrow residual: an `ordinary` attempt is unconditionally authoritative even if, by
the time it resolves, concurrent activity has since pushed that same upstream into a *later*
half-open episode — an extremely rare interleaving (it requires the ordinary attempt's own request
to still be in flight after enough sibling failures reached the threshold, the full cooldown
elapsed, and a fresh probe was already dispatched), and even then the worst case is one extra,
harmless open+cooldown cycle — never a corrupted or stuck state.

**Live reload** (`Application#reload`, wired to `SIGHUP`): re-reads and validates `routes.json`
(the exact same checks as startup, including the new `failOpen`-required rule and the
policy/geo-integration cross-check) and builds an entirely new `RouteTable` + set of `UpstreamPool`s
before ever touching live state; only on full success does it atomically swap `GatewayApi`'s
`routes`/`pools`/`jwt`/`routesRevision` fields in one synchronous assignment. A request already being
served captured its own `route`/`pool` reference before the swap and is completely unaffected —
it finishes against the exact upstream it started with, socket never dropped. The outgoing pools'
keep-alive agents are deliberately not force-destroyed on reload (that would kill in-flight sockets)
— their own idle-socket timeout (`UPSTREAM_CONNECT_TIMEOUT_MS`) reclaims them shortly after they go
idle; only final process shutdown forcibly destroys whichever pools are current at that moment.
Circuit breaker states carry over a reload (1.39) by route id and upstream origin, the same keys
`breakers.json` uses at startup: an open breaker keeps its `openedAt` and the rest of its cooldown,
one whose cooldown ran out or that was half-open comes back due for a probe (the next request claims
it), a new route or upstream starts `closed`. PEM files of upstream `tls` blocks are read again, so a
rotated CA or client certificate takes effect with the reload. A changed `jwt` block gets a new verifier, an
unchanged one keeps its cached signing keys. The `/ready` cache is dropped. `SIGHUP` requires OS-level signal
privilege on the gateway process itself, never reachable from an HTTP client. A reload that fails validation changes nothing (old config keeps serving,
`routesRevision` unchanged) and is logged as a structured error, never a crash. Overlapping `SIGHUP`s
are serialized: one in flight coalesces a second into exactly one more pass, never two concurrent
reloads racing each other's file reads. `GET /v1/info`'s `routesRevision` (`<file mtime>-<16 hex
chars of a sha256 of the exact bytes parsed>`, never a secret — `injectApiKey` values live only in
`process.env`, never in the file) changes only on a successful swap.
