import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { after, before, test } from 'node:test';
import Fastify from 'fastify';
import { ConfigError } from '../src/config.js';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RouteTable } from '../src/route-table.js';
import { routesEnv, silentLog, testConfig } from './helpers.js';

/** @typedef {{ status: number, body: string }} Answer */

/** What the upstream resolved, in its own router's terms. @type {string[]} */
let reached = [];
/** Answers of the retry endpoint, first to last. @type {number[]} */
let answers = [];
const upstream = Fastify();
for (const [method, url] of /** @type {const} */ ([
  ['POST', '/v1/users'], ['GET', '/v1/users'], ['POST', '/v1/users/'], ['POST', '/v1/users/:id/anonymize'], ['POST', '/v1/auth/login'], ['GET', '/'], ['GET', '/ws'],
])) {
  upstream.route({ method, url, handler: async (request, reply) => {
    reached.push(`${method} ${url}`);
    return reply.code(answers.shift() ?? 200).send({ route: url, url: request.url });
  } });
}
upstream.server.on('upgrade', (req, socket) => {
  reached.push(`UPGRADE ${req.url}`);
  socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
});

/** @type {string} */
let origin;
before(async () => { origin = await upstream.listen({ port: 0, host: '127.0.0.1' }); });
after(async () => { await upstream.close(); });

/** @param {object[]} routes */
const parse = (routes) => RouteTable.parse({ routes: routes.map((r, i) => ({ id: `r${i}`, upstreams: [origin], ...r })) }, routesEnv);

/**
 * Runs `fn` against a listening gateway; the request line is written to the socket as given, so no
 * client library normalises the path.
 * @param {object[]} routes
 * @param {(raw: (method: string, target: string, headers?: string) => Promise<Answer>) => Promise<void>} fn
 */
async function withGateway(routes, fn) {
  const api = new GatewayApi({ config: testConfig({ UPSTREAM_HEALTH_INTERVAL_MS: '0' }), routes: parse(routes), jwt: null, logger: silentLog });
  const app = await api.build();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = /** @type {import('node:net').AddressInfo} */ (app.server.address());
  reached = [];
  answers = [];
  try {
    await fn((method, target, headers = 'Connection: close\r\n') => new Promise((resolve, reject) => {
      const s = connect(port, '127.0.0.1', () => s.write(`${method} ${target} HTTP/1.1\r\nHost: gw.test.local\r\n${method === 'POST' ? 'Content-Length: 0\r\n' : ''}${headers}\r\n`));
      let text = '';
      s.on('data', (c) => { text += c.toString('latin1'); });
      s.on('error', reject);
      s.on('close', () => resolve({ status: Number(text.split(' ')[1]), body: text.slice(text.indexOf('\r\n\r\n') + 4) }));
    }));
  } finally {
    await app.close();
    api.destroy();
  }
}

const AUTH = { stripPrefix: '/api/auth', injectApiKey: 'AUTH_API_KEY', methods: ['POST', 'OPTIONS'] };
const NARROW = [{ ...AUTH, pathPrefix: '/api/auth/v1/users', exact: true }, { ...AUTH, pathPrefix: '/api/auth/v1/auth/' }];
/** Spellings of the exact path, of its children and of ways out of the sibling prefix. */
const SPELLINGS = [
  '/api/auth/v1/users/', '/api/auth/v1/users//', '/api/auth/v1/users/u1/anonymize', '/api/auth/v1/users%2Fu1%2fanonymize', '/api/auth/v1/users%5Cu1',
  '/api/auth/v1/users/.', '/api/auth/v1/users/%2e', '/api/auth/v1/users/x/..', '/api/auth/v1/./users', '/api/auth/v1//users', '//api/auth/v1/users', '/api/auth//v1/users',
  '/api/auth/v1/%75sers', '/api/auth/v1/user%73/u1/anonymize', '/api/auth/%761/users', '/api/auth/v1/USERS', '/API/auth/v1/users', '/api/auth/v1/users;x/u1/anonymize', '/api/auth/v1/users#/u1', '/api/auth/v1/users%', '/api/auth/v1/users%00',
  '/api/auth/v1/auth/..%2fusers/u1/anonymize', '/api/auth/v1/auth/../users/u1/anonymize', '/api/auth/v1/auth/%2e%2e/users/u1/anonymize', '/api/auth/v1/auth/%2E./users', '/api/auth/v1/auth\\..\\users', '/api/auth/v1/auth/..\\users', '/api/auth/v1/auth//../users',
  'http://gw.test.local/api/auth/v1/users/u1/anonymize', 'http://gw.test.local/api/auth/v1/users', '*',
];

test('exact: only the path itself is forwarded, without its prefix and with its query; no spelling reaches a child or another path', async () => {
  await withGateway(NARROW, async (raw) => {
    const ok = await raw('POST', '/api/auth/v1/users?x=/u1/anonymize');
    assert.equal(ok.status, 200, ok.body);
    assert.equal(JSON.parse(ok.body).url, '/v1/users?x=/u1/anonymize');
    assert.equal((await raw('POST', '/api/auth/v1/auth/login')).status, 200);
    assert.deepEqual(reached, ['POST /v1/users', 'POST /v1/auth/login']);
    reached = [];
    for (const target of SPELLINGS) {
      const res = await raw('POST', target);
      assert.ok([400, 404].includes(res.status), `${target} -> ${res.status}`);
    }
    assert.deepEqual(reached, [], 'nothing was forwarded');
  });
});

test('a route is not bypassed by another spelling of its path that a broader route would forward', async () => {
  // The narrow routes refuse POST; the broad one would forward it.
  const routes = [
    { stripPrefix: '/api', pathPrefix: '/api/v1/users', exact: true, methods: ['GET'] },
    { stripPrefix: '/api', pathPrefix: '/api/v1/users/', methods: ['GET'] },
    { stripPrefix: '/api', pathPrefix: '/api/' },
  ];
  await withGateway(routes, async (raw) => {
    assert.equal((await raw('POST', '/api/v1/users')).status, 405, 'the method never decides which route matches');
    assert.equal((await raw('POST', '/api/v1/users/u1/anonymize')).status, 405);
    for (const target of ['/api/v1/%75sers', '/api/v1/%75sers/u1/anonymize', '/api/%761/users', '/api/v1/users#x', '/api//v1/users', '//api/v1/users', 'http://gw.test.local/api/v1/users']) {
      const res = await raw('POST', target);
      assert.equal(res.status, 400, target);
      assert.equal(JSON.parse(res.body).error.code, 'INVALID_PATH', target);
    }
    assert.deepEqual(reached, []);
    assert.equal((await raw('POST', '/api/v1/auth/login')).status, 200);
  });
});

test('pathProblem: encodings that carry information pass, those that only respell a character do not', () => {
  for (const ok of ['/', '/a/b..c/d', '/files/%C3%A9%20x%25.png', '/a%3Ab@c:d', '/a/', '/a%7Bb%7D']) assert.equal(RouteTable.pathProblem(ok), null, ok);
  for (let c = 0; c < 128; c++) {
    const ch = String.fromCharCode(c);
    const bare = /[A-Za-z0-9._~/\\;-]/.test(ch) || c < 32 || c === 127;
    for (const hex of [c.toString(16).padStart(2, '0'), c.toString(16).padStart(2, '0').toUpperCase()]) assert.equal(RouteTable.pathProblem(`/x%${hex}y`) !== null, bare, `%${hex}`);
  }
  for (const bad of ['', '*', 'a', '/a%', '/a%2', '/a%zz', '/a\\b', '/a#b', '//', '/a//b', '/.', '/..', '/a/./b', '/a;b=1', '/a;/b']) assert.notEqual(RouteTable.pathProblem(bad), null, bad);
});

test('exact: precedence over prefix routes of any length and host, two hosts, trailing slash and "/" are distinct paths', () => {
  const table = parse([
    { id: 'all', pathPrefix: '/' },
    { id: 'root', pathPrefix: '/', exact: true },
    { id: 'prefix', pathPrefix: '/a/' },
    { id: 'prefix-host', pathPrefix: '/a/', host: 'x.test' },
    { id: 'exact', pathPrefix: '/a', exact: true },
    { id: 'exact-slash', pathPrefix: '/a/', exact: true },
    { id: 'exact-b', pathPrefix: '/b', exact: true },
    { id: 'exact-b-host', pathPrefix: '/b', exact: true, host: 'x.test' },
  ]);
  /** @type {[string, string, string|undefined][]} */
  const cases = [
    ['y.test', '/', 'root'], ['y.test', '/z', 'all'], ['y.test', '/a', 'exact'], ['x.test', '/a', 'exact'], ['y.test', '/a/', 'exact-slash'], ['y.test', '/a/c', 'prefix'], ['x.test', '/a/c', 'prefix-host'],
    ['y.test', '/A', undefined], ['y.test', '/b', 'exact-b'], ['x.test:80', '/b', 'exact-b-host'], ['y.test', '/b/', undefined], ['y.test', '/B', undefined], ['y.test', '/b/c', 'all'], ['y.test', '/bc', 'all'],
  ];
  for (const [host, path, id] of cases) assert.equal(table.match(host, path)?.id, id, `${host}${path}`);
});

test('exact: refused at load when it cannot match or is ambiguous', () => {
  /** @type {[object[], RegExp][]} */
  const cases = [
    [[{ pathPrefix: '/a', exact: 'yes' }], /exact must be true or false/],
    [[{ pathPrefix: '/metrics', exact: true }], /can never match/],
    [[{ pathPrefix: '/a', exact: true }, { pathPrefix: '/a', exact: true }], /share the same host and pathPrefix/],
    [[{ pathPrefix: '/a' }, { pathPrefix: '/a/' }], /share the same host and pathPrefix/],
    [[{ pathPrefix: '/a', exact: true, websocket: true, methods: ['POST'] }], /needs GET/],
    [[{ pathPrefix: '/a', exact: true, stripPrefix: '/a/b' }], /stripPrefix must be a prefix/],
    ...['/a//b', '/a/../b', '/a/.', '/a?x', '/a#x', '/a%62', '/a%3Ab', '/a:b', '/a b', '/a\\b', '/é', '/a*', '//'].flatMap((pathPrefix) => [true, false].map((exact) => /** @type {[object[], RegExp]} */ ([[{ pathPrefix, exact }], /pathPrefix must be an absolute path/]))),
  ];
  for (const [routes, re] of cases) assert.throws(() => parse(routes), (/** @type {any} */ e) => e instanceof ConfigError && re.test(e.message), JSON.stringify(routes));
  assert.equal(parse([{ pathPrefix: '/a' }]).routes[0].exact, false);
});

test('exact: a whole-path strip forwards "/", a retry repeats the same path, a WebSocket handshake follows the same match', async () => {
  const routes = [
    { pathPrefix: '/home', exact: true, stripPrefix: '/home' },
    { pathPrefix: '/x/v1/users', exact: true, stripPrefix: '/x', retry: { attempts: 1, on: [503], budgetPercent: 100 } },
    { pathPrefix: '/ws', exact: true, websocket: true },
  ];
  await withGateway(routes, async (raw) => {
    assert.equal(JSON.parse((await raw('GET', '/home')).body).url, '/');
    answers = [503];
    const retried = await raw('GET', '/x/v1/users?p=1');
    assert.equal(retried.status, 200);
    assert.equal(JSON.parse(retried.body).url, '/v1/users?p=1');
    assert.deepEqual(reached, ['GET /', 'GET /v1/users', 'GET /v1/users']);
    reached = [];
    const upgrade = 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n';
    assert.equal((await raw('GET', '/ws', upgrade)).status, 101);
    for (const [target, status] of /** @type {[string, number][]} */ ([['/ws/', 404], ['/ws/a', 404], ['/%77s', 400], ['/ws#a', 400], ['//ws', 400], ['/ws%zz', 400]])) assert.equal((await raw('GET', target, upgrade)).status, status, target);
    assert.deepEqual(reached, ['UPGRADE /ws']);
  });
});

/**
 * A broad route next to an exact route and a narrower prefix route. `guard`: a narrow route took the
 * request (and refuses it here), `invalid`: 400 INVALID_PATH, `none`: 404, `broad`: forwarded.
 * @type {[string, 'guard'|'invalid'|'none'|'broad'][]}
 */
const TABLE = [
  ['/api/v1/users', 'guard'], ['/api/v1/users?a=/x;y', 'guard'], ['/api/v1/admin', 'guard'], ['/api/v1/admin/', 'guard'], ['/api/v1/admin/keys', 'guard'], ['/api/v1/admin/KEYS', 'guard'],
  // Path parameters: some servers drop ";..." from a segment before they route.
  ['/api/v1/users;x', 'invalid'], ['/api/v1/users;', 'invalid'], ['/api/v1;a/users', 'invalid'], ['/api/v1/users;x=1/', 'invalid'], ['/api/v1/admin;x/keys', 'invalid'], ['/api;/v1/admin/keys', 'invalid'], ['/api/v1/users%3Bx', 'invalid'], ['/api/v1/admin%3b/keys', 'invalid'],
  // Control characters: some servers cut the path at them or drop them.
  ['/api/v1/users%00', 'invalid'], ['/api/v1/users%0a', 'invalid'], ['/api/v1/admin%09/keys', 'invalid'], ['/api/v1/admin%7F/keys', 'invalid'],
  // Trailing slash and letter case.
  ['/api/v1/users/', 'none'], ['/api/v1/USERS', 'none'], ['/api/V1/users/', 'none'], ['/api/v1/Admin', 'none'], ['/api/v1/ADMIN/keys', 'none'], ['/api/V1/admin/', 'none'], ['/API/v1/users', 'none'], ['/API/v1/other', 'none'],
  // Spellings refused whatever the routes are.
  ['/api/v1/%75sers', 'invalid'], ['/api/v1/admin%2fkeys', 'invalid'], ['/api/v1/admin%5Ckeys', 'invalid'], ['/api/v1\\admin', 'invalid'], ['/api//v1/admin', 'invalid'], ['//api/v1/admin', 'invalid'], ['/api/v1/users//', 'invalid'],
  ['/api/v1/./admin', 'invalid'], ['/api/v1/x/../admin', 'invalid'], ['/api/v1/x/%2e%2e/admin', 'invalid'], ['/api/v1/x/..%2fadmin', 'invalid'], ['/api/v1/users#x', 'invalid'], ['/api/v1/users%', 'invalid'], ['http://gw.test.local/api/v1/users', 'invalid'],
  // Paths that are something else.
  ['/api/v1/users/u1', 'broad'], ['/api/v1/usersx', 'broad'], ['/api/v1/administrators', 'broad'], ['/api/v1/Other/', 'broad'], ['/api/v1/other?a;b', 'broad'], ['/api/v1/a%3Ab', 'broad'], ['/api/', 'broad'], ['/api', 'broad'],
];

test('a narrower route decides every spelling of its path: none is forwarded by the broad route, over HTTP and for a WebSocket handshake', async () => {
  /** @type {string[]} */
  const forwarded = [];
  const server = createServer((req, res) => { forwarded.push(String(req.url)); res.end('ok'); });
  server.on('upgrade', (req, socket) => { forwarded.push(String(req.url)); socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(undefined)); });
  const upstreams = [`http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`];
  const routes = [
    { pathPrefix: '/api/', websocket: true, upstreams },
    { pathPrefix: '/api/v1/users', exact: true, methods: ['GET'], upstreams },
    { pathPrefix: '/api/v1/admin/', methods: ['GET'], upstreams },
  ];
  try {
    await withGateway(routes, async (raw) => {
      const wrong = [];
      for (const [target, expected] of TABLE) {
        for (const transport of ['http', 'websocket']) {
          forwarded.length = 0;
          const res = transport === 'http' ? await raw('POST', target) : await raw('GET', target, 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGVzdA==\r\nSec-WebSocket-Version: 13\r\n');
          const code = /"code":"([A-Z_]+)"/.exec(res.body)?.[1];
          const got = forwarded.length > 0 ? 'broad' : code === 'METHOD_NOT_ALLOWED' || code === 'WEBSOCKET_NOT_ENABLED' ? 'guard' : code === 'INVALID_PATH' ? 'invalid' : code === 'NOT_FOUND' ? 'none' : `${res.status} ${res.body}`;
          if (got !== expected) wrong.push(`${transport} ${target}: ${got}, expected ${expected}`);
        }
      }
      assert.deepEqual(wrong, []);
    });
  } finally {
    await new Promise((resolve) => { server.close(resolve); });
  }
});

test('another spelling of a narrower route is served only by a route configured for that spelling', () => {
  const table = parse([
    { id: 'all', pathPrefix: '/' },
    { id: 'page', pathPrefix: '/shop', exact: true }, { id: 'below', pathPrefix: '/shop/' },
    { id: 'item', pathPrefix: '/item', exact: true }, { id: 'item-slash', pathPrefix: '/item/', exact: true }, { id: 'item-upper', pathPrefix: '/ITEM', exact: true },
    { id: 'low', pathPrefix: '/docs/' }, { id: 'up', pathPrefix: '/DOCS/' }, { id: 'deep', pathPrefix: '/Docs/one', exact: true },
    { id: 'only-host', pathPrefix: '/tenant', exact: true, host: 'x.test' },
  ]);
  /** @type {[string, string, string|undefined][]} */
  const cases = [
    ['y.test', '/shop', 'page'], ['y.test', '/shop/', 'below'], ['y.test', '/Shop', undefined], ['y.test', '/Shop/x', undefined],
    ['y.test', '/item/', 'item-slash'], ['y.test', '/ITEM', 'item-upper'], ['y.test', '/ITEM/', undefined], ['y.test', '/Item', undefined],
    ['y.test', '/docs/a', 'low'], ['y.test', '/DOCS/a', 'up'], ['y.test', '/Docs/a', undefined], ['y.test', '/Docs/one', 'deep'], ['y.test', '/docs/one', undefined],
    ['x.test', '/tenant', 'only-host'], ['x.test', '/tenant/', undefined], ['y.test', '/tenant', 'all'], ['y.test', '/tenant/', 'all'], ['x.test.', '/tenant', 'only-host'], ['X.TEST.:443', '/tenant', 'only-host'],
  ];
  for (const [host, path, id] of cases) assert.equal(table.match(host, path)?.id, id, `${host}${path}`);
});

test('precedence: a trailing slash in pathPrefix never counts as length, so the host decides between equal prefixes', () => {
  for (const [any, host] of [['/api/x/', '/api/x'], ['/api/x', '/api/x/'], ['/api/x', '/api/x']]) {
    const table = parse([{ id: 'any', pathPrefix: any }, { id: 'host', pathPrefix: host, host: 'x.test' }, { id: 'root', pathPrefix: '/' }, { id: 'one', pathPrefix: '/a' }]);
    for (const path of ['/api/x', '/api/x/', '/api/x/y']) {
      assert.equal(table.match('x.test', path)?.id, 'host', `${any} ${host} ${path}`);
      assert.equal(table.match('y.test', path)?.id, 'any', `${any} ${host} ${path}`);
    }
    assert.equal(table.match('y.test', '/a')?.id, 'one');
  }
  assert.throws(() => parse([{ pathPrefix: '/a', host: 'x.test' }, { pathPrefix: '/a/', host: 'X.test.' }]), /share the same host and pathPrefix/);
});
