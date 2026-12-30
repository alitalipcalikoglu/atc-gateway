# gateway examples

Scenario-driven walkthroughs of every feature. The gateway itself has no API key; callers are browsers and public clients. Base URL below is `http://localhost:3000`; upstreams are the other services on a private network.

| Example | Shows |
|---|---|
| [Writing routes.json](routes-file.md) | Prefix, exact and host matching, prefix stripping, several upstreams, validation errors |
| [Public route with an injected service key](public-route-with-injected-key.md) | Login/registration through the gateway; the browser never sees the auth key |
| [User-authenticated route](user-authenticated-route.md) | JWT verified against auth's JWKS, `X-User-*` headers, media uploads by end users |
| [CORS](cors.md) | Preflights answered at the edge, per-route origins |
| [Rate limits, body limits, timeouts, methods](limits.md) | The four guard rails and their error responses |
| [Upstream failover](upstream-failover.md) | Round-robin, cooldown, retry rules, 502 vs 504 |
| [Central rate limit policies](policies.md) | Per-user, per-key and per-IP quotas checked in the ratelimit service, fail-open vs fail-closed, headers |
| [Geo headers](geo-headers.md) | Country and time zone of the client on every request, cache, spoofing protection |
| [Audit trail](audit-trail.md) | Refused requests and route reloads as audit events, sampling, what to look for |
| [Header rewrite rules](header-rewrite.md) | `headers.request` / `headers.response` set, remove, append with placeholders; what cannot be rewritten |
| [Retry policy and budget](retry-budget.md) | `retry` attempts and triggers, idempotent requests only, per-minute budget, metrics |
| [WebSockets](websockets.md) | `websocket: true`, guarded handshake, refusals, tunnel metrics |
| [Upstream TLS options](upstream-tls.md) | Private CA, client certificate, server name per upstream; rotation with SIGHUP |
| [Body idle timeout](body-idle-timeout.md) | `BODY_IDLE_TIMEOUT_MS` for stalled uploads (408) and stalled responses (UPSTREAM_IDLE) |
| [Per-route concurrency cap](route-concurrency.md) | `maxConcurrent`, `503 ROUTE_BUSY`, inflight gauge |
| [Breaker persistence](breaker-persistence.md) | `DATA_DIR/breakers.json`, restore after restart and reload |
| [Operations](operations.md) | Readiness by upstream health, metrics, access logs, TLS, PM2, Docker |

Set up once:

```bash
export GW=http://localhost:3000
```
