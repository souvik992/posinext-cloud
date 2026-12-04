import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub } from '../src/hub.ts';
import { createHubServer } from '../src/http.ts';
import { BackgroundJob, createShutdown, hubShutdownStages } from '../src/lifecycle.ts';
import type { HubParts } from '../src/lifecycle.ts';
import { Monitor } from '../src/monitor.ts';
import { Demos } from '../src/demos.ts';
import type { DemoHost } from '../src/demos.ts';
import { Support } from '../src/support.ts';
import { HostedOutlets } from '../src/hosted.ts';
import { isClientDisconnect } from '../src/client-disconnect.ts';
import { cleanup } from './helpers.ts';

// PR 1 follow-up: background jobs (monitor check, demo sweep, support mailbox) are stopped and waited for before the
// database closes; failures during shutdown are logged, never unhandled; outlet servers are not restarted once shutdown
// has begun; a caller going away is not logged as a hub error.

/** A promise with its resolve outside, to hold a job in the middle of its run. */
function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { p, open };
}
const waitUntil = async (pred: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
};
function logger() {
  const lines: string[] = [];
  // a failure's data is { event, error, ... } (src/logger.ts): its error message is what the lines show
  const detail = (d: unknown) => {
    if (d === undefined) return '';
    const e = (d as { error?: unknown } | null)?.error;
    return ` ${e instanceof Error ? e.message : String(e ?? d)}`;
  };
  return { lines, info: (m: string) => { lines.push(m); }, warn: (m: string, d?: unknown) => { lines.push(`WARN ${m}${detail(d)}`); }, error: (m: string, d?: unknown) => { lines.push(`ERROR ${m}${detail(d)}`); } };
}
/** Unhandled rejections during a test (Node's default would end the test run). */
function watchUnhandled() {
  const seen: unknown[] = [];
  const on = (e: unknown) => { seen.push(e); };
  process.on('unhandledRejection', on);
  return { seen, done: () => process.off('unhandledRejection', on) };
}

async function setUp() {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-shutdown-jobs-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const server = createHubServer(hub, { adminKey: 'admin-key' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  // records the order of what shutdown did, and whether the database was open at each point
  const events: string[] = [];
  const hubParts = { close: () => { events.push('db.close'); hub.close(); } };
  const finish = async () => { await server.shutdown({ graceMs: 200 }); hub.close(); cleanup(dir); };
  return { dir, hub, server, events, hubParts, finish };
}
function stagesFor(s: Awaited<ReturnType<typeof setUp>>, jobs: BackgroundJob[], extra: Partial<HubParts> = {}) {
  const log = logger();
  const sd = createShutdown({
    log, deadlineMs: 10_000, onDeadline: () => { throw new Error('deadline'); },
    stages: hubShutdownStages({ timers: [], jobs, pumps: [], server: s.server, hub: s.hubParts, graceMs: 500, log, ...extra }),
  });
  return { sd, log };
}

test('shutdown: a monitor check in progress (alert webhook slow) finishes before the database closes; no new check starts', async () => {
  const s = await setUp();
  try {
    const statusFile = join(s.dir, 'backup-status.json');
    writeFileSync(statusFile, JSON.stringify({ at: new Date().toISOString(), ok: false, outlets: 0, target: 'local', offsite: false, error: 'disk full' }));
    const webhook = gate();
    let posts = 0;
    const monitor = new Monitor(s.hub, {
      backupStatusFile: statusFile, webhook: 'https://alerts.test/hook', log: { info() {}, warn() {} },
      fetch: (async () => { posts++; await webhook.p; s.events.push(`monitor.posted db=${s.hub.db.isOpen}`); return new Response('ok'); }) as typeof fetch,
    });
    const job = new BackgroundJob('monitor', () => monitor.tick(), logger());
    void job.run();
    await waitUntil(() => posts === 1);
    const { sd } = stagesFor(s, [job]);
    const done = sd.stop('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.hub.db.isOpen, true, 'the database stays open while the check runs');
    await job.run(); // a timer firing now: no new run
    assert.equal(job.runs, 1);
    webhook.open();
    const r = await done;
    assert.equal(r.ok, true);
    assert.deepEqual(s.events, ['monitor.posted db=true', 'db.close']);
  } finally {
    await s.finish();
  }
});

test('shutdown: a demo sweep in progress ends its demo (database writes included) before the database closes', async () => {
  const s = await setUp();
  try {
    const removing = gate();
    let removeCalls = 0;
    const host: DemoHost = {
      available: true, enable: () => ({ port: 0 }), ready: async () => true, call: async () => ({ status: 200, json: {} }),
      remove: async () => { removeCalls++; await removing.p; s.events.push(`demo.removed db=${s.hub.db.isOpen}`); },
    };
    const demos = new Demos(s.hub, { host, seed: null, outletUrl: () => null });
    const st = s.hub.createStore('demo-abcdef', 'Demo: Test', 'fine_dine');
    s.hub.db.prepare("INSERT INTO account (id, name, phone, status, created_at) VALUES ('acc1', 'Test', '9999999999', 'trial', 0)").run();
    s.hub.db.prepare("INSERT INTO demo (store_id, slug, account_id, user_id, state, created_at, expires_at) VALUES (?, 'demo-abcdef', 'acc1', 'u1', 'ready', 0, 1)").run(st.storeId);
    const job = new BackgroundJob('demo sweep', () => demos.sweep(), logger());
    void job.run();
    await waitUntil(() => removeCalls === 1);
    const { sd } = stagesFor(s, [job]);
    const done = sd.stop('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.hub.db.isOpen, true);
    removing.open();
    // the sweep's own writes (demo ended, store paused) happen before the close; read them just before it
    const before = s.hubParts.close;
    let stateAtClose = '';
    s.hubParts.close = () => { stateAtClose = (s.hub.db.prepare('SELECT state FROM demo WHERE store_id = ?').get(st.storeId) as { state: string }).state; before(); };
    assert.equal((await done).ok, true);
    assert.equal(stateAtClose, 'ended');
    assert.deepEqual(s.events, ['demo.removed db=true', 'db.close']);
  } finally {
    await s.finish();
  }
});

test('shutdown: a support mailbox check in progress fails during shutdown; the failure is saved and logged, never unhandled', async () => {
  const s = await setUp();
  const unhandled = watchUnhandled();
  // a mail server that accepts and says nothing until told to drop the connection
  const sockets: net.Socket[] = [];
  const imap = net.createServer((c) => { sockets.push(c); });
  await new Promise<void>((r) => imap.listen(0, '127.0.0.1', () => r()));
  try {
    const support = new Support(s.hub, undefined, { warn() {} }, { host: '127.0.0.1', port: (imap.address() as net.AddressInfo).port, user: 'support@x.test', pass: 'pw' });
    const log = logger();
    const job = new BackgroundJob('support mailbox check', async () => {
      const r = await support.checkMailbox({ plain: true });
      s.events.push(`mailbox.checked db=${s.hub.db.isOpen}`);
      if (r.error) throw new Error(r.error);
    }, log);
    void job.run();
    await waitUntil(() => sockets.length === 1);
    const { sd } = stagesFor(s, [job]);
    const done = sd.stop('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.hub.db.isOpen, true);
    for (const c of sockets) c.destroy(); // the mail server goes away mid-check
    assert.equal((await done).ok, true); // a job's failure does not fail the shutdown
    assert.deepEqual(s.events, ['mailbox.checked db=true', 'db.close']);
    // a plain Error thrown by a job is a fault of the cloud (src/errors.ts): error, not warn (the real job logs a mail
    // server's failure itself, at warn: src/main.ts)
    assert.ok(log.lines.some((l) => l.startsWith('ERROR support mailbox check failed')), log.lines.join('\n'));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(unhandled.seen, []);
  } finally {
    unhandled.done();
    imap.close();
    await s.finish();
  }
});

test('shutdown: jobs that throw or reject are logged and shutdown carries on; repeated signals run each stage once', async () => {
  const s = await setUp();
  const unhandled = watchUnhandled();
  try {
    const log = logger();
    const hold = gate();
    const sync = new BackgroundJob('throws', () => { throw new Error('sync boom'); }, log);
    const rejects = new BackgroundJob('rejects', async () => { await hold.p; throw new Error('async boom'); }, log);
    await sync.run();
    void rejects.run();
    let closes = 0;
    s.hubParts.close = () => { closes++; s.hub.close(); };
    const { sd, log: sdLog } = stagesFor(s, [sync, rejects]);
    const runs = [sd.stop('SIGTERM'), sd.stop('SIGTERM'), sd.stop('SIGINT')];
    assert.ok(runs.every((p) => p === runs[0]));
    setTimeout(() => hold.open(), 50);
    const r = await runs[0]!;
    assert.equal(r.ok, true);
    assert.equal(closes, 1);
    assert.deepEqual(log.lines, ['ERROR throws failed sync boom', 'ERROR rejects failed async boom']);
    assert.equal(sdLog.lines.filter((l) => l.startsWith('shutdown: started')).length, 1);
    assert.equal(sdLog.lines.filter((l) => l === 'shutdown: database closed done').length, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(unhandled.seen, []);
  } finally {
    unhandled.done();
    await s.finish();
  }
});

test('shutdown: stage order — jobs stopped, HTTP drained, jobs waited for, outlets stopped, database closed last', async () => {
  const s = await setUp();
  try {
    const hold = gate();
    const job = new BackgroundJob('slow', async () => { await hold.p; s.events.push('job.finished'); }, logger());
    void job.run();
    const hosted = { stopRestarts: () => { s.events.push('hosted.stopRestarts'); }, stop: async () => { s.events.push('hosted.stop'); } };
    const pump = { stop: async () => { s.events.push('pump.stopped'); } };
    const server = { shutdown: async (o?: { graceMs?: number }) => { s.events.push(`http.shutdown ${o?.graceMs}`); setTimeout(() => hold.open(), 30); return { unfinished: 0 }; } };
    const { sd } = stagesFor(s, [job], { hosted, pumps: [pump], server });
    assert.equal((await sd.stop('SIGTERM')).ok, true);
    // pump.stop is called twice (stage 1: no new rounds; stage 3: waited for, alongside the job): all before outlets and database
    assert.deepEqual(s.events, ['pump.stopped', 'hosted.stopRestarts', 'http.shutdown 500', 'pump.stopped', 'job.finished', 'hosted.stop', 'db.close']);
  } finally {
    await s.finish();
  }
});

// ---------------------------------------------------------------- hosted outlets

/** A stand-in DinePOS outlet server: writes its pid, listens on DINEPOS_PORT, ends on SIGTERM. */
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
async function hostedSetUp() {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-hosted-life-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  hub.createStore('outlet-one', 'Outlet One', 'fine_dine');
  const st = hub.store({ slug: 'outlet-one' });
  const hosted = new HostedOutlets(hub, { serverEntry: fakeOutletServer(dir), dataRoot: join(dir, 'outlets'), basePort: 6100 + Math.floor(Math.random() * 500), log: { info() {}, warn() {} } });
  const pidFile = join(dir, 'outlets', st.id, 'pid');
  const pid = () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0);
  return { dir, hub, hosted, storeId: st.id, pid, pidFile };
}

test('hosted outlets: an outlet server that exits unexpectedly is restarted (the behaviour shutdown has to switch off)', async () => {
  const h = await hostedSetUp();
  try {
    h.hosted.enable('outlet-one');
    await waitUntil(() => h.pid() > 0 && h.hosted.status(h.storeId).running);
    const first = h.pid();
    process.kill(first); // what systemd's control-group SIGTERM does to the outlet server
    await waitUntil(() => h.pid() !== first && h.hosted.status(h.storeId).running, 8000);
    assert.equal(h.hosted.status(h.storeId).restarts, 1);
  } finally {
    await h.hosted.stop();
    h.hub.close();
    cleanup(h.dir);
  }
});

test('hosted outlets: once shutdown has begun (stopRestarts), an outlet server that exits is not started again; stop() then resolves', async () => {
  const h = await hostedSetUp();
  try {
    h.hosted.enable('outlet-one');
    await waitUntil(() => h.pid() > 0 && h.hosted.status(h.storeId).running);
    h.hosted.stopRestarts();
    process.kill(h.pid());
    await waitUntil(() => !h.hosted.status(h.storeId).running);
    await new Promise((r) => setTimeout(r, 2500)); // longer than the first restart wait (2 s)
    assert.equal(h.hosted.status(h.storeId).running, false);
    assert.equal(h.hosted.status(h.storeId).restarts, 0);
    await h.hosted.stop(); // nothing left running: resolves at once
    // and nothing starts after stop (an admin page click racing the shutdown)
    h.hosted.enable('outlet-one');
    assert.equal(h.hosted.status(h.storeId).running, false);
  } finally {
    await h.hosted.stop();
    h.hub.close();
    cleanup(h.dir);
  }
});

test('hosted outlets: stop() ends running outlet servers and waits for them to exit', async () => {
  const h = await hostedSetUp();
  try {
    h.hosted.enable('outlet-one');
    await waitUntil(() => h.pid() > 0 && h.hosted.status(h.storeId).running);
    const pid = h.pid();
    await h.hosted.stop();
    assert.equal(h.hosted.status(h.storeId).running, false);
    assert.throws(() => process.kill(pid, 0)); // the process is gone
  } finally {
    h.hub.close();
    cleanup(h.dir);
  }
});

// ---------------------------------------------------------------- callers going away (PR 2 candidate)

test('client disconnect: only a connection-end error on a request whose own connection is gone counts', () => {
  const reqOf = (destroyed: boolean) => ({ socket: { destroyed } }) as unknown as http.IncomingMessage;
  const res = (destroyed: boolean) => ({ destroyed }) as unknown as http.ServerResponse;
  const reset = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
  assert.equal(isClientDisconnect(reset, reqOf(true), res(false)), true);
  assert.equal(isClientDisconnect(reset, reqOf(false), res(true)), true);
  assert.equal(isClientDisconnect(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }), reqOf(true), res(true)), true);
  // the same code from the cloud's own outgoing call while the caller is still connected: a real error
  assert.equal(isClientDisconnect(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), reqOf(false), res(false)), false);
  // any other error, even with the caller gone: a real error
  assert.equal(isClientDisconnect(new TypeError('x is undefined'), reqOf(true), res(true)), false);
  assert.equal(isClientDisconnect(null, reqOf(true), res(true)), false);
});

test('client disconnect: an upload the caller abandons is not logged as a hub error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-disconnect-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const notes: string[] = [];
  const errors: string[] = [];
  const server = createHubServer(hub, { adminKey: 'admin-key', log: { warn: (m) => { notes.push(`warn ${m}`); }, info: (m, d) => { notes.push(`info ${m} ${JSON.stringify(d)}`); }, error: (m) => { errors.push(m); } } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  try {
    const store = (await (await fetch(`http://127.0.0.1:${port}/v1/admin/stores`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': 'admin-key' }, body: JSON.stringify({ slug: 'spice-garden', name: 'Spice Garden' }) })).json()) as { pairingCode: string };
    const key = ((await (await fetch(`http://127.0.0.1:${port}/v1/pos/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: store.pairingCode, deviceName: 'DinePOS' }) })).json()) as { deviceKey: string }).deviceKey;
    // a JSON request cut off part way (the route reads the body itself) ...
    const a = http.request({ host: '127.0.0.1', port, path: '/v1/pos/menu', method: 'PUT', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'content-length': 5000 } });
    a.on('error', () => {});
    a.write('{"menu":');
    setTimeout(() => a.destroy(), 100);
    await waitUntil(() => notes.some((n) => n.startsWith('info request ended')));
    assert.match(notes.find((n) => n.startsWith('info request ended'))!, /"event":"HTTP_CLIENT_DISCONNECTED".*"errorCode":"ECONNRESET"/);
    assert.deepEqual(errors, []);
  } finally {
    await server.shutdown({ graceMs: 200 });
    hub.close();
    cleanup(dir);
  }
});
