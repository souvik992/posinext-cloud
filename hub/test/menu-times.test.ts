import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, menu, posStream, startHub } from './helpers.ts';
import type { TestHub } from './helpers.ts';
import { onTimeAt, timesText, validTimes } from '../../contract/src/menu.ts';
import { buildMenu } from '../src/urbanpiper.ts';

// Menu timings (menu item `times`, IST): an item sells only in its windows on every channel. Website and app list it
// unavailable with when it is served; quotes and new orders refuse it; Swiggy / Zomato and Ownly switch it off and on.

const BREAKFAST = [[{ days: [0, 1, 2, 3, 4, 5, 6], from: '07:00', to: '11:00' }]];
const timed = () => menu({
  items: [
    { id: 'poha', categoryId: 'c1', name: 'Poha', price: 6000, unit: 'pcs', isVeg: true, rateBp: 500, cessBp: 0, priceIncludesTax: true, modifierGroupIds: [], available: true, times: BREAKFAST },
    { id: 'cola', categoryId: 'c1', name: 'Cola', price: 4000, unit: 'pcs', isVeg: true, rateBp: 1200, cessBp: 0, priceIncludesTax: true, modifierGroupIds: [], available: true },
  ],
});
const at = (iso: string) => Date.parse(`${iso}+05:30`); // Friday 2026-10-16
async function store(h: TestHub, m = timed()) {
  const s = (await h.call('POST', '/v1/admin/stores', { admin: true, body: { slug: 'demo-burger', name: 'Demo Burger Hub' } })).json;
  const key = (await h.call('POST', '/v1/pos/pair', { body: { code: s.pairingCode, deviceName: 'Counter 1' } })).json.deviceKey as string;
  const put = await h.call('PUT', '/v1/pos/menu', { key, body: m });
  if (put.status === 200) await h.call('PUT', '/v1/pos/status', { key, body: { accepting: true } });
  return { key, put };
}
const quote = (h: TestHub, lines: unknown[]) => h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'PICKUP', channel: 'website', lines } });

test('menu times: rules (contract)', () => {
  const poha = timed().items[0]!;
  assert.equal(onTimeAt(poha, at('2026-10-16T07:00:00')), true);
  assert.equal(onTimeAt(poha, at('2026-10-16T10:59:00')), true);
  assert.equal(onTimeAt(poha, at('2026-10-16T11:00:00')), false);
  assert.equal(onTimeAt(poha, at('2026-10-16T06:59:00')), false);
  assert.equal(onTimeAt(timed().items[1]!, at('2026-10-16T03:00:00')), true); // no times: always
  // past midnight belongs to the day it starts on; every list must allow it (the item's and its category's)
  const bar = { times: [[{ days: [5], from: '22:00', to: '02:00' }]] };
  assert.equal(onTimeAt(bar, at('2026-10-17T01:30:00')), true); // Saturday 01:30, Friday's window
  assert.equal(onTimeAt(bar, at('2026-10-18T01:30:00')), false); // Sunday 01:30: Saturday has none
  const both = { times: [BREAKFAST[0]!, [{ days: [1, 2, 3, 4, 5], from: '08:00', to: '20:00' }]] };
  assert.equal(onTimeAt(both, at('2026-10-16T07:30:00')), false);
  assert.equal(onTimeAt(both, at('2026-10-16T08:30:00')), true);
  assert.equal(timesText(poha), '07:00–11:00');
  assert.equal(timesText({ times: [[{ days: [6, 0], from: '08:00', to: '12:00' }]] }), 'Sun, Sat 08:00–12:00');
  assert.equal(validTimes(BREAKFAST), true);
  assert.equal(validTimes([[{ days: [7], from: '07:00', to: '11:00' }]]), false);
  assert.equal(validTimes([[{ days: [1], from: '7:00', to: '11:00' }]]), false);
});

test('menu times: the store page lists the item unavailable outside its times, with when it is served; the quote refuses it', async () => {
  const h = await startHub(undefined, { t: at('2026-10-16T12:00:00') });
  try {
    const { key } = await store(h);
    const ws = await posStream(h, key);
    try {
      let page = (await h.call('GET', '/v1/stores/demo-burger?channel=website')).json;
      let poha = page.menu.items.find((i: { id: string }) => i.id === 'poha');
      assert.deepEqual([poha.available, poha.servedText, 'times' in poha], [false, '07:00–11:00', false]);
      assert.equal(page.menu.items.find((i: { id: string }) => i.id === 'cola').available, true);
      const refused = await quote(h, [{ itemId: 'poha', qtyMilli: 1000 }]);
      assert.equal(refused.status, 409);
      assert.deepEqual([refused.json.error.code, refused.json.error.message], ['ITEM_UNAVAILABLE', 'Poha is served 07:00–11:00 only.']);
      assert.equal((await quote(h, [{ itemId: 'cola', qtyMilli: 1000 }])).status, 200);

      h.clock.t = at('2026-10-17T08:00:00'); // Saturday breakfast
      page = (await h.call('GET', '/v1/stores/demo-burger?channel=website')).json;
      poha = page.menu.items.find((i: { id: string }) => i.id === 'poha');
      assert.equal(poha.available, true);
      assert.equal((await quote(h, [{ itemId: 'poha', qtyMilli: 1000 }])).json.itemsTotal, 6000);
    } finally { ws.close(); }
  } finally { await h.close(); cleanup(h.dir); }
});

test('menu times: a menu with bad times is refused', async () => {
  const h = await startHub();
  try {
    const m = timed();
    m.items[0]!.times = [[{ days: [1], from: '25:00', to: '11:00' }]];
    assert.equal((await store(h, m)).put.status, 400);
  } finally { await h.close(); cleanup(h.dir); }
});

test('menu times: Swiggy / Zomato switches follow the times (the catalogue itself does not change)', () => {
  const m = timed();
  m.options = { ...m.options, channels: { ...m.options.channels, swiggy: true, zomato: true } };
  const noon = buildMenu(m, ['swiggy', 'zomato'], { mode: 'none', value: 0 }, () => null, at('2026-10-16T12:00:00'));
  const morning = buildMenu(m, ['swiggy', 'zomato'], { mode: 'none', value: 0 }, () => null, at('2026-10-16T08:00:00'));
  assert.deepEqual([noon.available['poha@swiggy'], noon.available['poha@zomato'], noon.available['cola@swiggy']], [false, false, true]);
  assert.deepEqual([morning.available['poha@swiggy'], morning.available['poha@zomato']], [true, true]);
  assert.equal(noon.sig, morning.sig, 'no new menu for a time switch');
  assert.equal(noon.catalogued['poha@swiggy'], true);
});
