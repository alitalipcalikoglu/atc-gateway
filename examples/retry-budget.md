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
- Each attempt waits its own `timeoutMs`; three attempts can hold a request three or four times as long. Raise PM2 `kill_timeout` by hand for such routes.
- Every retried failure still counts against that upstream's circuit breaker.
