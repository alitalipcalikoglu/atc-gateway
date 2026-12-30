import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { RateLimiter } from '../src/rate-limiter.js';
import { RouteTable } from '../src/route-table.js';
import { UpstreamPool } from '../src/upstream-pool.js';
import { routesDoc, routesEnv, testConfig, testRoutes } from './helpers.js';

test('Config defaults and validation', () => {
  const c = testConfig();
  assert.equal(c.port, 3000);
  assert.equal(c.rateLimitMax, 300);
  assert.equal(c.hstsMaxAge, 0);
  assert.equal(c.metricsToken, null);
  assert.equal(testConfig({ TLS_CERT_PATH: '/c', TLS_KEY_PATH: '/k' }).hstsMaxAge, 31_536_000, 'HSTS on by default with TLS');
  for (const o of [{ TLS_CERT_PATH: '/c' }, { METRICS_TOKEN: 'short' }, { PORT: 'x' }, { SERVER_NAME: 'bad name!' }, { UPSTREAM_TIMEOUT_MS: '10' }]) {
    assert.throws(() => Config.fromEnv({ ROUTES_FILE: '/dev/null', ...o }), ConfigError, JSON.stringify(o));
  }
});

test('TRUSTED_PROXIES lists addresses and ranges; an unusable entry or a leftover TRUST_PROXY(_HOPS) stops the start and names it', () => {
  const { lists } = JSON.parse(readFileSync(new URL('./fixtures/proxy-cases.json', import.meta.url), 'utf8'));
  assert.deepEqual(testConfig().trustedProxies, []);
  for (const [given, canonical] of lists.valid) assert.deepEqual(testConfig({ TRUSTED_PROXIES: given.join(' , ') }).trustedProxies, canonical);
  for (const bad of lists.invalid) assert.throws(() => testConfig({ TRUSTED_PROXIES: `127.0.0.1,${bad}` }), (e) => e instanceof ConfigError && e.message.startsWith('TRUSTED_PROXIES: '), bad);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0']]) {
    assert.throws(() => testConfig({ [name]: value, TRUSTED_PROXIES: '127.0.0.1' }), (e) => e instanceof ConfigError && e.message.startsWith(`${name} is no longer supported`) && /TRUSTED_PROXIES/.test(e.message));
  }
});

test('RouteTable parses, resolves secrets, orders by specificity and matches', () => {
  const t = testRoutes({ api: 'http://10.0.0.5:3003/' });
  assert.deepEqual(t.routes.map((r) => r.id), ['media-api', 'auth-api', 'files', 'site'], 'longest prefix first');
  const media = t.routes[0];
  assert.equal(media.injectApiKey, routesEnv.MEDIA_API_KEY, 'secret resolved from env, not stored by name');
  assert.deepEqual(media.upstreams, ['http://10.0.0.5:3003'], 'trailing slash normalised to origin');
  assert.equal(media.auth, 'user');
  assert.equal(t.routes[2].auth, 'none');
  assert.deepEqual(t.routes[1].methods, ['POST', 'OPTIONS']);

  assert.equal(t.match('gw.test.local', '/api/media/files/abc')?.id, 'media-api');
  assert.equal(t.match('gw.test.local', '/api/media')?.id, 'media-api', 'bare prefix matches');
  assert.equal(t.match('gw.test.local', '/api/mediax')?.id, undefined, 'no partial segment match');
  assert.equal(t.match('gw.test.local:8443', '/files/x/original')?.id, 'files');
  assert.equal(t.match('SHOP.test.local', '/anything')?.id, 'site', 'host match is case-insensitive');
  assert.equal(t.match('gw.test.local', '/anything'), undefined, 'catch-all bound to a host');

  assert.equal(RouteTable.rewrite(media, '/api/media/files/abc'), '/files/abc');
  assert.equal(RouteTable.rewrite(media, '/api/media'), '/');
  assert.equal(RouteTable.rewrite(t.routes[2], '/files/abc'), '/files/abc', 'no strip');
});

test('RouteTable rejects broken documents', () => {
  /** @param {(d: any) => void} mutate */
  const bad = (mutate, /** @type {NodeJS.ProcessEnv} */ env = routesEnv) => {
    const d = /** @type {any} */ (routesDoc({}));
    mutate(d);
    assert.throws(() => RouteTable.parse(d, env), ConfigError);
  };
  bad((d) => { d.routes = []; });
  bad((d) => { d.routes[0].id = 'Files'; });
  bad((d) => { d.routes[0].pathPrefix = 'files/'; });
  bad((d) => { d.routes[0].pathPrefix = '/../x'; });
  bad((d) => { d.routes[1].stripPrefix = '/other'; });
  bad((d) => { d.routes[0].upstreams = ['http://h:1/path']; });
  bad((d) => { d.routes[0].upstreams = ['ftp://h:1']; });
  bad((d) => { d.routes[0].upstreams = []; });
  bad((d) => { d.routes[0].methods = ['TRACE']; });
  bad((d) => { d.routes[1].auth = 'admin'; });
  bad((d) => { d.routes[1].injectApiKey = 'lowercase'; });
  bad((d) => { d.routes[1].cors = ['app.test.local']; });
  bad((d) => { d.routes[1].rateLimit = 0; });
  bad((d) => { d.routes[1].id = 'files'; });
  bad((d) => { d.routes[2].pathPrefix = '/files/'; }, routesEnv);
  bad((d) => { delete d.jwt; }, routesEnv);
  bad(() => {}, { MEDIA_API_KEY: 'short', AUTH_API_KEY: routesEnv.AUTH_API_KEY });
  bad(() => {}, { AUTH_API_KEY: routesEnv.AUTH_API_KEY });
  assert.throws(() => RouteTable.load('/nonexistent/routes.json'), /cannot read/);
});

test('UpstreamPool round-robins, skips cooled-down upstreams and falls back when all are down', () => {
  const pool = new UpstreamPool(['http://a:1', 'http://b:1', 'http://c:1'], { connectTimeoutMs: 100, cooldownMs: 1000, breakerThreshold: 1 });
  const seq = () => pool.next({ now: 0 })?.upstream.origin;
  assert.deepEqual([seq(), seq(), seq(), seq()], ['http://a:1', 'http://b:1', 'http://c:1', 'http://a:1']);
  const b = pool.upstreams[1];
  pool.fail(b, { kind: 'ordinary' }, { now: 0 });
  const three = [pool.next({ now: 0 }), pool.next({ now: 0 }), pool.next({ now: 0 })].map((u) => u?.upstream.origin);
  assert.ok(!three.includes('http://b:1'), 'down upstream skipped');
  assert.ok(three.includes('http://a:1') && three.includes('http://c:1'));
  // Once the cooldown elapses, a genuinely closed upstream is still preferred over spending the
  // probe (real breaker behavior) — b only comes back via the single half-open probe when nothing
  // else is available.
  assert.equal(pool.next({ exclude: [pool.upstreams[0], pool.upstreams[2]], now: 1001 })?.upstream.origin, 'http://b:1', 'cooldown elapsed: claims the single half-open probe when it is the only option');
  assert.equal(pool.next({ exclude: [pool.upstreams[0], pool.upstreams[2]], now: 0 })?.upstream.origin, 'http://b:1', 'excluded healthy ones → falls back to the down one');
  for (const u of pool.upstreams) pool.fail(u, { kind: 'ordinary' }, { now: 0 });
  assert.ok(pool.next({ now: 0 }), 'all down still yields one');
  pool.destroy();
});

test('RateLimiter counts per key within a minute window', () => {
  const rl = new RateLimiter();
  let r = rl.hit('ip1', 2, 0);
  assert.deepEqual([r.allowed, r.remaining], [true, 1]);
  r = rl.hit('ip1', 2, 10);
  assert.deepEqual([r.allowed, r.remaining], [true, 0]);
  r = rl.hit('ip1', 2, 20);
  assert.deepEqual([r.allowed, r.remaining, r.retryAfterSec], [false, 0, 60]);
  assert.equal(rl.hit('ip2', 2, 20).allowed, true, 'independent keys');
  assert.equal(rl.hit('ip1', 2, 60_000).allowed, true, 'window reset');
  rl.hit('old', 1, 0);
  rl.hit('x', 1, 200_000);
  assert.equal(rl.size, 1, 'expired buckets swept, only the fresh key remains');
});

test('RouteTable: unknown route fields, stripPrefix off a segment boundary, IPv6 hosts, failFast', () => {
  const dead = 'http://127.0.0.1:1';
  assert.throws(() => testRoutes({}, { routes: [{ id: 'a', pathPrefix: '/a/', upstreams: [dead], stripPrefx: '/a' }] }), (/** @type {any} */ e) => e instanceof ConfigError && /stripPrefx is not a route field/.test(e.message));
  assert.throws(() => testRoutes({}, { routes: [{ id: 'a', pathPrefix: '/api/media/', upstreams: [dead], stripPrefix: '/api/med' }] }), (/** @type {any} */ e) => e instanceof ConfigError && /boundary/.test(e.message));
  const t = testRoutes({}, { routes: [
    { id: 'v6', host: '[::1]', pathPrefix: '/', upstreams: [dead], failFast: true },
    { id: 'media', pathPrefix: '/api/media/', stripPrefix: '/api/media', upstreams: [dead] },
  ] });
  assert.equal(t.match('[::1]:3000', '/x')?.id, 'v6');
  assert.equal(t.match('[::1]:3000', '/x')?.failFast, true);
  assert.equal(t.match('example.test:3000', '/x'), undefined);
  const media = /** @type {import('../src/types.js').Route} */ (t.match('x', '/api/media/files'));
  assert.equal(media.failFast, false);
  assert.equal(RouteTable.rewrite(media, '/api/media/files'), '/files');
  assert.equal(RouteTable.rewrite(media, '/api/media'), '/');
  assert.equal(RouteTable.rewrite(media, '/api/mediafiles'), '/api/mediafiles', 'no strip off a segment boundary');
});

test('Config: LOG_LEVEL must be a pino level', () => {
  assert.throws(() => testConfig({ LOG_LEVEL: 'verbose' }), (/** @type {any} */ e) => e instanceof ConfigError && /LOG_LEVEL/.test(e.message));
  assert.equal(testConfig({ LOG_LEVEL: 'debug' }).logLevel, 'debug');
});

test('RateLimiter: a bucket whose window reset moves to the back of the eviction order', () => {
  const rl = new RateLimiter();
  rl.hit('busy', 10, 1_000);
  for (let i = 1; i < RateLimiter.MAX_BUCKETS; i++) rl.hit(`k${i}`, 10, 2_000);
  const later = 2_000 + RateLimiter.WINDOW_MS - 1; // "busy" has expired and resets; the others are still live
  rl.hit('busy', 10, later);
  rl.hit('new', 10, later); // over the cap: eviction takes the oldest live insertions, not "busy"
  assert.equal(rl.hit('busy', 10, later).remaining, 8, '"busy" kept its fresh window (two hits in it)');
});

test('UpstreamPool: a health result while a probe is in flight does not decide the episode; failFast skips the ride-along', () => {
  const pool = new UpstreamPool(['http://127.0.0.1:1'], { connectTimeoutMs: 100, cooldownMs: 1_000, breakerThreshold: 1 });
  const [u] = pool.upstreams;
  const first = /** @type {NonNullable<ReturnType<typeof pool.next>>} */ (pool.next({ now: 0 }));
  pool.fail(u, first.attempt, { now: 0 });
  assert.equal(u.state, 'open');
  assert.equal(pool.next({ now: 10, failFast: true }), undefined, 'cooling down: no attempt at all');
  assert.equal(pool.next({ now: 10 })?.attempt.kind, 'ride-along');
  const probe = pool.next({ now: 1_000 });
  assert.equal(probe?.attempt.kind, 'probe');
  pool.observe(u, true, { now: 1_001 });
  assert.equal(u.state, 'half-open', 'the health check does not close the breaker under the probe');
  pool.observe(u, false, { now: 1_001 });
  assert.equal(u.state, 'half-open');
  pool.succeed(u, /** @type {any} */ (probe).attempt);
  assert.equal(u.state, 'closed');
});

test('contract: outbound URLs are https unless ALLOW_INSECURE_URLS=true (service URLs, upstreams, JWKS); PORT 0 only for tests', () => {
  const strict = { ALLOW_INSECURE_URLS: '' };
  assert.throws(() => testConfig({ ...strict, RATELIMIT_URL: 'http://ratelimit:3012', RATELIMIT_API_KEY: 'r'.repeat(40) }), (e) => e instanceof ConfigError && /ALLOW_INSECURE_URLS/.test(e.message));
  assert.equal(testConfig({ ...strict, RATELIMIT_URL: 'https://ratelimit:3012/', RATELIMIT_API_KEY: 'r'.repeat(40) }).ratelimit?.url, 'https://ratelimit:3012');
  const env = { ...routesEnv, ALLOW_INSECURE_URLS: '' };
  assert.throws(() => RouteTable.parse(routesDoc({ api: 'http://10.0.0.5:3003' }), env), /upstreams\[0\] must use https/);
  const doc = routesDoc({ api: 'https://api.internal:3003', files: 'https://files.internal:3003', auth: 'https://auth.internal:3002' });
  assert.throws(() => RouteTable.parse(doc, env), /jwt\.jwksUrl must use https/, 'the JWKS URL is outbound too');
  doc.jwt.jwksUrl = 'https://auth.internal:3002/.well-known/jwks.json';
  assert.equal(RouteTable.parse(doc, env).routes.length, 4);
  assert.throws(() => testConfig({ PORT: '0' }), /ALLOW_EPHEMERAL_PORT/);
});

test('Config: BODY_IDLE_TIMEOUT_MS and DATA_DIR defaults and validation', () => {
  const c = testConfig();
  assert.equal(c.bodyIdleTimeoutMs, 30_000);
  assert.equal(c.dataDir, './data');
  assert.equal(testConfig({ BODY_IDLE_TIMEOUT_MS: '5000', DATA_DIR: '/var/lib/gw' }).bodyIdleTimeoutMs, 5_000);
  assert.equal(testConfig({ DATA_DIR: '/var/lib/gw' }).dataDir, '/var/lib/gw');
  for (const v of ['99', '600001', 'x']) assert.throws(() => testConfig({ BODY_IDLE_TIMEOUT_MS: v }), ConfigError, v);
});
