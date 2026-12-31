import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RouteTable } from '../src/route-table.js';
import { routesEnv, silentLog, testConfig } from './helpers.js';

const SIZE = 48 * 1024 * 1024;

/** One fail-fast route `/r/` to `handler`, with a breaker that opens on the first failure. @param {import('node:http').RequestListener} handler @param {Record<string, string>} [env] @param {object} [route] */
async function setup(handler, env = {}, route = {}) {
  const upstream = createServer(handler);
  await new Promise((r) => { upstream.listen(0, '127.0.0.1', () => r(undefined)); });
  const port = (/** @type {import('node:http').Server} */ s) => /** @type {import('node:net').AddressInfo} */ (s.address()).port;
  const routes = RouteTable.parse({ routes: [{ id: 'r', pathPrefix: '/r/', upstreams: [`http://127.0.0.1:${port(upstream)}`], failFast: true, ...route }] }, routesEnv);
  const api = new GatewayApi({ config: testConfig({ UPSTREAM_HEALTH_INTERVAL_MS: '0', UPSTREAM_COOLDOWN_MS: '60000', ...env }), routes, jwt: null, logger: silentLog });
  const app = await api.build();
  await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    app,
    breaker: () => /** @type {any} */ (api.pools.get('r')).upstreams[0].state,
    url: `http://127.0.0.1:${port(app.server)}/r/x`,
    metric: async (/** @type {RegExp} */ re) => Number((await app.inject({ url: '/metrics', headers: { authorization: `Bearer ${api.config.metricsToken}` } })).body.match(re)?.[1] ?? 0),
    close: async () => { upstream.closeAllConnections(); app.server.closeAllConnections(); await app.close(); api.destroy(); upstream.close(); },
  };
}

/** Reads one chunk, stops for `pauseMs`, then reads the rest. @param {string} url @param {number} pauseMs @returns {Promise<{ bytes: number, complete: boolean }>} */
const pausingGet = (url, pauseMs) => new Promise((resolve, reject) => {
  const req = request(url, (res) => {
    let bytes = 0;
    res.once('data', () => { res.pause(); setTimeout(() => res.resume(), pauseMs); });
    res.on('data', (c) => { bytes += c.length; });
    res.on('error', () => {});
    res.on('close', () => resolve({ bytes, complete: res.complete }));
  });
  req.on('error', reject);
  req.end();
});

const big = (/** @type {import('node:http').IncomingMessage} */ _req, /** @type {import('node:http').ServerResponse} */ res) => { res.writeHead(200, { 'content-length': SIZE }); res.end(Buffer.alloc(SIZE)); };

test('a client that pauses a download longer than BODY_IDLE_TIMEOUT_MS gets all of it and the upstream stays healthy', async () => {
  const gw = await setup(big, { BODY_IDLE_TIMEOUT_MS: '150' });
  try {
    assert.deepEqual(await pausingGet(gw.url, 700), { bytes: SIZE, complete: true });
    assert.equal(gw.breaker(), 'closed');
  } finally { await gw.close(); }
});

test('a client that takes nothing for CLIENT_IDLE_TIMEOUT_MS is cut, recorded as 499, and says nothing about the upstream', async () => {
  const gw = await setup(big, { BODY_IDLE_TIMEOUT_MS: '100', CLIENT_IDLE_TIMEOUT_MS: '300' });
  try {
    const got = await pausingGet(gw.url, 1_000);
    assert.equal(got.complete, false);
    assert.ok(got.bytes < SIZE);
    assert.equal(gw.breaker(), 'closed');
  } finally { await gw.close(); }
});

test('an upstream that falls silent after a client pause is still cut and counted as a failure', async () => {
  const half = SIZE / 2;
  const gw = await setup((_req, res) => { res.writeHead(200, { 'content-length': SIZE }); res.write(Buffer.alloc(half)); }, { BODY_IDLE_TIMEOUT_MS: '150' });
  try {
    assert.deepEqual(await pausingGet(gw.url, 500), { bytes: half, complete: false });
    assert.equal(gw.breaker(), 'open');
  } finally { await gw.close(); }
});

test('a slowly dripping upstream is not silent because the client stopped reading', async () => {
  /** @type {import('node:http').ServerResponse|undefined} */ let toClient;
  /** @type {NodeJS.Timeout|undefined} */ let timer;
  let drips = 0;
  const gw = await setup((_req, res) => {
    res.writeHead(200);
    // Once the client's socket is full, 80 KB more fill the gateway's outgoing buffer (64 KB) but not its
    // incoming one: the drips that follow arrive, yet cannot be passed on.
    let extra = 5;
    timer = setInterval(() => {
      if (!toClient?.writableNeedDrain) res.write(Buffer.alloc(16_384));
      else if (extra > 0) { extra -= 1; res.write(Buffer.alloc(16_384)); }
      else { drips += 1; res.write('drip'); }
    }, 2);
  }, { BODY_IDLE_TIMEOUT_MS: '150' });
  gw.app.server.on('request', (_req, res) => { toClient = res; });
  const req = request(gw.url, (res) => { res.pause(); });
  try {
    req.on('error', () => {});
    req.end();
    for (let i = 0; i < 500 && drips === 0; i++) await new Promise((r) => { setTimeout(r, 10); });
    assert.ok(drips > 0, 'the client is full');
    await new Promise((r) => { setTimeout(r, 600); });
    assert.equal(gw.breaker(), 'closed');
  } finally { clearInterval(timer); req.destroy(); await gw.close(); }
});

test('an upstream that gives up on a client that held it back is not taken out of rotation', async () => {
  const gw = await setup((_req, res) => {
    res.writeHead(200, { 'content-length': SIZE });
    res.write(Buffer.alloc(SIZE / 2));
    setTimeout(() => res.destroy(), 1_300); // its write timeout
  });
  try {
    assert.equal((await pausingGet(gw.url, 1_800)).complete, false);
    assert.equal(gw.breaker(), 'closed');
  } finally { await gw.close(); }
});

test('an upstream that closes mid-body is a failure for the breaker, the metrics and the access record', async () => {
  const gw = await setup((_req, res) => { res.writeHead(200, { 'content-length': 100 }); res.write('part'); setTimeout(() => res.destroy(), 20); }, { METRICS_TOKEN: 'm'.repeat(40) });
  try {
    assert.equal((await pausingGet(gw.url, 0)).complete, false);
    assert.equal(gw.breaker(), 'open');
    assert.equal(await gw.metric(/gateway_requests_total\{route="r",status="5xx"\} (\d+)/), 1);
    assert.equal(await gw.metric(/gateway_upstream_errors_total\{route="r"\} (\d+)/), 1);
  } finally { await gw.close(); }
});

test('addresses of one IPv6 /64 share the rate limit; another /64 has its own', async () => {
  const gw = await setup((_req, res) => { res.end('ok'); }, {}, { rateLimit: 3 });
  try {
    const status = async (/** @type {string} */ remoteAddress) => (await gw.app.inject({ url: '/r/x', remoteAddress })).statusCode;
    const seen = [];
    for (let i = 1; i <= 5; i++) seen.push(await status(`2001:db8:1:2::${i}`));
    assert.deepEqual(seen, [200, 200, 200, 429, 429]);
    assert.equal(await status('2001:db8:1:3::1'), 200);
  } finally { await gw.close(); }
});

test('Vary names Origin on every answer of a route with an origin list, next to what the upstream varies by', async () => {
  const gw = await setup((_req, res) => { res.setHeader('vary', 'accept-encoding'); res.end('ok'); }, {}, { cors: ['https://a.example', 'https://b.example'] });
  try {
    for (const origin of ['https://a.example', 'https://evil.example', undefined]) {
      const res = await gw.app.inject({ url: '/r/x', headers: origin ? { origin } : {} });
      assert.equal(res.headers.vary, 'accept-encoding, Origin', String(origin));
    }
  } finally { await gw.close(); }
  const open = await setup((_req, res) => { res.setHeader('vary', 'accept-encoding'); res.end('ok'); }, {}, { cors: ['*'] });
  try {
    assert.equal((await open.app.inject({ url: '/r/x', headers: { origin: 'https://a.example' } })).headers.vary, 'accept-encoding');
  } finally { await open.close(); }
});
