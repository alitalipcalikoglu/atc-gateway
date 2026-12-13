import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Agent, createServer as createHttpsServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { GatewayApi } from '../src/http/gateway-api.js';
import { RouteTable } from '../src/route-table.js';
import { routesDoc, routesEnv, silentLog, testConfig } from './helpers.js';

const dir = mkdtempSync(join(tmpdir(), 'gateway-tls-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('serves HTTPS with HSTS when TLS_CERT_PATH and TLS_KEY_PATH are set', async () => {
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const config = testConfig({ TLS_CERT_PATH: cert, TLS_KEY_PATH: key });
  const api = new GatewayApi({ config, routes: RouteTable.parse(routesDoc({}), routesEnv), jwt: null, logger: silentLog });
  const app = await api.build();
  await app.listen({ port: 0, host: '127.0.0.1' });
  try {
    const addr = /** @type {import('node:net').AddressInfo} */ (app.server.address());
    const result = await new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: addr.port, path: '/health', agent: new Agent({ rejectUnauthorized: false }) }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, data, hsts: res.headers['strict-transport-security'], tls: /** @type {import('node:tls').TLSSocket} */ (res.socket).encrypted }));
      }).on('error', reject).end();
    });
    assert.deepEqual(result, { status: 200, data: '{"status":"ok"}', hsts: 'max-age=31536000; includeSubDomains', tls: true });
  } finally {
    await app.close();
    api.destroy();
  }
});

test('upstream tls: an https upstream with its own CA is trusted only through routes.json tls.ca; readiness probes use the same agent', async () => {
  const cert = join(dir, 'up-cert.pem');
  const key = join(dir, 'up-key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=upstream.test', '-addext', 'subjectAltName=DNS:upstream.test,IP:127.0.0.1'], { stdio: 'ignore' });
  const upstream = createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end(req.url === '/health' ? 'ok' : 'secure'));
  await new Promise((r) => upstream.listen(0, '127.0.0.1', () => r(undefined)));
  const url = `https://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (upstream.address()).port}`;
  const build = async (/** @type {string|object} */ up) => {
    const api = new GatewayApi({ config: testConfig({ UPSTREAM_HEALTH_INTERVAL_MS: '0' }), routes: RouteTable.parse({ routes: [{ id: 'sec', pathPrefix: '/sec/', upstreams: [up] }] }, routesEnv), jwt: null, logger: silentLog });
    const app = await api.build();
    await app.ready();
    return { api, app };
  };
  const plain = await build(url);
  const trusted = await build({ url, tls: { ca: cert, servername: 'upstream.test' } });
  try {
    assert.equal((await plain.app.inject({ url: '/sec/x' })).statusCode, 502, 'the system trust store does not know this CA');
    const res = await trusted.app.inject({ url: '/sec/x' });
    assert.deepEqual([res.statusCode, res.body], [200, 'secure']);
    assert.equal((await trusted.app.inject({ url: '/ready' })).json().upstreams.sec, '1/1', 'readiness goes through the upstream agent');
  } finally {
    for (const g of [plain, trusted]) { await g.app.close(); g.api.destroy(); }
    upstream.close();
  }
});
