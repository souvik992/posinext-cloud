import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../src/logger.ts';
import { Hub, HubError } from '../src/hub.ts';
import { createHubServer } from '../src/http.ts';
import { BackgroundJob, createShutdown } from '../src/lifecycle.ts';
import { INTERNAL_MESSAGE, backgroundErrorInfo, classifyError, externalMessage, markLogged, publicError, reportError, wasLogged } from '../src/errors.ts';
import { cleanup } from './helpers.ts';

// PR 2 step 3: one classification of errors (src/errors.ts): the status and body a caller gets are unchanged, a caller
// never sees a stack, SQL, a path or a secret, expected refusals are not logged as errors, and each error is logged once.

/** A logger at debug level writing JSON lines into an array. */
function capture() {
  const lines: string[] = [];
  const log = createLogger({ now: () => new Date('2026-12-04T10:00:00.000Z'), pid: 1, stdout: (l) => { lines.push(l); }, stderr: (l) => { lines.push(l); } }, { HUB_LOG_LEVEL: 'debug' });
  const all = () => lines.map((l) => JSON.parse(l) as Record<string, any>);
  return { log, lines, all, at: (level: string) => all().filter((x) => x.level === level), text: () => lines.join('') };
}

// real error shapes (probed on Node 24): node:sqlite, the file system, fetch
const sqliteError = () => { const db = new DatabaseSync(':memory:'); try { db.prepare('SELEC secret_column FROM customers'); } catch (e) { return e as Error; } finally { db.close(); } throw new Error('unreachable'); };
const closedDbError = () => { const db = new DatabaseSync(':memory:'); db.close(); try { db.prepare('SELECT 1'); } catch (e) { return e as Error; } throw new Error('unreachable'); };
const fsError = () => { try { readFileSync(join(tmpdir(), 'no-such-dir-x9', 'hub.db')); } catch (e) { return e as Error; } throw new Error('unreachable'); };
const fetchError = () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:443'), { code: 'ECONNREFUSED' }) });

// ---------------------------------------------------------------- classification

test('errors: each HubError status maps to its kind and level; status and code are kept', () => {
  const cases: Array<[number, string, string]> = [
    [400, 'validation', 'debug'], [413, 'validation', 'debug'], [415, 'validation', 'debug'], [422, 'validation', 'debug'],
    [401, 'authentication', 'debug'], [403, 'authorization', 'debug'], [404, 'not_found', 'debug'], [405, 'validation', 'debug'],
    [409, 'conflict', 'debug'], [429, 'rate_limited', 'info'], [503, 'unavailable', 'debug'],
    [502, 'external_service', 'warn'], [504, 'external_service', 'warn'], [500, 'internal', 'error'],
  ];
  for (const [status, kind, level] of cases) {
    const i = classifyError(new HubError('SOME_CODE', 'msg', status));
    assert.deepEqual(i, { kind, status, code: 'SOME_CODE', level, expose: true }, `status ${status}`);
  }
  // a HubError with a nonsense status is a fault (500), not passed on
  assert.equal(classifyError(new HubError('X', 'm', 200)).status, 500);
});

test('errors: database, file system, outside service and unknown errors are 500 INTERNAL, never exposed', () => {
  assert.deepEqual(classifyError(sqliteError()), { kind: 'database', status: 500, code: 'INTERNAL', level: 'error', expose: false });
  assert.equal(classifyError(closedDbError()).kind, 'database');
  assert.deepEqual(classifyError(fsError()), { kind: 'filesystem', status: 500, code: 'INTERNAL', level: 'error', expose: false });
  assert.deepEqual(classifyError(fetchError()), { kind: 'external_service', status: 500, code: 'INTERNAL', level: 'warn', expose: false });
  const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  assert.equal(classifyError(timeout).kind, 'external_service');
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'UND_ERR_CONNECT_TIMEOUT' })).kind, 'external_service');
  assert.deepEqual(classifyError(new TypeError('cannot read x of undefined')), { kind: 'internal', status: 500, code: 'INTERNAL', level: 'error', expose: false });
  assert.equal(classifyError('a string thrown').kind, 'internal');
  assert.equal(classifyError(null).kind, 'internal');
  // an ENOENT with no syscall is not a file system error of ours (e.g. a library's code); a plain ERR_INVALID_STATE neither
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'ENOENT' })).kind, 'internal');
  assert.equal(classifyError(Object.assign(new Error('stream closed'), { code: 'ERR_INVALID_STATE' })).kind, 'internal');
});

test('errors: a caller that went away is a client disconnect (info), only when its connection is really gone', () => {
  const e = Object.assign(new Error('aborted'), { code: 'ECONNRESET' });
  const gone = { req: { socket: { destroyed: true } } as unknown as IncomingMessage, res: { destroyed: true } as unknown as ServerResponse };
  const here = { req: { socket: { destroyed: false } } as unknown as IncomingMessage, res: { destroyed: false } as unknown as ServerResponse };
  assert.deepEqual(classifyError(e, gone), { kind: 'client_disconnect', status: 499, code: 'ECONNRESET', level: 'info', expose: false });
  // the same code from an outside service, the caller still connected: an outside service failing
  assert.equal(classifyError(e, here).kind, 'external_service');
  assert.equal(classifyError(e).kind, 'external_service');
});

test('errors: a background failure is never quieter than warn; a fault of the cloud stays error', () => {
  assert.equal(backgroundErrorInfo(new HubError('VALIDATION', 'x', 400)).level, 'warn');
  assert.equal(backgroundErrorInfo(new HubError('STORE_OFFLINE', 'x', 503)).level, 'warn');
  assert.equal(backgroundErrorInfo(fetchError()).level, 'warn');
  assert.equal(backgroundErrorInfo(sqliteError()).level, 'error');
  assert.equal(backgroundErrorInfo(new Error('bug')).level, 'error');
});

// ---------------------------------------------------------------- what a caller is told

test('errors: a HubError reaches the caller unchanged; anything else is the generic 500 with nothing of the error', () => {
  const h = new HubError('VALIDATION', 'Enter a 10-digit mobile number.', 400, { fields: { mobile: 'Enter a 10-digit mobile number.' } });
  assert.deepEqual(publicError(h), { status: 400, error: { code: 'VALIDATION', message: 'Enter a 10-digit mobile number.', details: { fields: { mobile: 'Enter a 10-digit mobile number.' } } } });
  // a 502 HubError that names the address the caller typed keeps it (accounts.ts EMAIL_FAILED): the contract is unchanged
  const mail = new HubError('EMAIL_FAILED', 'We could not send the email to a.person@shop.in. Check the address, or try again in a minute.', 502);
  assert.equal(publicError(mail).error.message, mail.message);
  for (const e of [sqliteError(), fsError(), fetchError(), new Error('password=hunter2 Bearer abc.def.ghi'), 'thrown string']) {
    assert.deepEqual(publicError(e), { status: 500, error: { code: 'INTERNAL', message: INTERNAL_MESSAGE } });
  }
});

test('errors: an outside service\'s failure text keeps its reason but loses keys, tokens, addresses, numbers and paths', () => {
  assert.equal(externalMessage(new Error('535 5.7.8 Authentication failed')), '535 5.7.8 Authentication failed');
  assert.equal(externalMessage(new Error('Invalid template id')), 'Invalid template id');
  const m = externalMessage(new Error('POST https://api.msg91.com/api/v5/flow?authkey=sk_live_123456 failed for 9876543210 / owner@shop.in with Bearer eyJhbGciOi.eyJzdWIiOi.sig; see C:\\Users\\PL\\hub-data\\hub.db and /var/lib/posinext/hub.db\n    at send (/srv/app/src/sms.ts:10:3)'));
  for (const leak of ['sk_live_123456', '9876543210', 'owner@shop.in', 'eyJhbGciOi', 'C:\\Users', '/var/lib/posinext', '/srv/app', 'at send']) assert.ok(!m.includes(leak), `${leak} in ${m}`);
  assert.match(m, /https:\/\/api\.msg91\.com\/api\/v5\/flow/); // a URL is kept (it says which service)
  assert.match(m, /\[path\]/);
  assert.ok(externalMessage(new Error('x'.repeat(1000))).length <= 300);
  assert.equal(externalMessage(new Error('')), 'The service did not answer.');
  assert.equal(externalMessage('a plain string'), 'a plain string');
});

// ---------------------------------------------------------------- logging once

test('errors: reportError logs at the kind\'s level, with error_kind and the error; never twice for one error', () => {
  const c = capture();
  const e = sqliteError();
  reportError(c.log, 'first', e, { event: 'A' });
  reportError(c.log, 'second', e, { event: 'B' });
  assert.equal(c.lines.length, 1);
  const line = c.all()[0]!;
  assert.equal(line.level, 'ERROR');
  assert.equal(line.event, 'A');
  assert.equal(line.data.error_kind, 'database');
  assert.equal(line.error.code, 'ERR_SQLITE_ERROR');
  assert.ok(wasLogged(e));
  // marked by whoever logged it lower down: not logged again
  const other = new Error('logged by a lower layer');
  markLogged(other);
  reportError(c.log, 'again', other);
  assert.equal(c.lines.length, 1);
  // levels: refusal debug, rate limit info, outside service warn
  reportError(c.log, 'refused', new HubError('FORBIDDEN', 'x', 403));
  reportError(c.log, 'slow down', new HubError('TOO_MANY_REQUESTS', 'x', 429));
  reportError(c.log, 'outside', fetchError());
  assert.deepEqual(c.all().slice(1).map((x) => x.level), ['DEBUG', 'INFO', 'WARN']);
  // a logger that throws does not fail the caller; a logger without error() gets warn
  assert.doesNotThrow(() => reportError({ warn() { throw new Error('log down'); } }, 'm', new Error('x')));
  const warned: string[] = [];
  reportError({ warn: (m: string) => { warned.push(m); } }, 'no error()', new Error('y'));
  assert.deepEqual(warned, ['no error()']);
});

// ---------------------------------------------------------------- HTTP

async function setUp() {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-errors-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const c = capture();
  const server = createHubServer(hub, { adminKey: 'admin-key-for-tests', log: c.log });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const inject = (fn: () => unknown) => { (hub as unknown as { siteForEditor: () => unknown }).siteForEditor = fn; };
  const finish = async () => { await server.shutdown({ graceMs: 200 }); hub.close(); cleanup(dir); };
  return { hub, c, server, port, base, inject, finish };
}
const get = async (url: string, headers: Record<string, string> = {}) => {
  const r = await fetch(url, { headers });
  return { status: r.status, id: r.headers.get('x-request-id'), text: await r.text() };
};

test('http errors: status and body contracts are unchanged for refusals; refusals are debug, never warn or error', async () => {
  const s = await setUp();
  try {
    // 404 unknown route, 405 wrong method, 403 admin without key, 401 bad device key, 400 bad JSON, 415 not JSON
    const nf = await get(`${s.base}/v1/nowhere`);
    assert.deepEqual([nf.status, JSON.parse(nf.text)], [404, { error: { code: 'NOT_FOUND', message: 'Not found.' } }]);
    assert.equal((await fetch(`${s.base}/v1/admin/demo-requests`, { method: 'DELETE' })).status, 405);
    const fb = await get(`${s.base}/v1/admin/demo-requests`);
    assert.deepEqual([fb.status, JSON.parse(fb.text).error.code], [403, 'FORBIDDEN']);
    const un = await get(`${s.base}/v1/pos/backups`, { authorization: 'Bearer not-a-real-device-key' });
    assert.deepEqual([un.status, JSON.parse(un.text).error], [401, { code: 'UNAUTHENTICATED', message: 'This POS is not connected to the hub. Pair it again.' }]);
    const bad = await fetch(`${s.base}/v1/site/x/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    assert.deepEqual([bad.status, ((await bad.json()) as any).error.code], [400, 'BAD_JSON']);
    const ct = await fetch(`${s.base}/v1/site/x/login`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(ct.status, 415);
    // validation details are passed on as before
    s.inject(() => { throw new HubError('VALIDATION', 'Enter a name.', 400, { fields: { name: 'Enter a name.' } }); });
    const v = await get(`${s.base}/v1/site/x`);
    assert.deepEqual(JSON.parse(v.text), { error: { code: 'VALIDATION', message: 'Enter a name.', details: { fields: { name: 'Enter a name.' } } } });
    assert.deepEqual(s.c.at('WARN').concat(s.c.at('ERROR')), []);
    const refused = s.c.all().filter((x) => x.event === 'HTTP_REQUEST_REFUSED');
    assert.deepEqual(refused.map((x) => [x.level, x.data.status, x.data.error_kind]), [
      ['DEBUG', 404, 'not_found'], ['DEBUG', 405, 'validation'], ['DEBUG', 403, 'authorization'], ['DEBUG', 401, 'authentication'],
      ['DEBUG', 400, 'validation'], ['DEBUG', 415, 'validation'], ['DEBUG', 400, 'validation'],
    ]);
  } finally { await s.finish(); }
});

test('http errors: database, file system and unknown failures answer the generic 500 with the request id; logged once at ERROR', async () => {
  const s = await setUp();
  try {
    const cases: Array<[() => unknown, string]> = [
      [() => { throw sqliteError(); }, 'database'],
      [() => { throw closedDbError(); }, 'database'],
      [() => { throw fsError(); }, 'filesystem'],
      [() => { throw new TypeError('cannot read x of undefined'); }, 'internal'],
      [async () => { await Promise.resolve(); throw new RangeError('async bug'); }, 'internal'],
    ];
    let n = 0;
    for (const [fn, kind] of cases) {
      s.inject(fn);
      const id = `err-test-${String(++n).padStart(4, '0')}`;
      const r = await get(`${s.base}/v1/site/x`, { 'x-request-id': id });
      assert.equal(r.status, 500, kind);
      assert.deepEqual(JSON.parse(r.text), { error: { code: 'INTERNAL', message: INTERNAL_MESSAGE } });
      assert.equal(r.id, id, 'the caller\'s request id is on the error answer');
      const lines = s.c.all().filter((x) => x.request_id === id);
      assert.equal(lines.length, 1, `one log line for ${kind}`);
      assert.deepEqual([lines[0]!.level, lines[0]!.event, lines[0]!.data.error_kind, lines[0]!.data.status], ['ERROR', 'HTTP_REQUEST_FAILED', kind, 500]);
      assert.ok(lines[0]!.error.stack, 'the stack is in the log');
    }
    // nothing of the errors reached a caller: checked on the raw bodies above (all identical)
  } finally { await s.finish(); }
});

test('http errors: an outside service failing is WARN; a 502 HubError keeps its status, code and message', async () => {
  const s = await setUp();
  try {
    s.inject(() => { throw fetchError(); });
    const a = await get(`${s.base}/v1/site/x`);
    assert.deepEqual([a.status, JSON.parse(a.text).error.code], [500, 'INTERNAL']);
    assert.ok(!a.text.includes('10.0.0.5'));
    s.inject(() => { throw new HubError('SMS_FAILED', 'Invalid template id', 502); });
    const b = await get(`${s.base}/v1/site/x`);
    assert.deepEqual([b.status, JSON.parse(b.text)], [502, { error: { code: 'SMS_FAILED', message: 'Invalid template id' } }]);
    s.inject(() => { throw new HubError('OUTLET_TIMEOUT', 'The outlet did not answer in time.', 504); });
    assert.equal((await get(`${s.base}/v1/site/x`)).status, 504);
    const failed = s.c.all().filter((x) => x.event === 'HTTP_REQUEST_FAILED');
    assert.deepEqual(failed.map((x) => [x.level, x.data.error_kind, x.data.status]), [['WARN', 'external_service', 500], ['WARN', 'external_service', 502], ['WARN', 'external_service', 504]]);
    assert.deepEqual(s.c.at('ERROR'), []);
  } finally { await s.finish(); }
});

test('http errors: an error already logged by a lower layer is not logged again', async () => {
  const s = await setUp();
  try {
    s.inject(() => { const e = new Error('saved and logged'); reportError(s.c.log, 'lower layer', e, { event: 'LOWER' }); throw e; });
    assert.equal((await get(`${s.base}/v1/site/x`)).status, 500);
    assert.deepEqual(s.c.all().filter((x) => x.level === 'ERROR').map((x) => x.event), ['LOWER']);
  } finally { await s.finish(); }
});

test('http errors: a failure after the answer has begun ends that answer (no second one) and is logged once', async () => {
  const s = await setUp();
  try {
    const dev = { deviceId: 'd1', storeId: 's1', slug: 'x' };
    (s.hub as unknown as { device: () => unknown }).device = () => dev;
    const backups = (s.hub as unknown as { backups: { open: () => unknown } }).backups;
    // 1. the handler throws after writeHead: the 200 stands, the body ends, nothing else is written
    backups.open = () => ({ bytes: 10, sha256: '', stream: { on() { throw new Error('stream could not be used'); }, pipe() {} } });
    const raw = await new Promise<string>((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1', () => sock.write('GET /v1/pos/backups/b.gz HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer k\r\nConnection: close\r\n\r\n'));
      let t = ''; sock.on('data', (d) => { t += d; }); sock.on('close', () => resolve(t)); sock.on('error', () => resolve(t));
    });
    assert.match(raw, /^HTTP\/1\.1 200 /);
    assert.equal((raw.match(/HTTP\/1\.1 /g) ?? []).length, 1, 'one status line, never a second answer');
    assert.ok(!raw.includes('INTERNAL') && !raw.includes('could not be used'));
    assert.deepEqual(s.c.all().filter((x) => x.event === 'HTTP_RESPONSE_FAILED').map((x) => [x.level, x.data.error_kind]), [['ERROR', 'internal']]);
    // 2. the file fails mid-way: headers were sent, the connection is cut (a short download), logged at ERROR once
    const ioError = () => Object.assign(new Error("EIO: i/o error, read '/srv/hub-data/backups/s1/b.gz'"), { code: 'EIO', syscall: 'read', path: '/srv/hub-data/backups/s1/b.gz' });
    backups.open = () => ({ bytes: 1000, sha256: '', stream: new Readable({ read() { this.push(Buffer.alloc(10, 97)); setImmediate(() => this.destroy(ioError())); } }) });
    const res = await new Promise<string>((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1', () => sock.write('GET /v1/pos/backups/b.gz HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer k\r\n\r\n'));
      let t = ''; sock.on('data', (d) => { t += d; }); sock.on('close', () => resolve(t)); sock.on('error', () => resolve(t));
    });
    assert.match(res, /^HTTP\/1\.1 200 /);
    assert.equal((res.match(/HTTP\/1\.1 /g) ?? []).length, 1, 'never a second answer');
    assert.ok(!res.includes('/srv/hub-data'), 'no path in what the caller got');
    await new Promise((r) => setTimeout(r, 50));
    const streamed = s.c.all().filter((x) => x.event === 'HTTP_FILE_STREAM_FAILED');
    assert.deepEqual(streamed.map((x) => [x.level, x.data.error_kind, x.data.what]), [['ERROR', 'filesystem', 'backup']]);
    // the hub is still up
    assert.equal((await get(`${s.base}/v1/nowhere`)).status, 404);
  } finally { await s.finish(); }
});

test('http errors: a refused stream (bad device key on the tunnel) gets its status with the request id; logged at debug', async () => {
  const s = await setUp();
  try {
    const raw = await new Promise<string>((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1', () => sock.write('GET /v1/pos/tunnel HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer wrong-key\r\nX-Request-ID: upgrade-test-0001\r\n\r\n'));
      let t = ''; sock.on('data', (d) => { t += d; }); sock.on('close', () => resolve(t)); sock.on('error', () => resolve(t));
    });
    assert.match(raw, /^HTTP\/1\.1 401 /);
    assert.match(raw, /X-Request-ID: upgrade-test-0001/i);
    const lines = s.c.all().filter((x) => x.event === 'HTTP_UPGRADE_FAILED');
    assert.deepEqual(lines.map((x) => [x.level, x.data.error_kind, x.request_id]), [['DEBUG', 'authentication', 'upgrade-test-0001']]);
  } finally { await s.finish(); }
});

test('http errors: no secret or personal detail reaches the answer or the log', async () => {
  const s = await setUp();
  try {
    const secrets = ['hunter2-password', 'sk_live_abcdef123456', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'owner.person@shop.in', '9876543210', '4111111111111111'];
    s.inject(() => {
      throw Object.assign(new Error(`SQLITE: INSERT INTO account (email, phone, card) VALUES ('owner.person@shop.in', '9876543210', '4111 1111 1111 1111') token=sk_live_abcdef123456 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0 at C:\\hub-data\\hub.db`), {
        code: 'ERR_SQLITE_ERROR', password: 'hunter2-password', apiKey: 'sk_live_abcdef123456',
      });
    });
    const r = await get(`${s.base}/v1/site/x?token=sk_live_abcdef123456`, { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'x-site-token': 'sk_live_abcdef123456', cookie: 'session=hunter2-password' });
    assert.equal(r.status, 500);
    assert.deepEqual(JSON.parse(r.text), { error: { code: 'INTERNAL', message: INTERNAL_MESSAGE } });
    for (const v of [...secrets, 'INSERT INTO', 'hub.db', 'C:\\', ' at ', 'stack']) assert.ok(!r.text.includes(v), `answer has ${v}`);
    const log = s.c.text();
    for (const v of secrets) assert.ok(!log.includes(v), `log has ${v}`);
    assert.ok(log.includes('ERR_SQLITE_ERROR'), 'the log still says what failed');
  } finally { await s.finish(); }
});

test('http errors: the portal page failing is logged at ERROR and answers its old 500 without detail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-errors-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const c = capture();
  const portal = { isPortalHost: () => true, serve: () => { throw fsError(); } };
  const server = createHubServer(hub, { log: c.log, portal: portal as never });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const r = await get(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
    assert.deepEqual([r.status, JSON.parse(r.text)], [500, { error: { code: 'ERROR', message: 'The portal page could not be read.' } }]);
    assert.ok(!r.text.includes('no-such-dir'));
    assert.deepEqual(c.all().filter((x) => x.event === 'PORTAL_PAGE_FAILED').map((x) => [x.level, x.data.error_kind]), [['ERROR', 'filesystem']]);
  } finally { await server.shutdown({ graceMs: 200 }); hub.close(); cleanup(dir); }
});

// ---------------------------------------------------------------- background work and shutdown

test('background jobs: failures are logged at their level, once per run, and the job runs again next time', async () => {
  const c = capture();
  const errs = [fetchError(), sqliteError(), new HubError('STORE_OFFLINE', 'x', 503)];
  let i = 0;
  const job = new BackgroundJob('outbox pump', () => { throw errs[i++]; }, c.log);
  await job.run(); await job.run(); await job.run();
  assert.equal(job.runs, 3);
  const lines = c.all().filter((x) => x.event === 'BACKGROUND_JOB_FAILED');
  assert.deepEqual(lines.map((x) => [x.level, x.data.error_kind, x.data.job]), [['WARN', 'external_service', 'outbox pump'], ['ERROR', 'database', 'outbox pump'], ['WARN', 'unavailable', 'outbox pump']]);
  assert.ok(lines.every((x) => typeof x.operation_id === 'string'), 'each run has its own operation id');
  await job.stop();
});

test('shutdown: a failing stage is logged at ERROR and the later stages still run', async () => {
  const c = capture();
  const ran: string[] = [];
  const sd = createShutdown({
    stages: [
      { name: 'http drained', run: () => { ran.push('http'); throw fsError(); } },
      { name: 'hosted outlets stopped', run: async () => { ran.push('hosted'); throw fetchError(); } },
      { name: 'database closed', run: () => { ran.push('db'); } },
    ],
    log: c.log, deadlineMs: 5000, onDeadline: () => {},
  });
  const r = await sd.stop('SIGTERM');
  assert.deepEqual(ran, ['http', 'hosted', 'db']);
  assert.deepEqual([r.ok, r.failed], [false, ['http drained', 'hosted outlets stopped']]);
  const failed = c.all().filter((x) => x.event === 'SHUTDOWN_STAGE_FAILED');
  assert.deepEqual(failed.map((x) => [x.level, x.data.stage]), [['ERROR', 'http drained'], ['ERROR', 'hosted outlets stopped']]);
  assert.ok(c.all().some((x) => x.event === 'SHUTDOWN_COMPLETED'));
});

test('redaction: secrets written as name=value or name: value in free text are removed; ordinary words are not', async () => {
  const { redactText } = await import('../src/logger.ts');
  assert.equal(redactText('login failed: password=hunter2 for user 7'), 'login failed: password=[REDACTED] for user 7');
  assert.equal(redactText('config {"api_key": "sk_live_abc123"}'), 'config {"api_key": [REDACTED]}');
  assert.equal(redactText('GET /x?authkey=abc123&y=1'), 'GET /x?authkey=[REDACTED]&y=1');
  assert.equal(redactText('token: abc.def secret=xyz'), 'token: [REDACTED] secret=[REDACTED]');
  // already redacted query values are not redacted twice; prose without a value is left alone
  assert.equal(redactText('GET /x?token=abc'), 'GET /x?token=[REDACTED]');
  assert.equal(redactText('Enter the token from the app. The password is wrong.'), 'Enter the token from the app. The password is wrong.');
});
