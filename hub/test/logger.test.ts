import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLogger, redactText, sanitize, isSecretKey, parseLevel } from '../src/logger.ts';
import type { LoggerOptions } from '../src/logger.ts';
import { Hub, HubError } from '../src/hub.ts';
import { createHubServer } from '../src/http.ts';
import { cleanup } from './helpers.ts';

// PR 2 step 1: one structured JSON line per entry; secrets and personal details never reach the log; logging never
// takes the hub down.

/** A logger writing into arrays (stdout / stderr), with a fixed clock and pid. */
function capture(o: LoggerOptions = {}, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [], err: string[] = [];
  const log = createLogger({ now: () => new Date('2026-12-04T10:00:00.123Z'), pid: 4242, stdout: (l) => { out.push(l); }, stderr: (l) => { err.push(l); }, ...o }, env);
  const parse = (l: string) => JSON.parse(l) as Record<string, any>;
  return { log, out, err, outJson: () => out.map(parse), errJson: () => err.map(parse), all: () => [...out, ...err].map(parse) };
}

test('logger: each entry is one JSON line with timestamp, level, service, environment, pid, message', () => {
  const c = capture();
  c.log.info('Order synchronization completed', { event: 'ORDER_SYNC_COMPLETED', duration_ms: 240 });
  assert.equal(c.out.length, 1);
  assert.ok(c.out[0]!.endsWith('\n') && !c.out[0]!.slice(0, -1).includes('\n'), 'one line');
  assert.deepEqual(c.outJson()[0], {
    timestamp: '2026-12-04T10:00:00.123Z', level: 'INFO', service: 'posinext-hub', environment: 'development', pid: 4242,
    event: 'ORDER_SYNC_COMPLETED', message: 'Order synchronization completed', duration_ms: 240,
  });
  // the documented field order
  assert.deepEqual(Object.keys(c.outJson()[0]!), ['timestamp', 'level', 'service', 'environment', 'pid', 'event', 'message', 'duration_ms']);
});

test('logger: timestamps are ISO 8601 UTC with milliseconds (the real clock too)', () => {
  const out: string[] = [];
  const log = createLogger({ stdout: (l) => { out.push(l); }, stderr: () => {} }, {});
  const before = Date.now();
  log.info('now');
  const ts = JSON.parse(out[0]!).timestamp as string;
  assert.match(ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(Math.abs(Date.parse(ts) - before) < 5000);
});

test('logger: optional fields are left out when there is no value', () => {
  const c = capture();
  c.log.info('plain');
  c.log.info('nulls', { event: null, request_id: undefined, duration_ms: 'not a number' });
  const [a, b] = c.outJson();
  assert.deepEqual(Object.keys(a!), ['timestamp', 'level', 'service', 'environment', 'pid', 'message']);
  for (const k of ['event', 'request_id', 'instance_id', 'duration_ms', 'data', 'error']) assert.equal(k in b!, false, k);
  // request_id and instance_id are carried when given (correlation ids come in a later step)
  const d = capture({ instanceId: 'i-0abc' });
  d.log.info('with ids', { request_id: 'r-1' });
  assert.equal(d.outJson()[0]!.request_id, 'r-1');
  assert.equal(d.outJson()[0]!.instance_id, 'i-0abc');
});

test('logger: debug and info go to stdout, warn and error to stderr; the level is upper case', () => {
  const c = capture({ level: 'debug' });
  c.log.debug('d'); c.log.info('i'); c.log.warn('w'); c.log.error('e');
  assert.deepEqual(c.outJson().map((x) => x.level), ['DEBUG', 'INFO']);
  assert.deepEqual(c.errJson().map((x) => x.level), ['WARN', 'ERROR']);
});

test('logger: the level filters what is written (option, HUB_LOG_LEVEL, a bad value falls back to info)', () => {
  const at = (o: LoggerOptions, env: NodeJS.ProcessEnv = {}) => {
    const c = capture(o, env);
    c.log.debug('d'); c.log.info('i'); c.log.warn('w'); c.log.error('e');
    return c.all().map((x) => x.message).sort().join('');
  };
  assert.equal(at({}), 'eiw'); // default info
  assert.equal(at({ level: 'debug' }), 'deiw');
  assert.equal(at({ level: 'warn' }), 'ew');
  assert.equal(at({ level: 'error' }), 'e');
  assert.equal(at({}, { HUB_LOG_LEVEL: 'WARN' }), 'ew');
  assert.equal(at({}, { HUB_LOG_LEVEL: 'verbose' }), 'eiw');
  assert.equal(parseLevel(' Debug '), 'debug');
  assert.equal(capture({ level: 'warn' }).log.enabled('info'), false);
});

test('logger: environment from HUB_ENVIRONMENT, else production when NODE_ENV=production, else development', () => {
  const env = (e: NodeJS.ProcessEnv) => { const c = capture({}, e); c.log.info('x'); return c.outJson()[0]!.environment; };
  assert.equal(env({}), 'development');
  assert.equal(env({ NODE_ENV: 'production' }), 'production');
  assert.equal(env({ NODE_ENV: 'production', HUB_ENVIRONMENT: 'staging' }), 'staging');
});

test('logger: errors are serialized with name, message, stack, code, cause and their own fields', () => {
  const c = capture();
  const cause = new Error('disk full');
  const e = Object.assign(new Error('could not save', { cause }), { code: 'ESAVE', attempt: 3 });
  c.log.error('save failed', { event: 'SAVE_FAILED', error: e, store: 'spice-garden' });
  c.log.error('direct', new HubError('VALIDATION', 'Bad input.', 400, { field: 'name' }));
  const [a, b] = c.errJson();
  assert.equal(a!.error.name, 'Error');
  assert.equal(a!.error.message, 'could not save');
  assert.equal(a!.error.code, 'ESAVE');
  assert.equal(a!.error.attempt, 3);
  assert.match(a!.error.stack, /^Error: could not save\n\s+at /);
  assert.match(a!.error.stack, /logger\.test\.ts/);
  assert.equal(a!.error.cause.message, 'disk full');
  assert.match(a!.error.cause.stack, /disk full/);
  assert.deepEqual(a!.data, { store: 'spice-garden' });
  assert.equal(b!.error.name, 'HubError');
  assert.equal(b!.error.code, 'VALIDATION');
  assert.equal(b!.error.status, 400);
  assert.deepEqual(b!.error.details, { field: 'name' });
});

test('logger: circular, deep and unusual values never break a line', () => {
  const c = capture();
  const a: Record<string, unknown> = { name: 'a' };
  a.self = a;
  a.list = [a, { back: a }];
  let deep: Record<string, unknown> = {};
  const root = deep;
  for (let i = 0; i < 20; i++) { deep.next = {}; deep = deep.next as Record<string, unknown>; }
  const same = { x: 1 };
  c.log.info('odd values', {
    a, root, pair: [same, same], big: 10n ** 20n, buf: Buffer.from('secret bytes'), fn: function named() {}, sym: Symbol('s'),
    map: new Map([['k', 1]]), set: new Set([1, 2]), date: new Date(0), bad: new Date('x'), nan: NaN, many: Array.from({ length: 150 }, (_, i) => i),
  });
  const d = c.outJson()[0]!.data;
  assert.equal(d.a.self, '[Circular]');
  assert.equal(d.a.list[0], '[Circular]');
  assert.equal(d.a.list[1].back, '[Circular]');
  assert.match(JSON.stringify(d.root), /\[Truncated\]/);
  assert.deepEqual(d.pair, [{ x: 1 }, { x: 1 }]); // the same object twice is not a cycle
  assert.equal(d.big, '100000000000000000000');
  assert.equal(d.buf, '[Buffer 12 bytes]'); // bytes are never written out
  assert.equal(d.fn, '[Function named]');
  assert.equal(d.sym, 'Symbol(s)');
  assert.deepEqual(d.map, { k: 1 });
  assert.deepEqual(d.set, [1, 2]);
  assert.equal(d.date, '1970-01-01T00:00:00.000Z');
  assert.equal(d.bad, 'Invalid Date');
  assert.equal(d.nan, 'NaN');
  assert.equal(d.many.length, 101);
  assert.equal(d.many[100], '…50 more');
});

test('logger: values under secret keys are redacted, at any depth, in data and in error fields', () => {
  for (const k of ['password', 'pass', 'smtpPass', 'apiKey', 'api_key', 'webhook_token', 'authorization', 'x-admin-key', 'x-site-token', 'x-user-session', 'x-manager-pin', 'cookie', 'otp', 'code_hash', 'deviceKey', 'licence_key', 'host_key', 'signingKey', 'cardNumber', 'cvv', 'secret', 'HUB_IMAP_PASS', 'GITHUB_TOKEN', 'webhook', 'key']) assert.ok(isSecretKey(k), k);
  for (const k of ['email', 'slug', 'storeId', 'status', 'otpTemplate', 'sessions', 'codes', 'monkey', 'name', 'pinned']) assert.equal(isSecretKey(k), false, k);
  const c = capture();
  c.log.info('settings saved', { host: 'smtp.example.in', user: 'ops', password: 'hunter2', nested: { deep: [{ apiKey: 'sk_live_123', ok: 'yes' }] }, headers: { authorization: 'Bearer abc', 'content-type': 'json' }, empty: { password: '' } });
  c.log.error('failed', { error: Object.assign(new Error('x'), { token: 'tok_123' }) });
  const all = c.out.join('') + c.err.join('');
  for (const s of ['hunter2', 'sk_live_123', 'Bearer abc', 'tok_123']) assert.equal(all.includes(s), false, s);
  const d = c.outJson()[0]!.data;
  assert.equal(d.password, '[REDACTED]');
  assert.equal(d.nested.deep[0].apiKey, '[REDACTED]');
  assert.equal(d.nested.deep[0].ok, 'yes');
  assert.equal(d.headers.authorization, '[REDACTED]');
  assert.equal(d.headers['content-type'], 'json');
  assert.equal(d.empty.password, ''); // nothing to hide: shows that it was empty
  assert.equal(c.errJson()[0]!.error.token, '[REDACTED]');
});

test('logger: secrets and personal details inside text are redacted or masked; ordinary values are left alone', () => {
  const cases: Array<[string, string]> = [
    ['auth: Bearer abc.def-123', 'auth: Bearer [REDACTED]'],
    ['GET /v1/orders/1?token=abc123&page=2', 'GET /v1/orders/1?token=[REDACTED]&page=2'],
    ['callback https://x.test/hook?key=K1&secret=S2', 'callback https://x.test/hook?key=[REDACTED]&secret=[REDACTED]'],
    ['licence eyJsaWNlbnNlZSI6IkRlbW8ifQabc.c2lnbmF0dXJlLXNpZ25hdHVyZQ', 'licence [REDACTED_TOKEN]'],
    ['mail to souvik@example.co failed', 'mail to s***@example.co failed'],
    ['card 4111 1111 1111 1111 declined', 'card [REDACTED_CARD] declined'],
    ['card 4111111111111111', 'card [REDACTED_CARD]'],
    ['mobile 9876543210 / +919876543210', 'mobile 98******10 / +91********10'],
    // not secrets: times in ms, IPs with ports, file positions, backup names, uuids, order numbers
    ['at 1733312345678 from 127.0.0.1:4900 (file.ts:12:34)', 'at 1733312345678 from 127.0.0.1:4900 (file.ts:12:34)'],
    ['hourly-20261018T091500123Z.db.gz order #1042', 'hourly-20261018T091500123Z.db.gz order #1042'],
    ['id 3f2a1b4c-0000-4000-8000-123456789012', 'id 3f2a1b4c-0000-4000-8000-123456789012'],
  ];
  for (const [i, o] of cases) assert.equal(redactText(i), o, i);
  // applied to messages, data strings and error messages/stacks alike
  const c = capture();
  c.log.warn('email not sent to a.person@shop.in', { mobile: '9876543210', error: new Error('rejected Bearer xyz for a.person@shop.in') });
  const line = c.err.join('');
  for (const s of ['a.person@shop.in', '9876543210', 'Bearer xyz']) assert.equal(line.includes(s), false, s);
  assert.match(line, /a\*\*\*@shop\.in/);
});

test('logger: works with no AWS credentials or AWS settings at all', () => {
  const c = capture({}, { PATH: process.env.PATH ?? '' });
  c.log.info('local development');
  assert.equal(c.outJson()[0]!.message, 'local development');
  for (const k of Object.keys(process.env)) assert.equal(k.startsWith('AWS_') && c.out[0]!.includes(String(process.env[k])), false);
});

test('logger: a failing writer or an unserializable value never throws, and the entry is still written when it can be', () => {
  const broken = createLogger({ stdout: () => { throw new Error('EPIPE'); }, stderr: () => { throw new Error('EPIPE'); } }, {});
  assert.doesNotThrow(() => { broken.info('x'); broken.error('y', new Error('z')); });
  const c = capture();
  const getterThrows = { get boom() { throw new Error('getter'); } };
  const toJsonThrows = { toJSON() { throw new Error('toJSON'); } };
  assert.doesNotThrow(() => c.log.info('a', { getterThrows }));
  assert.doesNotThrow(() => c.log.info('b', toJsonThrows));
  assert.doesNotThrow(() => c.log.info('c', { proxy: new Proxy({}, { ownKeys() { throw new Error('trap'); } }) }));
  const lines = c.outJson();
  assert.equal(lines.length, 3);
  assert.equal(lines[0]!.data.getterThrows, '[Unserializable]');
  assert.equal(lines[2]!.data.proxy, '[Unserializable]');
  assert.equal(sanitize(undefined), null);
});

test('http: a genuine failure is logged at ERROR with its stack; a HubError answer is not an error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-logger-'));
  const hub = new Hub({ dbPath: join(dir, 'hub.db') });
  const c = capture();
  const server = createHubServer(hub, { adminKey: 'admin-key', log: c.log });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    (hub as unknown as { siteForEditor: () => never }).siteForEditor = () => { throw new TypeError('cannot read x of undefined'); };
    assert.equal((await fetch(`${base}/v1/site/nowhere`)).status, 500);
    (hub as unknown as { siteForEditor: () => never }).siteForEditor = () => { throw new HubError('NOT_FOUND', 'No such site.', 404); };
    assert.equal((await fetch(`${base}/v1/site/nowhere`)).status, 404);
    const errors = c.errJson().filter((x) => x.level === 'ERROR');
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.event, 'HTTP_REQUEST_FAILED');
    assert.equal(errors[0]!.error.name, 'TypeError');
    assert.match(errors[0]!.error.stack, /cannot read x of undefined\n\s+at /);
    assert.deepEqual(errors[0]!.data, { method: 'GET', status: 500, error_kind: 'internal' });
  } finally {
    await server.shutdown({ graceMs: 200 });
    hub.close();
    cleanup(dir);
  }
});
