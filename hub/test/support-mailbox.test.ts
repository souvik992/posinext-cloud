import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { cleanup, SIGNUP_ADDRESS, startHub } from './helpers.ts';
import type { TestHub } from './helpers.ts';
import { startFakeImap } from './fake-imap.ts';
import { TEST_TLS } from './fake-smtp.ts';
import { fetchNewMail } from '../src/imap.ts';
import { parseMail, withoutQuote } from '../src/mime.ts';
import { imapHostFor } from '../src/imap.ts';

// 2026-11-29: every request gets a ticket number: each email to the support mailbox (IMAP) and each request from the
// posinext.com website, not only tickets opened in the portal.

const mailText = (o: { from: string; subject: string; body: string; id?: string; extra?: string }) =>
  `From: ${o.from}\nTo: support@posinext.com\nSubject: ${o.subject}\nMessage-ID: <${o.id ?? Math.random().toString(36).slice(2)}@mail.test>\n${o.extra ?? ''}Content-Type: text/plain; charset=utf-8\n\n${o.body}\n`;

async function withMailbox(h: TestHub) {
  const imap = await startFakeImap();
  const put = await h.call('PUT', '/v1/admin/support-mailbox', { admin: true, body: { host: '127.0.0.1', port: imap.port, user: 'support@posinext.com', pass: imap.password } });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  const check = () => h.support.checkMailbox({ plain: true });
  return { imap, check };
}

async function customer(h: TestHub, email: string, phone: string) {
  await h.call('POST', '/v1/account/signup', { body: { businessName: 'Spice Garden', address: SIGNUP_ADDRESS, name: 'Asha Rao', email, phone, password: 'tandoor-2026' } });
  const code = /\b(\d{6})\b/.exec(h.mail.at(-1)!.text)![1];
  const res = await fetch(`${h.base}/v1/account/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, code }) });
  const cookie = String(res.headers.get('set-cookie')).split(';')[0]!;
  return async (path: string) => (await (await fetch(h.base + path, { headers: { cookie } })).json()) as any;
}

test('support mailbox: each new email is a ticket with its number emailed back; old mail is left alone; a reply joins its ticket', async () => {
  const h = await startHub();
  const { imap, check } = await withMailbox(h);
  try {
    imap.add(mailText({ from: 'Old Sender <old@example.com>', subject: 'From last year', body: 'Already in the mailbox.' }));
    assert.deepEqual(await check(), { checked: true, new: 0, replies: 0, skipped: 0 }, 'the first check only notes where the mailbox is');

    imap.add(mailText({ from: '"Ravi Kumar" <Ravi@Dhaba.in>', subject: 'KOT printer not printing', body: 'Hello,\nThe kitchen printer stopped today.\n\nRavi', id: 'first' }));
    const mailsBefore = h.mail.length;
    assert.deepEqual(await check(), { checked: true, new: 1, replies: 0, skipped: 0 });
    const list = (await h.call('GET', '/v1/admin/tickets', { admin: true })).json.tickets;
    assert.deepEqual(list.map((t: any) => [t.number, t.subject, t.source, t.status, t.openedBy.email, t.account ?? null]),
      [[1001, 'KOT printer not printing', 'email', 'open', 'ravi@dhaba.in', null]]);
    // the sender gets the number (replies go to the support inbox if one is set)
    assert.equal(h.mail.length, mailsBefore + 1);
    const ack = h.mail.at(-1)!;
    assert.deepEqual([ack.to, ack.subject], ['ravi@dhaba.in', '[Ticket #1001] KOT printer not printing']);
    assert.match(ack.text, /ticket #1001/);
    assert.match(ack.text, /Hello Ravi,/);

    // nothing twice: the same check again, and the same Message-ID again
    assert.deepEqual(await check(), { checked: true, new: 0, replies: 0, skipped: 0 });
    imap.add(mailText({ from: 'ravi@dhaba.in', subject: 'KOT printer not printing', body: 'dup', id: 'first' }));
    assert.equal((await check()).skipped, 1);

    // the admin answers; the customer's email reply (ticket number in the subject) joins the ticket and opens it again
    const t = list[0];
    await h.call('POST', `/v1/admin/tickets/${t.id}/reply`, { admin: true, body: { body: 'Please restart the printer.', name: 'Support' } });
    assert.deepEqual([h.mail.at(-1)!.to, h.mail.at(-1)!.subject], ['ravi@dhaba.in', 'Re: [Ticket #1001] KOT printer not printing']);
    imap.add(mailText({ from: 'ravi@dhaba.in', subject: 'Re: [Ticket #1001] KOT printer not printing', body: 'Done, it works now.\n\nOn Mon, 30 Nov 2026 at 10:00, PosiNext <support@posinext.com> wrote:\n> Please restart the printer.' }));
    assert.deepEqual(await check(), { checked: true, new: 0, replies: 1, skipped: 0 });
    const after = (await h.call('GET', `/v1/admin/tickets/${t.id}`, { admin: true })).json;
    assert.equal(after.status, 'open');
    assert.deepEqual(after.messages.map((m: any) => [m.from, m.body]), [['customer', 'Hello,\nThe kitchen printer stopped today.\n\nRavi'], ['staff', 'Please restart the printer.'], ['customer', 'Done, it works now.']]);

    // someone else using that number opens a ticket of their own instead
    imap.add(mailText({ from: 'stranger@example.com', subject: 'Re: [Ticket #1001] hello', body: 'Not mine.' }));
    assert.equal((await check()).new, 1);
    assert.equal((await h.call('GET', `/v1/admin/tickets/${t.id}`, { admin: true })).json.messages.length, 3);

    // automatic mail and our own mail open nothing
    imap.add(mailText({ from: 'ravi@dhaba.in', subject: 'Out of office', body: 'Away', extra: 'Auto-Submitted: auto-replied\n' }));
    imap.add(mailText({ from: 'MAILER-DAEMON@mx.test', subject: 'Undelivered Mail', body: 'bounce' }));
    imap.add(mailText({ from: 'support@posinext.com', subject: 'New support ticket #1001', body: 'our own notification' }));
    assert.deepEqual(await check(), { checked: true, new: 0, replies: 0, skipped: 3 });
    // the mailbox was only read: nothing marked, moved or deleted
    assert.ok(imap.commands.every((c) => !/STORE|EXPUNGE|MOVE|COPY|DELETE/i.test(c)), imap.commands.join('\n'));
    assert.ok(imap.commands.some((c) => /BODY\.PEEK\[\]/.test(c)));
  } finally { await imap.close(); await h.close(); cleanup(h.dir); }
});

test('support mailbox: an email from a portal customer belongs to their account and shows in their portal', async () => {
  const h = await startHub();
  const { imap, check } = await withMailbox(h);
  try {
    const portal = await customer(h, 'asha@spicegarden.in', '9876543210');
    await check();
    imap.add(mailText({ from: 'Asha <ASHA@spicegarden.in>', subject: 'Invoice copy', body: 'Please send the October invoice.' }));
    assert.equal((await check()).new, 1);
    const mine = await portal('/v1/account/tickets');
    assert.deepEqual(mine.tickets.map((t: any) => [t.number, t.subject, t.source]), [[1001, 'Invoice copy', 'email']]);
    const admin = (await h.call('GET', '/v1/admin/tickets', { admin: true })).json.tickets[0];
    assert.equal(admin.account.name, 'Spice Garden');
  } finally { await imap.close(); await h.close(); cleanup(h.dir); }
});

test('support mailbox: set up on the admin page (password never shown), a wrong password is reported, the email login can be reused', async () => {
  const h = await startHub();
  const imap = await startFakeImap();
  try {
    assert.equal((await h.call('GET', '/v1/admin/support-mailbox')).status, 403);
    assert.equal((await h.call('GET', '/v1/admin/support-mailbox', { admin: true })).json.source, 'none');
    const bad = await h.call('PUT', '/v1/admin/support-mailbox', { admin: true, body: { host: 'not a host', user: '' } });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.error.details.fields.host && bad.json.error.details.fields.user);
    const put = await h.call('PUT', '/v1/admin/support-mailbox', { admin: true, body: { host: '127.0.0.1', port: imap.port, user: 'support@posinext.com', pass: 'wrong-pass' } });
    assert.deepEqual([put.json.source, put.json.on, put.json.passwordEnding, put.json.pass], ['admin', true, 'pass', undefined]);
    const r = await h.support.checkMailbox({ plain: true });
    assert.equal(r.checked, false);
    assert.match(r.error!, /refused LOGIN.*Invalid credentials/);
    assert.match((await h.call('GET', '/v1/admin/support-mailbox', { admin: true })).json.lastError, /Invalid credentials/);
    // switched off: not checked
    await h.call('PUT', '/v1/admin/support-mailbox', { admin: true, body: { host: '127.0.0.1', port: imap.port, user: 'support@posinext.com', on: false } });
    assert.equal((await h.support.checkMailbox({ plain: true })).checked, false);
    assert.equal((await h.call('DELETE', '/v1/admin/support-mailbox', { admin: true })).json.source, 'none');
    // the SMTP login saved for email is suggested and its password used when the user is the same
    // (the test hub's own mailer stands in for email, so the admin page's SMTP setting is written here as the page would)
    h.hub.db.prepare("INSERT INTO setting (key, value_json, updated_at) VALUES ('mail', ?, 1)").run(JSON.stringify({ host: 'smtppro.zoho.in', port: 465, security: 'tls', user: 'support@posinext.com', pass: imap.password, from: 'support@posinext.com' }));
    const view = (await h.call('GET', '/v1/admin/support-mailbox', { admin: true })).json;
    assert.deepEqual(view.suggested, { host: 'imappro.zoho.in', port: 993, user: 'support@posinext.com' });
    const reuse = await h.call('PUT', '/v1/admin/support-mailbox', { admin: true, body: { host: '127.0.0.1', port: imap.port, user: 'support@posinext.com' } });
    assert.equal(reuse.json.usesEmailPassword, true, JSON.stringify(reuse.json));
    assert.deepEqual(await h.support.checkMailbox({ plain: true }), { checked: true, new: 0, replies: 0, skipped: 0 });
  } finally { await imap.close(); await h.close(); cleanup(h.dir); }
});

test('website: each Book a Demo request is a ticket; the page gets its number and the person an email', async () => {
  const h = await startHub();
  try {
    const r = await h.call('POST', '/v1/demo-requests', { body: { name: 'Meena Iyer', phone: '98765 43210', email: 'meena@cafe.in', restaurant: 'Filter Coffee Co', city: 'Chennai', outlets: '2', message: 'Need KOT and Swiggy.', source: 'Book a Demo' } });
    assert.deepEqual(r.json, { ok: true, ticket: 1001 });
    const t = (await h.call('GET', '/v1/admin/tickets', { admin: true })).json.tickets[0];
    assert.deepEqual([t.number, t.source, t.subject, t.openedBy], [1001, 'website', 'Demo request: Filter Coffee Co', { name: 'Meena Iyer', email: 'meena@cafe.in', phone: '98765 43210' }]);
    assert.deepEqual([h.mail.at(-1)!.to, h.mail.at(-1)!.subject], ['meena@cafe.in', '[Ticket #1001] Demo request: Filter Coffee Co']);
    // no email given: still a ticket, nothing to email
    const n = h.mail.length;
    assert.deepEqual((await h.call('POST', '/v1/demo-requests', { body: { name: 'Raj', phone: '9000000001', restaurant: 'Dosa Hut' } })).json, { ok: true, ticket: 1002 });
    assert.equal(h.mail.length, n);
    // portal and email tickets share the numbers
    assert.deepEqual((await h.call('GET', '/v1/admin/tickets', { admin: true })).json.tickets.map((x: any) => x.number).sort(), [1001, 1002]);
  } finally { await h.close(); cleanup(h.dir); }
});

test('support: a database from before (tickets needed an account) is moved over once, keeping its tickets', async () => {
  const h = await startHub();
  const dir = h.dir;
  const a = await customer(h, 'asha@spicegarden.in', '9876543210');
  void a;
  await h.close();
  // put the old table back with one ticket in it
  const db = new DatabaseSync(join(dir, 'hub.db'));
  const acc = db.prepare('SELECT id FROM account').get() as { id: string };
  const user = db.prepare('SELECT id FROM account_user').get() as { id: string };
  db.exec(`PRAGMA foreign_keys = OFF; DROP TABLE ticket; CREATE TABLE ticket (
    id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, account_id TEXT NOT NULL REFERENCES account(id), user_id TEXT NOT NULL REFERENCES account_user(id),
    subject TEXT NOT NULL, product TEXT, status TEXT NOT NULL CHECK (status IN ('open','answered','closed')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);`);
  db.prepare("INSERT INTO ticket VALUES ('t1', 1007, ?, ?, 'Old ticket', NULL, 'answered', 1, 2)").run(acc.id, user.id);
  db.close();
  const h2 = await startHub(dir);
  try {
    const list = (await h2.call('GET', '/v1/admin/tickets', { admin: true })).json.tickets;
    assert.deepEqual(list.map((t: any) => [t.number, t.subject, t.source, t.account.id]), [[1007, 'Old ticket', 'portal', acc.id]]);
    assert.deepEqual((await h2.call('POST', '/v1/demo-requests', { body: { name: 'Raj', phone: '9000000001', restaurant: 'Dosa Hut' } })).json.ticket, 1008, 'numbers carry on');
  } finally { await h2.close(); cleanup(dir); }
});

test('mime: senders, encoded subjects, quoted-printable and base64 text, HTML only, quotes cut off', () => {
  const m = parseMail([
    'From: =?UTF-8?B?4KSw4KS+4KSc?= <raj@x.in>', 'Subject: =?utf-8?Q?Printer_=E2=82=B9_issue?=', 'Message-ID: <a1@x>',
    'Content-Type: multipart/alternative; boundary="b1"', '', '--b1', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '',
    'Bill shows =E2=82=B9 wrong=', ' today.', '', '> old text', '--b1', 'Content-Type: text/html', '', '<p>ignored</p>', '--b1--', '',
  ].join('\r\n'));
  assert.deepEqual([m.from, m.subject, m.messageId, m.text, m.automatic], [{ name: 'राज', address: 'raj@x.in' }, 'Printer ₹ issue', '<a1@x>', 'Bill shows ₹ wrong today.', false]);
  const html = parseMail('From: a@b.in\r\nSubject: Hi\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n' + Buffer.from('<div>Line one</div><div>Two &amp; three</div>').toString('base64'));
  assert.equal(html.text, 'Line one\nTwo & three');
  assert.equal(withoutQuote('Thanks!\n\n-----Original Message-----\nFrom: us'), 'Thanks!');
  assert.equal(parseMail('From: list@x.in\r\nList-Id: <news.x.in>\r\nSubject: News\r\n\r\nhi').automatic, true);
  assert.equal(imapHostFor('smtppro.zoho.in'), 'imappro.zoho.in');
  assert.equal(imapHostFor('smtp.example.com'), 'imap.example.com');
});

test('imap: over TLS (port 993 in production); a certificate that is not trusted is refused', async () => {
  const imap = await startFakeImap({ tls: TEST_TLS });
  try {
    imap.add(mailText({ from: 'a@b.in', subject: 'Before', body: 'x' }));
    const cfg = { host: '127.0.0.1', port: imap.port, user: 'support@posinext.com', pass: imap.password };
    const first = await fetchNewMail(cfg, null, { tls: { ca: TEST_TLS.cert } });
    assert.deepEqual([first.state, first.messages.length], [{ uidValidity: 777, lastUid: 1 }, 0]);
    imap.add(mailText({ from: 'a@b.in', subject: 'After', body: 'y' }));
    const next = await fetchNewMail(cfg, first.state, { tls: { ca: TEST_TLS.cert } });
    assert.deepEqual([next.state.lastUid, next.messages.length, parseMail(next.messages[0]!.raw).subject], [2, 1, 'After']);
    await assert.rejects(fetchNewMail(cfg, first.state), /self-signed|certificate/i);
  } finally { await imap.close(); }
});
