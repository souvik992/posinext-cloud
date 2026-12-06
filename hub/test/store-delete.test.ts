import { test } from 'node:test';
import assert from 'node:assert/strict';
import { many, one } from '../src/db.ts';
import { cleanup, SIGNUP_ADDRESS, startHub } from './helpers.ts';
import type { TestHub } from './helpers.ts';

// The admin page: deleting a store; an account's outlets with their licence keys (add, change, revoke).

const HW = 'AB12-CD34-EF56-7890-1A2B';
async function account(h: TestHub, email = 'asha@spicegarden.in', phone = '9876543210') {
  await h.call('POST', '/v1/account/signup', { body: { businessName: 'Spice Garden', address: SIGNUP_ADDRESS, name: 'Asha Rao', email, phone, password: 'tandoor-2026' } });
  const code = /\b(\d{6})\b/.exec(h.mail.at(-1)!.text)![1];
  await h.call('POST', '/v1/account/verify', { body: { email, code } });
  return { email, password: 'tandoor-2026' };
}

test('delete store without keys: removed outright, with its devices and orders; the address can be used again', async () => {
  const h = await startHub();
  try {
    const made = await h.call('POST', '/v1/admin/stores', { admin: true, body: { slug: 'spare-outlet', name: 'Spare outlet' } });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const id = made.json.storeId as string;
    const paired = await h.call('POST', '/v1/pos/pair', { body: { code: made.json.pairingCode, deviceName: 'Till 1' } });
    assert.equal(paired.status, 200, JSON.stringify(paired.json));

    assert.equal((await h.call('POST', '/v1/admin/stores/spare-outlet/delete', { body: { confirm: 'spare-outlet' } })).status, 403, 'admin key needed');
    const wrong = await h.call('POST', '/v1/admin/stores/spare-outlet/delete', { admin: true, body: { confirm: 'nope' } });
    assert.equal(wrong.status, 400, 'the address must be typed');

    const r = await h.call('POST', '/v1/admin/stores/spare-outlet/delete', { admin: true, body: { confirm: 'spare-outlet' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.keptAsTombstone, false);
    assert.equal(r.json.devices, 1);
    assert.equal(one(h.hub.db, 'SELECT 1 FROM store WHERE id = ?', id), undefined);
    assert.equal(one(h.hub.db, 'SELECT 1 FROM device WHERE store_id = ?', id), undefined);
    assert.equal((await h.call('GET', '/v1/pos/store', { key: paired.json.deviceKey })).status, 401, 'its POS is disconnected');
    assert.equal((await h.call('GET', '/v1/admin/stores/spare-outlet', { admin: true })).status, 404);
    assert.equal((await h.call('POST', '/v1/admin/stores', { admin: true, body: { slug: 'spare-outlet', name: 'Again' } })).status, 200, 'address free again');
  } finally { await h.close(); cleanup(h.dir); }
});

test('delete store with keys: kept as a hidden tombstone; keys kept unless asked; the Free plan leaves it alone', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    const act = await h.call('POST', '/v1/activate', { body: { ...a, outletName: 'Spice Garden Salt Lake', hardwareId: HW, mode: 'trial', link: true } });
    assert.equal(act.status, 200, JSON.stringify(act.json));
    const st = one<{ id: string; slug: string }>(h.hub.db, 'SELECT id, slug FROM store')!;

    const r = await h.call('POST', `/v1/admin/stores/${st.slug}/delete`, { admin: true, body: { confirm: st.slug, revokeKeys: true } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.keptAsTombstone, true);
    assert.equal(r.json.revokedKeys, 1);
    const row = one<{ slug: string; name: string; deleted_at: number | null }>(h.hub.db, 'SELECT slug, name, deleted_at FROM store WHERE id = ?', st.id)!;
    assert.equal(row.name, 'Deleted store');
    assert.ok(row.deleted_at);
    assert.notEqual(row.slug, st.slug, 'address freed');
    assert.equal(many(h.hub.db, 'SELECT 1 FROM licence_grant WHERE store_id = ? AND revoked_at IS NULL', st.id).length, 0);
    assert.equal(one(h.hub.db, 'SELECT 1 FROM account_store WHERE store_id = ?', st.id), undefined, 'unlinked');
    const overview = (await h.call('GET', '/v1/admin/overview', { admin: true })).json;
    assert.equal(overview.stores.length, 0, 'not listed');
    assert.equal(h.hub.licences.sweepFree(), 0, 'no free key for a deleted store');
    assert.equal((await h.call('POST', `/v1/admin/stores/${st.slug}/delete`, { admin: true, body: { confirm: st.slug } })).status, 404, 'once only');
  } finally { await h.close(); cleanup(h.dir); }
});

test('account view: its outlets with keys; add, change and revoke a key; link and unlink a store', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    const act = await h.call('POST', '/v1/activate', { body: { ...a, outletName: 'Spice Garden Salt Lake', hardwareId: HW, mode: 'trial', link: true } });
    assert.equal(act.status, 200, JSON.stringify(act.json));
    const id = (await h.call('GET', '/v1/admin/accounts', { admin: true })).json.accounts[0].id as string;

    assert.equal((await h.call('GET', `/v1/admin/accounts/${id}`)).status, 403, 'admin key needed');
    let v = (await h.call('GET', `/v1/admin/accounts/${id}`, { admin: true })).json;
    assert.equal(v.stores.length, 1);
    assert.equal(v.people[0].email, a.email);
    const slug = v.stores[0].slug as string;
    assert.equal(v.stores[0].grants.length, 1);
    assert.equal(v.stores[0].grants[0].key, undefined, 'key text not sent');

    // add a key
    const added = await h.call('POST', `/v1/admin/stores/${slug}/grants`, { admin: true, body: { hardwareId: HW, days: 365, terminals: 2, captains: 1, kds: 1, product: 'fine_dine' } });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.equal(added.json.accountId, id, 'the key belongs to the account');

    // change it: a new key replaces it
    const changed = await h.call('POST', `/v1/admin/grants/${added.json.id}/replace`, { admin: true, body: { terminals: 4, days: 30 } });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    assert.equal(changed.json.seats.terminals, 4);
    assert.equal(changed.json.seats.captains, 1, 'unchanged seats kept');
    assert.equal(changed.json.product, 'fine_dine');
    assert.equal(changed.json.kind, 'manual');
    const old = one<{ revoked_at: number | null; revoked_reason: string }>(h.hub.db, 'SELECT revoked_at, revoked_reason FROM licence_grant WHERE id = ?', added.json.id)!;
    assert.ok(old.revoked_at);
    assert.match(old.revoked_reason, /replaced by/);
    assert.equal(one<{ licence_key: string }>(h.hub.db, 'SELECT licence_key FROM store_licence WHERE store_id = (SELECT id FROM store WHERE slug = ?)', slug)!.licence_key, changed.json.key, 'the new key is in the slot');
    assert.equal((await h.call('POST', `/v1/admin/grants/${added.json.id}/replace`, { admin: true, body: {} })).status, 409, 'a revoked key cannot be changed');

    // revoke
    assert.equal((await h.call('POST', `/v1/admin/grants/${changed.json.id}/revoke`, { admin: true, body: {} })).status, 200);
    v = (await h.call('GET', `/v1/admin/accounts/${id}`, { admin: true })).json;
    assert.equal(v.stores[0].grants.length, 3);

    // link another store, then unlink it
    await h.call('POST', '/v1/admin/stores', { admin: true, body: { slug: 'second-outlet', name: 'Second outlet' } });
    assert.equal((await h.call('PUT', '/v1/admin/stores/second-outlet/account', { admin: true, body: { email: a.email } })).status, 200);
    assert.equal((await h.call('GET', `/v1/admin/accounts/${id}`, { admin: true })).json.stores.length, 2);
    const ov = (await h.call('GET', '/v1/admin/overview', { admin: true })).json;
    assert.equal(ov.stores.find((s: { slug: string }) => s.slug === 'second-outlet').account.id, id);
    assert.equal((await h.call('PUT', '/v1/admin/stores/second-outlet/account', { admin: true, body: { email: '' } })).status, 200);
    assert.equal((await h.call('GET', `/v1/admin/accounts/${id}`, { admin: true })).json.stores.length, 1);
  } finally { await h.close(); cleanup(h.dir); }
});

test('account view: every detail of each person (never the password); the admin sets a new password', async () => {
  const h = await startHub();
  try {
    const a = await account(h);
    const signedIn = await h.call('POST', '/v1/account/login', { body: a });
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.json));
    const id = (await h.call('GET', '/v1/admin/accounts', { admin: true })).json.accounts[0].id as string;
    const v = (await h.call('GET', `/v1/admin/accounts/${id}`, { admin: true })).json;
    const p = v.people[0];
    assert.equal(p.email, a.email);
    assert.equal(p.role, 'owner');
    assert.ok(p.createdAt && p.verifiedAt && p.lastSignInAt);
    assert.ok(p.devicesSignedIn >= 1);
    assert.deepEqual(v.account.keys, { total: 0, active: 0 });
    assert.ok(!/scrypt|password_hash|tandoor/.test(JSON.stringify(v)), 'no password or hash sent');

    const url = `/v1/admin/accounts/${id}/users/${p.id}/password`;
    assert.equal((await h.call('POST', url, { body: { password: 'new-pass-2026' } })).status, 403, 'admin key needed');
    assert.equal((await h.call('POST', url, { admin: true, body: { password: 'short' } })).status, 400);
    assert.equal((await h.call('POST', `/v1/admin/accounts/${id}/users/nobody/password`, { admin: true, body: { password: 'new-pass-2026' } })).status, 404);
    const r = await h.call('POST', url, { admin: true, body: { password: 'new-pass-2026' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.email, a.email);
    assert.ok(r.json.signedOut >= 1, 'signed out everywhere');
    assert.equal((await h.call('POST', '/v1/account/login', { body: a })).json.error.code, 'BAD_LOGIN', 'old password stops working');
    assert.equal((await h.call('POST', '/v1/account/login', { body: { email: a.email, password: 'new-pass-2026' } })).status, 200, 'new password works');
  } finally { await h.close(); cleanup(h.dir); }
});
