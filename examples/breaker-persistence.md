# Circuit breaker persistence

Breaker states survive restarts and reloads, so a restarted gateway does not send traffic straight back to an upstream that was failing.

## Where

`DATA_DIR/breakers.json` (default `./data/breakers.json`; `/data` in Docker, mount it as a volume):

```json
{
  "version": 1,
  "savedAt": "2026-12-13T10:15:02.120Z",
  "breakers": {
    "media-api|https://10.0.0.3:3003": { "state": "open", "openedAt": 1765620900000, "failures": 3 },
    "media-api|https://10.0.0.4:3003": { "state": "closed", "openedAt": 0, "failures": 0 }
  }
}
```

## What to expect

1. `10.0.0.3` fails, its breaker opens; within a second the file is rewritten (temp file + rename).
2. The gateway restarts 4 s later with `UPSTREAM_COOLDOWN_MS=10000`: the breaker comes back open and stays skipped for the remaining 6 s, then the next request is its half-open probe.
3. Restarted after 30 s instead: the cooldown is over, so the first request to it is the probe at once.
4. `kill -HUP <pid>` keeps every state by route id and origin; a newly added upstream starts closed.

The startup log line carries `breakersRestored` (how many came back not closed).

## Pitfalls

- Deleting the file resets every breaker to closed; that is safe.
- A breaker saved as half-open (its probe died with the old process) comes back due for a new probe.
- An unwritable `DATA_DIR` is logged once (`cannot write breaker state file`) and the gateway keeps running without persistence.
