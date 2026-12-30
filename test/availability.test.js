import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Application } from '../src/application.js';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RouteTable } from '../src/route-table.js';
import { UpstreamPool } from '../src/upstream-pool.js';
import { routesEnv, silentLog, testConfig } from './helpers.js';

process.env.ALLOW_INSECURE_URLS = 'true'; // reloads read routes.json against process.env

const dir = mkdtempSync(join(tmpdir(), 'gateway-availability-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** @param {import('node:net').Server} s */
const portOf = (s) => /** @type {import('node:net').AddressInfo} */ (s.address()).port;
/** @param {import('node:net').Server} s */
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(undefined)));

/** @param {object[]} routes @param {Record<string, string>} [env] */
async function gateway(routes, env = {}) {
  const api = new GatewayApi({ config: testConfig({ UPSTREAM_HEALTH_INTERVAL_MS: '0', UPSTREAM_COOLDOWN_MS: '60000', ...env }), routes: RouteTable.parse({ routes }, routesEnv), jwt: null, logger: silentLog });
  const app = await api.build();
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { api, app, port: portOf(app.server), close: async () => { await app.close(); api.destroy(); } };
}

/** Opens a route's only breaker with its cooldown over, so the next request is the half-open probe. @param {GatewayApi} api @param {string} id */
function due(api, id) {
  const u = /** @type {UpstreamPool} */ (api.pools.get(id)).upstreams[0];
  u.recordFailure(1, 0, 0);
  assert.equal(u.state, 'open');
  return u;
}

test('breaker: a probe released without a verdict makes the next request the probe; a stale or foreign release changes nothing', () => {
  const pool = new UpstreamPool(['http://a:1'], { connectTimeoutMs: 100, cooldownMs: 1000, breakerThreshold: 1 });
  const [a] = pool.upstreams;
  pool.fail(a, { kind: 'ordinary' }, { now: 0 });
  const first = pool.next({ now: 1000, failFast: true });
  assert.equal(first?.attempt.kind, 'probe');
  assert.equal(pool.next({ now: 9_999, failFast: true }), undefined, 'one probe at a time');
  pool.release(a, { kind: 'ride-along' });
  assert.equal(a.state, 'half-open', 'a ride-along has nothing to give back');
  /** @type {import('../src/upstream-pool.js').Transition[]} */
  const seen = [];
  pool.release(a, /** @type {any} */ (first).attempt, { onTransition: (_u, t) => seen.push(t) });
  assert.deepEqual([a.state, seen], ['open', [{ from: 'half-open', to: 'open' }]]);
  const second = pool.next({ now: 1001, failFast: true });
  assert.equal(second?.attempt.kind, 'probe', 'no new cooldown: nothing was learned about the upstream');
  pool.release(a, /** @type {any} */ (first).attempt);
  assert.equal(a.state, 'half-open', 'the first episode is over; its release cannot end the second');
  pool.succeed(a, /** @type {any} */ (second).attempt);
  assert.equal(a.state, 'closed');
  pool.release(a, /** @type {any} */ (second).attempt);
  assert.equal(a.state, 'closed');
  pool.destroy();
});

test('breaker: a client that leaves, stalls or sends too much during the probe does not leave the route at 503', async (t) => {
  /** @type {() => void} */ let reached = () => {};
  const up = createServer((req, res) => { if (req.method === 'POST') { req.resume(); reached(); return; } if (req.url === '/w/hold') return reached(); res.end('ok'); });
  await listen(up);
  const gw = await gateway([{ id: 'w', pathPrefix: '/w/', upstreams: [`http://127.0.0.1:${portOf(up)}`], failFast: true, bodyLimit: 1024 }], { BODY_IDLE_TIMEOUT_MS: '100' });
  t.after(async () => { up.closeAllConnections(); up.close(); await gw.close(); });

  /** @param {string} head @param {boolean} leave @returns {Promise<string>} */
  const send = (head, leave) => new Promise((resolve) => {
    let answer = '';
    const s = connect(gw.port, '127.0.0.1', () => s.write(head));
    if (leave) reached = () => s.destroy();
    s.on('data', (c) => { answer += c; });
    s.on('error', () => {});
    s.on('close', () => resolve(answer));
  });
  const chunk = `800\r\n${'x'.repeat(2048)}\r\n`;
  for (const [what, head, leave, status] of /** @type {const} */ ([
    ['leaves before the answer', 'GET /w/hold HTTP/1.1\r\nHost: x\r\n\r\n', true, null],
    ['leaves during the upload', 'POST /w/x HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\npartial', true, null],
    ['stalls during the upload', 'POST /w/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 100\r\n\r\npartial', false, 408],
    ['sends more than the limit', `POST /w/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n${chunk}`, false, 413],
  ])) {
    const u = due(gw.api, 'w');
    reached = () => {};
    const settled = new Promise((resolve) => {
      const release = UpstreamPool.prototype.release;
      const pool = /** @type {UpstreamPool} */ (gw.api.pools.get('w'));
      pool.release = (...args) => { release.apply(pool, args); resolve(undefined); };
    });
    const answer = await send(head, leave);
    if (status) assert.match(answer, new RegExp(`^HTTP/1.1 ${status} `), what);
    await Promise.race([settled, new Promise((_r, reject) => { setTimeout(() => reject(new Error(`the probe was never released: client ${what}`)), 2_000).unref(); })]);
    assert.equal(u.state, 'open', what);
    const next = await fetch(`http://127.0.0.1:${gw.port}/w/ok`);
    assert.deepEqual([next.status, await next.text(), u.state], [200, 'ok', 'closed'], `the next request is the probe and closes the breaker (client ${what})`);
  }
});

test('breaker: a client that uses up the timeout with a slow upload does not open the breaker, an upstream that stops reading does', async (t) => {
  let reading = true;
  const up = createServer((req) => { if (reading) req.resume(); });
  await listen(up);
  const gw = await gateway([{ id: 'w', pathPrefix: '/w/', upstreams: [`http://127.0.0.1:${portOf(up)}`], timeoutMs: 300, bodyLimit: 200_000_000 }]);
  t.after(async () => { up.closeAllConnections(); up.close(); await gw.close(); });
  const u = /** @type {UpstreamPool} */ (gw.api.pools.get('w')).upstreams[0];

  /** @param {(s: import('node:net').Socket) => void} write @returns {Promise<string>} */
  const upload = (write) => new Promise((resolve) => {
    let answer = '';
    const s = connect(gw.port, '127.0.0.1', () => { s.write('POST /w/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: 100000000\r\n\r\n'); write(s); });
    s.on('data', (c) => { answer += c; s.destroy(); });
    s.on('error', () => {});
    s.on('close', () => resolve(answer));
  });
  assert.match(await upload((s) => s.write('a few bytes, then nothing')), /^HTTP\/1.1 504 /);
  assert.equal(u.state, 'closed', 'the upstream took everything it was given');
  reading = false;
  assert.match(await upload((s) => { for (let i = 0; i < 40; i++) s.write(Buffer.alloc(1_000_000)); }), /^HTTP\/1.1 504 /);
  assert.equal(u.state, 'open', 'the upstream held the upload back');
});

test('breaker: a WebSocket client that leaves during the handshake probe hands the probe back; an unsendable header ends in 500, not in a crash', async (t) => {
  /** @type {() => void} */ let reached = () => {};
  const up = createServer((_req, res) => res.end('ok'));
  up.on('upgrade', (_req, socket) => { socket.on('error', () => {}); reached(); });
  await listen(up);
  const gw = await gateway([{ id: 'w', pathPrefix: '/w/', upstreams: [`http://127.0.0.1:${portOf(up)}`], websocket: true, failFast: true }]);
  t.after(async () => { up.closeAllConnections(); up.close(); await gw.close(); });
  const pool = /** @type {UpstreamPool} */ (gw.api.pools.get('w'));
  const u = due(gw.api, 'w');
  const connected = gw.api.ws.connect.bind(gw.api.ws);
  /** @type {Promise<{ status: number }>|undefined} */ let outcome;
  gw.api.ws.connect = (o, hooks) => (outcome = connected(o, hooks));
  await new Promise((resolve) => {
    const s = connect(gw.port, '127.0.0.1', () => s.write('GET /w/x HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
    reached = () => s.destroy();
    s.on('close', resolve);
  });
  assert.equal((await outcome)?.status, 499);
  assert.equal(u.state, 'open', 'due for the next probe, not stuck half-open');

  let written = '';
  const socket = /** @type {any} */ ({ destroyed: false, on() {}, once() {}, off() {}, read() {}, resume() {}, destroy() {}, end(/** @type {string} */ s) { written += s; } });
  const request = /** @type {any} */ ({ headers: {}, ip: '127.0.0.1', protocol: 'http', hostname: 'x', id: 'r1', method: 'GET', url: '/w/x', trace: 'tr' });
  let closed = 0;
  const r = await connected({ request, socket, head: Buffer.alloc(0), route: gw.api.routes.routes[0], pool, extra: { 'x-user-email': 'ş@example.com' }, timeoutMs: 1000 }, { onBreakerTransition() {}, onUpstreamError() {}, onClose() { closed += 1; } });
  assert.deepEqual([r.status, closed, u.state], [500, 1, 'open']);
  assert.match(written, /^HTTP\/1.1 500 /);
});

test('UPSTREAM_CONNECT_TIMEOUT_MS bounds the TLS handshake, for requests, WebSocket handshakes and health probes', async (t) => {
  /** @type {Set<import('node:net').Socket>} */
  const held = new Set();
  const silent = createTcpServer((s) => { held.add(s); s.on('error', () => {}); }); // accepts TCP, never answers the ClientHello
  await listen(silent);
  const gw = await gateway([{ id: 'w', pathPrefix: '/w/', upstreams: [`https://127.0.0.1:${portOf(silent)}`], websocket: true, timeoutMs: 20_000 }], { UPSTREAM_CONNECT_TIMEOUT_MS: '150' });
  t.after(async () => { for (const s of held) s.destroy(); silent.close(); await gw.close(); });
  const signal = AbortSignal.timeout(5_000); // without the bound the answer takes the route's 20 s
  const res = await fetch(`http://127.0.0.1:${gw.port}/w/a`, { signal });
  assert.deepEqual([res.status, (await res.json()).error.code], [502, 'UPSTREAM_UNREACHABLE']);
  const answer = await new Promise((resolve, reject) => {
    let buf = '';
    const s = connect(gw.port, '127.0.0.1', () => s.write('GET /w/x HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
    signal.addEventListener('abort', () => { s.destroy(); reject(new Error('the handshake was not bounded')); });
    s.on('data', (c) => { buf += c; });
    s.on('close', () => resolve(buf));
  });
  assert.match(answer, /^HTTP\/1.1 502 .*UPSTREAM_UNREACHABLE/s);
  const u = /** @type {UpstreamPool} */ (gw.api.pools.get('w')).upstreams[0];
  assert.equal(await Promise.race([u.probe('/health', 60_000), new Promise((r) => { signal.addEventListener('abort', () => r('unbounded')); })]), false);
});

test('UPSTREAM_CONNECT_TIMEOUT_MS does not cut a slow answer on a connection that is up, new or reused', async (t) => {
  const up = createServer((_req, res) => { setTimeout(() => res.end('slow'), 250); });
  await listen(up);
  const gw = await gateway([{ id: 'w', pathPrefix: '/w/', upstreams: [`http://127.0.0.1:${portOf(up)}`] }], { UPSTREAM_CONNECT_TIMEOUT_MS: '100' });
  t.after(async () => { up.closeAllConnections(); up.close(); await gw.close(); });
  for (let i = 0; i < 2; i++) assert.equal(await (await fetch(`http://127.0.0.1:${gw.port}/w/a`)).text(), 'slow');
});

test('reload: a changed jwt block is applied with the routes, an unchanged one keeps its verifier, a removed one goes', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  const up = createServer((req, res) => (req.url === '/jwks' ? res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] })) : res.end(String(req.headers['x-user-id']))));
  await listen(up);
  const origin = `http://127.0.0.1:${portOf(up)}`;
  const file = join(dir, 'jwt.json');
  /** @param {string|null} audience */
  const write = (audience) => writeFileSync(file, JSON.stringify({ routes: [{ id: 'x', pathPrefix: '/x/', upstreams: [origin], ...(audience ? { auth: 'user' } : {}) }], ...(audience ? { jwt: { jwksUrl: `${origin}/jwks`, issuer: 'https://auth.test', audience } } : {}) }));
  /** @param {string} audience */
  const bearer = async (audience) => ({ authorization: `Bearer ${await new SignJWT({ sid: 's1' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject('u1').setIssuer('https://auth.test').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey)}` });
  write(null);
  const application = new Application(testConfig({ ROUTES_FILE: file }), RouteTable.load(file));
  const app = await application.api.build();
  t.after(async () => { await app.close(); application.api.destroy(); up.close(); });

  write('shop');
  await application.reload(silentLog);
  assert.equal((await app.inject({ url: '/x/a', headers: await bearer('shop') })).body, 'u1', 'a jwt block that arrives with a reload works');
  const verifier = application.api.jwt;
  await application.reload(silentLog);
  assert.equal(application.api.jwt, verifier, 'unchanged settings keep the cached keys');
  write('admin');
  await application.reload(silentLog);
  assert.equal((await app.inject({ url: '/x/a', headers: await bearer('shop') })).statusCode, 401, 'a token for the former audience is refused');
  assert.equal((await app.inject({ url: '/x/a', headers: await bearer('admin') })).body, 'u1');
  write(null);
  await application.reload(silentLog);
  assert.equal(application.api.jwt, null);
});
