import { randomUUID } from 'node:crypto';
import { exec, many, one, tx } from './db.ts';
import type { Db } from './db.ts';
import { HubError } from './hub.ts';
import type { Hub } from './hub.ts';
import { productOf, type ProductCode } from './products.ts';
import { renderMail } from './mail-templates.ts';
import { fetchNewMail, imapHostFor, type ImapState } from './imap.ts';
import { parseMail, type ParsedMail } from './mime.ts';
import { logger } from './logger.ts';

/**
 * Support in the customer portal (P8-08, ADR-0007): tickets with replies (customer and vendor), announcements and a
 * knowledge base the vendor writes on the admin page. A vendor reply emails the customer who opened the ticket.
 * Every request gets a ticket number (2026-11-29): one opened in the portal (it belongs to the account; everyone in
 * the account sees it), each email to the support mailbox (read over IMAP, src/imap.ts) and each request from the
 * posinext.com website (Book a Demo). Email and website tickets belong to an account when the sender's email is one
 * of its people; otherwise they keep the sender's name, email and phone. The sender gets the number by email, and a
 * reply with "[Ticket #N]" in the subject is added to that ticket.
 */

export type TicketStatus = 'open' | 'answered' | 'closed';
export interface TicketMessage { id: string; from: 'customer' | 'staff'; name: string; body: string; at: number }
export type TicketSource = 'portal' | 'email' | 'website';
export interface Ticket {
  id: string; number: number; subject: string; product: ProductCode | null; status: TicketStatus; createdAt: number; updatedAt: number;
  source: TicketSource;
  account?: { id: string; name: string }; openedBy?: { name: string; email: string; phone?: string };
  messages?: TicketMessage[];
}
export interface Announcement { id: string; title: string; body: string; product: ProductCode | null; publishedAt: number }
export interface Article { slug: string; title: string; body: string; category: string; product: ProductCode | null; updatedAt: number }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ticket (
  id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, account_id TEXT REFERENCES account(id), user_id TEXT REFERENCES account_user(id),
  subject TEXT NOT NULL, product TEXT, status TEXT NOT NULL CHECK (status IN ('open','answered','closed')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'portal' CHECK (source IN ('portal','email','website')), requester_name TEXT, requester_email TEXT, requester_phone TEXT
);
CREATE INDEX IF NOT EXISTS ticket_account ON ticket(account_id, updated_at);
CREATE INDEX IF NOT EXISTS ticket_status ON ticket(status, updated_at);
CREATE TABLE IF NOT EXISTS ticket_message (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES ticket(id), author TEXT NOT NULL CHECK (author IN ('customer','staff')),
  author_name TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ticket_message_ticket ON ticket_message(ticket_id, at);
CREATE TABLE IF NOT EXISTS announcement (id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, product TEXT, published_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS kb_article (
  slug TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL, category TEXT NOT NULL, product TEXT, sort INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
);
`;

interface TicketRow {
  id: string; number: number; account_id: string | null; user_id: string | null; subject: string; product: ProductCode | null; status: TicketStatus; created_at: number; updated_at: number;
  source: TicketSource; requester_name: string | null; requester_email: string | null; requester_phone: string | null;
}
const TICKET_COLS = 'id, number, account_id, user_id, subject, product, status, created_at, updated_at';

/** Reading the support mailbox (IMAP): the server's (HUB_IMAP_*) wins over the one set on the admin page. */
export interface MailboxConfig { host: string; port: number; user: string; pass: string }
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;
/** "[Ticket #1042]" (or "Ticket #1042") in a subject. */
const TICKET_REF = /\[?\s*ticket\s*#\s*(\d{1,9})\s*\]?/i;

const text = (v: unknown, label: string, field: string, max: number, min = 1): string => {
  const s = String(v ?? '').replace(/\r\n/g, '\n').trim();
  if (s.length < min) throw new HubError('VALIDATION', `Enter ${label}.`, 400, { fields: { [field]: `Enter ${label}.` } });
  if (s.length > max) throw new HubError('VALIDATION', `${label[0]!.toUpperCase()}${label.slice(1)} is too long (at most ${max} characters).`, 400, { fields: { [field]: `At most ${max} characters.` } });
  return s;
};
/** A product, or null for "both / not about one product". */
const optionalProduct = (v: unknown): ProductCode | null => {
  if (v === undefined || v === null || v === '') return null;
  const p = productOf(v);
  if (!p) throw new HubError('VALIDATION', 'Unknown product.', 400, { fields: { product: 'Unknown product.' } });
  return p;
};

export class Support {
  private hub: Hub;
  /** HUB_SUPPORT_NOTIFY_TO on the server: wins over the inbox saved on the admin page. */
  readonly serverInbox: string | undefined;
  private log: { warn(m: string): void };
  private get db(): Db { return this.hub.db; }
  /** The support inbox: gets each new ticket and each customer reply, and is where customers' email replies go. Not set: none. */
  get notifyTo(): string | undefined { return this.serverInbox ?? this.hub.supportInbox(); }
  /** `notifyTo`: the support inbox from the server (HUB_SUPPORT_NOTIFY_TO); else the one saved on the admin page (Email). */
  /** HUB_IMAP_HOST, HUB_IMAP_USER, HUB_IMAP_PASS (+ HUB_IMAP_PORT): the support mailbox, set on the server. */
  readonly serverMailbox: MailboxConfig | undefined;
  constructor(hub: Hub, notifyTo?: string, log: { warn(m: string): void } = logger, mailbox?: MailboxConfig) {
    this.hub = hub;
    this.serverInbox = notifyTo?.trim() || undefined;
    this.serverMailbox = mailbox;
    this.log = log;
    hub.db.exec(SCHEMA);
    this.migrate();
  }

  /** Databases from before 2026-11-29: tickets needed an account. Copied once into the table that allows email and website tickets. */
  private migrate() {
    const cols = this.db.prepare('PRAGMA table_info(ticket)').all() as Array<{ name: string; notnull: number }>;
    if (cols.find((c) => c.name === 'account_id')?.notnull === 1) {
      this.db.exec('PRAGMA foreign_keys = OFF');
      try {
        this.db.exec(`BEGIN IMMEDIATE;
CREATE TABLE ticket_any (
  id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, account_id TEXT REFERENCES account(id), user_id TEXT REFERENCES account_user(id),
  subject TEXT NOT NULL, product TEXT, status TEXT NOT NULL CHECK (status IN ('open','answered','closed')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'portal' CHECK (source IN ('portal','email','website')), requester_name TEXT, requester_email TEXT, requester_phone TEXT
);
INSERT INTO ticket_any (${TICKET_COLS}) SELECT ${TICKET_COLS} FROM ticket;
DROP TABLE ticket;
ALTER TABLE ticket_any RENAME TO ticket;
CREATE INDEX IF NOT EXISTS ticket_account ON ticket(account_id, updated_at);
CREATE INDEX IF NOT EXISTS ticket_status ON ticket(status, updated_at);
COMMIT;`);
      } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* not started */ } throw e; } finally { this.db.exec('PRAGMA foreign_keys = ON'); }
    }
    const msgCols = (this.db.prepare('PRAGMA table_info(ticket_message)').all() as Array<{ name: string }>).map((c) => c.name);
    // the email's Message-ID: the same email is never added twice
    if (!msgCols.includes('mail_id')) this.db.exec('ALTER TABLE ticket_message ADD COLUMN mail_id TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ticket_message_mail ON ticket_message(mail_id) WHERE mail_id IS NOT NULL');
    this.db.exec('CREATE INDEX IF NOT EXISTS ticket_requester ON ticket(requester_email)');
  }

  /** The next ticket number (inside a transaction): every source shares one series. */
  private nextNumber(): number {
    return (one<{ n: number | null }>(this.db, 'SELECT MAX(number) AS n FROM ticket')!.n ?? 1000) + 1;
  }

  /** The person (and account) with this email, if any. */
  private personByEmail(email: string): { id: string; account_id: string; name: string } | undefined {
    return one<{ id: string; account_id: string; name: string }>(this.db, "SELECT u.id, u.account_id, u.name FROM account_user u JOIN account a ON a.id = u.account_id WHERE u.email = ? AND a.status != 'deleted'", email.toLowerCase());
  }

  /** Emails the sender of an email or website ticket its number; a failure is logged (the ticket is saved). */
  private async acknowledge(t: Ticket): Promise<void> {
    const to = t.openedBy?.email;
    if (!to) return;
    const mail = renderMail(this.hub.mailTemplates().ticketReceived, { name: (t.openedBy!.name || 'there').split(' ')[0]!, ticketNumber: String(t.number), ticketSubject: t.subject });
    const inbox = this.notifyTo;
    await this.hub.mailer.send({ to, ...mail, ...(inbox ? { replyTo: inbox } : {}) })
      .catch((e: unknown) => this.log.warn(`ticket #${t.number} saved but its number was not emailed to the sender: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** Emails the support inbox about a customer's message; "Reply" there goes to the customer. Saved either way. */
  private async notify(t: Ticket, body: string, isNew: boolean, via = 'the customer portal'): Promise<void> {
    const to = this.notifyTo;
    if (!to) return;
    const account = one<{ name: string; phone: string }>(this.db, 'SELECT a.name, a.phone FROM ticket t JOIN account a ON a.id = t.account_id WHERE t.id = ?', t.id);
    const by = t.openedBy;
    const text = [
      isNew ? `New support ticket #${t.number} from ${via}` : `New reply on ticket #${t.number}`, '',
      `Business:  ${account?.name ?? '-'}`, `Phone:     ${account?.phone ?? '-'}`,
      `From:      ${by ? `${by.name} <${by.email}>` : '-'}`, `Product:   ${t.product ?? '-'}`, `Subject:   ${t.subject}`, '',
      body, '',
      'Answer on the admin page (Support), so the customer sees it in the portal too.',
    ].join('\n');
    try {
      await this.hub.mailer.send({ to, subject: `${isNew ? '' : 'Re: '}[Ticket #${t.number}] ${t.subject}`, text, ...(by ? { replyTo: by.email } : {}) });
    } catch (e) {
      this.log.warn(`ticket #${t.number} saved but the support inbox was not emailed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---------------------------------------------------------------- tickets (customer)

  /** A customer's new ticket: the subject, the product it is about (optional) and the first message. */
  async open(token: string | undefined, input: unknown): Promise<Ticket> {
    const u = this.hub.accounts.session(token);
    const b = (input ?? {}) as Record<string, unknown>;
    const subject = text(b.subject, 'a subject', 'subject', 120);
    const product = optionalProduct(b.product);
    const body = text(b.body, 'your message', 'body', 5000);
    const id = randomUUID(), at = this.hub.now();
    tx(this.db, () => {
      exec(this.db, "INSERT INTO ticket (id, number, account_id, user_id, subject, product, status, created_at, updated_at, source) VALUES (?,?,?,?,?,?,'open',?,?,'portal')", id, this.nextNumber(), u.account_id, u.id, subject, product, at, at);
      exec(this.db, "INSERT INTO ticket_message (id, ticket_id, author, author_name, body, at) VALUES (?,?,'customer',?,?,?)", randomUUID(), id, u.name, body, at);
    });
    const t = this.ticket(id, true);
    await this.notify(t, body, true);
    return t;
  }

  mine(token: string | undefined): Ticket[] {
    const u = this.hub.accounts.session(token);
    return many<TicketRow>(this.db, 'SELECT * FROM ticket WHERE account_id = ? ORDER BY updated_at DESC LIMIT 200', u.account_id).map((r) => this.view(r, false));
  }

  oneOfMine(token: string | undefined, id: string): Ticket {
    const u = this.hub.accounts.session(token);
    const r = one<TicketRow>(this.db, 'SELECT * FROM ticket WHERE id = ? AND account_id = ?', id, u.account_id);
    if (!r) throw new HubError('NOT_FOUND', 'No such ticket.', 404);
    return this.view(r, true);
  }

  /** A customer's reply opens a closed or answered ticket again. */
  async reply(token: string | undefined, id: string, input: unknown): Promise<Ticket> {
    const t = this.oneOfMine(token, id);
    const u = this.hub.accounts.session(token);
    const body = text((input as Record<string, unknown> | null)?.body, 'your message', 'body', 5000);
    const at = this.hub.now();
    tx(this.db, () => {
      exec(this.db, "INSERT INTO ticket_message (id, ticket_id, author, author_name, body, at) VALUES (?,?,'customer',?,?,?)", randomUUID(), t.id, u.name, body, at);
      exec(this.db, "UPDATE ticket SET status = 'open', updated_at = ? WHERE id = ?", at, t.id);
    });
    const after = this.ticket(t.id, true);
    await this.notify(after, body, false);
    return after;
  }

  closeMine(token: string | undefined, id: string): Ticket {
    const t = this.oneOfMine(token, id);
    exec(this.db, "UPDATE ticket SET status = 'closed', updated_at = ? WHERE id = ?", this.hub.now(), t.id);
    return this.ticket(t.id, true);
  }

  // ---------------------------------------------------------------- tickets (vendor, admin page)

  /** Waiting for us first (open), then answered, then closed; newest first in each. */
  adminList(): Ticket[] {
    return many<TicketRow>(this.db, `SELECT * FROM ticket ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'answered' THEN 1 ELSE 2 END, updated_at DESC LIMIT 300`)
      .map((r) => this.view(r, false, true));
  }

  adminGet(id: string): Ticket { return this.ticket(id, true, true); }

  /** The vendor's answer: the ticket is "answered" and the customer who opened it gets an email. */
  async adminReply(id: string, input: unknown): Promise<Ticket> {
    const t = this.ticket(id, true, true);
    const b = (input ?? {}) as Record<string, unknown>;
    const body = text(b.body, 'the answer', 'body', 5000);
    const name = String(b.name ?? '').trim().slice(0, 60) || 'Support team';
    const at = this.hub.now();
    tx(this.db, () => {
      exec(this.db, "INSERT INTO ticket_message (id, ticket_id, author, author_name, body, at) VALUES (?,?,'staff',?,?,?)", randomUUID(), t.id, name, body, at);
      exec(this.db, "UPDATE ticket SET status = ?, updated_at = ? WHERE id = ?", b.close === true ? 'closed' : 'answered', at, t.id);
    });
    if (t.openedBy?.email) {
      const mail = renderMail(this.hub.mailTemplates().ticketReply, { reply: body, staffName: name, ticketNumber: String(t.number), ticketSubject: t.subject });
      const inbox = this.notifyTo; // the customer's "Reply" goes to the support inbox, not the sending mailbox
      await this.hub.mailer.send({ to: t.openedBy.email, ...mail, ...(inbox ? { replyTo: inbox } : {}) }).catch(() => undefined); // the answer is saved either way; the portal shows it
    }
    return this.ticket(t.id, true, true);
  }

  adminClose(id: string): Ticket {
    const t = this.ticket(id, false, true);
    exec(this.db, "UPDATE ticket SET status = 'closed', updated_at = ? WHERE id = ?", this.hub.now(), t.id);
    return this.ticket(t.id, true, true);
  }

  private ticket(id: string, withMessages: boolean, forAdmin = false): Ticket {
    const r = one<TicketRow>(this.db, 'SELECT * FROM ticket WHERE id = ?', id);
    if (!r) throw new HubError('NOT_FOUND', 'No such ticket.', 404);
    return this.view(r, withMessages, forAdmin);
  }

  private view(r: TicketRow, withMessages: boolean, forAdmin = false): Ticket {
    const t: Ticket = { id: r.id, number: r.number, subject: r.subject, product: r.product, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at, source: r.source ?? 'portal' };
    const opener = r.user_id ? one<{ name: string; email: string }>(this.db, 'SELECT name, email FROM account_user WHERE id = ?', r.user_id) : undefined;
    if (opener) t.openedBy = opener;
    else if (r.requester_email || r.requester_name) t.openedBy = { name: r.requester_name ?? '', email: r.requester_email ?? '' };
    if (t.openedBy && r.requester_phone) t.openedBy.phone = r.requester_phone;
    if (forAdmin && r.account_id) {
      const a = one<{ id: string; name: string }>(this.db, 'SELECT id, name FROM account WHERE id = ?', r.account_id);
      if (a) t.account = a;
    }
    if (withMessages) {
      t.messages = many<{ id: string; author: 'customer' | 'staff'; author_name: string; body: string; at: number }>(this.db,
        'SELECT id, author, author_name, body, at FROM ticket_message WHERE ticket_id = ? ORDER BY at, rowid', r.id)
        .map((m) => ({ id: m.id, from: m.author, name: m.author_name, body: m.body, at: m.at }));
    }
    return t;
  }

  // ---------------------------------------------------------------- tickets from email and the website (2026-11-29)

  /** A request from the posinext.com website (Book a Demo): a ticket with its own number, which the page shows. */
  async fromWebsite(input: { name: string; email: string; phone: string; subject: string; body: string }): Promise<Ticket> {
    const email = input.email.trim().toLowerCase();
    const person = email ? this.personByEmail(email) : undefined;
    const id = randomUUID(), at = this.hub.now();
    tx(this.db, () => {
      exec(this.db, `INSERT INTO ticket (id, number, account_id, user_id, subject, product, status, created_at, updated_at, source, requester_name, requester_email, requester_phone)
        VALUES (?,?,?,?,?,NULL,'open',?,?,'website',?,?,?)`, id, this.nextNumber(), person?.account_id ?? null, person?.id ?? null, input.subject.slice(0, 120), at, at,
        input.name.slice(0, 100), email || null, input.phone.slice(0, 20) || null);
      exec(this.db, "INSERT INTO ticket_message (id, ticket_id, author, author_name, body, at) VALUES (?,?,'customer',?,?,?)", randomUUID(), id, input.name.slice(0, 100) || 'Website visitor', input.body.slice(0, 5000), at);
    });
    const t = this.ticket(id, true);
    await this.acknowledge(t);
    return t;
  }

  /**
   * A request made from a POS app for an account (2026-11-30: "Request free licence"): a ticket of that account (its
   * people see it in the portal) opened by the person who signed in. They get its number by email; the support inbox is told.
   */
  async fromPos(input: { accountId: string; userId: string; subject: string; product: ProductCode; body: string }): Promise<Ticket> {
    const id = randomUUID(), at = this.hub.now();
    const name = one<{ name: string }>(this.db, 'SELECT name FROM account_user WHERE id = ?', input.userId)?.name ?? 'Customer';
    tx(this.db, () => {
      exec(this.db, "INSERT INTO ticket (id, number, account_id, user_id, subject, product, status, created_at, updated_at, source) VALUES (?,?,?,?,?,?,'open',?,?,'portal')",
        id, this.nextNumber(), input.accountId, input.userId, input.subject.slice(0, 120), input.product, at, at);
      exec(this.db, "INSERT INTO ticket_message (id, ticket_id, author, author_name, body, at) VALUES (?,?,'customer',?,?,?)", randomUUID(), id, name, input.body.slice(0, 5000), at);
    });
    const t = this.ticket(id, true);
    await this.acknowledge(t);
    await this.notify(t, input.body, true, 'a POS app');
    return t;
  }

  /** Our own addresses: mail from them (our notifications, copies) is never made into a ticket. */
  private ownAddresses(): Set<string> {
    const s = this.hub.mailSetup() as { from?: string; user?: string };
    return new Set([this.notifyTo, s.from, s.user, this.mailbox()?.user].filter((a): a is string => !!a).map((a) => a.toLowerCase()));
  }

  /**
   * One email from the support mailbox: a reply to a ticket (its number in the subject, from the person who opened it
   * or someone in its account) is added to it and opens it again; anything else opens a new ticket and the sender gets
   * its number. Mail from our own addresses, automatic mail (out of office, bounces, lists) answers nothing; the same
   * email (Message-ID) is never added twice. Returns what happened.
   */
  async fromEmail(m: ParsedMail): Promise<{ ticket: number; kind: 'new' | 'reply' } | { skipped: string }> {
    const from = m.from?.address ?? '';
    if (!EMAIL_RE.test(from)) return { skipped: 'no sender' };
    if (this.ownAddresses().has(from)) return { skipped: 'our own address' };
    const mailId = m.messageId || null;
    if (mailId && one(this.db, 'SELECT 1 FROM ticket_message WHERE mail_id = ?', mailId)) return { skipped: 'already added' };
    if (m.automatic && !TICKET_REF.test(m.subject)) return { skipped: 'automatic mail' };
    const person = this.personByEmail(from);
    const name = (m.from?.name || person?.name || from.split('@')[0]!).slice(0, 100);
    const body = m.text.trim() || '(The email had no text.)';
    const at = this.hub.now();

    const ref = TICKET_REF.exec(m.subject);
    if (ref) {
      const r = one<TicketRow>(this.db, 'SELECT * FROM ticket WHERE number = ?', Number(ref[1]));
      const theirs = r && ((r.requester_email && r.requester_email === from) || (r.account_id && person?.account_id === r.account_id)
        || (r.user_id && one<{ email: string }>(this.db, 'SELECT email FROM account_user WHERE id = ?', r.user_id)?.email === from));
      if (r && theirs) {
        tx(this.db, () => {
          exec(this.db, "INSERT INTO ticket_message (id, ticket_id, author, author_name, body, at, mail_id) VALUES (?,?,'customer',?,?,?,?)", randomUUID(), r.id, name, body, at, mailId);
          exec(this.db, "UPDATE ticket SET status = 'open', updated_at = ? WHERE id = ?", at, r.id);
        });
        return { ticket: r.number, kind: 'reply' };
      }
    }
    if (m.automatic) return { skipped: 'automatic mail' };
    const subject = (m.subject.replace(/^((re|fwd?|aw)\s*:\s*)+/i, '').trim() || '(no subject)').slice(0, 120);
    const id = randomUUID();
    let number = 0;
    tx(this.db, () => {
      number = this.nextNumber();
      exec(this.db, `INSERT INTO ticket (id, number, account_id, user_id, subject, product, status, created_at, updated_at, source, requester_name, requester_email)
        VALUES (?,?,?,?,?,NULL,'open',?,?,'email',?,?)`, id, number, person?.account_id ?? null, person?.id ?? null, subject, at, at, name, from);
      exec(this.db, "INSERT INTO ticket_message (id, ticket_id, author, author_name, body, at, mail_id) VALUES (?,?,'customer',?,?,?,?)", randomUUID(), id, name, body, at, mailId);
    });
    await this.acknowledge(this.ticket(id, false));
    return { ticket: number, kind: 'new' };
  }

  // ---------------------------------------------------------------- the support mailbox (IMAP)

  private savedMailbox(): (MailboxConfig & { on: boolean }) | null {
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'supportMailbox'");
    return r ? JSON.parse(r.value_json) as MailboxConfig & { on: boolean } : null;
  }

  /** The mailbox read for tickets now: the server's, else the admin page's (when switched on). */
  mailbox(): MailboxConfig | null {
    if (this.serverMailbox) return this.serverMailbox;
    const s = this.savedMailbox();
    if (!s?.on) return null;
    return { host: s.host, port: s.port, user: s.user, pass: s.pass || this.hub.mailLogin()?.pass || '' };
  }

  private state(): { imap: ImapState | null; lastCheck: number | null; lastError: string | null; lastTicket: number | null } {
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'supportMailboxState'");
    return r ? JSON.parse(r.value_json) : { imap: null, lastCheck: null, lastError: null, lastTicket: null };
  }
  private saveState(v: ReturnType<Support['state']>) {
    exec(this.db, "INSERT INTO setting (key, value_json, updated_at) VALUES ('supportMailboxState',?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at", JSON.stringify(v), this.hub.now());
  }

  /** What the admin page shows (never the password: only its last 4 characters, or that the email login's is used). */
  mailboxView() {
    const st = this.state();
    const status = { lastCheck: st.lastCheck, lastError: st.lastError, lastTicket: st.lastTicket };
    if (this.serverMailbox) return { source: 'server' as const, on: true, host: this.serverMailbox.host, port: this.serverMailbox.port, user: this.serverMailbox.user, ...status };
    const s = this.savedMailbox();
    const login = this.hub.mailLogin();
    const suggested = login ? { host: imapHostFor(login.host), port: 993, user: login.user } : null;
    if (!s) return { source: 'none' as const, on: false, suggested, ...status };
    return { source: 'admin' as const, on: s.on, host: s.host, port: s.port, user: s.user, ...(s.pass ? { passwordEnding: s.pass.slice(-4) } : { usesEmailPassword: true }), suggested, ...status };
  }

  /** Saves the mailbox from the admin page. An empty password: the saved one, else the email setup's (same mailbox). */
  saveMailbox(input: unknown) {
    if (this.serverMailbox) throw new HubError('SET_ON_SERVER', 'The support mailbox is set on the server (HUB_IMAP_* in /etc/posinext-cloud.env): change it there.', 409);
    const b = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    const before = this.savedMailbox();
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
    const errors: Record<string, string> = {};
    const host = str(b.host).toLowerCase();
    if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(host)) errors.host = 'Enter the IMAP server, e.g. imappro.zoho.in or imap.gmail.com.';
    const port = str(b.port) ? Number(str(b.port)) : 993;
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'The port is a number, usually 993.';
    const user = str(b.user);
    if (!user || user.length > 200 || /[\r\n]/.test(user)) errors.user = 'Enter the user name (usually the support address).';
    const pass = typeof b.pass === 'string' && b.pass ? b.pass : before?.pass ?? '';
    if (pass.length > 500 || /[\r\n]/.test(pass)) errors.pass = 'That password cannot be right.';
    if (!pass && this.hub.mailLogin()?.user.toLowerCase() !== user.toLowerCase()) errors.pass = 'Enter the password (for Gmail and Zoho, an app password).';
    if (Object.keys(errors).length) throw new HubError('VALIDATION', Object.values(errors)[0]!, 400, { fields: errors });
    const on = b.on !== false;
    exec(this.db, "INSERT INTO setting (key, value_json, updated_at) VALUES ('supportMailbox',?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
      JSON.stringify({ host, port, user, pass, on }), this.hub.now());
    if (!before || before.host !== host || before.user !== user) this.saveState({ ...this.state(), imap: null }); // another mailbox: start from its newest mail
    return this.mailboxView();
  }

  removeMailbox() {
    if (this.serverMailbox) throw new HubError('SET_ON_SERVER', 'The support mailbox is set on the server (HUB_IMAP_* in /etc/posinext-cloud.env): change it there.', 409);
    exec(this.db, "DELETE FROM setting WHERE key IN ('supportMailbox','supportMailboxState')");
    return this.mailboxView();
  }

  private checking = false;
  /**
   * Reads new mail from the support mailbox and makes tickets of it (every 2 minutes, and "Check now" on the admin
   * page). The first check only notes where the mailbox is: mail already there is not made into tickets.
   */
  async checkMailbox(o: { tls?: import('node:tls').ConnectionOptions; plain?: boolean } = {}): Promise<{ checked: boolean; new: number; replies: number; skipped: number; error?: string }> {
    const cfg = this.mailbox();
    if (!cfg) return { checked: false, new: 0, replies: 0, skipped: 0 };
    if (this.checking) return { checked: false, new: 0, replies: 0, skipped: 0 };
    this.checking = true;
    const st = this.state();
    const out = { checked: true, new: 0, replies: 0, skipped: 0 };
    try {
      const r = await fetchNewMail(cfg, st.imap, o);
      for (const msg of r.messages) {
        try {
          const done = await this.fromEmail(parseMail(msg.raw));
          if ('ticket' in done) { if (done.kind === 'new') { out.new++; st.lastTicket = done.ticket; } else out.replies++; } else out.skipped++;
        } catch (e) { out.skipped++; this.log.warn(`support mailbox: message ${msg.uid} not made into a ticket: ${e instanceof Error ? e.message : String(e)}`); }
        st.imap = { uidValidity: r.state.uidValidity, lastUid: msg.uid };
        this.saveState({ ...st, lastCheck: this.hub.now(), lastError: null });
      }
      st.imap = r.state;
      this.saveState({ ...st, lastCheck: this.hub.now(), lastError: null });
      return out;
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.saveState({ ...st, lastCheck: this.hub.now(), lastError: error });
      return { ...out, checked: false, error };
    } finally { this.checking = false; }
  }

  // ---------------------------------------------------------------- announcements and the knowledge base

  /** Public: newest first; `product` narrows to one product's news (and news for everyone). */
  announcements(product?: unknown): Announcement[] {
    const p = product === undefined || product === null || product === '' ? null : productOf(product);
    return many<{ id: string; title: string; body: string; product: ProductCode | null; published_at: number }>(this.db,
      'SELECT * FROM announcement WHERE (? IS NULL OR product IS NULL OR product = ?) ORDER BY published_at DESC LIMIT 50', p, p)
      .map((a) => ({ id: a.id, title: a.title, body: a.body, product: a.product, publishedAt: a.published_at }));
  }

  announce(input: unknown): Announcement {
    const b = (input ?? {}) as Record<string, unknown>;
    const title = text(b.title, 'a title', 'title', 140);
    const body = text(b.body, 'the text', 'body', 10_000);
    const product = optionalProduct(b.product);
    const id = randomUUID(), at = this.hub.now();
    exec(this.db, 'INSERT INTO announcement (id, title, body, product, published_at) VALUES (?,?,?,?,?)', id, title, body, product, at);
    return { id, title, body, product, publishedAt: at };
  }

  unannounce(id: string): { ok: true } {
    if (exec(this.db, 'DELETE FROM announcement WHERE id = ?', id).changes === 0) throw new HubError('NOT_FOUND', 'No such announcement.', 404);
    return { ok: true };
  }

  /** Public: every article without its body (the list), by category. */
  articles(): Array<Omit<Article, 'body'>> {
    return many<{ slug: string; title: string; category: string; product: ProductCode | null; updated_at: number }>(this.db,
      'SELECT slug, title, category, product, updated_at FROM kb_article ORDER BY category, sort, title')
      .map((a) => ({ slug: a.slug, title: a.title, category: a.category, product: a.product, updatedAt: a.updated_at }));
  }

  article(slug: string): Article {
    const a = one<{ slug: string; title: string; body: string; category: string; product: ProductCode | null; updated_at: number }>(this.db, 'SELECT * FROM kb_article WHERE slug = ?', slug);
    if (!a) throw new HubError('NOT_FOUND', 'No such article.', 404);
    return { slug: a.slug, title: a.title, body: a.body, category: a.category, product: a.product, updatedAt: a.updated_at };
  }

  /** Writes or replaces an article (by its slug). */
  saveArticle(input: unknown): Article {
    const b = (input ?? {}) as Record<string, unknown>;
    const title = text(b.title, 'a title', 'title', 140);
    const slug = String(b.slug ?? '').trim().toLowerCase() || title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(slug)) throw new HubError('VALIDATION', 'The address may have small letters, digits and dashes.', 400, { fields: { slug: 'Letters, digits and dashes.' } });
    const body = text(b.body, 'the text', 'body', 50_000);
    const category = text(b.category ?? 'General', 'a category', 'category', 60);
    const product = optionalProduct(b.product);
    const sort = Number.isInteger(b.sort) ? (b.sort as number) : 0;
    exec(this.db, `INSERT INTO kb_article (slug, title, body, category, product, sort, updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(slug) DO UPDATE SET title = excluded.title, body = excluded.body, category = excluded.category, product = excluded.product, sort = excluded.sort, updated_at = excluded.updated_at`,
      slug, title, body, category, product, sort, this.hub.now());
    return this.article(slug);
  }

  deleteArticle(slug: string): { ok: true } {
    if (exec(this.db, 'DELETE FROM kb_article WHERE slug = ?', slug).changes === 0) throw new HubError('NOT_FOUND', 'No such article.', 404);
    return { ok: true };
  }
}
