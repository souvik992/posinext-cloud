/**
 * The cloud's log (PR 2): one JSON object per line, written by Node itself (no dependencies, no AWS needed).
 *   debug, info -> stdout      warn, error -> stderr      (systemd's journal keeps both; CloudWatch can read either)
 *
 *   {"timestamp":"2026-12-04T10:00:00.000Z","level":"INFO","service":"posinext-hub","environment":"production","pid":1234,
 *    "event":"HUB_STARTED","message":"PosiNext Cloud listening","duration_ms":240,"data":{...}}
 *
 * Fields that have no value are left out (event, request_id, operation_id, connection_id, origin_request_id, instance_id,
 * duration_ms, data, error). The correlation ids come from the current request, connection or operation
 * (src/request-context.ts); one given in `data` (e.g. request_id) is used instead, for the rare line written for
 * another request than the current one.
 * The signature is the one the cloud's services already take, log.info(message, data?), so any of them can be given
 * this logger. In `data`, the keys event, request_id, instance_id and duration_ms go to the top level; an Error (or an
 * `error` key) becomes a serialized error with its stack; everything else stays under "data".
 *
 * Never in the log (redact below, applied to the message, data and errors alike):
 *   - values under keys that name a secret: passwords, tokens, API keys, cookies, sessions, PINs, OTPs, card data,
 *     licence / host / device / signing keys, webhooks, authorization headers
 *   - in any text: bearer tokens, token=/key=/secret= query values, signed keys and JWT-like tokens, payment card numbers
 *     (Luhn-checked) and long digit runs; phone numbers keep their first and last two digits, email addresses their
 *     first letter and domain
 * Logging never throws: a value that cannot be serialized is replaced, a failed write is dropped.
 *
 * Environment: HUB_LOG_LEVEL debug|info|warn|error (default info), HUB_ENVIRONMENT development|staging|production
 * (default: production when NODE_ENV=production, else development), HUB_INSTANCE_ID (optional, e.g. the EC2 instance id).
 */

import { currentContext } from './request-context.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
  readonly level: LogLevel;
  enabled(level: LogLevel): boolean;
}

export interface LoggerOptions {
  level?: LogLevel | string;
  service?: string;
  environment?: string;
  instanceId?: string;
  /** Where lines go (tests); default process.stdout / process.stderr. */
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  now?: () => Date;
  pid?: number;
}

const HOISTED = new Set(['event', 'request_id', 'operation_id', 'connection_id', 'origin_request_id', 'instance_id', 'duration_ms']);
const CORRELATION = ['request_id', 'operation_id', 'connection_id', 'origin_request_id'] as const;

export function parseLevel(v: string | undefined, fallback: LogLevel = 'info'): LogLevel {
  const l = String(v ?? '').trim().toLowerCase();
  return l in ORDER ? (l as LogLevel) : fallback;
}

// ---------------------------------------------------------------- redaction

/** Keys whose values are never logged. Tested against the key alone (case-insensitive). */
const SECRET_KEY = /pass(word|wd|phrase)?$|^pass|secret|token|api[_-]?key|apikey|^auth(orization)?$|authorization|cookie|session([_-]?(id|token))?$|(^|[_-])otp$|otp[_-]?code|^code$|code[_-]?hash|key[_-]?hash|(^|[_-])pin$|cvv|card|^pan$|private[_-]?key|signing[_-]?key|licen[cs]e[_-]?key|host[_-]?key|device[_-]?key|admin[_-]?key|^key(_text)?$|credential|webhook/i;

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

function luhn(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = d.charCodeAt(d.length - 1 - i) - 48;
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

/** Secrets and personal details inside free text (messages, error messages, stack traces, string values). */
export function redactText(s: string): string {
  return s
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/([?&](?:token|key|secret|password|pass|code|otp|signature|sig|api_key|apikey|access_token|authkey|auth_key|client_secret)=)[^&\s"']+/gi, '$1[REDACTED]')
    // name=value / name: value in free text (an error message quoting a config line or a request): the value goes
    .replace(/\b((?:access_|refresh_|auth_?)?token|api_?key|authkey|client_secret|secret|password|passwd)(["']?\s*[=:]\s*)(?!\[REDACTED)["']?[^\s"'&,;)]+["']?/gi, '$1$2[REDACTED]')
    // signed keys / JWTs: long base64url pieces joined by dots
    .replace(/\b[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)?\b/g, '[REDACTED_TOKEN]')
    .replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, '$1***@$2')
    // payment cards: 15-19 digits (spaces or dashes allowed) passing the Luhn check (13-digit times in ms are left alone)
    .replace(/(?<![\w.:/-])\d(?:[ -]?\d){14,18}(?![\w.:/-])/g, (m) => (luhn(m.replace(/\D/g, '')) ? '[REDACTED_CARD]' : m))
    // phone numbers: 10-12 digits, keeping the first and last two
    .replace(/(?<![\w.:/-])(\+?\d{2})(\d{6,8})(\d{2})(?![\w.:/-])/g, (_m, a: string, mid: string, b: string) => `${a}${'*'.repeat(mid.length)}${b}`);
}

// ---------------------------------------------------------------- safe serialization

const MAX_DEPTH = 8, MAX_ITEMS = 100, MAX_STRING = 8000;

export interface SerializedError { name: string; message: string; stack?: string; code?: string | number; cause?: unknown; [k: string]: unknown }

export function serializeError(e: Error, seen = new WeakSet<object>(), depth = 0): SerializedError {
  seen.add(e);
  // error classes that do not set name (HubError) are shown by their class name
  const ctor = (e as { constructor?: { name?: unknown } }).constructor?.name;
  const name = e.name === 'Error' && typeof ctor === 'string' && ctor && ctor !== 'Error' ? ctor : e.name;
  const out: SerializedError = { name, message: redactText(String(e.message)) };
  if (e.stack) out.stack = redactText(e.stack).slice(0, MAX_STRING);
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string' || typeof code === 'number') out.code = code;
  if (e.cause !== undefined) out.cause = sanitize(e.cause, seen, depth + 1);
  // extra own fields (HubError's status and details, errno, syscall...)
  for (const k of Object.keys(e)) {
    if (k === 'code' || k === 'cause' || k in out) continue;
    out[k] = isSecretKey(k) ? '[REDACTED]' : sanitize((e as unknown as Record<string, unknown>)[k], seen, depth + 1);
  }
  return out;
}

/** A JSON-safe copy: secrets redacted, cycles and depth cut, odd types described. Never throws. */
export function sanitize(v: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  try {
    if (v === null || v === undefined) return v ?? null;
    switch (typeof v) {
      case 'string': return redactText(v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…[truncated]` : v);
      case 'number': return Number.isFinite(v) ? v : String(v);
      case 'boolean': return v;
      case 'bigint': return v.toString();
      case 'symbol': return v.toString();
      case 'function': return `[Function${v.name ? ` ${v.name}` : ''}]`;
    }
    const o = v as object;
    if (seen.has(o)) return '[Circular]';
    if (depth >= MAX_DEPTH) return '[Truncated]';
    if (o instanceof Error) return serializeError(o, seen, depth);
    if (o instanceof Date) return Number.isNaN(o.getTime()) ? 'Invalid Date' : o.toISOString();
    if (Buffer.isBuffer(o) || o instanceof Uint8Array) return `[${o.constructor.name} ${(o as Uint8Array).byteLength} bytes]`;
    seen.add(o);
    try {
      if (Array.isArray(o) || o instanceof Set) {
        const arr = [...(o as Iterable<unknown>)];
        const out = arr.slice(0, MAX_ITEMS).map((x) => sanitize(x, seen, depth + 1));
        if (arr.length > MAX_ITEMS) out.push(`…${arr.length - MAX_ITEMS} more`);
        return out;
      }
      const entries: Array<[string, unknown]> = o instanceof Map ? [...o].map(([k, x]) => [String(k), x]) : Object.entries(o);
      const out: Record<string, unknown> = {};
      let n = 0;
      for (const [k, x] of entries) {
        if (++n > MAX_ITEMS) { out['…'] = `${entries.length - MAX_ITEMS} more keys`; break; }
        out[k] = isSecretKey(k) && x !== null && x !== undefined && x !== '' ? '[REDACTED]' : sanitize(x, seen, depth + 1);
      }
      return out;
    } finally {
      seen.delete(o); // the same object twice side by side is not a cycle
    }
  } catch {
    return '[Unserializable]';
  }
}

// ---------------------------------------------------------------- the logger

let streamGuarded = false;
/** A closed stdout/stderr pipe (EPIPE) arrives as an 'error' event: without a listener it would end the process. */
function guardStreams() {
  if (streamGuarded) return;
  streamGuarded = true;
  for (const s of [process.stdout, process.stderr]) s.on?.('error', () => { /* the log is lost, the hub keeps running */ });
}

export function createLogger(o: LoggerOptions = {}, env: NodeJS.ProcessEnv = process.env): Logger {
  const level = parseLevel(o.level ?? env.HUB_LOG_LEVEL);
  const service = o.service ?? 'posinext-hub';
  const environment = o.environment ?? (env.HUB_ENVIRONMENT?.trim() || (env.NODE_ENV === 'production' ? 'production' : 'development'));
  const instanceId = o.instanceId ?? (env.HUB_INSTANCE_ID?.trim() || undefined);
  const now = o.now ?? (() => new Date());
  const pid = o.pid ?? process.pid;
  if (!o.stdout || !o.stderr) guardStreams();
  const out = o.stdout ?? ((line: string) => { process.stdout.write(line); });
  const err = o.stderr ?? ((line: string) => { process.stderr.write(line); });

  const write = (lv: LogLevel, message: string, data: unknown) => {
    if (ORDER[lv] < ORDER[level]) return;
    let line: string;
    try {
      const top: Record<string, unknown> = {};
      let error: unknown, rest: unknown;
      if (data instanceof Error) error = serializeError(data);
      else if (data !== undefined && data !== null && typeof data === 'object' && !Array.isArray(data) && Object.getPrototypeOf(data) === Object.prototype) {
        const r: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(data)) {
          if (x === undefined) continue;
          if (HOISTED.has(k)) { if (x !== null) top[k] = k === 'duration_ms' ? Number(x) : redactText(String(x)); }
          else if (k === 'error') error = x instanceof Error ? serializeError(x) : sanitize(x);
          else r[k] = x;
        }
        if (Object.keys(r).length) rest = sanitize(r);
      } else if (data !== undefined) rest = sanitize(data);
      // the documented field order; fields without a value are left out
      const entry: Record<string, unknown> = { timestamp: now().toISOString(), level: lv.toUpperCase(), service, environment, pid };
      if (top.event !== undefined) entry.event = top.event;
      entry.message = redactText(String(message));
      const ctx = currentContext();
      for (const k of CORRELATION) {
        const v = top[k] ?? ctx?.[k];
        if (v !== undefined) entry[k] = v;
      }
      const inst = top.instance_id ?? instanceId;
      if (inst !== undefined) entry.instance_id = inst;
      if (top.duration_ms !== undefined && Number.isFinite(top.duration_ms)) entry.duration_ms = top.duration_ms;
      if (error !== undefined) entry.error = error;
      if (rest !== undefined) entry.data = rest;
      line = JSON.stringify(entry) + '\n';
    } catch {
      line = JSON.stringify({ timestamp: new Date().toISOString(), level: lv.toUpperCase(), service, environment, pid, message: '[log entry could not be serialized]' }) + '\n';
    }
    try { (lv === 'warn' || lv === 'error' ? err : out)(line); } catch { /* never let the log take the hub down */ }
  };

  return {
    level,
    enabled: (lv) => ORDER[lv] >= ORDER[level],
    debug: (m, d) => write('debug', m, d),
    info: (m, d) => write('info', m, d),
    warn: (m, d) => write('warn', m, d),
    error: (m, d) => write('error', m, d),
  };
}

/** The process's logger (configured from the environment). Services given no logger use this one. */
export const logger: Logger = createLogger();
