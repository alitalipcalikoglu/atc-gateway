import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RouteTable } from '../src/route-table.js';
import { routesEnv, silentLog, testConfig } from './helpers.js';

/** @typedef {import('node:net').Socket} Socket */

const HANDSHAKE = 'GET /w/x HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n';
const ACCEPT = 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n';

/** @param {import('node:net').Server} server */
const portOf = (server) => /** @type {import('node:net').AddressInfo} */ (server.address()).port;

/** A gateway with one WebSocket route to an upstream whose upgraded sockets `onUpgrade` handles. @param {import('node:test').TestContext} t @param {(socket: Socket) => void} onUpgrade */
async function tunnel(t, onUpgrade) {
  /** @type {Set<Socket>} */ const sockets = new Set();
  const up = createServer((_req, res) => res.end('ok'));
  up.on('upgrade', (_req, /** @type {Socket} */ socket) => { sockets.add(socket); socket.on('error', () => {}); onUpgrade(socket); });
  await new Promise((r) => up.listen(0, '127.0.0.1', () => r(undefined)));
  const api = new GatewayApi({ config: testConfig({ UPSTREAM_HEALTH_INTERVAL_MS: '0' }), routes: RouteTable.parse({ routes: [{ id: 'w', pathPrefix: '/w/', upstreams: [`http://127.0.0.1:${portOf(up)}`], websocket: true }] }, routesEnv), jwt: null, logger: silentLog });
  const app = await api.build();
  await app.listen({ port: 0, host: '127.0.0.1' });
  /** @param {import('node:net').NetConnectOpts & import('node:net').SocketConstructorOpts} [o] */
  const client = (o) => {
    const s = connect(o ?? { port: portOf(app.server), host: '127.0.0.1' });
    sockets.add(s);
    s.on('error', () => {});
    s.write(HANDSHAKE);
    return s;
  };
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await app.close(); api.destroy(); } };
  t.after(async () => { for (const s of sockets) s.destroy(); await stop(); up.close(); });
  return { api, app, client, stop };
}

/** Resolves once `check` holds. @param {() => boolean} check @param {string} what */
async function until(check, what) {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`never: ${what}`);
    await new Promise((r) => { setTimeout(r, 1); });
  }
}

/** A promise that fails instead of hanging. @template T @param {Promise<T>} p @param {string} what @param {number} [ms] @returns {Promise<T>} */
const within = (p, what, ms = 5_000) => Promise.race([p, new Promise((_r, reject) => { setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms).unref(); })]);

const SIZE = 8 * 1024 * 1024;

/**
 * Sends from the upstream until the gateway itself holds bytes for a client that does not read, then
 * hangs up; resolves with the number sent once the gateway has seen that end.
 * @param {Awaited<ReturnType<typeof tunnel>>} s @param {() => Socket|undefined} upstream
 */
async function fillAndHangUp(s, upstream) {
  await until(() => s.api.ws.size === 1, 'the tunnel opened');
  const [entry] = s.api.ws.open;
  const socket = /** @type {Socket} */ (upstream());
  const tunnelled = /** @type {Socket} */ (entry.upstream);
  const before = tunnelled.bytesRead;
  let sent = 0;
  while (entry.client.writableLength === 0) {
    // One small chunk at a time, each taken by the gateway before the next: with more on the way it would
    // stop reading from the upstream, and its end would stay unseen behind that.
    sent += 16_384;
    socket.write(Buffer.alloc(16_384, 'x'));
    await until(() => tunnelled.bytesRead - before >= sent, 'the gateway took the chunk');
  }
  socket.end();
  await until(() => entry.upstream.readableEnded, 'the gateway saw the upstream end');
  return sent;
}

test('websocket: everything the upstream sent before it hung up reaches a client that reads late', async (t) => {
  /** @type {Socket|undefined} */ let upstream;
  const s = await tunnel(t, (socket) => { upstream = socket; socket.write(ACCEPT); });
  const client = s.client();
  client.pause();
  const sent = await fillAndHangUp(s, () => upstream);
  let received = 0;
  client.on('data', (c) => { received += c.length; });
  client.resume();
  await within(new Promise((r) => client.once('close', r)), 'the end of the stream');
  assert.equal(received - ACCEPT.length, sent + 'via: 1.1 atc-gateway\r\nx-request-id: \r\n'.length + 36);
  await until(() => s.api.ws.size === 0, 'the tunnel closed');
});

test('websocket: everything a client sent before it hung up reaches a slow upstream, and the answer to it comes back', async (t) => {
  let received = 0;
  const s = await tunnel(t, (socket) => {
    socket.write(ACCEPT);
    socket.pause();
    setTimeout(() => { socket.on('data', (c) => { received += c.length; }); socket.resume(); }, 200);
    socket.once('end', () => socket.end('goodbye'));
  });
  const client = s.client({ port: portOf(s.app.server), allowHalfOpen: true });
  let answer = '';
  client.on('data', (c) => { answer += c; });
  await until(() => answer.includes('101'), 'the handshake');
  client.end(Buffer.alloc(SIZE, 'y'));
  await within(new Promise((r) => client.once('end', r)), 'the upstream end');
  assert.equal(received, SIZE);
  assert.match(answer, /goodbye$/);
  await until(() => s.api.ws.size === 0, 'the tunnel closed');
});

test('websocket: a half-closed tunnel whose other end neither reads nor hangs up is cut after the limit', async (t) => {
  /** @type {Socket|undefined} */ let upstream;
  const s = await tunnel(t, (socket) => { upstream = socket; socket.write(ACCEPT); });
  s.api.ws.halfCloseMs = 150;
  s.client({ port: portOf(s.app.server), allowHalfOpen: true }).pause();
  await fillAndHangUp(s, () => upstream);
  assert.equal(s.api.ws.size, 1, 'what it holds is not thrown away at once');
  await until(() => s.api.ws.size === 0, 'the tunnel was cut');
  assert.equal(s.api.inflight.get('w') ?? 0, 0, 'its slot on the route is free');
});

test('websocket: shutdown ends in time with a half-closed tunnel, a waiting handshake and a refused client that stays', async (t) => {
  let waiting = 0;
  /** @type {Socket|undefined} */ let upstream;
  const s = await tunnel(t, (socket) => {
    if (waiting++ > 0) return; // the second handshake is never answered
    upstream = socket;
    socket.write(ACCEPT);
  });
  /** @type {import('node:net').NetConnectOpts & { port: number }} */
  const stay = { port: portOf(s.app.server), allowHalfOpen: true };
  s.client(stay).pause();
  await fillAndHangUp(s, () => upstream);
  const second = s.client(stay);
  let answer = '';
  second.on('data', (c) => { answer += c; });
  await until(() => waiting === 2, 'the second handshake arrived');
  const refused = connect(stay);
  t.after(() => refused.destroy());
  refused.on('error', () => {});
  let refusal = '';
  refused.on('data', (c) => { refusal += c; });
  refused.write(HANDSHAKE.replace('/w/x', '/nowhere'));
  await until(() => refusal.includes('NOT_FOUND'), 'the refusal');
  await within(s.stop(), 'shutdown');
  assert.match(answer, /^HTTP\/1.1 503 .*SHUTTING_DOWN/s);
});

test('websocket: an upstream that declines the handshake and never ends its answer does not hold the client past timeoutMs', async (t) => {
  const s = await tunnel(t, (socket) => { socket.write('HTTP/1.1 403 Forbidden\r\ncontent-length: 10\r\n\r\nno'); });
  s.api.routes.routes[0].timeoutMs = 200;
  const client = s.client();
  client.resume();
  await within(new Promise((r) => client.once('close', r)), 'the refusal');
  assert.equal(s.api.inflight.get('w') ?? 0, 0);
});
