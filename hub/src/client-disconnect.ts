import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * A caller that went away mid-request (closed the page, lost signal, a POS cancelling a backup upload) is not a fault
 * of the cloud: such errors are logged as a short note, not as a "hub error" with a stack.
 *
 * Both must hold:
 *   - the error is a connection end: ECONNRESET / EPIPE / ECONNABORTED / a premature close, or Node's "aborted" (a
 *     request body cut off part way)
 *   - this request's own connection is gone (its socket or the response destroyed)
 * The same codes from the cloud's own outgoing calls (UrbanPiper, Ownly, an outlet, the mail server) while the caller is
 * still connected are real failures and stay errors. (req.destroyed is no guide: Node sets it once a body is read.)
 */
const CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED', 'ERR_STREAM_PREMATURE_CLOSE']);

export function isClientDisconnect(e: unknown, req: IncomingMessage, res: ServerResponse): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  const endOfConnection = (typeof code === 'string' && CODES.has(code)) || (e instanceof Error && e.message === 'aborted');
  return endOfConnection && (req.socket.destroyed || res.destroyed);
}
