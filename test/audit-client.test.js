import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuditClient } from '../src/audit-client.js';
import { silentLog } from './helpers.js';

const envelope = (/** @type {string} */ code) => JSON.stringify({ error: { code, message: 'no' } });

/** A client over a scripted audit service: `answer(events)` returns a status, or a status and body; accepted events are kept. */
class Rig {
  /** @param {(events: any[]) => number|[number, string]} answer @param {object} [options] */
  constructor(answer, options = {}) {
    this.answer = answer;
    /** @type {any[]} */ this.stored = [];
    /** @type {RequestInit[]} */ this.requests = [];
    this.client = new AuditClient({
      target: { url: 'http://audit', apiKey: 'a'.repeat(40) }, sleep: async () => {}, logger: silentLog, ...options,
      fetchImpl: /** @type {typeof fetch} */ (async (_url, init) => {
        this.requests.push(/** @type {RequestInit} */ (init));
        const { events } = JSON.parse(String(init?.body));
        const a = this.answer(events);
        const [status, body] = Array.isArray(a) ? a : [a, '{}'];
        if (status < 300) this.stored.push(...events);
        return new Response(body, { status });
      }),
    });
  }

  actions() { return this.stored.map((e) => e.action); }
}

test('AuditClient: 401, 403, 404, a redirect and a foreign 400 keep the events, show in the metrics, and the events go out later', async () => {
  for (const answer of [401, 403, 404, 302, /** @type {[number, string]} */ ([400, '<html>bad request</html>'])]) {
    const status = Array.isArray(answer) ? answer[0] : answer;
    const rig = new Rig(() => answer);
    rig.client.record({ action: 'x.one' });
    rig.client.record({ action: 'x.two' });
    await rig.client.flush();
    assert.deepEqual([rig.requests.length, rig.client.pendingCount(), rig.client.stats.dropped, rig.client.refusal?.status], [1, 2, 0, status]);
    assert.equal(rig.requests[0].redirect, 'manual', 'a followed 301/302 would turn the POST into a GET');
    assert.ok(rig.client.metricLines().includes(`audit_forward_refused_status ${status}`));
    rig.answer = () => 202;
    await rig.client.flush();
    assert.deepEqual([rig.actions(), rig.client.pendingCount(), rig.client.refusal], [['x.one', 'x.two'], 0, null]);
    assert.ok(rig.client.metricLines().includes('audit_forward_refused_status 0'));
  }
});

test('AuditClient: after a refusal the timer waits 5 s, doubling to 5 min; shutdown does not wait for a refused key', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  const rig = new Rig(() => 401);
  rig.client.record({ action: 'x.one' });
  rig.client.start();
  const settle = () => new Promise((r) => { setImmediate(r); });
  /** @type {number[]} */ const waits = [];
  for (let i = 0; i < 9; i++) {
    const seen = rig.requests.length;
    for (let s = 0; s < 400 && rig.requests.length === seen; s++) { t.mock.timers.tick(1_000); await settle(); }
    await settle();
    waits.push(Number(rig.client.refusal?.retryAt) - Date.now());
  }
  assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  assert.deepEqual(await rig.client.drain({ timeoutMs: 10_000 }), { pending: 1, timedOut: false });
});

test('AuditClient: one bad event does not lose the batch, for 400, 422 and 413', async () => {
  for (const status of [400, 422, 413]) {
    const rig = new Rig((events) => (events.some((e) => e.action === 'Bad') ? [status, status === 413 ? 'too large' : envelope('VALIDATION_FAILED')] : 202));
    for (const action of ['x.a', 'x.b', 'Bad', 'x.c', 'x.d']) rig.client.record({ action });
    await rig.client.flush();
    assert.deepEqual([rig.actions(), rig.client.stats, rig.client.pendingCount()], [['x.a', 'x.b', 'x.c', 'x.d'], { recorded: 5, sent: 4, dropped: 1, failed: 0 }, 0]);
  }
});

test('AuditClient: a refused meta or time is given up before the event is', async () => {
  const meta = new Rig((events) => (events.some((e) => e.meta?.big) ? [400, envelope('META_TOO_LARGE')] : 202));
  meta.client.record({ action: 'x.meta', meta: { big: true } });
  await meta.client.flush();
  assert.deepEqual(meta.stored.map((e) => [e.action, e.meta]), [['x.meta', { metaRefused: 'META_TOO_LARGE' }]]);
  const old = new Rig((events) => (events.some((e) => e.at) ? [400, envelope('TIMESTAMP_INVALID')] : 202));
  old.client.record({ action: 'x.old' });
  const { at } = old.client.buffer[0];
  await old.client.flush();
  assert.deepEqual(old.stored.map((e) => [e.action, e.at, e.meta]), [['x.old', undefined, { occurredAt: at }]]);
});

test('AuditClient: a non-primitive id, a cyclic meta or an unreadable event never blocks the buffer', async () => {
  const rig = new Rig(() => 202);
  /** @type {any} */ const cyclic = {};
  cyclic.self = cyclic;
  const hostile = /** @type {any[]} */ ([
    { action: 'x.null_proto', target: { type: 'route', id: Object.create(null) } },
    { action: 'x.symbol', actor: { type: 'ip', id: Symbol('s') } },
    { action: 'x.bigint', target: { type: 'route', id: 12n }, meta: { n: 12n } },
    { action: 'x.cyclic', meta: cyclic },
  ]);
  for (const e of hostile) assert.equal(rig.client.record(e), true);
  assert.equal(rig.client.record(/** @type {any} */ ({ get action() { throw new Error('unreadable'); } })), false);
  rig.client.record({ action: 'x.last' });
  await rig.client.flush();
  assert.deepEqual(rig.actions(), ['x.null_proto', 'x.symbol', 'x.bigint', 'x.cyclic', 'x.last']);
  assert.deepEqual([rig.stored[0].target, rig.stored[1].actor, rig.stored[2].target, rig.stored[3].meta], [undefined, undefined, { type: 'route', id: '12' }, { metaRefused: 'NOT_SERIALIZABLE' }]);
  assert.deepEqual([rig.client.pendingCount(), rig.client.stats.dropped], [0, 1]);
});

test('AuditClient: fields are cut to what atc-audit accepts; an over-long request id cannot keep an event out of the trail', async () => {
  const rig = new Rig(() => 202);
  const long = 'r'.repeat(5_000);
  rig.client.record({ action: 'x.long', actor: { type: 'ip', id: `${long}1` }, target: { type: 'route', id: `${long}2` }, ip: 'not-an-address', userAgent: long, requestId: long });
  await rig.client.flush();
  const [e] = rig.stored;
  assert.deepEqual([e.actor.id.length, e.target.id.length, e.userAgent.length, e.requestId.length, 'ip' in e], [128, 128, 512, 128, false]);
  assert.notEqual(e.actor.id, e.target.id, 'two long ids stay distinct');
});

test('AuditClient: a buffer that overflows while a batch is on the wire loses no unsent event', async () => {
  const rig = new Rig(() => 202, { batchSize: 10 });
  for (let i = 0; i < AuditClient.MAX_BUFFER; i++) rig.client.record({ action: `x.e${i}` });
  let first = true;
  rig.answer = () => {
    // Five events arrive during the first request: the five oldest, all in flight, are pushed out.
    if (first) for (let i = 0; i < 5; i++) rig.client.record({ action: `x.new${i}` });
    first = false;
    return 202;
  };
  await rig.client.flush();
  assert.equal(new Set(rig.actions()).size, AuditClient.MAX_BUFFER + 5, 'removed by identity: every event was sent once');
  assert.equal(rig.stored.length, AuditClient.MAX_BUFFER + 5);
  assert.equal(rig.client.pendingCount(), 0);
});

test('AuditClient.clamp: a NUL and half a surrogate pair never reach the audit service, wherever they are', () => {
  const bad = 'a\0b\ud800c';
  const e = AuditClient.clamp({ action: 'x.y', actor: { type: 'ip', id: bad, name: bad }, target: { type: 'route', id: bad }, userAgent: bad, requestId: bad });
  assert.deepEqual([e.actor?.id, e.actor?.name, e.target?.id, e.userAgent, e.requestId], Array(5).fill('a\uFFFDb\uFFFDc'));
  assert.equal(AuditClient.clamp({ action: 'x.y', userAgent: 'ok \u{1F600}' }).userAgent, 'ok \u{1F600}');
});

test('AuditClient.drain: a failing audit service is asked a few times in the last second, not in a loop', async () => {
  const rig = new Rig(() => 503, { sleep: undefined });
  rig.client.record({ action: 'x.y' });
  assert.deepEqual(await rig.client.drain({ timeoutMs: 700 }), { pending: 1, timedOut: true });
  assert.ok(rig.requests.length <= 4, `${rig.requests.length} requests`);
});
