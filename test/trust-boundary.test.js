import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { Duplex } from 'node:stream';
import { after, before, test } from 'node:test';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RouteTable } from '../src/route-table.js';
import { routesDoc, routesEnv, silentLog, testConfig } from './helpers.js';

/** @param {import('node:http').Server} s */
const origin = (s) => `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (s.address()).port}`;
/** @param {import('node:http').Server} s */
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(undefined)));

// Reports the headers it received, nothing else.
const echo = createServer((req, res) => {
  if ((req.url ?? '').endsWith('/health')) return res.writeHead(200).end('ok');
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ headers: req.headers }));
});

// A WebSocket upstream that refuses the handshake with the headers it saw, so one read tells all.
echo.on('upgrade', (req, socket) => {
  const body = JSON.stringify({ headers: req.headers });
  socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
});

const VALID_TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const HEX32 = /^[0-9a-f]{32}$/;

/** @param {string[]} trustedProxies */
async function buildApp(trustedProxies) {
  const doc = /** @type {any} */ (routesDoc({ api: origin(echo), files: origin(echo), auth: origin(echo) }));
  doc.routes.push({ id: 'geo', pathPrefix: '/geo/', upstreams: [origin(echo)], geo: true });
  doc.routes.push({ id: 'tight', pathPrefix: '/tight/', upstreams: [origin(echo)], rateLimit: 2 });
  doc.routes.push({ id: 'ws', pathPrefix: '/ws/', upstreams: [origin(echo)], websocket: true });
  const routes = RouteTable.parse(doc, routesEnv);
  const config = testConfig({ TRUSTED_PROXIES: trustedProxies.join(','), GEO_URL: 'http://127.0.0.1:1', GEO_API_KEY: 'g'.repeat(40) });
  /** @type {string[]} */
  const looked = [];
  const geo = /** @type {any} */ ({ stats: { errors: 0 }, lookup: async (/** @type {string} */ ip) => { looked.push(ip); return { country: 'TR', timezone: '', continent: 'AS' }; } });
  const api = new GatewayApi({ config, routes, jwt: null, logger: silentLog, geo });
  const app = await api.build();
  await app.ready();
  return { app, api, looked };
}

/** @type {Awaited<ReturnType<typeof buildApp>>} */ let untrusted;
/** @type {Awaited<ReturnType<typeof buildApp>>} */ let trusted;
/** @type {Awaited<ReturnType<typeof buildApp>>} */ let twoProxies;

before(async () => {
  await listen(echo);
  untrusted = await buildApp([]);
  trusted = await buildApp(['127.0.0.1']);
  twoProxies = await buildApp(['127.0.0.1', '10.0.0.0/24']);
  for (const { app } of [untrusted, trusted, twoProxies]) await app.listen({ port: 0, host: '127.0.0.1' });
});
after(async () => {
  await untrusted.app.close(); untrusted.api.destroy();
  await trusted.app.close(); trusted.api.destroy();
  await twoProxies.app.close(); twoProxies.api.destroy();
  echo.close();
});

test('no TRUSTED_PROXIES (default): an inbound X-Request-Id and traceparent from the client are discarded', async () => {
  const res = await untrusted.app.inject({ url: '/files/x', headers: { 'x-request-id': 'client-supplied-id', traceparent: VALID_TRACEPARENT } });
  assert.equal(res.statusCode, 200, res.body);
  const upstream = res.json().headers;
  assert.notEqual(upstream['x-request-id'], 'client-supplied-id', 'the client cannot set the request id the gateway logs and forwards');
  assert.notEqual(upstream.traceparent.split('-')[1], TRACE_ID, 'the client cannot splice itself into an arbitrary trace');
  assert.match(upstream.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/, 'a fresh, well-formed traceparent is generated instead');
  // The gateway is internally consistent: what it logs/echoes to the client is what it sent upstream.
  assert.equal(res.headers['x-request-id'], upstream['x-request-id']);
  assert.equal(res.headers.traceparent, upstream.traceparent);
});

test('from a listed proxy: a well-formed inbound X-Request-Id and traceparent are honoured', async () => {
  const res = await trusted.app.inject({ url: '/files/x', headers: { 'x-request-id': 'edge-proxy-req-42', traceparent: VALID_TRACEPARENT } });
  assert.equal(res.statusCode, 200, res.body);
  const upstream = res.json().headers;
  assert.equal(upstream['x-request-id'], 'edge-proxy-req-42', 'trusted request id is forwarded unchanged');
  assert.equal(res.headers['x-request-id'], 'edge-proxy-req-42', 'and echoed back to the caller');
  const [, traceId, spanId] = upstream.traceparent.split('-');
  assert.equal(traceId, TRACE_ID, 'the trusted trace is continued: same trace-id all the way to the upstream');
  assert.notEqual(spanId, '00f067aa0ba902b7', 'but the gateway mints its own span id for its own hop, never reusing the caller’s');
  assert.equal(res.headers.traceparent, upstream.traceparent, 'gateway and upstream agree on the trace it propagated');
});

test('from a listed proxy: a malformed or injected X-Request-Id is still rejected, not blindly trusted', async () => {
  for (const bad of ['', 'has a space', 'line\ninjection', 'a'.repeat(500)]) {
    const res = await trusted.app.inject({ url: '/files/x', headers: { 'x-request-id': bad } });
    assert.equal(res.statusCode, 200, res.body);
    const got = res.json().headers['x-request-id'];
    assert.notEqual(got, bad, `rejected: ${JSON.stringify(bad)}`);
    assert.match(String(got), /^[\x21-\x7e]{1,128}$/, 'a syntactically safe id is generated instead');
  }
});

test('from a listed proxy: a malformed or reserved traceparent falls back to a fresh trace, not a crash', async () => {
  for (const bad of ['not-a-traceparent', '00-00000000000000000000000000000000-00f067aa0ba902b7-01', '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01']) {
    const res = await trusted.app.inject({ url: '/files/x', headers: { traceparent: bad } });
    assert.equal(res.statusCode, 200, res.body);
    const upstream = res.json().headers.traceparent;
    assert.match(upstream, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/, `well-formed fallback for input ${JSON.stringify(bad)}`);
  }
});

test('both trust settings still work end to end: request completes, upstream sees the route it should', async () => {
  for (const { app } of [untrusted, trusted]) {
    const res = await app.inject({ url: '/files/y' });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(res.json().headers['x-request-id']);
    assert.match(res.json().headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  }
});

/** @typedef {{ client: string, chain: string, host: string, proto: string }} Seen */
/** The forwarding headers an upstream receives, for a plain request. @param {typeof untrusted} gw @param {Record<string, string>} headers @returns {Promise<Seen>} */
async function overHttp(gw, headers) {
  const res = await gw.app.inject({ url: '/geo/x', headers: { host: 'gw.test.local', ...headers }, remoteAddress: '127.0.0.1' });
  assert.equal(res.statusCode, 200, res.body);
  const h = res.json().headers;
  assert.equal(gw.looked.at(-1), h['x-client-ip'], 'X-Geo-* describes the same address');
  return seen(h);
}

/** The same for a WebSocket handshake, which the gateway reads without Fastify. @param {typeof untrusted} gw @param {Record<string, string>} headers @returns {Promise<Seen>} */
async function overWebSocket(gw, headers) {
  const { port } = /** @type {import('node:net').AddressInfo} */ (gw.app.server.address());
  const answer = await new Promise((resolve, reject) => {
    let buf = '';
    const s = connect(port, '127.0.0.1', () => s.write(`GET /ws/x HTTP/1.1\r\nHost: gw.test.local\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`));
    s.on('data', (c) => { buf += c; });
    s.on('end', () => { s.destroy(); resolve(buf); });
    s.on('error', reject);
  });
  assert.match(answer, /^HTTP\/1.1 403 /);
  return seen(JSON.parse(/\{.*\}/s.exec(answer)?.[0] ?? '{}').headers);
}

/** @param {Record<string, string|undefined>} h @returns {Seen} */
function seen(h) {
  assert.equal(h['x-real-ip'], h['x-client-ip']);
  for (const name of ['forwarded', 'x-forwarded-port', 'x-forwarded-server']) assert.equal(h[name], undefined, `${name} from the client is dropped`);
  return { client: h['x-client-ip'] ?? '', chain: h['x-forwarded-for'] ?? '', host: h['x-forwarded-host'] ?? '', proto: h['x-forwarded-proto'] ?? '' };
}

for (const [kind, ask] of /** @type {const} */ ([['HTTP', overHttp], ['WebSocket', overWebSocket]])) {
  const noise = { forwarded: 'for=6.6.6.6', 'x-forwarded-port': '1', 'x-forwarded-server': 'x', 'x-real-ip': '6.6.6.6', 'x-client-ip': '6.6.6.6' };
  const direct = { client: '127.0.0.1', chain: '127.0.0.1', host: 'gw.test.local', proto: 'http' };

  test(`${kind}: without a proxy every forwarding header of the client is ignored`, async () => {
    assert.deepEqual(await ask(untrusted, { 'x-forwarded-for': '6.6.6.6', 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https', ...noise }), direct);
  });

  test(`${kind}: the client is the entry the outermost trusted proxy appended, whatever the client wrote before it, and the upstream is told the client only`, async () => {
    const extra = { 'x-forwarded-host': 'shop.example', 'x-forwarded-proto': 'https', ...noise };
    const at = { host: 'shop.example', proto: 'https' };
    assert.deepEqual(await ask(trusted, { 'x-forwarded-for': '203.0.113.9', ...extra }), { client: '203.0.113.9', chain: '203.0.113.9', ...at });
    assert.deepEqual(await ask(trusted, { 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.9', ...extra }), { client: '203.0.113.9', chain: '203.0.113.9', ...at });
    assert.deepEqual(await ask(twoProxies, { 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 10.0.0.4', ...extra }), { client: '203.0.113.9', chain: '203.0.113.9', ...at });
    assert.deepEqual(await ask(trusted, { 'x-forwarded-for': '6.6.6.6, [2001:db8::1]:4711', ...extra }), { client: '2001:db8::1', chain: '2001:db8::1', ...at });
  });

  test(`${kind}: a request that was not forwarded by a listed proxy falls back to the socket address and loses the other headers`, async () => {
    const extra = { 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https', ...noise };
    assert.deepEqual(await ask(trusted, extra), direct);
    assert.deepEqual(await ask(trusted, { 'x-forwarded-for': '6.6.6.6, unknown', ...extra }), direct);
    assert.deepEqual(await ask(trusted, { 'x-forwarded-for': '6.6.6.6, ', ...extra }), direct);
  });
}

test('the local rate limit cannot be reset by writing another address in front of the chain', async () => {
  const codes = [];
  for (const forged of ['1.1.1.1', '2.2.2.2', '3.3.3.3']) codes.push((await trusted.app.inject({ url: '/tight/x', headers: { 'x-forwarded-for': `${forged}, 203.0.113.50` } })).statusCode);
  assert.deepEqual(codes, [200, 200, 429]);
  assert.equal((await trusted.app.inject({ url: '/tight/x', headers: { 'x-forwarded-for': '203.0.113.51' } })).statusCode, 200, 'another client has its own');
});

/**
 * The table atc-service-core's own suite runs too: this gateway's copy of the rules must agree with it.
 * @type {{ requests: { name: string, trustedProxies: string[], peer: string, headers: Record<string, string>, expect: { ip: string, host: string, protocol: string } }[] }}
 */
const CASES = JSON.parse(readFileSync(new URL('./fixtures/proxy-cases.json', import.meta.url), 'utf8'));

/** A handshake from a peer address no loopback socket can have, handed to the server's upgrade listener. @param {typeof untrusted} gw @param {string} peer @param {Record<string, string>} headers @returns {Promise<Record<string, string>>} */
function handshakeFrom(gw, peer, headers) {
  return new Promise((resolve) => {
    let answer = '';
    const socket = /** @type {any} */ (new Duplex({ read() {}, write(chunk, _enc, cb) { answer += chunk; cb(); }, final(cb) { cb(); resolve(JSON.parse(/\{.*\}/s.exec(answer)?.[0] ?? '{}').headers); } }));
    socket.remoteAddress = peer;
    const raw = new IncomingMessage(socket);
    Object.assign(raw, { method: 'GET', url: '/ws/x', headers: { host: 'real.test', connection: 'Upgrade', upgrade: 'websocket', ...headers } });
    gw.app.server.emit('upgrade', raw, socket, Buffer.alloc(0));
  });
}

for (const c of CASES.requests) {
  test(`proxy case, HTTP and WebSocket: ${c.name}`, async (t) => {
    const gw = await buildApp(c.trustedProxies);
    t.after(async () => { await gw.app.close(); gw.api.destroy(); });
    const res = await gw.app.inject({ url: '/geo/x', headers: { host: 'real.test', ...c.headers }, remoteAddress: c.peer });
    assert.equal(res.statusCode, 200, res.body);
    for (const h of [res.json().headers, await handshakeFrom(gw, c.peer, c.headers)]) {
      assert.deepEqual([h['x-client-ip'], h['x-real-ip'], h['x-forwarded-for'], h['x-forwarded-host'], h['x-forwarded-proto']], [c.expect.ip, c.expect.ip, c.expect.ip, c.expect.host, c.expect.protocol]);
    }
  });
}

const CORE_TABLE = new URL('../../atc-service-core/test/fixtures/proxy-cases.json', import.meta.url);
test('the case table is byte for byte the one in atc-service-core', { skip: !existsSync(CORE_TABLE) && 'atc-service-core is not checked out next to this repository' }, () => {
  assert.equal(readFileSync(new URL('./fixtures/proxy-cases.json', import.meta.url), 'utf8'), readFileSync(CORE_TABLE, 'utf8'));
});
