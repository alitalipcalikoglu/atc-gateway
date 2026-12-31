import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RouteTable } from '../src/route-table.js';
import { routesEnv, silentLog, testConfig } from './helpers.js';

/**
 * Request framing towards the upstream. A body sent without its framing headers is read by the
 * upstream as the next request on the shared keep-alive connection (request smuggling), so every
 * method must arrive as exactly one request, whatever the client wrote into its headers.
 */

/** @type {{ method?: string, url?: string, headers: import('node:http').IncomingHttpHeaders, body: string }[]} */
const seen = [];
let failures = 0;
const upstream = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (failures > 0) { failures -= 1; return res.writeHead(503).end('busy'); }
    res.writeHead(200).end('ok');
  });
});
/** @type {import('fastify').FastifyInstance} */ let app;
/** @type {GatewayApi} */ let api;
/** @param {import('node:http').Server} s */
const portOf = (s) => /** @type {net.AddressInfo} */ (s.address()).port;

before(async () => {
  await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(undefined)));
  const upstreams = [`http://127.0.0.1:${portOf(upstream)}`];
  const routes = RouteTable.parse({
    routes: [
      { id: 'plain', pathPrefix: '/plain/', upstreams },
      { id: 'retry', pathPrefix: '/retry/', upstreams, retry: { attempts: 2, on: [503], budgetPercent: 100 } },
      { id: 'ws', pathPrefix: '/ws/', upstreams, websocket: true },
    ],
  }, routesEnv);
  api = new GatewayApi({ config: testConfig({ RATE_LIMIT_MAX: '1000' }), routes, jwt: null, logger: silentLog });
  app = await api.build();
  await app.listen({ port: 0, host: '127.0.0.1' });
});
after(async () => { await app.close(); api.destroy(); upstream.closeAllConnections(); upstream.close(); });

/** Sends raw bytes and reads until the gateway closes the connection. @param {string} raw @returns {Promise<string>} */
const send = (raw) => new Promise((resolve, reject) => {
  let answer = '';
  const socket = net.connect(portOf(/** @type {any} */ (app.server)), '127.0.0.1', () => socket.write(raw));
  socket.setTimeout(5_000, () => socket.destroy(new Error(`no complete answer: ${answer}`)));
  socket.on('data', (d) => { answer += d; });
  socket.on('error', reject);
  socket.on('close', () => resolve(answer));
});

const SMUGGLED = 'GET /internal HTTP/1.1\r\nhost: x\r\n\r\n';
const chunked = `transfer-encoding: chunked\r\n\r\n${SMUGGLED.length.toString(16)}\r\n${SMUGGLED}\r\n0\r\n\r\n`;
const sized = `content-length: ${SMUGGLED.length}\r\n\r\n${SMUGGLED}`;

for (const prefix of ['/plain/', '/retry/']) {
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'DELETE', 'POST']) {
    for (const [name, connection, rest] of [
      ['a chunked body', 'close', chunked],
      ['a sized body', 'close', sized],
      ['a sized body whose length is listed in Connection', 'close, content-length', sized],
    ]) {
      test(`${method} ${prefix} with ${name} reaches the upstream as one request with its body`, async () => {
        seen.length = 0;
        const answer = await send(`${method} ${prefix}x HTTP/1.1\r\nhost: g\r\nconnection: ${connection}\r\n${rest}`);
        assert.match(answer, /^HTTP\/1\.1 200 /);
        // A second exchange on the same pooled connection: it must get its own answer.
        await send(`GET ${prefix}next HTTP/1.1\r\nhost: g\r\nconnection: close\r\n\r\n`);
        assert.deepEqual(seen.map((r) => `${r.method} ${r.url}`), [`${method} ${prefix}x`, `GET ${prefix}next`]);
        assert.equal(seen[0].body, SMUGGLED);
        assert.equal(seen[1].body, '');
      });
    }
  }
}

test('a replayed body is framed on every attempt', async () => {
  seen.length = 0;
  failures = 1;
  const answer = await send(`GET /retry/x HTTP/1.1\r\nhost: g\r\nconnection: close, content-length\r\n${sized}`);
  assert.match(answer, /^HTTP\/1\.1 200 /);
  assert.deepEqual(seen.map((r) => [r.method, r.url, r.body]), [['GET', '/retry/x', SMUGGLED], ['GET', '/retry/x', SMUGGLED]]);
});

test('requests without a body carry no framing for GET and an explicit empty one for POST', async () => {
  seen.length = 0;
  await send('GET /plain/x HTTP/1.1\r\nhost: g\r\nconnection: close\r\n\r\n');
  await send('POST /plain/x HTTP/1.1\r\nhost: g\r\nconnection: close\r\n\r\n');
  assert.deepEqual(seen.map((r) => [r.method, r.headers['content-length'], r.headers['transfer-encoding']]), [['GET', undefined, undefined], ['POST', '0', undefined]]);
});

test('a WebSocket handshake does not announce a body the gateway never sends', async () => {
  seen.length = 0;
  const answer = await send(`GET /ws/x HTTP/1.1\r\nhost: g\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\ncontent-length: 5\r\n\r\nhello`);
  assert.match(answer, /^HTTP\/1\.1 200 /, 'the upstream answered without waiting for a body');
  assert.equal(seen[0].headers['content-length'], undefined);
});
