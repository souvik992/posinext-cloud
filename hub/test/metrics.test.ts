import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub, HubError } from '../src/hub.ts';
import { createHubServer, routeLabel, type HttpOptions } from '../src/http.ts';
import { HostedOutlets } from '../src/hosted.ts';
import { BackgroundJob } from '../src/lifecycle.ts';
import { exec } from '../src/db.ts';
import {
  Registry, _loopWindowForTests, connections, hosted as hostedM, http as httpM, jobs, labelValue, methodLabel, metrics, outbox, statusLabel, trackConnection,
} from '../src/metrics.ts';
import { cleanup } from './helpers.ts';

// PR 2 step 4: the hub's own metrics (src/metrics.ts) at GET /metrics: small, bounded, per process, behind a key.

const waitUntil = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
};
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

// ---------------------------------------------------------------- the module

test('metrics: counters only go up; labels are the declared ones, in order', () => {
  const r = new Registry();
  const c = r.counter('things_total', 'Things.', ['kind']);
  c.inc({ kind: 'a' }); c.inc({ kind: 'a' }, 2); c.inc({ kind: 'b' });
  c.inc({ kind: 'a' }, -5); c.inc({ kind: 'a' }, Number.NaN); c.inc({ kind: 'a' }, Infinity); // ignored
  c.inc({ kind: 'a', extra: 'x' } as never); // an undeclared label is not a new series
  assert.equal(c.get({ kind: 'a' }), 4);
  assert.equal(c.get({ kind: 'b' }), 1);
  assert.equal(c.size, 2);
  assert.equal(r.render(), '# HELP posinext_hub_things_total Things.\n# TYPE posinext_hub_things_total counter\nposinext_hub_things_total{kind="a"} 4\nposinext_hub_things_total{kind="b"} 1\n');
  // the same name again is the same metric; another type under that name is refused; bad names are refused
  assert.equal(r.counter('things_total', 'x', ['kind']), c);
  assert.throws(() => r.gauge('things_total', 'x'));
  assert.throws(() => r.counter('Bad-Name', 'x'));
  assert.throws(() => r.counter('ok_total', 'x', ['le']));
});

test('metrics: gauges go up, down (never below zero) and are set; collectors run when read, a failing one is skipped', () => {
  const r = new Registry();
  const g = r.gauge('open', 'Open now.', ['type']);
  g.inc({ type: 'sse' }); g.inc({ type: 'sse' }); g.dec({ type: 'sse' });
  assert.equal(g.get({ type: 'sse' }), 1);
  g.dec({ type: 'sse' }); g.dec({ type: 'sse' });
  assert.equal(g.get({ type: 'sse' }), 0, 'a close counted twice cannot go negative');
  g.set({ type: 'x' }, 7); g.set({ type: 'x' }, Number.NaN);
  assert.equal(g.get({ type: 'x' }), 7);
  const q = r.gauge('queue', 'Queue.', ['name']);
  let n = 3;
  q.collectWith(() => [[{ name: 'a' }, n]], 'a');
  q.collectWith(() => [[{ name: 'b' }, 5]], 'b');
  q.collectWith(() => { throw new Error('database closed'); }, 'c');
  assert.match(r.render(), /posinext_hub_queue\{name="a"\} 3\nposinext_hub_queue\{name="b"\} 5/);
  n = 4;
  assert.match(r.render(), /posinext_hub_queue\{name="a"\} 4/);
  // a later collector with the same key replaces the earlier (the newest component instance counts)
  q.collectWith(() => [[{ name: 'a' }, 9]], 'a');
  assert.match(r.render(), /posinext_hub_queue\{name="a"\} 9/);
});

test('metrics: histograms count into fixed buckets (cumulative when read), with sum and count', () => {
  const r = new Registry();
  const h = r.histogram('took_seconds', 'Took.', ['job'], [0.1, 1, 10]);
  for (const v of [0.05, 0.1, 0.5, 1, 5, 100]) h.observe({ job: 'j' }, v);
  h.observe({ job: 'j' }, -1); h.observe({ job: 'j' }, Number.NaN); // ignored
  assert.deepEqual(h.snapshot({ job: 'j' }), { buckets: [[0.1, 2], [1, 4], [10, 5]], sum: 106.65, count: 6 });
  const text = r.render();
  assert.match(text, /# TYPE posinext_hub_took_seconds histogram/);
  assert.match(text, /posinext_hub_took_seconds_bucket\{job="j",le="0.1"\} 2\n/);
  assert.match(text, /posinext_hub_took_seconds_bucket\{job="j",le="10"\} 5\n/);
  assert.match(text, /posinext_hub_took_seconds_bucket\{job="j",le="\+Inf"\} 6\n/);
  assert.match(text, /posinext_hub_took_seconds_sum\{job="j"\} 106.65\n/);
  assert.match(text, /posinext_hub_took_seconds_count\{job="j"\} 6\n/);
  assert.throws(() => r.histogram('bad_seconds', 'x', [], [1, 1]));
  assert.throws(() => r.histogram('none_seconds', 'x', [], []));
});

test('metrics: label values are cleaned and escaped; past maxSeries new combinations fold into "other"', () => {
  assert.equal(labelValue('a\nb\u0000c'), 'abc');
  assert.equal(labelValue('x'.repeat(500)).length, 100);
  assert.equal(labelValue(undefined), '');
  assert.equal(labelValue({}), '');
  const r = new Registry();
  const c = r.counter('esc_total', 'Help with a \\ backslash\nand a newline.', ['v']);
  c.inc({ v: 'say "hi" \\ there' });
  const text = r.render();
  assert.match(text, /# HELP posinext_hub_esc_total Help with a \\\\ backslash\\nand a newline\./);
  assert.match(text, /posinext_hub_esc_total\{v="say \\"hi\\" \\\\ there"\} 1/);
  // cardinality: at most 3 series; the 4th and later land in one "other" series
  const capped = r.counter('capped_total', 'x', ['route', 'status'], 3);
  for (let i = 0; i < 50; i++) capped.inc({ route: `/r/${i}`, status: '200' });
  capped.inc({ route: '/r/0', status: '200' }); // an existing series still counts as itself
  assert.equal(capped.size, 4);
  assert.equal(capped.get({ route: '/r/0', status: '200' }), 2);
  assert.equal(capped.get({ route: 'other', status: 'other' }), 47);
  // the hub's own label helpers
  assert.deepEqual(['GET', 'POST', 'PROPFIND', undefined, 'get'].map(methodLabel), ['GET', 'POST', 'other', 'other', 'other']);
  assert.deepEqual([200, 404, 499, 99, 600, 1.5].map(statusLabel), ['200', '404', '499', 'other', 'other', 'other']);
  assert.deepEqual([undefined, 'GET /v1/orders/:id', '(outlet)', 'UPGRADE'].map(routeLabel), ['(unmatched)', '/v1/orders/:id', '(outlet)', 'UPGRADE']);
});

test('metrics: a tracked connection is closed once, whatever closes it', () => {
  const before = { active: connections.active.get({ type: 'sse' }), closed: connections.closed.get({ type: 'sse', reason: 'closed' }) };
  let t = 1000;
  const close = trackConnection('sse', () => t);
  assert.equal(connections.active.get({ type: 'sse' }), before.active + 1);
  t = 61_000;
  close(); close('shutdown'); close();
  assert.equal(connections.active.get({ type: 'sse' }), before.active);
  assert.equal(connections.closed.get({ type: 'sse', reason: 'closed' }), before.closed + 1);
  assert.equal(connections.closed.get({ type: 'sse', reason: 'shutdown' }), 0);
});

// ---------------------------------------------------------------- HTTP

async function setUp(extra: Partial<HttpOptions> = { adminKey: 'admin-key-for-tests', metricsToken: 'metrics-token-for-tests' }) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-metrics-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const server = createHubServer(hub, { deviceDomain: 'cloud.test', publicUrl: 'https://cloud.test', heartbeatMs: 60_000, log: { warn() {}, info() {}, error() {}, debug() {} }, ...extra });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const inject = (fn: () => unknown) => { (hub as unknown as { siteForEditor: () => unknown }).siteForEditor = fn; };
  const scrape = async (headers: Record<string, string> = { authorization: 'Bearer metrics-token-for-tests' }) => {
    const r = await fetch(`${base}/metrics`, { headers });
    return { status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), text: await r.text() };
  };
  let closed = false;
  const finish = async () => { if (!closed) { closed = true; await server.shutdown({ graceMs: 200 }); } hub.close(); cleanup(dir); };
  return { dir, hub, server, port, base, inject, scrape, finish };
}
async function pairDevice(base: string, adminKey = 'admin-key-for-tests') {
  const store = (await (await fetch(`${base}/v1/admin/stores`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': adminKey }, body: JSON.stringify({ slug: 'spice-garden', name: 'Spice Garden' }) })).json()) as { storeId: string; pairingCode: string };
  const key = ((await (await fetch(`${base}/v1/pos/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: store.pairingCode, deviceName: 'DinePOS' }) })).json()) as { deviceKey: string }).deviceKey;
  return { storeId: store.storeId, key };
}
const req = (method: string, route: string, status: number) => httpM.requests.get({ method, route, status: String(status) });

test('http metrics: requests by method, route pattern and status; 4xx / 5xx; handler failures; durations', async () => {
  const s = await setUp();
  try {
    const b = {
      ok: req('GET', '/health', 200), nf: req('GET', '(unmatched)', 404), site: req('GET', '/v1/site/:slug', 500), other: req('other', '(unmatched)', 405),
      c4: httpM.responses.get({ class: '4xx' }), c5: httpM.responses.get({ class: '5xx' }), fail: httpM.failures.get({ kind: 'internal' }),
      dur: httpM.duration.snapshot({ method: 'GET', route: '/health' })?.count ?? 0,
    };
    await fetch(`${s.base}/health`); await fetch(`${s.base}/health`);
    await fetch(`${s.base}/no/such/path/owner@shop.in`);
    s.inject(() => { throw new TypeError('bug'); });
    await fetch(`${s.base}/v1/site/some-secret-slug?token=abc`);
    await fetch(`${s.base}/health`, { method: 'PROPFIND' });
    await waitUntil(() => req('GET', '/health', 200) === b.ok + 2 && req('other', '(unmatched)', 405) === b.other + 1);
    assert.equal(req('GET', '(unmatched)', 404), b.nf + 1, 'an unknown path is (unmatched), never the URL');
    assert.equal(req('GET', '/v1/site/:slug', 500), b.site + 1, 'the pattern, not the slug');
    assert.equal(httpM.responses.get({ class: '4xx' }), b.c4 + 2);
    assert.equal(httpM.responses.get({ class: '5xx' }), b.c5 + 1);
    assert.equal(httpM.failures.get({ kind: 'internal' }), b.fail + 1);
    assert.equal(httpM.duration.snapshot({ method: 'GET', route: '/health' })!.count, b.dur + 2);
    // a refusal is not a handler failure
    s.inject(() => { throw new HubError('NOT_FOUND', 'No such site.', 404); });
    await fetch(`${s.base}/v1/site/x`);
    assert.equal(httpM.failures.get({ kind: 'internal' }), b.fail + 1);
    const text = (await s.scrape()).text;
    for (const leak of ['some-secret-slug', 'token=abc', 'owner@shop.in', 'no/such/path']) assert.ok(!text.includes(leak), leak);
  } finally { await s.finish(); }
});

test('http metrics: a request is in flight until answered; the duration is observed; a caller that leaves is 499', async () => {
  const s = await setUp();
  try {
    const base0 = httpM.inFlight.get();
    const route = '/v1/site/:slug';
    const before = { dur: httpM.duration.snapshot({ method: 'GET', route })?.count ?? 0, gone: req('GET', route, 499) };
    const g = gate();
    s.inject(async () => { await g.p; return { ok: true }; });
    const pending = fetch(`${s.base}/v1/site/x`);
    await waitUntil(() => httpM.inFlight.get() === base0 + 1);
    await new Promise((r) => setTimeout(r, 30));
    g.open();
    assert.equal((await pending).status, 200);
    await waitUntil(() => httpM.inFlight.get() === base0);
    const snap = httpM.duration.snapshot({ method: 'GET', route })!;
    assert.equal(snap.count, before.dur + 1);
    assert.ok(snap.sum >= 0.02, 'the wait is in the duration');
    // the caller goes away before the answer
    const g2 = gate();
    s.inject(async () => { await g2.p; return { ok: true }; });
    const ac = new AbortController();
    const gone = fetch(`${s.base}/v1/site/x`, { signal: ac.signal }).catch(() => null);
    await waitUntil(() => httpM.inFlight.get() === base0 + 1);
    ac.abort();
    await gone;
    await waitUntil(() => req('GET', route, 499) === before.gone + 1);
    assert.equal(httpM.inFlight.get(), base0, 'in flight goes back down when the caller leaves');
    g2.open();
  } finally { await s.finish(); }
});

// ---------------------------------------------------------------- live connections

test('connection metrics: an SSE stream is a connection (not a request in flight); closed by the client or by shutdown', async () => {
  const s = await setUp();
  try {
    const { key } = await pairDevice(s.base);
    const t = { active: connections.active.get({ type: 'sse' }), closed: connections.closed.get({ type: 'sse', reason: 'closed' }), shut: connections.closed.get({ type: 'sse', reason: 'shutdown' }), opened: connections.opened.get({ type: 'sse' }) };
    const durCount = () => connections.duration.snapshot({ type: 'sse' })?.count ?? 0;
    const d0 = durCount();
    const inflight0 = httpM.inFlight.get();
    const ac = new AbortController();
    const r = await fetch(`${s.base}/v1/pos/events`, { headers: { authorization: `Bearer ${key}` }, signal: ac.signal });
    assert.equal(r.status, 200);
    await waitUntil(() => connections.active.get({ type: 'sse' }) === t.active + 1);
    assert.equal(connections.opened.get({ type: 'sse' }), t.opened + 1);
    assert.equal(httpM.inFlight.get(), inflight0, 'a live stream is not a request in flight');
    ac.abort();
    await waitUntil(() => connections.active.get({ type: 'sse' }) === t.active);
    assert.equal(connections.closed.get({ type: 'sse', reason: 'closed' }), t.closed + 1);
    assert.equal(durCount(), d0 + 1, 'its lifetime is a connection duration');
    // the stream's request is counted once (200), but not in request durations
    const dur = httpM.duration.snapshot({ method: 'GET', route: '/v1/pos/events' });
    assert.equal(dur, null);
    // shutdown ends the streams still open
    const r2 = await fetch(`${s.base}/v1/pos/events`, { headers: { authorization: `Bearer ${key}` } });
    const reader = r2.body!.getReader();
    void (async () => { try { for (;;) { if ((await reader.read()).done) break; } } catch { /* ended */ } })();
    await waitUntil(() => connections.active.get({ type: 'sse' }) === t.active + 1);
    await s.server.shutdown({ graceMs: 200 });
    await waitUntil(() => connections.active.get({ type: 'sse' }) === t.active);
    assert.equal(connections.closed.get({ type: 'sse', reason: 'shutdown' }), t.shut + 1);
    assert.equal(httpM.inFlight.get(), inflight0);
  } finally { await s.finish(); }
});

/** A raw WebSocket handshake (fetch and WebSocket cannot set Host): resolves with the status, and the socket on 101. */
function rawUpgrade(port: number, host: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; socket?: Duplex }>((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, path, headers: { host, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers }, setHost: false });
    r.on('response', (res) => { res.resume(); resolve({ status: res.statusCode ?? 0 }); });
    r.on('upgrade', (_res, socket: Duplex) => resolve({ status: 101, socket }));
    r.on('error', () => resolve({ status: 0 }));
    r.end();
  });
}
const openTunnel = async (base: string, key: string) => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/pos/tunnel`, { headers: { authorization: `Bearer ${key}` } } as never);
  await new Promise<void>((r, j) => { ws.onopen = () => r(); ws.onerror = () => j(new Error('tunnel refused')); });
  return ws;
};

test('connection metrics: outlet tunnels and device streams open, are replaced, fail, close and end at shutdown', async () => {
  const s = await setUp();
  try {
    const { key } = await pairDevice(s.base);
    const g = (type: string) => connections.active.get({ type });
    const closed = (type: string, reason: string) => connections.closed.get({ type, reason });
    const failed = (type: string, status: string) => connections.failed.get({ type, status });
    const t0 = { tunnel: g('tunnel'), dev: g('device_stream'), replaced: closed('tunnel', 'replaced'), tClosed: closed('tunnel', 'closed'), shut: closed('tunnel', 'shutdown'), f401: failed('tunnel', '401'), f503: failed('device_stream', '503'), devClosed: closed('device_stream', 'closed') };
    // a device stream while the outlet is offline: refused (503), counted as failed, nothing left open
    assert.equal((await rawUpgrade(s.port, 'spice-garden.cloud.test', '/v1/stream')).status, 503);
    assert.equal(failed('device_stream', '503'), t0.f503 + 1);
    // a tunnel with a wrong key: refused (401)
    await assert.rejects(openTunnel(s.base, 'wrong-key'));
    // (Node's WebSocket client may try the handshake twice on a 401: each refusal is counted)
    await waitUntil(() => failed('tunnel', '401') > t0.f401);
    assert.equal(g('tunnel'), t0.tunnel);
    // a tunnel, then a newer one for the same outlet: the older is replaced; one is open
    const first = await openTunnel(s.base, key);
    await waitUntil(() => g('tunnel') === t0.tunnel + 1);
    const second = await openTunnel(s.base, key);
    await waitUntil(() => closed('tunnel', 'replaced') === t0.replaced + 1);
    assert.equal(g('tunnel'), t0.tunnel + 1, 'a replaced tunnel is not counted twice');
    void first;
    // a device stream through the live tunnel, then the device goes away
    const dev = await rawUpgrade(s.port, 'spice-garden.cloud.test', '/v1/stream');
    assert.equal(dev.status, 101);
    await waitUntil(() => g('device_stream') === t0.dev + 1);
    dev.socket!.destroy();
    await waitUntil(() => g('device_stream') === t0.dev);
    assert.equal(closed('device_stream', 'closed'), t0.devClosed + 1);
    // the outlet closes its tunnel itself
    second.close();
    await waitUntil(() => g('tunnel') === t0.tunnel);
    assert.equal(closed('tunnel', 'closed'), t0.tClosed + 1);
    // shutdown ends the tunnels still open
    await openTunnel(s.base, key);
    await waitUntil(() => g('tunnel') === t0.tunnel + 1);
    await s.server.shutdown({ graceMs: 200 });
    await waitUntil(() => g('tunnel') === t0.tunnel);
    assert.equal(closed('tunnel', 'shutdown'), t0.shut + 1);
    // a stream asked for while the hub is stopping: refused, counted
    const f = connections.failed.get({ type: 'unknown', status: '503' });
    const late = await rawUpgrade(s.port, 'x', '/v1/pos/tunnel').catch(() => ({ status: 0 }));
    if (late.status === 503) assert.equal(connections.failed.get({ type: 'unknown', status: '503' }), f + 1);
  } finally { await s.finish(); }
});

// ---------------------------------------------------------------- background work

test('job metrics: runs by result, duration, running now', async () => {
  const before = { ok: jobs.runs.get({ job: 'metrics-test-job', result: 'ok' }), failed: jobs.runs.get({ job: 'metrics-test-job', result: 'failed' }) };
  let fail = false;
  const g = gate();
  const job = new BackgroundJob('metrics test job', async () => { await g.p; if (fail) throw new Error('boom'); }, { info() {}, warn() {}, error() {} });
  const run = job.run();
  assert.equal(jobs.running.get({ job: 'metrics-test-job' }), 1);
  g.open();
  await run;
  assert.equal(jobs.running.get({ job: 'metrics-test-job' }), 0);
  fail = true;
  await job.run();
  assert.equal(jobs.runs.get({ job: 'metrics-test-job', result: 'ok' }), before.ok + 1);
  assert.equal(jobs.runs.get({ job: 'metrics-test-job', result: 'failed' }), before.failed + 1);
  assert.equal(jobs.duration.snapshot({ job: 'metrics-test-job' })!.count, 2);
  assert.equal(jobs.running.get({ job: 'metrics-test-job' }), 0);
  await job.stop();
});

test('outbox metrics: pending, overdue and oldest age are read at scrape time; processing results are counted', async () => {
  const s = await setUp();
  try {
    const now = Date.now();
    // two UrbanPiper items (one due 120 s ago, created 300 s ago), one done; one Ownly item due 60 s ago
    exec(s.hub.db, `INSERT INTO up_outbox (store_id, kind, method, path, body_json, label, next_at, created_at) VALUES (NULL, 'k', 'POST', '/x', '{}', 'Swiggy', ?, ?)`, now - 120_000, now - 300_000);
    exec(s.hub.db, `INSERT INTO up_outbox (store_id, kind, method, path, body_json, label, next_at, created_at) VALUES (NULL, 'k', 'POST', '/x', '{}', 'Swiggy', ?, ?)`, now + 600_000, now - 10_000);
    exec(s.hub.db, `INSERT INTO up_outbox (store_id, kind, method, path, body_json, label, next_at, created_at, done_at) VALUES (NULL, 'k', 'POST', '/x', '{}', 'Swiggy', ?, ?, ?)`, now - 900_000, now - 900_000, now - 800_000);
    exec(s.hub.db, `INSERT INTO ownly_outbox (store_id, order_id, body_json, next_at) VALUES ('s1', 'o1', '{}', ?)`, now - 60_000);
    const text = (await s.scrape()).text;
    assert.match(text, /posinext_hub_outbox_pending\{outbox="urbanpiper"\} 2\n/);
    assert.match(text, /posinext_hub_outbox_pending\{outbox="ownly"\} 1\n/);
    const num = (re: RegExp) => Number(re.exec(text)?.[1]);
    const overdueUp = num(/posinext_hub_outbox_overdue_seconds\{outbox="urbanpiper"\} ([\d.]+)/);
    const oldestUp = num(/posinext_hub_outbox_oldest_age_seconds\{outbox="urbanpiper"\} ([\d.]+)/);
    const overdueOw = num(/posinext_hub_outbox_overdue_seconds\{outbox="ownly"\} ([\d.]+)/);
    assert.ok(overdueUp >= 120 && overdueUp < 130, String(overdueUp));
    assert.ok(oldestUp >= 300 && oldestUp < 310, String(oldestUp));
    assert.ok(overdueOw >= 60 && overdueOw < 70, String(overdueOw));
    // the due UrbanPiper item cannot be sent (no UrbanPiper account): given up, counted as failed
    const failed0 = outbox.processed.get({ outbox: 'urbanpiper', result: 'failed' });
    // an UrbanPiper on the same hub, pumped by hand (as the hub's sweep does every 5 s)
    const { UrbanPiper } = await import('../src/urbanpiper.ts');
    const mine = new UrbanPiper(s.hub, { kick: false, fetch: async () => { throw new Error('no network in this test'); } });
    await mine.pump();
    assert.equal(outbox.processed.get({ outbox: 'urbanpiper', result: 'failed' }), failed0 + 1);
    assert.match((await s.scrape()).text, /posinext_hub_outbox_pending\{outbox="urbanpiper"\} 1\n/);
    // nothing pending: 0, not a stale figure
    exec(s.hub.db, 'UPDATE up_outbox SET done_at = ? WHERE done_at IS NULL', now);
    exec(s.hub.db, 'UPDATE ownly_outbox SET done_at = ? WHERE done_at IS NULL', now);
    const after = (await s.scrape()).text;
    assert.match(after, /posinext_hub_outbox_pending\{outbox="urbanpiper"\} 0\n/);
    assert.match(after, /posinext_hub_outbox_overdue_seconds\{outbox="ownly"\} 0\n/);
  } finally { await s.finish(); }
});

function fakeOutletServer(dir: string): string {
  const f = join(dir, 'fake-outlet.mjs');
  writeFileSync(f, `import { writeFileSync } from 'node:fs';
import http from 'node:http';
writeFileSync('pid', String(process.pid));
http.createServer((q, r) => r.end('{}')).listen(Number(process.env.DINEPOS_PORT), '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`);
  return f;
}

test('hosted outlet metrics: configured and running outlets; an unexpected exit is a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-metrics-hosted-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  hub.createStore('outlet-one', 'Outlet One', 'fine_dine');
  const st = hub.store({ slug: 'outlet-one' });
  const hosted = new HostedOutlets(hub, { serverEntry: fakeOutletServer(dir), dataRoot: join(dir, 'outlets'), basePort: 6600 + Math.floor(Math.random() * 300), log: { info() {}, warn() {} } });
  const pidFile = join(dir, 'outlets', st.id, 'pid');
  const pid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0);
  const val = (state: string) => Number(new RegExp(`posinext_hub_hosted_outlets\\{state="${state}"\\} (\\d+)`).exec(metrics.render())?.[1]);
  try {
    assert.deepEqual([val('configured'), val('running')], [0, 0]);
    const restarts0 = hostedM.restarts.get();
    hosted.enable('outlet-one');
    await waitUntil(() => pid() > 0 && hosted.status(st.id).running, 8000);
    assert.deepEqual([val('configured'), val('running')], [1, 1]);
    const first = pid();
    process.kill(first);
    await waitUntil(() => !hosted.status(st.id).running || pid() !== first, 8000);
    await waitUntil(() => pid() !== first && hosted.status(st.id).running, 8000);
    assert.equal(hostedM.restarts.get(), restarts0 + 1);
    assert.deepEqual([val('configured'), val('running')], [1, 1]);
    await hosted.stop();
    assert.equal(val('running'), 0);
    assert.equal(hostedM.restarts.get(), restarts0 + 1, 'a stop is not a restart');
  } finally {
    await hosted.stop();
    hub.close();
    cleanup(dir);
  }
});

// ---------------------------------------------------------------- the process

test('process metrics: uptime, memory and CPU in seconds and bytes; event-loop delay once measured', () => {
  _loopWindowForTests({ p50: 0.012, p99: 0.034, max: 0.2 });
  const text = metrics.render();
  const num = (name: string) => Number(new RegExp(`^posinext_hub_${name} ([\\d.e+-]+)$`, 'm').exec(text)?.[1]);
  assert.ok(num('process_uptime_seconds') > 0);
  assert.ok(num('process_resident_memory_bytes') > 1024 * 1024);
  assert.ok(num('process_heap_used_bytes') > 0 && num('process_heap_used_bytes') <= num('process_heap_total_bytes'));
  assert.ok(num('process_external_memory_bytes') >= 0);
  assert.match(text, /^posinext_hub_process_cpu_seconds\{mode="user"\} [\d.e+-]+$/m);
  assert.match(text, /^posinext_hub_process_cpu_seconds\{mode="system"\} [\d.e+-]+$/m);
  assert.match(text, /^posinext_hub_event_loop_delay_seconds\{quantile="0.99"\} 0.034$/m);
  assert.match(text, /^posinext_hub_event_loop_delay_seconds\{quantile="1"\} 0.2$/m);
  // every metric has HELP and TYPE, and every sample line is name{labels} value
  for (const line of text.trimEnd().split('\n')) assert.match(line, /^(# (HELP|TYPE) posinext_hub_\w+ .+|posinext_hub_\w+(\{[^}]*\})? [-+\w.]+)$/, line);
});

// ---------------------------------------------------------------- the endpoint

test('metrics endpoint: 404 when no key is configured (as an unknown route)', async () => {
  const s = await setUp({});
  try {
    const a = await s.scrape({});
    const b = await fetch(`${s.base}/no-such-thing`);
    assert.equal(a.status, 404);
    assert.equal(a.text, await b.text());
    assert.equal((await s.scrape({ authorization: 'Bearer anything', 'x-admin-key': 'anything' })).status, 404);
  } finally { await s.finish(); }
});

test('metrics endpoint: the metrics token or the admin key; Prometheus text, no-store; not counted in its own metrics', async () => {
  const s = await setUp();
  try {
    assert.equal((await s.scrape({})).status, 401);
    assert.equal((await s.scrape({ authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await s.scrape({ authorization: 'Bearer admin-key-for-tests' })).status, 401, 'the admin key is not a bearer token');
    assert.equal((await s.scrape({ 'x-admin-key': 'metrics-token-for-tests' })).status, 401, 'the metrics token is not an admin key');
    const ok = await s.scrape();
    assert.equal(ok.status, 200);
    assert.equal(ok.type, 'text/plain; version=0.0.4; charset=utf-8');
    assert.equal(ok.cache, 'no-store');
    assert.match(ok.text, /# TYPE posinext_hub_http_requests_total counter/);
    assert.equal((await s.scrape({ 'x-admin-key': 'admin-key-for-tests' })).status, 200);
    // the scrape itself is not traffic
    assert.equal(httpM.requests.get({ method: 'GET', route: '/metrics', status: '200' }), 0);
    assert.equal(httpM.requests.get({ method: 'GET', route: '/metrics', status: '401' }), 0);
    assert.ok(!(await s.scrape()).text.includes('route="/metrics"'));
    // the metrics token opens nothing else
    assert.equal((await fetch(`${s.base}/v1/admin/demo-requests`, { headers: { 'x-admin-key': 'metrics-token-for-tests' } })).status, 403);
    assert.equal((await fetch(`${s.base}/v1/admin/demo-requests`, { headers: { authorization: 'Bearer metrics-token-for-tests' } })).status, 403);
  } finally { await s.finish(); }
});

test('metrics endpoint: only the token configured works; wrong keys are limited with the admin key\'s limit', async () => {
  const s = await setUp({ metricsToken: 'only-a-metrics-token' });
  try {
    assert.equal((await s.scrape({ authorization: 'Bearer only-a-metrics-token' })).status, 200);
    assert.equal((await s.scrape({ 'x-admin-key': '' })).status, 401);
    for (let i = 0; i < 8; i++) assert.equal((await s.scrape({ authorization: `Bearer guess-${i}` })).status, 401);
    // 10 wrong keys a minute from one address, then even the right key waits
    assert.equal((await s.scrape({ authorization: 'Bearer guess-9' })).status, 401);
    assert.equal((await s.scrape({ authorization: 'Bearer only-a-metrics-token' })).status, 429);
  } finally { await s.finish(); }
});

test('metrics endpoint: no request id, URL, address, key or business value in the output', async () => {
  const s = await setUp();
  try {
    const { key } = await pairDevice(s.base);
    await fetch(`${s.base}/v1/orders/ord_SECRET_123?token=tok_SECRET_456`, { headers: { 'x-request-id': 'leak-check-request-0001' } });
    await fetch(`${s.base}/v1/pos/backups`, { headers: { authorization: `Bearer ${key}` } });
    await fetch(`${s.base}/v1/site/owner@shop.in/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'hunter2-secret' }) });
    const text = (await s.scrape()).text;
    for (const leak of ['ord_SECRET_123', 'tok_SECRET_456', 'leak-check-request-0001', key, 'owner@shop.in', 'hunter2-secret', 'spice-garden', 'admin-key-for-tests', 'metrics-token-for-tests', 'Spice Garden']) {
      assert.ok(!text.includes(leak), `metrics output has ${leak}`);
    }
    assert.match(text, /route="\/v1\/orders\/:id"/);
  } finally { await s.finish(); }
});
