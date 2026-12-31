# Rate limits, body limits, timeouts, methods

Four guard rails, each with a service-wide default in `.env` and an optional per-route override in `routes.json`.

## Rate limit (per route, per client IP, per minute)

```
RATE_LIMIT_MAX=300           # default
"rateLimit": 60              # override on a login route
```

Every response carries `X-RateLimit-Limit` and `X-RateLimit-Remaining`. Over the limit:

```
HTTP/1.1 429 Too Many Requests
Retry-After: 37
{ "error": { "code": "RATE_LIMITED", "message": "too many requests" } }
```

An IPv6 client counts by its /64. Counters are per gateway process and reset on a fixed one-minute window. Behind a CDN or load balancer list its addresses in `TRUSTED_PROXIES` so the client IP is the first address in `X-Forwarded-For`, from the right, that is not a proxy; with an empty list every user shares the balancer's address and one limit. Entries a client writes in front of the chain are ignored, so they do not open a new limit.

## Body limit

```
BODY_LIMIT=1048576           # 1 MB default
"bodyLimit": 26214400        # 25 MB for the media upload route
```

Checked twice: `Content-Length` up front, then the actual bytes while streaming (chunked uploads cannot cheat). Result is `413 TOO_LARGE`; nothing is buffered or forwarded beyond the limit.

## Timeout

```
UPSTREAM_TIMEOUT_MS=30000
"timeoutMs": 120000          # long uploads/downloads
```

Measured until the upstream sends response headers. On expiry: `504 UPSTREAM_TIMEOUT`, the upstream is marked down for `UPSTREAM_COOLDOWN_MS`, and safe methods are retried once elsewhere (see [failover](upstream-failover.md)). After the headers `BODY_IDLE_TIMEOUT_MS` (default 30 s) bounds every pause inside the body: a stream that sends nothing for that long is cut (the client sees a truncated response; the access log carries `status: 504`, `aborted: "idle"`), see [body idle timeout](body-idle-timeout.md). A steadily flowing download of any length is never interrupted.

## Methods

```json
"methods": ["GET", "HEAD"]
```

Anything else: `405 METHOD_NOT_ALLOWED` with an `Allow` header. Without `methods` every method is forwarded. `OPTIONS` must be listed when the route also declares `cors` and you want non-preflight `OPTIONS` forwarded; preflights are handled regardless.

## Trying it

```bash
for i in $(seq 1 5); do curl -s -o /dev/null -w '%{http_code} ' $GW/files/x; done   # with "rateLimit": 3 → 200 200 200 429 429
head -c 2000000 /dev/zero | curl -s -o /dev/null -w '%{http_code}\n' -X POST $GW/api/auth/v1/users --data-binary @-   # 413
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE $GW/files/x                        # 405
```
