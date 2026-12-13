# Upstream TLS options

An https upstream can use its own CA bundle, a client certificate (mutual TLS) and an explicit server name.

## Scenario

The payments service sits on another host with a certificate from a private CA and requires a client certificate from the gateway.

```json
{
  "id": "payments",
  "pathPrefix": "/api/payments/",
  "upstreams": [
    {
      "url": "https://10.0.0.9:3040",
      "tls": {
        "ca": "/etc/atc/pki/internal-ca.pem",
        "cert": "/etc/atc/pki/gateway.crt",
        "key": "/etc/atc/pki/gateway.key",
        "servername": "payments.internal"
      }
    }
  ],
  "injectApiKey": "PAYMENTS_API_KEY"
}
```

## What to expect

- The PEM files are read when routes.json loads; a missing file stops startup with the exact path (or, on `SIGHUP`, the reload is refused and the old configuration keeps serving).
- Requests, `/ready` and the active health checks all use the upstream's own agent, so the same trust settings apply everywhere.
- Rotate a certificate: replace the files, then `kill -HUP <pid>`; new connections use the new files, open keep-alive sockets finish on the old ones.

## Pitfalls

- `cert` and `key` go together. `tls` on an `http://` upstream is refused.
- `rejectUnauthorized: false` is accepted only with `ALLOW_INSECURE_URLS=true` (a local install). Production uses `ca` instead.
- Without `tls`, the system trust store applies, as before.
