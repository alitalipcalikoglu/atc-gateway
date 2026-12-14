# Retry policy and retry budget

By default the gateway retries a failed `GET`/`HEAD`/`OPTIONS` once on another upstream. A `retry` block replaces that for a route.

## Scenario

The catalog service sometimes answers `503` during deploys. Retry up to twice, but never let retries add more than 10 % to its load.

```json
{
  "id": "catalog",
  "pathPrefix": "/api/catalog/",
  "upstreams": ["https://catalog-a.internal:3020", "https://catalog-b.internal:3020"],
  "retry": { "attempts": 2, "on": [502, 503, 504, "connect"], "budgetPercent": 10 }
}
```

## What to expect

- `GET /api/catalog/items`: catalog-a answers `503` → discarded unseen, catalog-b is tried; if that answers `503` too, catalog-a again (fewer upstreams than attempts) → the third answer goes to the client whatever it is.
- `POST /api/catalog/items` without `Idempotency-Key`: never retried.
- `POST` with `Idempotency-Key: 7d1…`: retried like a `GET`; the gateway reads the body first (within `bodyLimit`) and replays it on each attempt. Keep `bodyLimit` small on such routes.
- Budget: per route and minute, retries ≤ ⌈requests × 10 / 100⌉. With 50 requests that is 5 retries; the sixth failure passes through as is.

## Metrics

```
gateway_retries_total{route="catalog",reason="503"} 4
gateway_retry_budget_exhausted_total{route="catalog"} 1
```

## Pitfalls

- `504` covers both an upstream answering `504` and the gateway's own first-byte timeout; `connect` covers refused, reset or unreachable connections.
- Each attempt waits its own `timeoutMs`, so the route's budget is `(1 + attempts) × (timeoutMs + backoff) + BODY_IDLE_TIMEOUT_MS` (backoff is 0: a retry goes out at once). Above `REQUEST_BUDGET_MS` (default 150 000) the routes file is refused at startup and on reload, for example `route "orders" may take 190000 ms (4 attempt(s) × 40000 ms timeout + 30000 ms BODY_IDLE_TIMEOUT_MS), above REQUEST_BUDGET_MS 150000`. Lower `timeoutMs` or `attempts`, or raise `REQUEST_BUDGET_MS` together with PM2 `kill_timeout`.
- Every retried failure still counts against that upstream's circuit breaker.
