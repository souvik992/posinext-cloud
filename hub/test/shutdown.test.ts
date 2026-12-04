import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub } from '../src/hub.ts';
import { createHubServer } from '../src/http.ts';
import { createShutdown } from '../src/lifecycle.ts';
import { cleanup, posStream } from './helpers.ts';

// PR 1 (scalability readiness): graceful shutdown. The hub drains HTTP, closes tunnels with 1001, answers waiting guest
// relay requests with 503, ends event streams, refuses new upgrades, and never leaves half-uploaded backups behind.

async function setUp() {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-shutdown-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const server = createHubServer(hub, { adminKey: 'admin-key', heartbeatMs: 100 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const store = (await (await fetch(`${base}/v1/admin/stores`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'admin-key' }, body: JSON.stringify({ slug: 'spice-garden', name: 'Spice Garden' }) })).json()) as { storeId: string; pairingCode: string };
  const key = ((await (await fetch(`${base}/v1/pos/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: store.pairingCode, deviceName: 'DinePOS' }) })).json()) as { deviceKey: string }).deviceKey;
  const close = async () => {
    await server.shutdown({ graceMs: 500 });
    hub.close();
    cleanup(dir);
  };
  return { dir, hub, server, port, base, key, storeId: store.storeId, close };
}

const waitUntil = async (pred: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
};
const NAME = 'hourly-20261018T091500123Z.db.gz';
const tmpFiles = (dir: string, storeId: string) => {
  const d = join(dir, 'backups', storeId);
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.tmp')) : [];
};
/** A backup upload sent in parts: `first` now, the rest when finish() is called (or never: abort()). */
function slowUpload(port: number, key: string, body: Buffer) {
  const sha = createHash('sha256').update(body).digest('hex');
  let settle!: (r: { status: number; text: string } | { error: string }) => void;
  const result = new Promise<{ status: number; text: string } | { error: string }>((r) => { settle = r; });
  const req = http.request({ host: '127.0.0.1', port, path: `/v1/pos/backups/${NAME}`, method: 'PUT', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/octet-stream', 'content-length': body.length, 'x-content-sha256': sha } }, (res) => {
    let text = '';
    res.setEncoding('utf8').on('data', (d) => (text += d)).on('end', () => settle({ status: res.statusCode ?? 0, text }));
  });
  req.on('error', (e) => settle({ error: e.message }));
  const half = Math.floor(body.length / 2);
  req.write(body.subarray(0, half));
  return { result, finish: () => req.end(body.subarray(half)), abort: () => req.destroy() };
}

test('shutdown: an open outlet tunnel is closed with code 1001 and shutdown completes', async () => {
  const s = await setUp();
  try {
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/v1/pos/tunnel`, { headers: { authorization: `Bearer ${s.key}` } } as never);
    await new Promise<void>((r, j) => { ws.onopen = () => r(); ws.onerror = () => j(new Error('tunnel refused')); });
    const closed = new Promise<{ code: number; reason: string }>((r) => { ws.onclose = (ev) => r({ code: ev.code, reason: ev.reason }); });
    const t = Date.now();
    await s.server.shutdown({ graceMs: 5000 });
    const ev = await closed;
    assert.equal(ev.code, 1001);
    assert.match(ev.reason, /restarting/);
    assert.ok(Date.now() - t < 4000, 'the tunnel did not hold shutdown up to the grace period');
    assert.equal(s.server.listening, false);
  } finally {
    await s.close();
  }
});

test('shutdown: a guest request waiting for the POS gets 503; the POS event stream ends with a retry hint', async () => {
  const s = await setUp();
  const pos = posStream(s.base, s.key);
  // a raw reader too, to see the last comment and the end of the stream
  const raw = await fetch(`${s.base}/v1/pos/events`, { headers: { authorization: `Bearer ${s.key}` } });
  let text = '';
  const ended = (async () => { for await (const c of raw.body!) text += Buffer.from(c as Uint8Array).toString(); })();
  try {
    await waitUntil(() => s.hub.connected(s.storeId));
    const guest = fetch(`${s.base}/s/spice-garden/a/tableqr/api/table`);
    await pos.waitFor((e) => e.some((x) => x.type === 'guest.request'));
    await s.server.shutdown({ graceMs: 2000 });
    const g = await guest;
    assert.equal(g.status, 503);
    assert.match(((await g.json()) as { error: { message: string } }).error.message, /restarting/);
    await ended; // the stream ended (the loop finished) rather than hanging
    assert.match(text, /retry: 3000\n\n$/);
    assert.equal(s.server.isDraining(), true);
  } finally {
    await pos.close();
    await s.close();
  }
});

test('shutdown: new WebSocket upgrades are refused with 503 while draining', async () => {
  const s = await setUp();
  try {
    const stopping = s.server.shutdown({ graceMs: 500 });
    // the listening socket is closed by now, so this is what a request on an already open connection would meet
    let written = '';
    const socket = new Duplex({ read() {}, write(chunk, _enc, cb) { written += String(chunk); cb(); } });
    const req = { url: '/v1/pos/tunnel', headers: { upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', authorization: `Bearer ${s.key}` } };
    s.server.emit('upgrade', req, socket, Buffer.alloc(0));
    assert.match(written, /^HTTP\/1\.1 503 /);
    assert.equal(socket.destroyed, true);
    await stopping;
  } finally {
    await s.close();
  }
});

test('shutdown: a request already running finishes; calling shutdown again returns the same promise', async () => {
  const s = await setUp();
  try {
    const body = Buffer.alloc(256 * 1024, 7);
    const up = slowUpload(s.port, s.key, body);
    await new Promise((r) => setTimeout(r, 150)); // the hub is now reading the upload
    const first = s.server.shutdown({ graceMs: 5000 });
    assert.equal(s.server.shutdown(), first);
    up.finish();
    const r = await up.result;
    assert.ok('status' in r && r.status === 200, JSON.stringify(r));
    await first;
    assert.equal(s.hub.backups.list({ storeId: s.storeId } as never).length, 1);
    assert.deepEqual(tmpFiles(s.dir, s.storeId), []);
  } finally {
    await s.close();
  }
});

test('backups: an upload cut off part way leaves no temporary file (client gone, or cut by shutdown)', async () => {
  const s = await setUp();
  try {
    const body = Buffer.alloc(256 * 1024, 9);
    // the POS goes away
    const a = slowUpload(s.port, s.key, body);
    await waitUntil(() => tmpFiles(s.dir, s.storeId).length === 1);
    a.abort();
    await waitUntil(() => tmpFiles(s.dir, s.storeId).length === 0);
    // the hub shuts down and the upload does not finish within the grace period
    const b = slowUpload(s.port, s.key, body);
    await waitUntil(() => tmpFiles(s.dir, s.storeId).length === 1);
    await s.server.shutdown({ graceMs: 200 });
    assert.ok('error' in (await b.result));
    await waitUntil(() => tmpFiles(s.dir, s.storeId).length === 0);
    assert.equal(s.hub.backups.list({ storeId: s.storeId } as never).length, 0);
  } finally {
    await s.close();
  }
});

test('hub: close() is safe to call twice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-shutdown-'));
  try {
    const hub = new Hub({ dbPath: join(dir, 'hub.db') });
    hub.close();
    assert.doesNotThrow(() => hub.close());
    assert.equal(hub.db.isOpen, false);
    // WAL is kept as the file's journal mode for the next start
    const again = new Hub({ dbPath: join(dir, 'hub.db') });
    assert.equal((again.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    again.close();
  } finally {
    cleanup(dir);
  }
});

test('lifecycle: repeated signals run one shutdown; a failing stage is logged and the rest still run', async () => {
  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m), error: (m: string) => lines.push(`ERROR ${m}`) };
  const ran: string[] = [];
  let deadlineHit = false;
  const sd = createShutdown({
    log, deadlineMs: 5000, onDeadline: () => { deadlineHit = true; },
    stages: [
      { name: 'one', run: async () => { await new Promise((r) => setTimeout(r, 30)); ran.push('one'); } },
      { name: 'two', run: () => { ran.push('two'); throw new Error('boom'); } },
      { name: 'three', run: () => { ran.push('three'); } },
    ],
  });
  assert.equal(sd.started, false);
  const a = sd.stop('SIGTERM'), b = sd.stop('SIGTERM'), c = sd.stop('SIGINT');
  assert.equal(a, b);
  assert.equal(a, c);
  const r = await a;
  assert.deepEqual(ran, ['one', 'two', 'three']);
  assert.deepEqual(r.failed, ['two']);
  assert.equal(r.ok, false);
  assert.equal(deadlineHit, false);
  assert.equal(lines.filter((l) => l.startsWith('shutdown: started')).length, 1);
  assert.equal(lines.filter((l) => /already shutting down/.test(l)).length, 2);
  assert.ok(lines.includes('ERROR shutdown: two failed'));
});

test('lifecycle: a stage that hangs past the deadline calls onDeadline', async () => {
  let deadlineHit = false;
  const sd = createShutdown({
    log: { info() {}, warn() {} }, deadlineMs: 50, onDeadline: () => { deadlineHit = true; },
    stages: [{ name: 'hangs', run: () => new Promise((r) => setTimeout(r, 200)) }],
  });
  await sd.stop('SIGTERM');
  assert.equal(deadlineHit, true);
});
