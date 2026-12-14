# Body idle timeout

`BODY_IDLE_TIMEOUT_MS` (default 30000) bounds the silence inside a body, in both directions.

## Scenario 1: a client that stops uploading

```bash
# Declares 100 bytes, sends 7, then nothing.
printf 'POST /api/media/upload HTTP/1.1\r\nHost: api.example.com\r\nContent-Length: 100\r\n\r\npartial' | nc api.example.com 80
```

After `BODY_IDLE_TIMEOUT_MS` without a byte:

```
HTTP/1.1 408 Request Timeout
{"error":{"code":"REQUEST_BODY_TIMEOUT","message":"request body sent no data for 30000ms"}}
```

The upstream request is aborted and the exchange is logged and counted once.

## Scenario 2: an upstream that stops sending

The upstream sent `200` and its headers, then stalls. After `BODY_IDLE_TIMEOUT_MS` the gateway cuts the stream: the client sees a truncated body (the status line was already sent), the access log records `status: 504`, `aborted: "idle"` (`UPSTREAM_IDLE`).

## What does not count

- Time to the first response byte: that is `UPSTREAM_TIMEOUT_MS` / route `timeoutMs` (`504 UPSTREAM_TIMEOUT`).
- A slow but steady stream: every chunk resets the timer.

## Pitfalls

- Long-polling or server-sent events that stay silent longer than the limit are cut; send a heartbeat more often than `BODY_IDLE_TIMEOUT_MS`.
- The value is part of every route's budget (attempts × (`timeoutMs` + backoff) + `BODY_IDLE_TIMEOUT_MS`), which must fit `REQUEST_BUDGET_MS`; raising it can make a routes file fail to load. `forceExitMs = REQUEST_BUDGET_MS + AUDIT_DRAIN_MS + 5000`; keep PM2 `kill_timeout` above it.
