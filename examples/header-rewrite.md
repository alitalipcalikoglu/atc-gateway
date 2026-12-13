# Header rewrite rules

A route can add, replace, extend and drop headers on the way to the upstream and on the way back, without touching the upstream's code.

## Scenario

The orders API wants a fixed tenant header, the caller's address in its own format, and the end user's id; browsers must not see the internal `X-Backend` header, and responses must never be cached by the browser.

```json
{
  "id": "orders",
  "pathPrefix": "/api/orders/",
  "stripPrefix": "/api/orders",
  "upstreams": ["https://orders.internal:3010"],
  "auth": "user",
  "injectApiKey": "ORDERS_API_KEY",
  "headers": {
    "request": {
      "set": { "x-tenant": "shop", "x-caller": "${remoteAddr} req=${requestId}", "x-owner": "${jwt.sub}" },
      "remove": ["cookie"],
      "append": { "x-hops": "${host}" }
    },
    "response": {
      "set": { "cache-control": "no-store" },
      "remove": ["x-backend"]
    }
  }
}
```

## Request

```bash
curl -s $GW/api/orders/42 -H "Authorization: Bearer $TOKEN" -H 'Cookie: a=b' -H 'X-Hops: cdn' -i
```

## What the upstream receives

```
x-tenant: shop
x-caller: 203.0.113.7 req=6f1c…
x-owner: u_123            (the JWT subject; also in X-User-Id)
x-hops: cdn, api.example.com
(no cookie)
```

## What the client receives

`Cache-Control: no-store`, no `X-Backend`. Errors the gateway answers itself (401, 429, 502 …) are not rewritten.

## Pitfalls

- Order is fixed: `remove`, then `set`, then `append`.
- Placeholders: `${remoteAddr}`, `${requestId}`, `${host}` (no port), `${jwt.sub}` (only on `auth: "user"` routes). Anything else fails the load.
- Refused at load time: framing headers (`content-length`, `host`, hop-by-hop), and on the request side the headers the gateway asserts itself (`x-forwarded-*`, `x-real-ip`, `x-client-ip`, `x-request-id`, `traceparent`, `via`, `x-user-*`, `x-geo-*`, `authorization` on routes with `injectApiKey` or `auth: "user"`). A rule can never forge the identity an upstream trusts.
- Header names are case-insensitive and stored lower-case. Values are capped at 1000 characters; control characters in a placeholder value are dropped.
