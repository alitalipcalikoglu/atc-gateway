import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { GatewayApi } from '../src/http/gateway-api.js';
import { LogFields } from '../src/log-fields.js';
import { RouteTable } from '../src/route-table.js';
import { routesEnv, testConfig } from './helpers.js';

const ID = 'fil_0mabcdefg0123456789abcdef';

/** @param {import('node:net').Server} server */
const portOf = (server) => /** @type {import('node:net').AddressInfo} */ (server.address()).port;

test('access log: the configured prefix and generated ids of a path, for requests and WebSocket handshakes; nothing of a path no route matched', async (t) => {
  const up = createServer((_req, res) => res.end('ok'));
  up.on('upgrade', (_req, socket) => { socket.on('error', () => {}); socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); });
  await new Promise((r) => up.listen(0, '127.0.0.1', () => r(undefined)));
  const api = new GatewayApi({ config: testConfig({ UPSTREAM_HEALTH_INTERVAL_MS: '0', LOG_LEVEL: 'trace' }), routes: RouteTable.parse({ routes: [{ id: 'n', pathPrefix: '/n/', upstreams: [`http://127.0.0.1:${portOf(up)}`], websocket: true }] }, routesEnv), jwt: null });
  const app = await api.build();
  // The gateway's own logger, as in production; only its output is caught.
  const stream = Object.getOwnPropertySymbols(app.log).find((s) => s.description === 'pino.stream');
  assert.ok(stream, 'the logger has a stream');
  const writes = t.mock.method(/** @type {any} */ (app.log)[stream], 'write', () => true).mock;
  await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => { await app.close(); api.destroy(); up.closeAllConnections(); up.close(); });

  await app.inject({ url: '/n/v1/unsubscribe/SECRET?mail=secret@example.com' });
  await app.inject({ url: `/n/v1/files/${ID}/SECRET` });
  await app.inject({ url: '/nowhere/SECRET?q=SECRET' });
  assert.equal((await app.inject({ url: '/n/a%2fb/SECRET' })).statusCode, 400);
  assert.equal((await app.inject({ url: '/%zz/SECRET' })).statusCode, 400); // Fastify's own answer, without an access line
  await new Promise((resolve, reject) => {
    const s = connect(portOf(app.server), '127.0.0.1', () => s.write('GET /n/rooms/SECRET?ticket=SECRET HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'));
    s.on('error', reject);
    s.on('close', resolve);
    s.resume();
  });
  app.log.error({ err: new Error('Reply already sent in "/n/SECRET?t=SECRET"') });

  const text = writes.calls.map((/** @type {any} */ c) => String(c.arguments[0])).join('');
  assert.doesNotMatch(text, /secret/i);
  const paths = text.trim().split('\n').map((/** @type {string} */ line) => JSON.parse(line)).filter((/** @type {any} */ l) => l.msg === 'access').map((/** @type {any} */ l) => l.path);
  assert.deepEqual(paths, ['/n/…', `/n/…/${ID}/…`, '(no route)', '(no route)', '/n/…']);
});

test('LogFields.path: the prefix of an exact route, with or without its slash, and segments that only look like an id', () => {
  /** @type {[string|null, string, string][]} */
  const cases = [
    ['/', '/', '/'],
    ['/', '/a@example.com', '/…'],
    ['/feed.xml', '/feed.xml', '/feed.xml'],
    ['/api/', '/api', '/api/'],
    ['/api/', `/api/${ID}`, `/api/${ID}`],
    ['/api/', `/api/${ID}x/${ID.toUpperCase()}`, '/api/…'],
    ['/api', '/api//x/../y', '/api/…'],
    [null, `/x/${ID}`, '(no route)'],
  ];
  for (const [pathPrefix, path, shown] of cases) assert.equal(LogFields.path(pathPrefix === null ? undefined : { pathPrefix }, path), shown, path);
});

test('LogFields: errors reach the log without URLs, addresses, JSON input or unknown properties, at any depth', () => {
  const inner = Object.assign(new Error('connect to redis://user:SECRET@cache.example:6379/0 failed'), { code: 'ECONNREFUSED', body: 'SECRET' });
  const { fields, msg } = LogFields.call({ err: new Error('for SECRET@example.com', { cause: inner }), nested: [{ failure: new AggregateError([inner], 'GET https://a.example/SECRET') }] });
  assert.doesNotMatch(JSON.stringify({ fields, msg }), /SECRET/);
  assert.match(JSON.stringify(fields), /ECONNREFUSED/);
  assert.match(JSON.stringify(fields), /redis:\/\/cache\.example:6379\//);
  let parse = '';
  try { JSON.parse(`{"key": SECRET, "more": "${'x'.repeat(50)}"}`); } catch (err) { parse = String(err); }
  assert.match(parse, /SECRET|S/);
  assert.doesNotMatch(LogFields.text(parse), /SECRET/);
});
