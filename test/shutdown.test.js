import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { AuditClient } from '../src/audit-client.js';
import { Config } from '../src/config.js';
import { silentLog, testConfig } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the upstream timeout, the body idle timeout and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = testConfig();
  assert.equal(c.forceExitMs, c.upstreamTimeoutMs + c.bodyIdleTimeoutMs + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS);
  assert.equal(c.forceExitMs, 70_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(testConfig({ UPSTREAM_TIMEOUT_MS: '60000', BODY_IDLE_TIMEOUT_MS: '10000', AUDIT_DRAIN_MS: '20000' }).forceExitMs, 95_000, 'regression: a fixed 40 s budget broke as soon as UPSTREAM_TIMEOUT_MS exceeded 35 s');
  assert.ok(ecosystem.kill_timeout > c.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${c.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});

test('AuditClient: drain retries within its budget, close makes one request per batch without backoff, a 3xx is dropped', async () => {
  let calls = 0;
  /** @type {number[]} */ const slept = [];
  const mk = (/** @type {(n: number) => Response} */ answer) => new AuditClient({ target: { url: 'http://audit', apiKey: 'a'.repeat(40) }, batchSize: 2, logger: silentLog, sleep: async (ms) => { slept.push(ms); }, fetchImpl: /** @type {typeof fetch} */ (async () => answer(++calls)) });
  const flaky = mk((n) => new Response(n === 1 ? 'x' : '{}', { status: n === 1 ? 503 : 202 }));
  flaky.start();
  for (let i = 0; i < 3; i++) flaky.record({ action: `e${i}` });
  assert.equal(flaky.pendingCount(), 3);
  assert.deepEqual(await flaky.drain({ timeoutMs: 10_000 }), { pending: 0, timedOut: false });
  assert.deepEqual([calls, flaky.timer, flaky.stats.sent], [3, null, 3], 'one failed attempt, a retry, then the second batch');

  calls = 0; slept.length = 0;
  const down = mk(() => { throw new Error('down'); });
  for (let i = 0; i < 3; i++) down.record({ action: `e${i}` });
  await down.close();
  assert.deepEqual([calls, slept.length, down.pendingCount()], [1, 0, 3], 'close: one request for the first batch, no sleep, nothing lost yet');

  calls = 0;
  const moved = mk(() => new Response('', { status: 301 }));
  moved.record({ action: 'x' });
  await moved.flush();
  assert.deepEqual([calls, moved.stats.dropped, moved.pendingCount()], [1, 1, 0], 'a redirect is a misconfigured target, dropped like a 4xx');
});
