import type { IncomingMessage, ServerResponse } from 'node:http';
import { isClientDisconnect } from './client-disconnect.ts';
import { redactText } from './logger.ts';

/**
 * One place that decides what an error is, how loud it is in the log, and what a caller may be told (PR 2).
 *
 * HubError (src/hub.ts) stays the way the cloud refuses a request: its code, status and message are the API contract
 * and are sent as they are. Anything else that reaches a caller is a fault of the cloud: the caller gets the same
 * generic 500 as before, never the error's text, stack, SQL or file paths; the log gets all of it (redacted).
 *
 *   kind               from                                   status   log level
 *   validation         HubError 400 / 413 / 415 / 422         as is    debug
 *   authentication     HubError 401                           401      debug
 *   authorization      HubError 403                           403      debug
 *   not_found          HubError 404                           404      debug
 *   conflict           HubError 409                           409      debug
 *   rate_limited       HubError 429                           429      info
 *   unavailable        HubError 503 (store offline, busy...)  503      debug
 *   external_service   HubError 502 / 504; fetch failures,    as is    warn
 *                      timeouts, refused or unknown hosts     / 500
 *   database           node:sqlite errors                     500      error
 *   filesystem         ENOENT, EACCES, ENOSPC... with a path  500      error
 *   client_disconnect  the caller went away                   -        info
 *   internal           anything else                          500      error
 * Expected refusals (4xx) are recorded at debug only: not errors of the cloud, and kept out of the default log.
 */

export type ErrorKind = 'validation' | 'authentication' | 'authorization' | 'not_found' | 'conflict' | 'rate_limited' | 'unavailable'
  | 'external_service' | 'database' | 'filesystem' | 'client_disconnect' | 'internal';
export type ErrorLevel = 'debug' | 'info' | 'warn' | 'error';
export interface ErrorInfo { kind: ErrorKind; status: number; code: string; level: ErrorLevel; /** the message may be sent to the caller */ expose: boolean }

export const INTERNAL_MESSAGE = 'Something went wrong. Please try again.';

interface HubErrorLike extends Error { code: string; status: number; details?: unknown }
/** A HubError (by shape, so this module needs nothing from hub.ts). */
export function isHubError(e: unknown): e is HubErrorLike {
  return e instanceof Error && typeof (e as HubErrorLike).code === 'string' && typeof (e as HubErrorLike).status === 'number';
}

const FS_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EEXIST', 'EROFS', 'EBUSY', 'ENOTEMPTY', 'EXDEV', 'EIO', 'EDQUOT']);
const NET_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);

const codeOf = (e: unknown) => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : '';
};

function byStatus(status: number): { kind: ErrorKind; level: ErrorLevel } {
  if (status === 401) return { kind: 'authentication', level: 'debug' };
  if (status === 403) return { kind: 'authorization', level: 'debug' };
  if (status === 404) return { kind: 'not_found', level: 'debug' };
  if (status === 409) return { kind: 'conflict', level: 'debug' };
  if (status === 429) return { kind: 'rate_limited', level: 'info' };
  if (status === 503) return { kind: 'unavailable', level: 'debug' }; // an offline store, a busy outlet: expected, and frequent
  if (status === 502 || status === 504) return { kind: 'external_service', level: 'warn' };
  if (status >= 500) return { kind: 'internal', level: 'error' };
  return { kind: 'validation', level: 'debug' };
}

function isExternal(e: unknown, depth = 0): boolean {
  if (!(e instanceof Error) || depth > 3) return false;
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return true;
  if (e instanceof TypeError && e.message === 'fetch failed') return true;
  const c = codeOf(e);
  if (NET_CODES.has(c) || c.startsWith('UND_ERR_')) return true;
  if (e instanceof AggregateError) return e.errors.some((x) => isExternal(x, depth + 1));
  return isExternal(e.cause, depth + 1);
}

/** What an error is. Give the request's req/res to recognise a caller that went away. */
export function classifyError(e: unknown, conn?: { req: IncomingMessage; res: ServerResponse }): ErrorInfo {
  if (conn && isClientDisconnect(e, conn.req, conn.res)) return { kind: 'client_disconnect', status: 499, code: codeOf(e) || 'CLIENT_DISCONNECTED', level: 'info', expose: false };
  if (isHubError(e)) {
    const s = Number.isInteger(e.status) && e.status >= 400 && e.status <= 599 ? e.status : 500;
    return { ...byStatus(s), status: s, code: e.code, expose: true };
  }
  const c = codeOf(e);
  if (c === 'ERR_SQLITE_ERROR' || (c === 'ERR_INVALID_STATE' && e instanceof Error && /database is not open/i.test(e.message))) return { kind: 'database', status: 500, code: 'INTERNAL', level: 'error', expose: false };
  if (FS_CODES.has(c) && typeof (e as { syscall?: unknown }).syscall === 'string') return { kind: 'filesystem', status: 500, code: 'INTERNAL', level: 'error', expose: false };
  if (isExternal(e)) return { kind: 'external_service', status: 500, code: 'INTERNAL', level: 'warn', expose: false };
  return { kind: 'internal', status: 500, code: 'INTERNAL', level: 'error', expose: false };
}

/**
 * What the caller is told: a HubError's code, message and details exactly as before; anything else the generic 500
 * (never the error's own text, stack, SQL or paths).
 */
export function publicError(e: unknown, info: ErrorInfo = classifyError(e)): { status: number; error: { code: string; message: string; details?: unknown } } {
  if (info.expose && isHubError(e)) return { status: info.status, error: { code: e.code, message: e.message, details: e.details } };
  return { status: 500, error: { code: 'INTERNAL', message: INTERNAL_MESSAGE } };
}

/**
 * The text of an outside service's failure (an SMS gateway's, a mailer's, WhatsApp's), made fit to pass on to a caller:
 * the log's redaction (keys, tokens, addresses, numbers), file paths and stack lines removed, length capped. The
 * provider's own reason ("535 auth failed", "Invalid template") is kept: it is what the admin needs to fix the setup.
 */
export function externalMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const text = redactText(raw.split('\n')[0] ?? '')
    .replace(/(?:[A-Za-z]:\\|\\\\)[^\s'"`,;)]+/g, '[path]') // C:\... and \\server\...
    .replace(/(?<![\w.:/])\/(?:[\w.@-]+\/)+[\w.@-]*/g, '[path]') // /var/lib/... (not a URL's //host/path)
    .trim();
  return (text || 'The service did not answer.').slice(0, 300);
}

// ---------------------------------------------------------------- logging, once

const logged = new WeakSet<object>();
export function markLogged(e: unknown): void { if (e !== null && typeof e === 'object') logged.add(e); }
export function wasLogged(e: unknown): boolean { return e !== null && typeof e === 'object' && logged.has(e); }

type LogFn = (m: string, d?: unknown) => void;
export interface ErrorLog { debug?: LogFn; info?: LogFn; warn: LogFn; error?: LogFn }

/**
 * Logs an error once, at the level its kind calls for, with its kind and the error itself (stack included, redacted by
 * the logger). An error already logged lower down is not logged again. Returns what the error is.
 */
export function reportError(log: ErrorLog, message: string, e: unknown, data: Record<string, unknown> = {}, info: ErrorInfo = classifyError(e)): ErrorInfo {
  if (wasLogged(e)) return info;
  markLogged(e);
  const fn: LogFn | undefined = info.level === 'error' ? (log.error ?? log.warn) : info.level === 'warn' ? log.warn : info.level === 'info' ? log.info : log.debug;
  try { fn?.call(log, message, { ...data, error_kind: info.kind, error: e }); } catch { /* never let reporting fail the caller */ }
  return info;
}

/**
 * A failure of work nobody is waiting on (a timer job, the outbox pumps, a sweep): never quieter than warn, since no
 * caller sees it; error when it is a fault of the cloud (the database, the disk, a bug).
 */
export function backgroundErrorInfo(e: unknown): ErrorInfo {
  const info = classifyError(e);
  return info.level === 'error' ? info : { ...info, level: 'warn' };
}
