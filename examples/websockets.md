# WebSockets

Routes with `"websocket": true` forward WebSocket handshakes and then tunnel the bytes in both directions.

## Scenario

A chat service behind the gateway, for signed-in users of the shop.

```json
{
  "id": "chat",
  "pathPrefix": "/ws/chat",
  "upstreams": ["https://chat.internal:3030"],
  "websocket": true,
  "auth": "user",
  "cors": ["https://shop.example.com"],
  "maxConcurrent": 5000,
  "policy": { "name": "chat-connect", "subject": "user", "failOpen": true }
}
```

## Handshake

```
GET /ws/chat?room=7 HTTP/1.1
Host: api.example.com
Upgrade: websocket
Connection: Upgrade
Origin: https://shop.example.com
Authorization: Bearer eyJ…
Sec-WebSocket-Key: …
Sec-WebSocket-Version: 13
```

Answer: the upstream's `101 Switching Protocols` (its `Server` header removed, `Via` and `X-Request-Id` added). From then on frames flow untouched until either side closes; closing one side closes the other.

## Refusals (plain HTTP, JSON body, connection closed)

| Status | Code | When |
|---|---|---|
| 400 | `WEBSOCKET_NOT_ENABLED` | Route without `websocket: true`, or not a `GET` `Upgrade: websocket` |
| 401 | `UNAUTHORIZED` / `EXPIRED` / `INVALID` | `auth: "user"` and no valid bearer token |
| 403 | `ORIGIN_NOT_ALLOWED` | Route has `cors` and the handshake's `Origin` is not on it |
| 429 | `RATE_LIMITED` / `BLOCKED` | Local limit or `policy` |
| 503 | `ROUTE_BUSY`, `NO_UPSTREAM`, `SHUTTING_DOWN` | `maxConcurrent` reached, every upstream open with `failFast`, gateway stopping |
| 502 / 504 | `UPSTREAM_UNREACHABLE` / `UPSTREAM_TIMEOUT` | Upstream down or silent past `timeoutMs` |

An upstream that declines the upgrade (for example `403`) is relayed as is.

## Metrics

`gateway_ws_connections{route="chat"}` (open now), `gateway_ws_connections_total{route="chat"}` (opened), and the open tunnels also count in `gateway_route_inflight`.

## Pitfalls

- Browsers cannot set `Authorization` on a WebSocket; such clients need a route without `auth: "user"` and their own token check in the upstream (for example a short-lived ticket in the query string).
- When one end finishes, what it already sent is still delivered to the other end, and the other end may finish its answer. From that moment the tunnel lives 30 s at most; an end that neither reads nor hangs up is then cut.
- Shutdown closes every tunnel at once, half-closed ones included, and answers a handshake still waiting for its upstream with `503 SHUTTING_DOWN`; clients must reconnect.
- Tunnels are not retried and do not fail over mid-connection.
- While any route has `websocket: true`, an `Upgrade: h2c` request to another route gets `400 WEBSOCKET_NOT_ENABLED`.
