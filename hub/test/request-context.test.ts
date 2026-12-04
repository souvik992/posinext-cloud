import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub, HubError } from '../src/hub.ts';
import { createHubServer } from '../src/http.ts';
import { createLogger } from '../src/logger.ts';
import { BackgroundJob } from '../src/lifecycle.ts';
import { acceptRequestId, currentContext, detached, requestIdFrom, runOperation, runRequest } from '../src/request-context.ts';
import { cleanup } from './helpers.ts';

// PR 2 step 2: every request gets an id (the caller's when acceptable, else a new UUID), sent back in X-Request-ID and
// put on every log line the request causes; live streams get their own connection id; background runs their own
// operation id, never a request's.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Line = Record<string, any>;

function captureLog() {
  const lines: Line[] = [];
  const push = (l: string) => { lines.push(JSON.parse(l)); };
  return { lines, log: createLogger({ level: 'debug', stdout: push, stderr: push }, {}) };
}

async function setUp(extra: { deviceDomain?: string; publicUrl?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-reqid-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const c = captureLog();
  const server = createHubServer(hub, { adminKey: 'admin-key', heartbeatMs: 100, log: c.log, ...extra });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const store = (await (await fetch(`${base}/v1/admin/stores`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'admin-key' }, body: JSON.stringify({ slug: 'spice-garden', name: 'Spice Garden' }) })).json()) as { storeId: string; pairingCode: string };
  const key = ((await (await fetch(`${base}/v1/pos/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: store.pairingCode, deviceName: 'DinePOS' }) })).json()) as { deviceKey: string }).deviceKey;
  const close = async () => { await server.shutdown({ graceMs: 300 }); hub.close(); cleanup(dir); };
  return { dir, hub, server, port, base, key, storeId: store.storeId, lines: c.lines, log: c.log, close };
}

/** A request on a raw socket, so any header bytes can be sent; resolves with the status line and headers. */
function raw(port: number, text: string): Promise<{ status: number; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(text));
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const [first, ...rest] = buf.slice(0, end).split('\r\n');
      const headers: Record<string, string> = {};
      for (const l of rest) { const i = l.indexOf(':'); headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); }
      s.destroy();
      resolve({ status: Number(first!.split(' ')[1]), headers });
    });
    s.on('error', reject);
  });
}

// ---------------------------------------------------------------- the id itself

test('request id: the trust policy accepts 8-128 safe characters as sent, and nothing else', () => {
  for (const ok of ['3f2a1b4c-0000-4000-8000-123456789012', '01JDXYZABCDEF0123456789ABC', 'req-abc123', 'trace.span:01_x', 'a'.repeat(128)]) assert.equal(acceptRequestId(ok), ok, ok);
  for (const bad of [undefined, null, '', 'short', 'a'.repeat(129), ' leading-space', 'has space in it', 'quote"inside1', 'new\nline-1234', 'cr\rlf-12345', 'nul\u0000byte-123', 'tab\tinside-123', 'unicode-é-123456', '-starts-with-dash', 'x'.repeat(10_000),
    ['abcdefgh1', 'abcdefgh2'], { id: 'abcdefgh1' }, 12345678901, true]) assert.equal(acceptRequestId(bad), null, JSON.stringify(bad));
  assert.deepEqual(requestIdFrom({ 'x-request-id': 'req-abc123' }), { id: 'req-abc123', supplied: true });
  const made = requestIdFrom({ 'x-request-id': 'bad id' });
  assert.equal(made.supplied, false);
  assert.match(made.id, UUID);
});

test('request id: a new UUID when none is sent; the valid one sent is echoed; invalid, oversized, repeated or control-character ids are replaced', async () => {
  const s = await setUp();
  try {
    const none = await fetch(`${s.base}/health`);
    assert.equal(none.status, 200);
    assert.match(none.headers.get('x-request-id')!, UUID);
    const two = await fetch(`${s.base}/health`);
    assert.notEqual(two.headers.get('x-request-id'), none.headers.get('x-request-id'));
    assert.equal((await fetch(`${s.base}/health`, { headers: { 'X-Request-ID': 'req-abc123' } })).headers.get('x-request-id'), 'req-abc123');
    for (const bad of ['has space', 'x'.repeat(129), 'quote"inside1', '<script>alert(1)</script>']) {
      const got = (await fetch(`${s.base}/health`, { headers: { 'X-Request-ID': bad } })).headers.get('x-request-id')!;
      assert.match(got, UUID, bad);
    }
    // a control character (tab: the only one HTTP lets through) and a repeated header (joined as "a, b") are replaced
    const tab = await raw(s.port, 'GET /health HTTP/1.1\r\nHost: x\r\nX-Request-ID: tab\there-12345\r\nConnection: close\r\n\r\n');
    assert.match(tab.headers['x-request-id']!, UUID);
    const twice = await raw(s.port, 'GET /health HTTP/1.1\r\nHost: x\r\nX-Request-ID: req-one-1234\r\nX-Request-ID: req-two-1234\r\nConnection: close\r\n\r\n');
    assert.match(twice.headers['x-request-id']!, UUID);
    // what was refused never reaches a log line
    assert.equal(JSON.stringify(s.lines).includes('<script>'), false);
  } finally {
    await s.close();
  }
});

test('request id: on 2xx, 4xx (not found, auth failures, validation) and 5xx answers alike, and readable by other sites (CORS)', async () => {
  const s = await setUp();
  try {
    const h = (r: Response) => r.headers.get('x-request-id');
    const ok = await fetch(`${s.base}/v1/admin/demo-requests`, { headers: { 'x-admin-key': 'admin-key', 'X-Request-ID': 'req-ok-0001' } });
    assert.equal(ok.status, 200); assert.equal(h(ok), 'req-ok-0001');
    const missing = await fetch(`${s.base}/no/such/page`, { headers: { 'X-Request-ID': 'req-404-0001' } });
    assert.equal(missing.status, 404); assert.equal(h(missing), 'req-404-0001');
    assert.deepEqual(await missing.json(), { error: { code: 'NOT_FOUND', message: 'Not found.' } }); // body unchanged
    const noAdmin = await fetch(`${s.base}/v1/admin/demo-requests`, { headers: { 'X-Request-ID': 'req-403-0001' } });
    assert.equal(noAdmin.status, 403); assert.equal(h(noAdmin), 'req-403-0001');
    const noDevice = await fetch(`${s.base}/v1/pos/backups`, { headers: { authorization: 'Bearer nope', 'X-Request-ID': 'req-401-0001' } });
    assert.ok(noDevice.status >= 400 && noDevice.status < 500); assert.equal(h(noDevice), 'req-401-0001');
    const badJson = await fetch(`${s.base}/v1/otp/verify`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-Request-ID': 'req-400-0001' }, body: '{' });
    assert.equal(badJson.status, 400); assert.equal(h(badJson), 'req-400-0001');
    (s.hub as unknown as { siteForEditor: () => never }).siteForEditor = () => { throw new TypeError('boom'); };
    const fail = await fetch(`${s.base}/v1/site/spice-garden`, { headers: { 'X-Request-ID': 'req-500-0001' } });
    assert.equal(fail.status, 500); assert.equal(h(fail), 'req-500-0001');
    const err = s.lines.find((l) => l.event === 'HTTP_REQUEST_FAILED')!;
    assert.equal(err.request_id, 'req-500-0001');
    assert.equal(err.level, 'ERROR');
    // a site's page can read it: exposed with the CORS headers, also on the preflight
    const cors = await fetch(`${s.base}/v1/kb`, { headers: { origin: 'https://shop.example' } });
    assert.ok(h(cors));
    const pre = await fetch(`${s.base}/v1/otp/send`, { method: 'OPTIONS', headers: { 'X-Request-ID': 'req-opt-0001' } });
    assert.equal(pre.headers.get('access-control-expose-headers'), 'X-Request-ID');
    assert.equal(h(pre), 'req-opt-0001');
  } finally {
    await s.close();
  }
});

test('request id: requests refused while shutting down carry it too (HTTP 503 and WebSocket upgrades)', async () => {
  const s = await setUp();
  try {
    const stopping = s.server.shutdown({ graceMs: 300 });
    // an HTTP request on a connection already open (the listener is closed by now): a real request and response
    // on a stand-in socket
    let written = '';
    const sock = new Duplex({ read() {}, write(chunk, _e, cb) { written += String(chunk); cb(); } });
    const req = new http.IncomingMessage(sock as unknown as net.Socket);
    Object.assign(req, { method: 'GET', url: '/health', headers: { 'x-request-id': 'req-drain-001' } });
    const res = new http.ServerResponse(req);
    res.assignSocket(sock as unknown as net.Socket);
    s.server.emit('request', req, res);
    await new Promise((r) => setTimeout(r, 50));
    assert.match(written, /^HTTP\/1\.1 503 /);
    assert.match(written, /X-Request-ID: req-drain-001\r\n/i);
    // an upgrade
    let up = '';
    const usock = new Duplex({ read() {}, write(chunk, _e, cb) { up += String(chunk); cb(); } });
    s.server.emit('upgrade', { url: '/v1/pos/tunnel', headers: { 'x-request-id': 'req-drain-002' } }, usock, Buffer.alloc(0));
    assert.match(up, /^HTTP\/1\.1 503 [^\r]*\r\n(?:.*\r\n)*X-Request-ID: req-drain-002\r\n/);
    await stopping;
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------- context propagation

test('request context: concurrent requests never share an id; it follows awaits, timers, database work and outgoing calls', async () => {
  const s = await setUp();
  // an outside service the request calls (e.g. a webhook or partner API)
  const outside = http.createServer((q, r) => setTimeout(() => r.end('{"ok":true}'), Math.random() * 20));
  await new Promise<void>((r) => outside.listen(0, '127.0.0.1', () => r()));
  const outsideUrl = `http://127.0.0.1:${(outside.address() as net.AddressInfo).port}/`;
  try {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    (s.hub as unknown as { siteForEditor: (slug: string) => Promise<unknown> }).siteForEditor = async (slug: string) => {
      s.log.info('step 1: handler', { slug });
      await sleep(Math.random() * 15);
      await Promise.resolve().then(() => s.log.info('step 2: promise chain', { slug }));
      await new Promise<void>((r) => setImmediate(() => { s.log.info('step 3: setImmediate', { slug }); r(); }));
      await sleep(1);
      s.hub.db.prepare('SELECT count(*) AS n FROM store').get();
      s.log.info('step 4: after database', { slug });
      await (await fetch(outsideUrl)).text();
      s.log.info('step 5: after outgoing call', { slug, route: currentContext()?.route });
      throw new HubError('NOT_FOUND', 'No such site.', 404);
    };
    const ids = Array.from({ length: 25 }, (_, i) => `req-concurrent-${String(i).padStart(3, '0')}`);
    const answers = await Promise.all(ids.map((id, i) => fetch(`${s.base}/v1/site/slug-${i}`, { headers: { 'X-Request-ID': id } })));
    answers.forEach((a, i) => assert.equal(a.headers.get('x-request-id'), ids[i]));
    const steps = s.lines.filter((l) => /^step /.test(l.message));
    assert.equal(steps.length, 25 * 5);
    for (const l of steps) assert.equal(l.request_id, ids[Number(String(l.data.slug).slice(5))], `${l.message} for ${l.data.slug}`);
    assert.ok(steps.filter((l) => l.message.startsWith('step 5')).every((l) => l.data.route === 'GET /v1/site/:slug'));
  } finally {
    outside.close();
    await s.close();
  }
});

test('logger: the request id comes from the context; one given explicitly wins; none outside a request', () => {
  const c = captureLog();
  c.log.info('outside');
  runRequest({ request_id: 'req-context-01', method: 'GET' }, () => {
    c.log.info('inside');
    c.log.info('written for another request', { request_id: 'req-explicit-1' });
  });
  const [outside, inside, explicit] = c.lines;
  assert.equal('request_id' in outside!, false);
  assert.equal(inside!.request_id, 'req-context-01');
  assert.equal(explicit!.request_id, 'req-explicit-1');
  assert.equal('data' in explicit!, false); // hoisted, not repeated under data
});

// ---------------------------------------------------------------- live connections

test('WebSocket: the handshake answer carries the request id; the tunnel logs under its own connection id with the handshake as origin', async () => {
  const s = await setUp();
  try {
    // refused (no device key): the refusal carries the id
    const refused = await raw(s.port, 'GET /v1/pos/tunnel HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Request-ID: req-ws-refused\r\n\r\n');
    assert.ok(refused.status >= 400);
    assert.equal(refused.headers['x-request-id'], 'req-ws-refused');
    // accepted
    const opened = await new Promise<{ status: number; id: string | undefined; socket: Duplex }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, path: '/v1/pos/tunnel', headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', authorization: `Bearer ${s.key}`, 'x-request-id': 'req-ws-open-01' } });
      req.on('upgrade', (res, socket) => resolve({ status: res.statusCode ?? 0, id: res.headers['x-request-id'] as string | undefined, socket }));
      req.on('error', reject);
      req.end();
    });
    assert.equal(opened.status, 101);
    assert.equal(opened.id, 'req-ws-open-01');
    const connected = s.lines.find((l) => l.event === 'TUNNEL_CONNECTED')!;
    assert.match(connected.connection_id, /^outlet-tunnel-/);
    assert.equal(connected.origin_request_id, 'req-ws-open-01');
    assert.equal('request_id' in connected, false);
    // a later, unrelated request (another id) closes it by replacing it; the close is logged as the connection's
    const replaced = await new Promise<Duplex>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, path: '/v1/pos/tunnel', headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', authorization: `Bearer ${s.key}`, 'x-request-id': 'req-ws-open-02' } });
      req.on('upgrade', (_res, socket) => resolve(socket));
      req.end();
    });
    await new Promise((r) => setTimeout(r, 50));
    const closed = s.lines.find((l) => l.event === 'TUNNEL_CLOSED')!;
    assert.equal(closed.connection_id, connected.connection_id);
    assert.equal(closed.origin_request_id, 'req-ws-open-01');
    assert.equal('request_id' in closed, false);
    const second = s.lines.filter((l) => l.event === 'TUNNEL_CONNECTED')[1]!;
    assert.notEqual(second.connection_id, connected.connection_id);
    assert.equal(second.origin_request_id, 'req-ws-open-02');
    opened.socket.destroy();
    replaced.destroy();
  } finally {
    await s.close();
  }
});

test('WebSocket: answers from an outlet keep the outlet server\'s own X-Request-ID; the hub\'s is used when it sends none', async () => {
  const s = await setUp({ deviceDomain: 'cloud.test', publicUrl: 'https://cloud.test' });
  try {
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/v1/pos/tunnel`, { headers: { authorization: `Bearer ${s.key}` } } as never);
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as { t: string; id: string; path: string };
      if (m.t !== 'req') return;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (m.path === '/with-id') headers['x-request-id'] = '01JOUTLETULID0000000000000';
      ws.send(JSON.stringify({ t: 'res', id: m.id, status: 200, headers, body: Buffer.from('{}').toString('base64') }));
    };
    await new Promise<void>((r) => { ws.onopen = () => r(); });
    const get = (path: string) => raw(s.port, `GET ${path} HTTP/1.1\r\nHost: spice-garden.cloud.test\r\nX-Request-ID: req-device-001\r\nConnection: close\r\n\r\n`);
    assert.equal((await get('/with-id')).headers['x-request-id'], '01JOUTLETULID0000000000000');
    assert.equal((await get('/without')).headers['x-request-id'], 'req-device-001');
    ws.close();
  } finally {
    await s.close();
  }
});

test('SSE: the POS event stream answers with the request id, then logs as its own connection; its end is not the opening request', async () => {
  const s = await setUp();
  try {
    const ctl = new AbortController();
    const r = await fetch(`${s.base}/v1/pos/events`, { headers: { authorization: `Bearer ${s.key}`, 'X-Request-ID': 'req-sse-open-1' }, signal: ctl.signal });
    assert.equal(r.headers.get('x-request-id'), 'req-sse-open-1');
    const reading = (async () => { try { for await (const _ of r.body!) { /* events */ } } catch { /* aborted */ } })();
    await new Promise((res) => setTimeout(res, 50));
    const opened = s.lines.find((l) => l.event === 'POS_STREAM_OPENED')!;
    assert.match(opened.connection_id, /^pos-events-/);
    assert.equal(opened.origin_request_id, 'req-sse-open-1');
    assert.equal('request_id' in opened, false);
    // another request meanwhile keeps its own id
    const other = await fetch(`${s.base}/health`, { headers: { 'X-Request-ID': 'req-unrelated' } });
    assert.equal(other.headers.get('x-request-id'), 'req-unrelated');
    ctl.abort();
    await reading;
    await new Promise((res) => setTimeout(res, 50));
    const closed = s.lines.find((l) => l.event === 'POS_STREAM_CLOSED')!;
    assert.equal(closed.connection_id, opened.connection_id);
    assert.equal('request_id' in closed, false);
    assert.equal(s.lines.filter((l) => l.request_id === 'req-sse-open-1').length, 0);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------- background work

test('background: a job run, an operation or detached work started inside a request never carries its request id', async () => {
  const c = captureLog();
  const job = new BackgroundJob('support mailbox check', async () => { await new Promise((r) => setTimeout(r, 5)); c.log.info('job ran'); }, c.log);
  await runRequest({ request_id: 'req-starts-work', method: 'POST' }, async () => {
    c.log.info('request line');
    await job.run(); // e.g. "check now" kicking the scheduled job
    await runOperation('urbanpiper-outbox', async () => { await Promise.resolve(); c.log.info('outbox round'); });
    await new Promise<void>((r) => detached(() => setTimeout(() => { c.log.info('detached timer'); r(); }, 5)));
    c.log.info('request line again');
  });
  const by = (m: string) => c.lines.find((l) => l.message === m)!;
  assert.equal(by('request line').request_id, 'req-starts-work');
  assert.equal(by('request line again').request_id, 'req-starts-work');
  for (const m of ['job ran', 'outbox round', 'detached timer']) assert.equal('request_id' in by(m), false, m);
  assert.match(by('job ran').operation_id, /^support-mailbox-check-/);
  assert.match(by('outbox round').operation_id, /^urbanpiper-outbox-/);
  assert.equal('operation_id' in by('detached timer'), false);
  // each run is a new operation
  await job.run();
  const runs = c.lines.filter((l) => l.message === 'job ran').map((l) => l.operation_id);
  assert.equal(new Set(runs).size, 2);
  // and nothing leaks out of a request once it is over
  c.log.info('afterwards');
  assert.equal('request_id' in by('afterwards'), false);
});

test('background: an UrbanPiper outbox round kicked by a request is its own operation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-reqid-up-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  try {
    const { UrbanPiper } = await import('../src/urbanpiper.ts');
    let seen: ReturnType<typeof currentContext>;
    const up = new UrbanPiper(hub, { kick: false, fetch: (async () => { throw new Error('no network in this test'); }) as never });
    (up as unknown as { pumpOnce: () => Promise<void> }).pumpOnce = async () => { seen = currentContext(); };
    await runRequest({ request_id: 'req-kicks-pump', method: 'POST' }, () => up.pump());
    assert.equal(seen?.request_id, undefined);
    assert.match(String(seen?.operation_id), /^urbanpiper-outbox-/);
  } finally {
    hub.close();
    cleanup(dir);
  }
});
