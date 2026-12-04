import { connect as tlsConnect } from 'node:tls';
import type { ConnectionOptions } from 'node:tls';
import { connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';

/**
 * Reads new mail from a mailbox over IMAP (RFC 9051, the small part support tickets need: LOGIN, SELECT, UID SEARCH,
 * UID FETCH BODY.PEEK[]), so each email to the support address becomes a ticket (src/support.ts). Nothing is changed
 * in the mailbox: messages are read with PEEK (they stay unread for the people who use it) and none is moved or
 * deleted. Which mail is new is kept by UID: the first check only notes where the mailbox is, so old mail is not
 * turned into tickets.
 */

export interface ImapConfig { host: string; port: number; user: string; pass: string }
/** Where the last check got to; a new UIDVALIDITY means the mailbox was rebuilt, and the check starts afresh. */
export interface ImapState { uidValidity: number; lastUid: number }
export interface ImapMessage { uid: number; raw: Buffer }

interface Item { text: string; literals: Buffer[] }

const MAX_BYTES = 1_048_576; // the first 1 MB of each message: the text a person wrote, not big attachments
const quote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

class Conn {
  private buf = Buffer.alloc(0);
  private waiting: ((i: Item | Error) => void) | null = null;
  private items: Item[] = [];
  private failed: Error | null = null;
  private n = 0;
  private sock: Socket;
  constructor(sock: Socket) {
    this.sock = sock;
    sock.on('data', (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.parse(); });
    const fail = (e: Error) => { this.failed ??= e; const w = this.waiting; this.waiting = null; w?.(e); };
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('The mail server closed the connection.')));
  }

  /** Cuts complete responses (a line, with any {n} literals and the rest of the line after them) off the buffer. */
  private parse() {
    for (;;) {
      let pos = 0; let text = ''; const literals: Buffer[] = [];
      let done = false;
      for (;;) {
        const end = this.buf.indexOf('\r\n', pos);
        if (end < 0) break;
        const line = this.buf.subarray(pos, end).toString('latin1');
        const lit = /\{(\d+)\}$/.exec(line);
        if (!lit) { text += line; pos = end + 2; done = true; break; }
        const len = Number(lit[1]);
        if (this.buf.length < end + 2 + len) break;
        text += line.slice(0, -lit[0].length) + `\u0000${literals.length}\u0000`;
        literals.push(Buffer.from(this.buf.subarray(end + 2, end + 2 + len)));
        pos = end + 2 + len;
      }
      if (!done) return;
      this.buf = this.buf.subarray(pos);
      const item = { text, literals };
      const w = this.waiting;
      if (w) { this.waiting = null; w(item); } else this.items.push(item);
    }
  }

  next(): Promise<Item> {
    const i = this.items.shift();
    if (i) return Promise.resolve(i);
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((res, rej) => { this.waiting = (x) => (x instanceof Error ? rej(x) : res(x)); });
  }

  /** Sends a command; the untagged answers until its tagged OK (a NO or BAD is the error). */
  async run(cmd: string, safe = cmd): Promise<Item[]> {
    const tag = `p${++this.n}`;
    this.sock.write(`${tag} ${cmd}\r\n`);
    const got: Item[] = [];
    for (;;) {
      const i = await this.next();
      if (i.text.startsWith(`${tag} `)) {
        if (/^\S+ OK/i.test(i.text)) return got;
        throw new Error(`The mail server refused ${safe.split(' ')[0]}: ${i.text.slice(tag.length + 1).replace(/^(NO|BAD)\s*/i, '').slice(0, 200)}`);
      }
      got.push(i);
    }
  }

  end() { try { this.sock.end(); } catch { /* gone */ } this.sock.destroy(); }
}

/** New messages since `state` (all of them, oldest first, up to `max`), and where the mailbox is now. */
export async function fetchNewMail(cfg: ImapConfig, state: ImapState | null, o: { max?: number; timeoutMs?: number; tls?: ConnectionOptions; plain?: boolean } = {}):
  Promise<{ state: ImapState; messages: ImapMessage[] }> {
  const sock: Socket = o.plain ? netConnect({ host: cfg.host, port: cfg.port }) : tlsConnect({ host: cfg.host, port: cfg.port, servername: cfg.host, ...o.tls });
  const timer = setTimeout(() => sock.destroy(new Error('The mail server did not answer in time.')), o.timeoutMs ?? 60_000);
  const c = new Conn(sock);
  try {
    const hello = await c.next();
    if (!/^\* (OK|PREAUTH)/i.test(hello.text)) throw new Error(`The mail server said: ${hello.text.slice(0, 200)}`);
    if (!/^\* PREAUTH/i.test(hello.text)) await c.run(`LOGIN ${quote(cfg.user)} ${quote(cfg.pass)}`, 'LOGIN');
    const sel = await c.run('SELECT INBOX');
    const num = (re: RegExp) => Number(sel.map((i) => re.exec(i.text)?.[1]).find(Boolean) ?? NaN);
    const uidValidity = num(/\[UIDVALIDITY (\d+)\]/i), uidNext = num(/\[UIDNEXT (\d+)\]/i);
    if (!Number.isFinite(uidValidity)) throw new Error('The mail server did not say the mailbox\'s UIDVALIDITY.');
    if (!state || state.uidValidity !== uidValidity) {
      // first check (or a rebuilt mailbox): start from here, so mail already there is not made into tickets
      const last = Number.isFinite(uidNext) ? uidNext - 1 : Math.max(0, ...(await c.run('UID SEARCH ALL')).flatMap(uids));
      await c.run('LOGOUT').catch(() => undefined);
      return { state: { uidValidity, lastUid: last }, messages: [] };
    }
    const found = (await c.run(`UID SEARCH UID ${state.lastUid + 1}:*`)).flatMap(uids).filter((u) => u > state.lastUid).sort((a, b) => a - b).slice(0, o.max ?? 20);
    const messages: ImapMessage[] = [];
    for (const uid of found) {
      const r = await c.run(`UID FETCH ${uid} (UID BODY.PEEK[]<0.${MAX_BYTES}>)`);
      const item = r.find((i) => i.literals.length && /FETCH/i.test(i.text));
      if (item) messages.push({ uid, raw: item.literals[0]! });
    }
    await c.run('LOGOUT').catch(() => undefined);
    return { state: { uidValidity, lastUid: messages.length ? messages.at(-1)!.uid : state.lastUid }, messages };
  } finally {
    clearTimeout(timer);
    c.end();
  }
}

/** "* SEARCH 4 7 9" → [4, 7, 9]. */
const uids = (i: Item): number[] => (/^\* SEARCH\b(.*)$/i.exec(i.text)?.[1] ?? '').trim().split(/\s+/).filter(Boolean).map(Number).filter(Number.isInteger);

/** The IMAP server that goes with an SMTP server (Zoho, Gmail, Outlook, Yahoo); else the same host name with imap. */
export function imapHostFor(smtpHost: string): string {
  const h = smtpHost.toLowerCase();
  const known: Record<string, string> = {
    'smtppro.zoho.in': 'imappro.zoho.in', 'smtppro.zoho.com': 'imappro.zoho.com', 'smtp.zoho.in': 'imap.zoho.in', 'smtp.zoho.com': 'imap.zoho.com',
    'smtp.gmail.com': 'imap.gmail.com', 'smtp.office365.com': 'outlook.office365.com', 'smtp-mail.outlook.com': 'outlook.office365.com', 'smtp.mail.yahoo.com': 'imap.mail.yahoo.com',
  };
  return known[h] ?? h.replace(/^smtp(pro)?\./, (_m, pro: string | undefined) => `imap${pro ?? ''}.`);
}
