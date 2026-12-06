import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, SIGNUP_ADDRESS, startHub, TEST_CLOUD_KEY } from './helpers.ts';
import type { TestHub } from './helpers.ts';
import { verifyKey } from '../../packages/licensing/src/index.ts';
import { openHubDb } from '../src/db.ts';

// The Free plan, on request (2026-11-30): a 30-day trial with every feature; when it ends the PC stops. The customer
// presses "Request free licence" in the app: a ticket; the Free key is made only when we approve it on the admin page.
// The cloud then renews the free key before its end.
const HW = 'AB12-CD34-EF56-7890-1A2B';
const HW2 = '0000-1111-2222-3333-4444';
const DAY = 86_400_000;
const trusted = [{ id: 'cloud', publicKey: TEST_CLOUD_KEY.publicKey, maxDays: 400 }];

async function account(h: TestHub, email = 'asha@spicegarden.in', phone = '9876543210') {
  await h.call('POST', '/v1/account/signup', { body: { businessName: 'Spice Garden', address: SIGNUP_ADDRESS, name: 'Asha Rao', email, phone, password: 'tandoor-2026' } });
  const code = /\b(\d{6})\b/.exec(h.mail.at(-1)!.text)![1];
  await h.call('POST', '/v1/account/verify', { body: { email, code } });
  return { email, password: 'tandoor-2026' };
}
const activate = (h: TestHub, body: Record<string, unknown>) => h.call('POST', '/v1/activate', { body: { outletName: 'Spice Garden', hardwareId: HW, ...body } });
const askFree = (h: TestHub, body: Record<string, unknown>) => h.call('POST', '/v1/free-licence/request', { body: { outletName: 'Spice Garden', hardwareId: HW, ...body } });
const slot = async (h: TestHub, deviceKey: string) => (await h.call('GET', '/v1/pos/licence', { key: deviceKey })).json.key as string;
const kinds = (h: TestHub) => (h.hub.db.prepare('SELECT kind FROM licence_grant ORDER BY issued_at, rowid').all() as Array<{ kind: string }>).map((r) => r.kind);
/** Runs the hub's sweep with its 10-minute pause passed. */
const sweep = (h: TestHub) => { h.clock.t += 11 * 60_000; h.hub.sweep(); };
type Req = { id: string; status: string; hardwareId: string; product: string; ticket: { id: string; number: number } | null; sales: { eligible: boolean }; otherLivePcs: number };
const requests = async (h: TestHub) => (await h.call('GET', '/v1/admin/free-requests', { admin: true })).json.requests as Req[];

test('free plan: the trial has every feature and ends without a Free key; nothing moves to Free by itself', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    const trial = await activate(h, { ...a, mode: 'trial', link: true, product: 'tiffin_qsr' });
    assert.equal(trial.json.kind, 'trial');
    const v = verifyKey(trial.json.key, trusted, HW);
    assert.ok(v.ok && !v.payload.features.includes('plan:free'), 'a trial key has no plan limits: every feature');
    // bills on WhatsApp work in the trial
    assert.notEqual((await h.call('PUT', '/v1/pos/bills/ABCD2345EFGH', { key: trial.json.deviceKey, body: {} })).json.error?.code, 'PLAN_REQUIRED');

    h.clock.t += 29 * DAY;
    sweep(h);
    h.clock.t += 2 * DAY; // the trial has ended
    sweep(h);
    assert.deepEqual(kinds(h), ['trial'], 'no Free key made by itself');
    assert.equal(await slot(h, trial.json.deviceKey), trial.json.key, 'the outlet keeps only its ended trial key');
    // the app's sign-in and trial both say what to do next
    const signin = await activate(h, { ...a, mode: 'signin', product: 'tiffin_qsr' });
    assert.deepEqual([signin.status, signin.json.error.code], [404, 'NO_LICENCE']);
    assert.match(signin.json.error.message, /free trial or plan has ended\. Press “Request free licence”/);
    const again = await activate(h, { ...a, mode: 'trial', product: 'tiffin_qsr' });
    assert.deepEqual([again.status, again.json.error.code], [409, 'TRIAL_USED']);
    assert.match(again.json.error.message, /already had its free 30-day quickPOS trial\. Press “Request free licence”/);
  } finally { await h.close(); cleanup(h.dir); }
});

test('free plan: "Request free licence" opens a ticket; approving it makes the Free key (one PC, no KDS, marked Free), renewed by itself', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    const trial = await activate(h, { ...a, mode: 'trial', link: true, product: 'tiffin_qsr' });
    h.clock.t += 31 * DAY;
    const mails = h.mail.length;

    const r = await askFree(h, { ...a, product: 'tiffin_qsr' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.status, 'pending');
    assert.equal(typeof r.json.ticket, 'number');
    assert.equal(r.json.again, false);
    // the customer gets the ticket number by email
    const ack = h.mail.slice(mails).find((m) => m.to === a.email);
    assert.ok(ack && ack.text.includes(String(r.json.ticket)), 'the number is emailed to the person who asked');
    // the ticket is the account's (the portal shows it) and says what we need to decide
    const t = (await h.call('GET', '/v1/admin/tickets', { admin: true })).json.tickets.find((x: { number: number }) => x.number === r.json.ticket);
    assert.equal(t.subject, 'Free licence request: quickPOS, Spice Garden');
    assert.equal(t.product, 'tiffin_qsr');
    const full = (await h.call('GET', `/v1/admin/tickets/${t.id}`, { admin: true })).json;
    assert.match(full.messages[0].body, new RegExp(`PC:\\s+${HW}`));
    assert.match(full.messages[0].body, /of the ₹12,00,000 Free plan limit/);
    assert.equal(full.freeRequest.status, 'pending', 'the admin page shows Approve and Decline on the ticket');
    // asking again while it waits: the same ticket, no second one
    const twice = await askFree(h, { ...a, product: 'tiffin_qsr' });
    assert.deepEqual([twice.json.ticket, twice.json.again], [r.json.ticket, true]);
    assert.equal((await requests(h)).length, 1);
    // nothing is granted before the approval
    assert.deepEqual(kinds(h), ['trial']);

    // approve (admin only)
    const id = (await requests(h))[0]!.id;
    assert.equal((await h.call('POST', `/v1/admin/free-requests/${id}/approve`)).status, 403);
    const ok = await h.call('POST', `/v1/admin/free-requests/${id}/approve`, { admin: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.status, 'approved');
    assert.deepEqual(kinds(h), ['trial', 'free']);
    assert.equal((await h.call('POST', `/v1/admin/free-requests/${id}/approve`, { admin: true })).json.error.code, 'ALREADY_DECIDED');
    // the customer is told (ticket answered and closed, emailed)
    const after = (await h.call('GET', `/v1/admin/tickets/${t.id}`, { admin: true })).json;
    assert.equal(after.status, 'closed');
    assert.match(after.messages.at(-1).body, /Free plan is approved/);
    assert.ok(h.mail.some((m) => m.to === a.email && /approved/.test(m.text)));

    // the linked outlet gets it from its slot; the app's sign-in gets it too
    const key = await slot(h, trial.json.deviceKey);
    assert.notEqual(key, trial.json.key);
    const v = verifyKey(key, trusted, HW);
    assert.ok(v.ok, v.ok ? '' : v.reason);
    if (v.ok) {
      assert.deepEqual(v.payload.seats, { terminals: 1, captains: 0, kds: 0 }, 'Free: one billing PC, no captain devices, no kitchen display');
      assert.ok(!v.payload.features.includes('trial'));
      assert.ok(v.payload.features.includes('plan:free'), 'the apps switch off what Free leaves out');
      assert.equal(Date.parse(v.payload.expiresAt) - Date.parse(v.payload.issuedAt), 90 * DAY);
      assert.equal((v.payload as { product?: string }).product, 'tiffin_qsr');
    }
    const signin = await activate(h, { ...a, mode: 'signin', product: 'tiffin_qsr' });
    assert.deepEqual([signin.status, signin.json.kind, signin.json.key], [200, 'free', key]);
    // bills on WhatsApp are not in the Free plan
    const wa = await h.call('PUT', '/v1/pos/bills/ABCD2345EFGH', { key: trial.json.deviceKey, body: {} });
    assert.deepEqual([wa.status, wa.json.error.code], [403, 'PLAN_REQUIRED']);
    // the PC has its licence now: asking again is refused
    assert.equal((await askFree(h, { ...a, product: 'tiffin_qsr' })).json.error.code, 'ALREADY_LICENSED');

    // 30 days before its end, a new free key
    h.clock.t += 59 * DAY;
    sweep(h);
    assert.deepEqual(kinds(h), ['trial', 'free']);
    h.clock.t += 2 * DAY;
    sweep(h);
    assert.deepEqual(kinds(h), ['trial', 'free', 'free']);
    assert.notEqual(await slot(h, trial.json.deviceKey), key);
  } finally { await h.close(); cleanup(h.dir); }
});

test('free plan: a request can be made during the trial; decline tells the customer why; wrong login and unknown PC refused', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    await activate(h, { ...a, mode: 'trial' });
    assert.equal((await askFree(h, { email: a.email, password: 'nope-nope' })).json.error.code, 'BAD_LOGIN');
    assert.equal((await askFree(h, { ...a, hardwareId: 'my-pc' })).status, 400);
    const r = await askFree(h, { ...a });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const [req] = await requests(h);
    assert.deepEqual([req!.product, req!.hardwareId, req!.status, req!.otherLivePcs], ['fine_dine', HW, 'pending', 0]);
    const no = await h.call('POST', `/v1/admin/free-requests/${req!.id}/decline`, { admin: true, body: { reason: 'Your outlet bills more than ₹12 lakh a year.' } });
    assert.equal(no.json.status, 'declined');
    const t = (await h.call('GET', `/v1/admin/tickets/${req!.ticket!.id}`, { admin: true })).json;
    assert.equal(t.status, 'closed');
    assert.match(t.messages.at(-1).body, /could not give the PC .* Free plan\.\n\nYour outlet bills more/);
    assert.deepEqual(kinds(h), ['trial'], 'declined: no key');
    // a new request is possible after a decision
    assert.equal((await askFree(h, { ...a })).json.again, false);
    // the customer sees the ticket in the portal
    const login = await fetch(`${h.base}/v1/account/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(a) });
    const cookie = String(login.headers.get('set-cookie')).split(';')[0]!;
    const mine = (await (await fetch(`${h.base}/v1/account/tickets`, { headers: { cookie } })).json()) as { tickets: Array<{ subject: string }> };
    assert.equal(mine.tickets.filter((x) => x.subject.startsWith('Free licence request')).length, 2);
  } finally { await h.close(); cleanup(h.dir); }
});

test('free plan: a paid key that ended does not drop to free; the second PC asking shows the other live PC', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    await activate(h, { ...a, mode: 'trial', link: true });
    const acc = h.hub.db.prepare('SELECT id FROM account').get()!.id as string;
    const g = h.hub.licences.get(h.hub.db.prepare('SELECT id FROM licence_grant').get()!.id as string)!;
    h.hub.licences.issue({ storeId: g.storeId, accountId: acc, hardwareId: HW, kind: 'paid', days: 365, seats: { terminals: 3, captains: 4, kds: 2 }, licensee: 'Spice Garden', product: 'fine_dine' });
    // a second PC asks while the first has a live paid key
    await askFree(h, { ...a, hardwareId: HW2 });
    assert.equal((await requests(h))[0]!.otherLivePcs, 1);
    h.clock.t += 370 * DAY;
    sweep(h);
    assert.deepEqual(kinds(h), ['trial', 'paid'], 'ended paid key: no Free key by itself');
  } finally { await h.close(); cleanup(h.dir); }
});

test('free plan: a database from before keeps its keys and accepts free ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-free-'));
  const path = join(dir, 'old.db');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE store (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE licence_grant (
      id TEXT PRIMARY KEY, account_id TEXT, store_id TEXT NOT NULL REFERENCES store(id), hardware_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('trial','paid','demo','manual')), licensee TEXT NOT NULL, seats_json TEXT NOT NULL, features_json TEXT NOT NULL,
      issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, key_text TEXT NOT NULL, revoked_at INTEGER, revoked_reason TEXT, created_by TEXT NOT NULL,
      product TEXT NOT NULL DEFAULT 'fine_dine');
    INSERT INTO store VALUES ('s1', 'spice', 'Spice', 1);
    INSERT INTO licence_grant VALUES ('g1', NULL, 's1', '${HW}', 'paid', 'Spice', '{}', '[]', 1, 2, 'key', NULL, NULL, 'admin', 'tiffin_qsr');`);
  old.close();
  const db = openHubDb(path);
  try {
    assert.deepEqual(db.prepare('SELECT id, kind, product FROM licence_grant').all().map((r) => ({ ...r })), [{ id: 'g1', kind: 'paid', product: 'tiffin_qsr' }]);
    db.prepare(`INSERT INTO licence_grant (id, store_id, hardware_id, kind, licensee, seats_json, features_json, issued_at, expires_at, key_text, created_by) VALUES ('g2','s1','${HW}','free','Spice','{}','[]',1,2,'k','cloud')`).run();
    assert.throws(() => db.prepare("UPDATE licence_grant SET kind = 'paid' WHERE id = 'g2'").run(), /append-only/, 'the append-only rule is back');
  } finally { db.close(); cleanup(dir); }
});

test('free plan: only for businesses billing up to ₹12 lakh a year (synced bills, last 365 days); above it the Free key is not renewed', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    await activate(h, { ...a, mode: 'trial', link: true, product: 'tiffin_qsr' });
    const acc = h.hub.db.prepare('SELECT id FROM account').get()!.id as string;
    const store = h.hub.db.prepare('SELECT store_id FROM account_store').get()!.store_id as string;
    const bill = (id: string, rupees: number, o: { kind?: string; voided?: number; daysAgo?: number } = {}) => h.hub.db.prepare(
      "INSERT INTO sale_bill (store_id, bill_id, kind, business_date, at, total, voided) VALUES (?,?,?,?,?,?,?)")
      .run(store, id, o.kind ?? 'sale', new Date(h.clock.t - (o.daysAgo ?? 1) * DAY).toISOString().slice(0, 10), h.clock.t, rupees * 100, o.voided ?? 0);
    bill('b1', 11_00_000);
    bill('b2', 5_00_000, { voided: 1 }); // voided: not counted
    bill('b3', 3_00_000, { daysAgo: 400 }); // over a year ago: not counted
    assert.deepEqual(h.hub.licences.freeSales(acc), { salesPaise: 11_00_000_00, limitPaise: 12_00_000_00, eligible: true });
    bill('b4', 1_00_000);
    bill('r1', 40_000, { kind: 'refund' }); // refunds come off: 12,00,000 - 40,000 = 11,60,000
    assert.equal(h.hub.licences.freeSales(acc).eligible, true);

    // approved while under the limit
    await askFree(h, { ...a, product: 'tiffin_qsr' });
    await h.call('POST', `/v1/admin/free-requests/${(await requests(h))[0]!.id}/approve`, { admin: true });
    assert.deepEqual(kinds(h), ['trial', 'free']);

    bill('b5', 60_000); // 12,20,000: above the limit
    assert.deepEqual(h.hub.licences.freeSales(acc), { salesPaise: 12_20_000_00, limitPaise: 12_00_000_00, eligible: false });
    assert.equal((await requests(h))[0]!.sales.eligible, false, 'the admin page shows it');
    h.clock.t += 61 * DAY;
    sweep(h);
    assert.deepEqual(kinds(h), ['trial', 'free'], 'above the limit: the Free key is not renewed');
  } finally { await h.close(); cleanup(h.dir); }
});
