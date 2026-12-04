import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Correlation ids (PR 2): which request, live connection or background run a log line belongs to, kept by Node's
 * AsyncLocalStorage so it follows the work through awaits, promise chains, timers and callbacks without being passed
 * by hand. src/logger.ts reads it for every entry.
 *
 * Three kinds of context, never mixed:
 *   request     one HTTP request (or WebSocket handshake): request_id, method, route, start_time. Work a request awaits
 *               (business logic, database, outgoing calls) carries its id. It ends with the request: nothing keeps it.
 *   connection  a live stream after its handshake (outlet tunnel, device stream, POS or customer event stream):
 *               connection_id, plus origin_request_id = the request that opened it. Later messages are not that request.
 *   operation   work not done for one caller: a timer's run (monitor, demo sweep, mailbox), an outbox round, a hosted
 *               outlet server's process. operation_id is new for each run; it never inherits a request's id, even when
 *               a request happened to start it (detached()).
 *
 * X-Request-ID trust policy: an id sent by the caller is a label for correlating logs, never trusted for anything
 * else (no authorization, no lookups, no state). It is accepted unchanged only when it is a single header value of
 * 8-128 characters from [A-Za-z0-9._:-] starting with a letter or digit (UUIDs, ULIDs, trace ids); anything else
 * (missing, repeated, too long, control characters, spaces, quotes) is dropped, never echoed or logged, and a new
 * UUID is made. Ids are never normalized (trimmed, cased): either exactly accepted or replaced. A caller can choose an
 * id another request used; ids are correlation aids, not unique keys.
 */

export interface RequestContext {
  request_id?: string;
  method?: string;
  /** The route pattern once matched (e.g. GET /v1/orders/:id), never the raw URL (it may hold secrets). */
  route?: string;
  start_time: number;
  connection_id?: string;
  origin_request_id?: string;
  operation_id?: string;
  /** What the connection or operation is (e.g. pos-events, outlet-tunnel, monitor). */
  kind?: string;
}

export const REQUEST_ID_HEADER = 'X-Request-ID';
const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const als = new AsyncLocalStorage<RequestContext>();

/** The caller's id if it is acceptable (see the trust policy above), else null. Only a single string is considered. */
export function acceptRequestId(v: unknown): string | null {
  return typeof v === 'string' && VALID_ID.test(v) ? v : null;
}

export function newRequestId(): string {
  return randomUUID();
}

/** The id for a request: the caller's X-Request-ID when acceptable, else a new one. */
export function requestIdFrom(headers: Record<string, string | string[] | undefined>): { id: string; supplied: boolean } {
  const got = acceptRequestId(headers['x-request-id']);
  return got ? { id: got, supplied: true } : { id: newRequestId(), supplied: false };
}

export function currentContext(): RequestContext | undefined {
  return als.getStore();
}

/** Runs fn as one request; the context ends when fn's work does. */
export function runRequest<T>(ctx: { request_id: string; method?: string; route?: string }, fn: () => T): T {
  return als.run({ ...ctx, start_time: Date.now() }, fn);
}

/** Runs fn as a live connection opened by the current request (if any): its own id, the request's id as its origin. */
export function runConnection<T>(kind: string, fn: (connectionId: string) => T, connectionId = `${kind}-${randomUUID()}`): T {
  const origin = als.getStore()?.request_id ?? als.getStore()?.origin_request_id;
  return als.run({ connection_id: connectionId, kind, start_time: Date.now(), ...(origin ? { origin_request_id: origin } : {}) }, () => fn(connectionId));
}

/** Runs fn as its own operation (a background run): a new operation id, no request's id. */
export function runOperation<T>(kind: string, fn: () => T): T {
  return als.run({ operation_id: `${kind}-${randomUUID()}`, kind, start_time: Date.now() }, fn);
}

/**
 * fn, bound to the current context: for a callback that may be called from elsewhere (a connection's close event can
 * be emitted by another request, e.g. a newer tunnel replacing this one) but belongs to this connection.
 */
export function bindContext<F extends (...args: never[]) => unknown>(fn: F): F {
  return AsyncLocalStorage.bind(fn);
}

/**
 * Runs fn outside any request or connection: for work a request starts but does not own (a shared outbox round, a
 * process that outlives it). Callbacks and timers it sets up do not carry the request's id.
 */
export function detached<T>(fn: () => T): T {
  return als.exit(fn);
}
