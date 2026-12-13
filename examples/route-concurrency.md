# Per-route concurrency cap

`maxConcurrent` limits how many exchanges a route has in flight at once, so one slow upstream cannot hold every gateway socket.

## Scenario

Report exports are heavy; the export service handles 20 at a time.

```json
{ "id": "exports", "pathPrefix": "/api/exports/", "upstreams": ["https://export.internal:3050"], "maxConcurrent": 20, "timeoutMs": 120000 }
```

## What to expect

The 21st concurrent request:

```
HTTP/1.1 503 Service Unavailable
Retry-After: 1
{"error":{"code":"ROUTE_BUSY","message":"this route is at its concurrency limit, retry shortly"}}
```

A slot is given back when the exchange ends in any way (answer, error, timeout, client gone). Open WebSockets hold a slot for their whole lifetime.

## Metrics

```
gateway_route_inflight{route="exports"} 20
gateway_rejected_total{reason="route_busy"} 3
```

## Pitfalls

- The count is per gateway instance; with N instances the upstream can see up to N × `maxConcurrent`.
- The cap is checked after the rate limit, authentication and policy, so refused requests never take a slot.
