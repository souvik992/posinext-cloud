import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, menu, startHub } from './helpers.ts';
import { modifierGroupsFor } from '../../contract/src/menu.ts';
import { buildMenu } from '../src/urbanpiper.ts';

// Add-ons per sales channel: a POS may give an add-on its own price on a channel, or switch it off there
// (modifier `prices`, `offOn`). Each channel's menu, quote and order use that channel's add-ons.

const groups = () => [
  { id: 'extras', name: 'Extras', minSelect: 0, maxSelect: 2, modifiers: [
    { id: 'cheese', name: 'Extra cheese', price: 3000, prices: { website: 3500, swiggy: 4000 } },
    { id: 'egg', name: 'Fried egg', price: 2000, offOn: ['website' as const] },
  ] },
  { id: 'dip', name: 'Dip', minSelect: 1, maxSelect: 1, modifiers: [{ id: 'mayo', name: 'Mayo', price: 1000, offOn: ['app' as const] }] },
];
const withAddons = () => menu({
  items: [{ id: 'burger', categoryId: 'c1', name: 'Cheese Burger', price: 12900, unit: 'pcs', isVeg: true, rateBp: 500, cessBp: 0, priceIncludesTax: true, modifierGroupIds: ['extras', 'dip'], available: true }],
  modifierGroups: groups(),
});

test('add-on channels: rules (contract)', () => {
  const web = modifierGroupsFor(groups(), 'website');
  assert.deepEqual(web[0]!.modifiers, [{ id: 'cheese', name: 'Extra cheese', price: 3500 }]);
  assert.equal(web[0]!.maxSelect, 1, 'asks for at most what is left');
  const app = modifierGroupsFor(groups(), 'app');
  assert.deepEqual(app.map((g) => g.id), ['extras'], 'a group with nothing left is dropped');
  assert.deepEqual(app[0]!.modifiers.map((m) => [m.id, m.price]), [['cheese', 3000], ['egg', 2000]]);
});

test('add-on channels: the quote and the store page use the channel\'s add-ons', async () => {
  const h = await startHub();
  try {
    const s = (await h.call('POST', '/v1/admin/stores', { admin: true, body: { slug: 'demo-burger', name: 'Demo Burger Hub' } })).json;
    const key = (await h.call('POST', '/v1/pos/pair', { body: { code: s.pairingCode, deviceName: 'Counter 1' } })).json.deviceKey as string;
    assert.equal((await h.call('PUT', '/v1/pos/menu', { key, body: withAddons() })).status, 200);
    await h.call('PUT', '/v1/pos/status', { key, body: { accepting: true } });
    const quote = (channel: string, modifierIds: string[]) => h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'PICKUP', channel, lines: [{ itemId: 'burger', qtyMilli: 1000, modifierIds }] } });
    assert.equal((await quote('website', ['cheese', 'mayo'])).json.itemsTotal, 12900 + 3500 + 1000);
    assert.equal((await quote('app', ['cheese'])).json.itemsTotal, 12900 + 3000);
    const egg = await quote('website', ['egg', 'mayo']);
    assert.deepEqual([egg.status, egg.json.error.code], [409, 'OPTION_INVALID']);
    const page = (await h.call('GET', '/v1/stores/demo-burger?channel=app')).json;
    assert.deepEqual(page.menu.modifierGroups.map((g: { id: string }) => g.id), ['extras']);
    assert.deepEqual(page.menu.items[0].modifierGroupIds, ['extras']);
  } finally { await h.close(); cleanup(h.dir); }
});

test('add-on channels: UrbanPiper gets one price per option, with a warning when Swiggy and Zomato differ', () => {
  const base = withAddons();
  const m = { ...base, items: base.items.map((i) => ({ ...i, description: 'Veg burger, 500 kcal' })), options: { ...base.options, channels: { ...base.options.channels, swiggy: true, zomato: true } } };
  const { body, warnings } = buildMenu(m, ['swiggy', 'zomato'], { mode: 'none', value: 0 }, () => null) as unknown as { body: { options: Array<{ ref_id: string; price: number; available: boolean }> }; warnings: string[] };
  const cheese = body.options.find((o) => o.ref_id === 'cheese')!;
  assert.equal(cheese.available, true);
  assert.equal(body.options.find((o) => o.ref_id === 'egg')!.available, true, 'off on the website only');
  assert.ok(warnings.some((w) => w.includes('one price and one on/off per add-on') && w.includes('Extra cheese')), warnings.join(' | '));
});
