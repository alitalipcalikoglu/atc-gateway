# Writing routes.json

The file is read once at start and validated strictly. Secrets are referenced by environment variable name, so the file can be committed.

## A minimal file

```json
{
  "routes": [
    { "id": "files", "pathPrefix": "/files/", "upstreams": ["http://10.0.0.3:3003"], "methods": ["GET", "HEAD"] }
  ]
}
```

`GET /files/abc/original` → `GET http://10.0.0.3:3003/files/abc/original`.

## Stripping a prefix

```json
{ "id": "auth", "pathPrefix": "/api/auth/", "stripPrefix": "/api/auth", "upstreams": ["http://10.0.0.2:3002"] }
```

`POST /api/auth/v1/auth/login?x=1` → `POST http://10.0.0.2:3002/v1/auth/login?x=1`. The query string is kept. `stripPrefix` must be a prefix of `pathPrefix`.

## Matching rules

- `pathPrefix: "/api/media/"` matches `/api/media` and `/api/media/…`, not `/api/mediax`.
- Longest prefix wins: `/api/media/` beats `/api/`. A trailing slash does not count as length.
- `exact: true` matches `pathPrefix` itself and nothing else, and goes before every prefix route (next section).
- `host` restricts a route to one domain (compared without port, case-insensitive). With equal prefixes a host-bound route beats a host-agnostic one.
- `pathPrefix: "/"` is the catch-all; bind it to a `host` when the gateway fronts several domains.
- `/health`, `/ready` and `/metrics` are the gateway's own and are never forwarded.

## One endpoint, not a tree

A public route with an injected key must reach only what it was made for. `exact: true` opens one path and none of its children:

```json
{ "id": "auth-register", "pathPrefix": "/api/auth/v1/users", "exact": true, "stripPrefix": "/api/auth",
  "upstreams": ["http://10.0.0.2:3002"], "methods": ["POST", "OPTIONS"], "injectApiKey": "AUTH_API_KEY" },
{ "id": "auth-public", "pathPrefix": "/api/auth/v1/auth/", "stripPrefix": "/api/auth",
  "upstreams": ["http://10.0.0.2:3002"], "methods": ["POST", "OPTIONS"], "injectApiKey": "AUTH_API_KEY" }
```

| Request | Answer |
|---|---|
| `POST /api/auth/v1/users?x=1` | forwarded as `POST /v1/users?x=1` |
| `POST /api/auth/v1/auth/login` | forwarded as `POST /v1/auth/login` |
| `GET /api/auth/v1/users` | `405`: the path picked the exact route, no other route is tried |
| `POST /api/auth/v1/users/` , `/api/auth/v1/users/u1`, `/api/auth/v1/Users` | `404`: no route, also when a broader route such as `/api/` exists for the first and the last (a trailing slash or other letter case never falls through) |
| `POST /api/auth/v1//users`, `/api/auth/v1/%75sers`, `/api/auth/v1/auth/..%2fusers`, `/api/auth/v1/users;x` | `400 INVALID_PATH`, whatever the routes are |

An exact route and a prefix route may name the same path: `/shop` exact plus `/shop/` prefix sends the page itself to one upstream and everything below it to another.

## Several domains, one gateway

```json
{
  "routes": [
    { "id": "shop-web", "host": "shop.example.com", "pathPrefix": "/", "upstreams": ["http://10.0.0.10:8080", "http://10.0.0.11:8080"], "healthPath": "/healthz" },
    { "id": "blog-web", "host": "blog.example.com", "pathPrefix": "/", "upstreams": ["http://10.0.0.20:8080"] },
    { "id": "files",    "pathPrefix": "/files/", "upstreams": ["http://10.0.0.3:3003"], "methods": ["GET", "HEAD"] }
  ]
}
```

`/files/…` on either domain goes to media; everything else goes to the domain's web app.

## Validation

Start with a broken file and the process exits with the exact problem:

```
configuration error: routes[1].stripPrefix must be a prefix of pathPrefix ending at a / boundary
configuration error: routes[2].exact on /metrics can never match: the gateway answers that path itself
configuration error: routes[0].injectApiKey refers to MEDIA_API_KEY, which is not set
configuration error: two routes share the same host and pathPrefix
configuration error: routes with auth "user" need a top-level "jwt" section
```

Check a file without starting the server:

```bash
node --input-type=module -e "import { RouteTable } from './src/route-table.js'; RouteTable.load('./routes.json'); console.log('ok')"
```

## All fields

| Field | Type | Notes |
|---|---|---|
| `id` | string | `[a-z0-9-]`, unique; appears in logs and metrics |
| `host` | string | optional exact host |
| `pathPrefix` | string | absolute path of letters, digits, `-._~` and single slashes |
| `exact` | bool | default `false`; `true` = only `pathPrefix` itself, no children, no trailing slash |
| `stripPrefix` | string | optional |
| `upstreams` | string[] | origins only, no path |
| `methods` | string[] | optional allow-list |
| `auth` | `"none"` \| `"user"` | default `none` |
| `injectApiKey` | string | env var name, UPPER_SNAKE_CASE, value ≥ 32 chars |
| `cors` | string[] | origins or `"*"` |
| `rateLimit` | int | per IP per minute |
| `bodyLimit` | int | bytes |
| `timeoutMs` | int | to first response byte, and longest pause inside the body |
| `healthPath` | string | default `/health` |
| `failFast` | bool | default `false`; `true` = `503 NO_UPSTREAM` + `Retry-After` when every upstream is cooling down |
