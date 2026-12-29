import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { AuditClient } from '../src/audit-client.js';
import { Application } from '../src/application.js';
import { Config, ConfigError } from '../src/config.js';
import { RouteTable } from '../src/route-table.js';
import { capturingLog, silentLog, testConfig } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: forceExitMs is derived from the request budget and the audit drain budget; PM2 and Docker budgets exceed it', () => {
  const c = testConfig();
  assert.equal(c.forceExitMs, c.requestBudgetMs + c.auditDrainMs + Config.SHUTDOWN_MARGIN_MS);
  assert.equal(c.forceExitMs, 160_000, 'the default budget the ecosystem comment and READINESS state');
  assert.equal(testConfig({ REQUEST_BUDGET_MS: '60000', AUDIT_DRAIN_MS: '20000' }).forceExitMs, 85_000);
  assert.ok(ecosystem.kill_timeout > c.forceExitMs, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${c.forceExitMs}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});

test('regression: a route budget covers attempts × (timeout + backoff) + body idle; a route above REQUEST_BUDGET_MS is refused at startup and on reload', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/routes-over-budget.json', import.meta.url));
  const routes = RouteTable.load(fixture);
  const c = testConfig();
  const byId = (/** @type {string} */ id) => /** @type {import('../src/types.js').Route} */ (routes.routes.find((r) => r.id === id));
  const o = { defaultTimeoutMs: c.upstreamTimeoutMs, bodyIdleTimeoutMs: c.bodyIdleTimeoutMs };
  assert.equal(RouteTable.budgetMs(byId('fits'), o), 120_000 + 30_000, 'one upstream, no policy: one attempt');
  assert.equal(RouteTable.budgetMs(byId('slow-retry'), o), 4 * (40_000 + RouteTable.RETRY_BACKOFF_MS) + 30_000, 'retry policy: 1 + attempts');
  const builtIn = { ...byId('fits'), id: 'built-in', timeoutMs: null, upstreams: ['https://a.example', 'https://b.example', 'https://c.example'] };
  assert.equal(RouteTable.budgetMs(builtIn, o), 3 * c.upstreamTimeoutMs + 30_000, 'no policy: the built-in retry may try every upstream');
  assert.throws(() => new Application(testConfig({ ROUTES_FILE: fixture }), routes), (err) => err instanceof ConfigError && /route "slow-retry" may take 190000 ms .* above REQUEST_BUDGET_MS 150000/.test(err.message));
  const roomy = new Application(testConfig({ ROUTES_FILE: fixture, REQUEST_BUDGET_MS: '190000' }), routes);
  assert.equal(roomy.config.forceExitMs, 200_000, 'the force-exit timer follows the raised budget');
  roomy.api.destroy();

  // A live reload to a file with such a route keeps the previous table.
  const dir = mkdtempSync(join(tmpdir(), 'gw-budget-'));
  try {
    const file = join(dir, 'routes.json');
    writeFileSync(file, JSON.stringify({ routes: [JSON.parse(readFileSync(fixture, 'utf8')).routes[0]] }));
    const app = new Application(testConfig({ ROUTES_FILE: file }), RouteTable.load(file));
    copyFileSync(fixture, file);
    const { log, calls } = capturingLog();
    await app.reload(log);
    assert.match(String(/** @type {any} */ (calls.find((x) => x.level === 'error')?.args[0])?.err), /route "slow-retry" may take/);
    assert.deepEqual(app.routes.routes.map((r) => r.id), ['fits'], 'previous table kept');
    app.api.destroy();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('AuditClient: drain retries within its budget, close makes one request per batch without backoff, a 3xx keeps the event', async () => {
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
  assert.deepEqual([calls, moved.stats.dropped, moved.pendingCount()], [1, 0, 1], 'a redirect is a misconfigured target: the event waits');
});
