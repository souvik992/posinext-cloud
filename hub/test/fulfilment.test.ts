import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, menu, NEAR, posStream, startHub } from './helpers.ts';
import type { TestHub } from './helpers.ts';
import { fulfilmentPriceOf, offeredFor } from '../../contract/src/menu.ts';

// Website and app: a POS may switch an item off for pickup or delivery, and give it its own pickup / delivery price
// (menu item `notFor`, `fulfilmentPrices`). The platforms always deliver and ignore both.

const ways = () => menu({
  items: [
    { id: 'burger', categoryId: 'c1', name: 'Cheese Burger', price: 12900, unit: 'pcs', isVeg: true, rateBp: 500, cessBp: 0, priceIncludesTax: true, modifierGroupIds: [], available: true,
      fulfilmentPrices: { website: { DELIVERY: 14900 }, app: { PICKUP: 11900 } } },
    { id: 'cola', categoryId: 'c1', name: 'Cola', price: 4000, unit: 'pcs', isVeg: true, rateBp: 1200, cessBp: 0, priceIncludesTax: true, modifierGroupIds: [], available: true,
      notFor: { website: ['DELIVERY'] } },
  ],
});

async function store(h: TestHub, m = ways()) {
  const s = (await h.call('POST', '/v1/admin/stores', { admin: true, body: { slug: 'demo-burger', name: 'Demo Burger Hub' } })).json;
  const key = (await h.call('POST', '/v1/pos/pair', { body: { code: s.pairingCode, deviceName: 'Counter 1' } })).json.deviceKey as string;
  const put = await h.call('PUT', '/v1/pos/menu', { key, body: m });
  if (put.status === 200) await h.call('PUT', '/v1/pos/status', { key, body: { accepting: true } });
  return { key, put };
}
const quote = (h: TestHub, fulfilment: 'PICKUP' | 'DELIVERY', lines: unknown[], channel = 'website') =>
  h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment, channel, location: fulfilment === 'DELIVERY' ? NEAR : undefined, lines } });

test('fulfilment: rules (contract)', () => {
  const i = ways().items[0]!;
  assert.equal(fulfilmentPriceOf(i, 'website', 'DELIVERY'), 14900);
  assert.equal(fulfilmentPriceOf(i, 'website', 'PICKUP'), 12900);
  assert.equal(fulfilmentPriceOf({ ...i, prices: { website: 13500 } }, 'website', 'PICKUP'), 13500); // else the channel price
  assert.equal(fulfilmentPriceOf(i, 'swiggy', 'DELIVERY'), 12900); // platforms: never
  const cola = ways().items[1]!;
  assert.deepEqual([offeredFor(cola, 'website', 'DELIVERY'), offeredFor(cola, 'website', 'PICKUP'), offeredFor(cola, 'app', 'DELIVERY'), offeredFor(cola, 'swiggy', 'DELIVERY')], [false, true, true, true]);
});

test('fulfilment: the quote prices by the way of ordering and refuses an item not offered for it', async () => {
  const h = await startHub();
  try {
    await store(h);
    const pickup = await quote(h, 'PICKUP', [{ itemId: 'burger', qtyMilli: 1000 }]);
    assert.equal(pickup.json.itemsTotal, 12900);
    const delivery = await quote(h, 'DELIVERY', [{ itemId: 'burger', qtyMilli: 1000 }]);
    assert.equal(delivery.json.itemsTotal, 14900);
    const app = await quote(h, 'PICKUP', [{ itemId: 'burger', qtyMilli: 1000 }], 'app');
    assert.equal(app.json.itemsTotal, 11900);
    const cola = await quote(h, 'DELIVERY', [{ itemId: 'burger', qtyMilli: 1000 }, { itemId: 'cola', qtyMilli: 1000 }]);
    assert.equal(cola.status, 409);
    assert.deepEqual([cola.json.error.code, cola.json.error.message], ['ITEM_UNAVAILABLE', 'Cola is not available for delivery.']);
    assert.equal((await quote(h, 'PICKUP', [{ itemId: 'cola', qtyMilli: 1000 }])).json.itemsTotal, 4000);
    assert.equal((await quote(h, 'DELIVERY', [{ itemId: 'burger', qtyMilli: 1000 }, { itemId: 'cola', qtyMilli: 1000 }], 'app')).status, 200);
  } finally { await h.close(); cleanup(h.dir); }
});

test('fulfilment: placing an order checks and prices the same way', async () => {
  const h = await startHub();
  try {
    const { key } = await store(h);
    const pos = posStream(h.base, key); // a store takes orders only while its POS is connected
    await new Promise((r) => setTimeout(r, 100));
    const mobile = '9876543210';
    const sent = (await h.call('POST', '/v1/otp/send', { body: { mobile } })).json;
    const { otpToken } = (await h.call('POST', '/v1/otp/verify', { body: { mobile, otp: sent.devCode } })).json;
    const place = (lines: unknown[], expectedTotal: number) => h.call('POST', '/v1/stores/demo-burger/orders', { body: { fulfilment: 'DELIVERY', payment: 'COD', customer: { name: 'Asha', mobile }, otpToken, location: NEAR,
      address: { line1: '12, 4th Cross', city: 'Bengaluru', pincode: '560043' }, lines, menuVersion: 1, expectedTotal } });
    const refused = await place([{ itemId: 'cola', qtyMilli: 1000 }, { itemId: 'burger', qtyMilli: 1000 }], 1);
    assert.equal(refused.json.error.code, 'ITEM_UNAVAILABLE');
    const q = (await quote(h, 'DELIVERY', [{ itemId: 'burger', qtyMilli: 1000 }])).json;
    const placed = await place([{ itemId: 'burger', qtyMilli: 1000 }], q.total);
    assert.equal(placed.status, 201, JSON.stringify(placed.json));
    assert.equal(placed.json.order.lines[0].unitPrice, 14900);
    await pos.close();
  } finally { await h.close(); cleanup(h.dir); }
});

test('fulfilment: the store page says per item whether pickup and delivery are offered, and their prices', async () => {
  const h = await startHub();
  try {
    await store(h);
    const page = (await h.call('GET', '/v1/stores/demo-burger')).json;
    const [burger, cola] = ['burger', 'cola'].map((id) => page.menu.items.find((i: { id: string }) => i.id === id));
    assert.deepEqual([burger.pickup, burger.delivery, burger.pickupPrice, burger.deliveryPrice], [true, true, 12900, 14900]);
    assert.deepEqual([cola.pickup, cola.delivery], [true, false]);
    assert.equal(burger.fulfilmentPrices, undefined);
    assert.equal(cola.notFor, undefined);
  } finally { await h.close(); cleanup(h.dir); }
});

test('fulfilment: a menu with a malformed notFor or fulfilmentPrices is refused', async () => {
  const h = await startHub();
  try {
    const bad = ways();
    bad.items[1] = { ...bad.items[1]!, notFor: { website: ['TELEPORT' as 'PICKUP'] } };
    assert.equal((await store(h, bad)).put.status, 400);
  } finally { await h.close(); cleanup(h.dir); }
});

test('fulfilment: itemsOnly prices the basket for delivery before an address is known (no fees, no area check)', async () => {
  const h = await startHub();
  try {
    await store(h);
    const q = await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', itemsOnly: true, lines: [{ itemId: 'burger', qtyMilli: 2000 }] } });
    assert.equal(q.status, 200, JSON.stringify(q.json));
    assert.deepEqual([q.json.itemsTotal, q.json.deliveryFee, q.json.distanceKm], [29800, 0, null]);
    const noAddress = await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', lines: [{ itemId: 'burger', qtyMilli: 1000 }] } });
    assert.equal(noAddress.status, 409); // without itemsOnly the delivery area is still checked
    const cola = await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', itemsOnly: true, lines: [{ itemId: 'cola', qtyMilli: 1000 }] } });
    assert.equal(cola.json.error.code, 'ITEM_UNAVAILABLE');
  } finally { await h.close(); cleanup(h.dir); }
});
