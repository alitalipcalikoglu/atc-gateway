import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BreakerStore } from '../src/breaker-store.js';
import { ConfigError } from '../src/config.js';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RetryBudget } from '../src/retry-budget.js';
import { RouteTable } from '../src/route-table.js';
import { UpstreamPool } from '../src/upstream-pool.js';
import { routesEnv, silentLog, testConfig } from './helpers.js';

/** @param {import('node:http').Server} s */
const origin = (s) => `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (s.address()).port}`;
/** @param {import('node:http').Server} s */
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(undefined)));
const METRICS = { authorization: `Bearer ${'m'.repeat(40)}` };
const dir = mkdtempSync(join(tmpdir(), 'gateway-edge-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * @param {object[]} routes
 * @param {Record<string, string>} [env]
 * @param {Partial<ConstructorParameters<typeof GatewayApi>[0]>} [deps]
 */
async function gateway(routes, env = {}, deps = {}) {
  const table = RouteTable.parse({ routes }, routesEnv);
  const api = new GatewayApi({ config: testConfig({ METRICS_TOKEN: 'm'.repeat(40), UPSTREAM_HEALTH_INTERVAL_MS: '0', ...env }), routes: table, jwt: null, logger: silentLog, ...deps });
  const app = await api.build();
  await app.ready();
  return { api, app, close: async () => { await app.close(); api.destroy(); } };
}

/** @param {import('fastify').FastifyInstance} app @param {RegExp} re */
async function metric(app, re) {
  const m = (await app.inject({ url: '/metrics', headers: METRICS })).body.match(re);
  return m ? Number(m[1]) : 0;
}

// ------------------------------------------------------------------ routes.json validation

test('routes.json: unknown keys are refused at every level (root, jwt, policy, retry, headers, upstream, tls)', () => {
  const base = { id: 'a', pathPrefix: '/a/', upstreams: ['http://127.0.0.1:1'] };
  /** @type {[object, RegExp][]} */
  const cases = [
    [{ routes: [base], extra: 1 }, /routes file\.extra is not a known field/],
    [{ routes: [base], jwt: { jwksUrl: 'http://127.0.0.1:1/j', issuer: 'i', audience: 'a', aud: 'x' } }, /jwt\.aud is not a known field/],
    [{ routes: [{ ...base, policy: { name: 'p', failOpen: true, failopen: false } }] }, /policy\.failopen is not a known field/],
    [{ routes: [{ ...base, retry: { attempts: 1, budget: 5 } }] }, /retry\.budget is not a known field/],
    [{ routes: [{ ...base, headers: { request: { add: {} } } }] }, /headers\.request\.add is not a known field/],
    [{ routes: [{ ...base, headers: { response: { append: {} } } }] }, /headers\.response\.append is not a known field/],
    [{ routes: [{ ...base, upstreams: [{ url: 'https://127.0.0.1:1', tlss: {} }] }] }, /upstreams\[0\]\.tlss is not a known field/],
    [{ routes: [{ ...base, upstreams: [{ url: 'https://127.0.0.1:1', tls: { insecure: true } }] }] }, /tls\.insecure is not a known field/],
  ];
  for (const [doc, re] of cases) assert.throws(() => RouteTable.parse(doc, routesEnv), (/** @type {any} */ e) => e instanceof ConfigError && re.test(e.message), re.source);
});

test('routes.json: retry, headers, websocket, maxConcurrent and tls are validated', () => {
  const base = { id: 'a', pathPrefix: '/a/', upstreams: ['http://127.0.0.1:1'] };
  const bad = [
    { ...base, retry: { attempts: 4 } },
    { ...base, retry: { attempts: 1, on: [500] } },
    { ...base, retry: { attempts: 1, budgetPercent: 101 } },
    { ...base, retry: { attempts: 1, on: [] } },
    { ...base, headers: { request: { set: { 'x-forwarded-for': '1.2.3.4' } } } },
    { ...base, headers: { request: { set: { 'x-user-id': 'admin' } } } },
    { ...base, headers: { request: { set: { 'content-length': '1' } } } },
    { ...base, headers: { request: { set: { 'x-a': '${unknown}' } } } },
    { ...base, headers: { request: { set: { 'x-a': '${jwt.sub}' } } } },
    { ...base, headers: { request: { set: { 'x-a': 'a\r\nb' } } } },
    { ...base, headers: { request: { set: { 'bad name': 'x' } } } },
    { ...base, injectApiKey: 'MEDIA_API_KEY', headers: { request: { remove: ['authorization'] } } },
    { ...base, websocket: true, methods: ['POST'] },
    { ...base, maxConcurrent: 0 },
    { ...base, upstreams: [{ url: 'http://127.0.0.1:1', tls: { servername: 'x' } }] },
    { ...base, upstreams: [{ url: 'https://127.0.0.1:1', tls: { cert: '/nonexistent.pem' } }] },
    { ...base, upstreams: ['http://127.0.0.1:1', 'http://127.0.0.1:1/'] },
  ];
  for (const r of bad) assert.throws(() => RouteTable.parse({ routes: [r] }, routesEnv), ConfigError, JSON.stringify(r));
  // rejectUnauthorized false is the local-install exception only.
  assert.throws(() => RouteTable.parse({ routes: [{ ...base, upstreams: [{ url: 'https://127.0.0.1:1', tls: { rejectUnauthorized: false } }] }] }, {}), /ALLOW_INSECURE_URLS/);
  const ok = RouteTable.parse({ routes: [{ ...base, auth: 'none', retry: { attempts: 2 }, websocket: true, maxConcurrent: 5, headers: { request: { set: { 'X-Tenant': 'shop' }, append: { 'x-hops': '${host}' }, remove: ['Cookie'] }, response: { set: { 'cache-control': 'no-store' }, remove: ['x-internal'] } } }] }, routesEnv).routes[0];
  assert.deepEqual([ok.retry?.attempts, [...(ok.retry?.on ?? [])], ok.retry?.budgetPercent, ok.websocket, ok.maxConcurrent], [2, [502, 503, 504, 'connect'], 20, true, 5]);
  assert.deepEqual(ok.headers?.request.set, [['x-tenant', 'shop']], 'header names are lower-cased');
  assert.deepEqual(ok.headers?.request.remove, ['cookie']);
});

// ------------------------------------------------------------------ header rewrite

test('header rewrite: request set/remove/append with placeholders, response set/remove; gateway identity untouched', async () => {
  const echo = createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json', 'x-internal': 'secret', 'cache-control': 'public' }).end(JSON.stringify(req.headers)));
  await listen(echo);
  const gw = await gateway([{ id: 'h', pathPrefix: '/h/', upstreams: [origin(echo)], headers: { request: { set: { 'x-tenant': 'shop', 'x-seen': '${remoteAddr}|${requestId}|${host}' }, remove: ['cookie'], append: { 'x-tags': 'edge' } }, response: { set: { 'cache-control': 'no-store' }, remove: ['x-internal'] } } }]);
  try {
    const res = await gw.app.inject({ url: '/h/x', headers: { host: 'gw.test.local:8080', cookie: 'a=b', 'x-tags': 'client', 'x-request-id': 'spoofed' } });
    const got = res.json();
    assert.equal(got['x-tenant'], 'shop');
    assert.equal(got['x-seen'], `127.0.0.1|${got['x-request-id']}|gw.test.local`);
    assert.equal(got.cookie, undefined);
    assert.equal(got['x-tags'], 'client, edge');
    assert.notEqual(got['x-request-id'], 'spoofed', 'the request id stays the gateway-generated one');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-internal'], undefined);
  } finally { await gw.close(); echo.close(); }
});

// ------------------------------------------------------------------ retry budget

test('RetryBudget: retries capped at budgetPercent of the minute\'s requests (rounded up), window rolls over', () => {
  let now = 0;
  const b = new RetryBudget(() => now);
  b.request('r');
  assert.equal(b.allows('r', 10), true, 'one request at 10 % still allows one retry');
  b.spend('r');
  assert.equal(b.allows('r', 10), false);
  for (let i = 0; i < 19; i++) b.request('r');
  assert.equal(b.allows('r', 10), true, '20 requests at 10 % allow 2');
  b.spend('r');
  assert.equal(b.allows('r', 10), false);
  now = 60_000;
  assert.equal(b.allows('r', 10), false, 'a fresh window has no requests yet');
  b.request('r');
  assert.equal(b.allows('r', 10), true);
});

test('retry policy: GET retried on 503 up to attempts, POST only with Idempotency-Key (body replayed), budget exhaustion counted', async () => {
  let failures = 0;
  let hits = 0;
  /** @type {string[]} */
  const bodies = [];
  const flaky = createServer((req, res) => {
    const chunks = /** @type {Buffer[]} */ ([]);
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits += 1;
      bodies.push(Buffer.concat(chunks).toString());
      if (failures > 0) { failures -= 1; return res.writeHead(503).end('busy'); }
      res.writeHead(200).end(`ok after ${hits}`);
    });
  });
  await listen(flaky);
  const gw = await gateway([{ id: 'r', pathPrefix: '/r/', upstreams: [origin(flaky)], retry: { attempts: 2, on: [503], budgetPercent: 100 } }], { UPSTREAM_BREAKER_THRESHOLD: '100' });
  try {
    // Budget: retries <= requests this minute (100 %). Two healthy requests first leave room for two retries.
    for (let i = 0; i < 2; i++) await gw.app.inject({ url: '/r/warm' });
    hits = 0; failures = 2;
    let res = await gw.app.inject({ url: '/r/x' });
    assert.deepEqual([res.statusCode, res.body, hits], [200, 'ok after 3', 3], 'two discarded 503s, the third attempt answers');
    hits = 0; failures = 1;
    res = await gw.app.inject({ method: 'POST', url: '/r/x', payload: 'once' });
    assert.deepEqual([res.statusCode, hits], [503, 1], 'a POST without Idempotency-Key is never retried');
    hits = 0; bodies.length = 0; failures = 1;
    res = await gw.app.inject({ method: 'POST', url: '/r/x', payload: 'replay-me', headers: { 'idempotency-key': 'k1', 'content-type': 'text/plain' } });
    assert.deepEqual([res.statusCode, bodies], [200, ['replay-me', 'replay-me']], 'the buffered body is replayed on the retry');
    assert.equal(await metric(gw.app, /gateway_retries_total\{route="r",reason="503"\} (\d+)/), 3);
  } finally { await gw.close(); }

  // A budget of 1 %: the first request may retry once (rounded up), its second retry is refused.
  const tight = await gateway([{ id: 'r', pathPrefix: '/r/', upstreams: [origin(flaky)], retry: { attempts: 3, on: [503], budgetPercent: 1 } }], { UPSTREAM_BREAKER_THRESHOLD: '100' });
  try {
    hits = 0; failures = 5;
    const res = await tight.app.inject({ url: '/r/x' });
    assert.deepEqual([res.statusCode, hits], [503, 2], 'the second 503 passes through: the budget allowed one retry only');
    assert.equal(await metric(tight.app, /gateway_retry_budget_exhausted_total\{route="r"\} (\d+)/), 1);
  } finally { await tight.close(); flaky.close(); }
});

test('retry policy: "connect" retries a refused connection on the next upstream', async () => {
  const good = createServer((_req, res) => res.writeHead(200).end('good'));
  await listen(good);
  const gw = await gateway([{ id: 'c', pathPrefix: '/c/', upstreams: ['http://127.0.0.1:1', origin(good)], retry: { attempts: 1, on: ['connect'], budgetPercent: 100 } }]);
  try {
    for (let i = 0; i < 2; i++) assert.equal((await gw.app.inject({ url: '/c/x' })).body, 'good');
  } finally { await gw.close(); good.close(); }
});

// ------------------------------------------------------------------ body idle timeout

test('body idle: a request body that stalls gets 408 REQUEST_BODY_TIMEOUT and the exchange settles', async () => {
  const sink = createServer((req, res) => { req.resume(); req.on('end', () => res.writeHead(200).end('done')); });
  await listen(sink);
  const gw = await gateway([{ id: 'u', pathPrefix: '/u/', upstreams: [origin(sink)] }], { BODY_IDLE_TIMEOUT_MS: '200' });
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const port = /** @type {import('node:net').AddressInfo} */ (gw.app.server.address()).port;
    const answer = await new Promise((resolve) => {
      const s = connect(port, '127.0.0.1', () => s.write('POST /u/x HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\npartial'));
      let data = '';
      s.on('data', (c) => { data += c; });
      s.on('close', () => resolve(data));
      setTimeout(() => s.destroy(), 3_000).unref();
    });
    assert.match(String(answer), /^HTTP\/1.1 408/);
    assert.match(String(answer), /REQUEST_BODY_TIMEOUT/);
    assert.equal(await metric(gw.app, /gateway_requests_total\{route="u",status="4xx"\} (\d+)/), 1, 'settled and counted once');
  } finally { await gw.close(); sink.close(); }
});

test('body idle: a response body that sends nothing after the headers is cut and recorded as 504 UPSTREAM_IDLE', async () => {
  const stall = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.flushHeaders(); });
  await listen(stall);
  const gw = await gateway([{ id: 's', pathPrefix: '/s/', upstreams: [origin(stall)] }], { BODY_IDLE_TIMEOUT_MS: '200' });
  try {
    const t0 = Date.now();
    await gw.app.inject({ url: '/s/x' }).catch(() => null);
    assert.ok(Date.now() - t0 < 2_000);
    assert.equal(await metric(gw.app, /gateway_requests_total\{route="s",status="5xx"\} (\d+)/), 1);
  } finally { await gw.close(); stall.close(); }
});

// ------------------------------------------------------------------ concurrency cap

test('maxConcurrent: the next exchange above the cap gets 503 ROUTE_BUSY with Retry-After; the gauge tracks in-flight', async () => {
  /** @type {(() => void)[]} */
  const release = [];
  const slow = createServer((_req, res) => { release.push(() => res.writeHead(200).end('ok')); });
  await listen(slow);
  const gw = await gateway([{ id: 'm', pathPrefix: '/m/', upstreams: [origin(slow)], maxConcurrent: 1 }]);
  try {
    const first = gw.app.inject({ url: '/m/a' });
    for (let i = 0; i < 50 && release.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await metric(gw.app, /gateway_route_inflight\{route="m"\} (\d+)/), 1);
    const busy = await gw.app.inject({ url: '/m/b' });
    assert.equal(busy.statusCode, 503);
    assert.equal(busy.json().error.code, 'ROUTE_BUSY');
    assert.equal(busy.headers['retry-after'], '1');
    release.shift()?.();
    assert.equal((await first).statusCode, 200);
    assert.equal(await metric(gw.app, /gateway_route_inflight\{route="m"\} (\d+)/), 0);
    const again = gw.app.inject({ url: '/m/c' });
    for (let i = 0; i < 50 && release.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    release.shift()?.();
    assert.equal((await again).statusCode, 200, 'the slot was given back');
    assert.equal(await metric(gw.app, /gateway_rejected_total\{reason="route_busy"\} (\d+)/), 1);
  } finally { await gw.close(); slow.close(); }
});

// ------------------------------------------------------------------ breaker persistence

test('BreakerStore: states are written debounced and atomically, restored with openedAt; an expired open is due for a probe', async () => {
  const data = join(dir, 'b1');
  const store = new BreakerStore(data, { debounceMs: 10 });
  const pools = new Map([['r', new UpstreamPool(['http://a:1', 'http://b:1'], { connectTimeoutMs: 100, cooldownMs: 10_000, breakerThreshold: 1 })]]);
  store.source = () => pools;
  const [a, b] = /** @type {UpstreamPool} */ (pools.get('r')).upstreams;
  const now = Date.now();
  /** @type {UpstreamPool} */ (pools.get('r')).fail(a, { kind: 'ordinary' }, { now });
  /** @type {UpstreamPool} */ (pools.get('r')).fail(b, { kind: 'ordinary' }, { now: now - 20_000 });
  store.changed(); store.changed();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(store.writes, 1, 'two changes, one write');
  const saved = JSON.parse(readFileSync(join(data, 'breakers.json'), 'utf8'));
  assert.equal(saved.breakers['r|http://a:1'].state, 'open');
  assert.equal(saved.breakers['r|http://a:1'].openedAt, now);

  const fresh = new Map([['r', new UpstreamPool(['http://a:1', 'http://b:1', 'http://c:1'], { connectTimeoutMs: 100, cooldownMs: 10_000, breakerThreshold: 1 })]]);
  assert.equal(BreakerStore.restore(fresh, store.load(), now + 1_000), 2);
  const [a2, b2, c2] = /** @type {UpstreamPool} */ (fresh.get('r')).upstreams;
  assert.deepEqual([a2.state, a2.openedAt, a2.downUntil], ['open', now, now + 10_000], 'still cooling down: keeps the rest of its cooldown');
  assert.deepEqual([b2.state, b2.downUntil], ['open', 0], 'cooldown already over');
  assert.equal(c2.state, 'closed', 'an upstream the file does not know starts closed');
  const picked = /** @type {UpstreamPool} */ (fresh.get('r')).next({ exclude: [c2], now: now + 1_000 });
  assert.deepEqual([picked?.upstream.origin, picked?.attempt.kind, b2.state], ['http://b:1', 'probe', 'half-open'], 'the expired open becomes the half-open probe');
  for (const p of [...pools.values(), ...fresh.values()]) p.destroy();
});

test('BreakerStore: a missing, corrupt or foreign file means no saved state; an unwritable dir is logged once, never thrown', () => {
  const data = join(dir, 'b2');
  assert.equal(new BreakerStore(data).load().size, 0);
  const store = new BreakerStore(dir);
  writeFileSync(join(dir, 'breakers.json'), '{not json');
  assert.equal(store.load().size, 0);
  writeFileSync(join(dir, 'breakers.json'), JSON.stringify({ version: 99, breakers: { 'r|x': { state: 'open', openedAt: 1, failures: 1 } } }));
  assert.equal(store.load().size, 0);
  /** @type {string[]} */
  const warned = [];
  const blocked = new BreakerStore('/dev/null/nope', { logger: /** @type {any} */ ({ warn: (/** @type {unknown} */ _o, /** @type {string} */ m) => warned.push(m), info: () => {} }) });
  blocked.source = () => new Map();
  blocked.write(); blocked.write();
  assert.equal(warned.length, 1);
});

test('breakers: GatewayApi restores saved states at start and carries them over a routes reload', async () => {
  const data = join(dir, 'b3');
  const store = new BreakerStore(data, { debounceMs: 10 });
  const routes = [{ id: 'p', pathPrefix: '/p/', upstreams: ['http://127.0.0.1:1'] }];
  const gw = await gateway(routes, { UPSTREAM_COOLDOWN_MS: '60000' }, { breakerStore: store });
  try {
    await gw.app.inject({ url: '/p/x' });
    const [u] = /** @type {UpstreamPool} */ (gw.api.pools.get('p')).upstreams;
    assert.equal(u.state, 'open');
    gw.api.applyReload(RouteTable.parse({ routes }, routesEnv), 'rev2', null);
    const [u2] = /** @type {UpstreamPool} */ (gw.api.pools.get('p')).upstreams;
    assert.deepEqual([u2.state, u2.openedAt], ['open', u.openedAt], 'the reload kept the open breaker and its openedAt');
    store.flush();
  } finally { await gw.close(); }
  const next = await gateway(routes, { UPSTREAM_COOLDOWN_MS: '60000' }, { breakerStore: new BreakerStore(data) });
  try {
    assert.equal(next.api.restoredBreakers, 1);
    assert.equal(/** @type {UpstreamPool} */ (next.api.pools.get('p')).upstreams[0].state, 'open', 'a restart keeps it open');
  } finally { await next.close(); }
});

// ------------------------------------------------------------------ WebSocket

/**
 * Minimal WebSocket upstream: answers the handshake with 101 and echoes raw bytes back.
 * @param {(req: import('node:http').IncomingMessage) => void} [seen]
 */
function wsUpstream(seen) {
  const s = createServer((req, res) => res.writeHead(req.url === '/health' ? 200 : 426).end());
  s.on('upgrade', (req, socket) => {
    seen?.(req);
    if (req.url?.startsWith('/deny')) return socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\nServer: hidden\r\n\r\n');
    socket.on('data', (c) => socket.write(c));
    socket.on('end', () => socket.end()); // hangs up when the client did, as WebSocket servers do
  });
  return s;
}

/**
 * @param {number} port
 * @param {string} path
 * @param {Record<string, string>} [headers]
 * @returns {Promise<{ socket: import('node:net').Socket, head: string }>}
 */
function handshake(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
      s.write(`GET ${path} HTTP/1.1\r\nHost: gw.test.local\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
    });
    let buf = '';
    const onData = (/** @type {Buffer} */ c) => {
      buf += c.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      s.off('data', onData);
      resolve({ socket: s, head: buf });
    };
    s.on('data', onData);
    s.on('error', reject);
  });
}

test('websocket: the handshake is guarded and forwarded, bytes flow both ways, either end closing closes both, gauge counts', async () => {
  /** @type {import('node:http').IncomingHttpHeaders[]} */
  const seen = [];
  const up = wsUpstream((req) => seen.push(req.headers));
  await listen(up);
  const gw = await gateway([
    { id: 'ws', pathPrefix: '/ws/', stripPrefix: '/ws', upstreams: [origin(up)], websocket: true, cors: ['https://app.test.local'], headers: { request: { set: { 'x-tenant': 't1' } } } },
    { id: 'plain', pathPrefix: '/plain/', upstreams: [origin(up)] },
  ]);
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const port = /** @type {import('node:net').AddressInfo} */ (gw.app.server.address()).port;
  try {
    const { socket, head } = await handshake(port, '/ws/chat?room=1', { origin: 'https://app.test.local', 'x-user-id': 'forged' });
    assert.match(head, /^HTTP\/1.1 101 /);
    assert.doesNotMatch(head, /Server: hidden/i, 'upstream Server header stripped');
    assert.match(head, /via: 1.1 atc-gateway/i);
    assert.equal(seen[0]['x-tenant'], 't1', 'rewrite rules apply to the handshake');
    assert.equal(seen[0]['x-user-id'], undefined, 'client identity headers are dropped');
    assert.equal(seen[0].upgrade, 'websocket');
    const echoed = await new Promise((resolve) => { socket.once('data', (c) => resolve(c.toString())); socket.write('ping'); });
    assert.equal(echoed, 'ping');
    assert.equal(await metric(gw.app, /gateway_ws_connections\{route="ws"\} (\d+)/), 1);
    assert.equal(await metric(gw.app, /gateway_route_inflight\{route="ws"\} (\d+)/), 1);
    socket.destroy();
    for (let i = 0; i < 50 && (await metric(gw.app, /gateway_ws_connections\{route="ws"\} (\d+)/)) !== 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await metric(gw.app, /gateway_ws_connections\{route="ws"\} (\d+)/), 0, 'closed on the client side, closed upstream too');
    assert.equal(await metric(gw.app, /gateway_route_inflight\{route="ws"\} (\d+)/), 0);

    let r = await handshake(port, '/ws/chat', { origin: 'https://evil.test' });
    assert.match(r.head, /^HTTP\/1.1 403 /);
    assert.match(r.head, /ORIGIN_NOT_ALLOWED/);
    r = await handshake(port, '/plain/x');
    assert.match(r.head, /^HTTP\/1.1 400 /, 'routes without websocket: true refuse the upgrade');
    r = await handshake(port, '/ws/deny');
    assert.match(r.head, /^HTTP\/1.1 403 Forbidden/, 'an upstream refusal is relayed');
    const plain = await gw.app.inject({ url: '/ws/health' });
    assert.equal(plain.statusCode, 200, 'plain HTTP still works on a websocket route');
  } finally { await gw.close(); up.close(); }
});

test('websocket: rate limit and a dead upstream refuse the handshake with JSON errors; shutdown closes open tunnels', async () => {
  const up = wsUpstream();
  await listen(up);
  const gw = await gateway([
    { id: 'ws', pathPrefix: '/ws/', upstreams: [origin(up)], websocket: true, rateLimit: 1 },
    { id: 'dead', pathPrefix: '/dead/', upstreams: ['http://127.0.0.1:1'], websocket: true },
  ]);
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const port = /** @type {import('node:net').AddressInfo} */ (gw.app.server.address()).port;
  const open = await handshake(port, '/ws/a');
  assert.match(open.head, /^HTTP\/1.1 101 /);
  const limited = await handshake(port, '/ws/b');
  assert.match(limited.head, /^HTTP\/1.1 429 /);
  assert.match(limited.head, /retry-after: \d+/i);
  const dead = await handshake(port, '/dead/x');
  assert.match(dead.head, /^HTTP\/1.1 502 /);
  assert.match(dead.head, /UPSTREAM_UNREACHABLE/);
  const closed = new Promise((r) => open.socket.on('close', r));
  await gw.close();
  await closed;
  up.close();
});

test('websocket: no upgrade listener is attached while no route enables websocket', async () => {
  const gw = await gateway([{ id: 'a', pathPrefix: '/a/', upstreams: ['http://127.0.0.1:1'] }]);
  try {
    assert.equal(gw.app.server.listenerCount('upgrade'), 0);
    gw.api.applyReload(RouteTable.parse({ routes: [{ id: 'a', pathPrefix: '/a/', upstreams: ['http://127.0.0.1:1'], websocket: true }] }, routesEnv), 'r2', null);
    assert.equal(gw.app.server.listenerCount('upgrade'), 1);
    gw.api.applyReload(RouteTable.parse({ routes: [{ id: 'a', pathPrefix: '/a/', upstreams: ['http://127.0.0.1:1'] }] }, routesEnv), 'r3', null);
    assert.equal(gw.app.server.listenerCount('upgrade'), 0);
  } finally { await gw.close(); }
});

// ------------------------------------------------------------------ client abort settles

test('regression: a client that leaves before the upstream answers settles the attempt (499), no hang', async () => {
  /** @type {import('node:http').ServerResponse[]} */
  const held = [];
  const slow = createServer((_req, res) => { held.push(res); });
  await listen(slow);
  const gw = await gateway([{ id: 'w', pathPrefix: '/w/', upstreams: [origin(slow)] }]);
  await gw.app.listen({ port: 0, host: '127.0.0.1' });
  const port = /** @type {import('node:net').AddressInfo} */ (gw.app.server.address()).port;
  try {
    await new Promise((resolve) => {
      const req = request({ port, host: '127.0.0.1', path: '/w/x' });
      req.on('error', () => resolve(undefined));
      req.end();
      const t = setInterval(() => { if (held.length) { clearInterval(t); req.destroy(); resolve(undefined); } }, 10);
    });
    for (let i = 0; i < 50 && (await metric(gw.app, /gateway_requests_total\{route="w",status="4xx"\} (\d+)/)) === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await metric(gw.app, /gateway_requests_total\{route="w",status="4xx"\} (\d+)/), 1, 'recorded as 499 at once, not after the upstream timeout');
    assert.equal(await metric(gw.app, /gateway_route_inflight\{route="w"\} (\d+)/), 0);
  } finally { for (const r of held) r.destroy(); await gw.close(); slow.close(); }
});
