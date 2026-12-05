import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkServiceability, DEFAULT_SERVICEABILITY, deliversAnywhere, insideArea, mayDeliverTo, quote } from '../../contract/src/serviceability.ts';
import type { MapArea, PincodeArea, ServiceabilityConfig } from '../../contract/src/serviceability.ts';
import { cleanup, FAR, menu, NEAR, posStream, STORE_AT, startHub } from './helpers.ts';
import type { TestHub } from './helpers.ts';

// a square of about 2 km around the store (holds NEAR, not FAR)
const square = [
  { lat: 13.01, lng: 77.635 },
  { lat: 13.01, lng: 77.657 },
  { lat: 13.04, lng: 77.657 },
  { lat: 13.04, lng: 77.635 },
];
const area = (o: Partial<MapArea> = {}): MapArea => ({ name: 'Kalyan Nagar', points: square, deliveryFee: 3000, minOrder: 10000, freeDeliveryAbove: 40000, etaMinutes: 30, ...o });
const pins = (o: Partial<PincodeArea> = {}): PincodeArea => ({ name: 'East', pincodes: ['560043', '560016'], deliveryFee: 2500, minOrder: 10000, freeDeliveryAbove: null, etaMinutes: 40, ...o });
const base: ServiceabilityConfig = { ...DEFAULT_SERVICEABILITY, location: { ...STORE_AT, label: 'Kalyan Nagar' }, roadFactor: 1 };

test('contract: a point is inside a drawn area (edges count), outside it, or the area is too small to hold anything', () => {
  assert.equal(insideArea(NEAR, square), true);
  assert.equal(insideArea(FAR, square), false);
  assert.equal(insideArea({ lat: 13.01, lng: 77.64 }, square), true); // on the bottom edge
  assert.equal(insideArea({ lat: 13.04, lng: 77.657 }, square), true); // a corner
  assert.equal(insideArea(NEAR, square.slice(0, 2)), false);
  // a concave "L": the notch is outside
  const l = [{ lat: 0, lng: 0 }, { lat: 0, lng: 2 }, { lat: 1, lng: 2 }, { lat: 1, lng: 1 }, { lat: 2, lng: 1 }, { lat: 2, lng: 0 }];
  assert.equal(insideArea({ lat: 0.5, lng: 1.5 }, l), true);
  assert.equal(insideArea({ lat: 1.5, lng: 1.5 }, l), false);
});

test('contract: settings saved before delivery modes still mean distance bands', () => {
  const r = checkServiceability({ ...base, mode: undefined, areas: undefined, pincodeAreas: undefined });
  assert.ok(r.ok);
  assert.deepEqual([r.value.mode, r.value.areas, r.value.pincodeAreas], ['km', [], []]);
  assert.equal(quote(r.value, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 20000 }).ok, true);
});

test('contract: map areas and PIN code areas are checked in plain words', () => {
  const bad = checkServiceability({
    ...base, mode: 'areas',
    areas: [area({ name: ' ', points: square.slice(0, 2) }), area({ points: [...square.slice(0, 3), { lat: 51.5, lng: 0 }], etaMinutes: 1 })],
    pincodeAreas: [pins({ pincodes: ['56004'] }), pins({ pincodes: ['560043', '560043'] }), pins({ pincodes: [] })],
  });
  assert.equal(bad.ok, false);
  if (bad.ok) return;
  assert.match(bad.errors['areas.0.name']!, /name/);
  assert.match(bad.errors['areas.0.points']!, /3 to/);
  assert.match(bad.errors['areas.1.points']!, /India/);
  assert.match(bad.errors['areas.1.etaMinutes']!, /5 to 240/);
  assert.match(bad.errors['pincodeAreas.0.pincodes']!, /6 digits/);
  assert.match(bad.errors['pincodeAreas.1.pincodes']!, /twice/);
  assert.match(bad.errors['pincodeAreas.2.pincodes']!, /Add 1/);
  assert.equal(checkServiceability({ ...base, mode: 'roads' }).ok, false);
  const good = checkServiceability({ ...base, mode: 'pincodes', areas: [area({ name: ' Kalyan Nagar ' })], pincodeAreas: [pins()] });
  assert.ok(good.ok);
  assert.equal(good.value.areas![0]!.name, 'Kalyan Nagar');
});

test('contract: by map area, the first area holding the point sets the charges; outside every area is refused', () => {
  const c: ServiceabilityConfig = { ...base, mode: 'areas', areas: [area(), area({ name: 'Wide', points: [{ lat: 12.9, lng: 77.5 }, { lat: 12.9, lng: 77.8 }, { lat: 13.3, lng: 77.8 }, { lat: 13.3, lng: 77.5 }], deliveryFee: 6000, minOrder: 0 })] };
  const near = quote(c, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 20000 });
  assert.deepEqual(near, { ok: true, fulfilment: 'DELIVERY', distanceKm: 1, zone: 0, deliveryFee: 3000, packagingFee: 0, minOrder: 10000, etaMinutes: 30, area: 'Kalyan Nagar' });
  const far = quote(c, { fulfilment: 'DELIVERY', to: FAR, itemsTotal: 5000 });
  assert.deepEqual(far.ok && [far.zone, far.deliveryFee, far.area], [1, 6000, 'Wide']);
  assert.equal(quote(c, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 50000 }).ok && quote(c, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 50000 }).deliveryFee, 0); // free above
  assert.deepEqual(quote(c, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 4000 }), { ok: false, reason: 'BELOW_MINIMUM', minOrder: 10000, shortBy: 6000 });
  const one = { ...c, areas: [area()] };
  assert.deepEqual(quote(one, { fulfilment: 'DELIVERY', to: FAR, itemsTotal: 20000 }), { ok: false, reason: 'OUT_OF_AREA' });
  assert.deepEqual(quote(one, { fulfilment: 'DELIVERY', itemsTotal: 20000 }), { ok: false, reason: 'OUT_OF_AREA' });
  assert.deepEqual(quote({ ...c, areas: [] }, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 20000 }), { ok: false, reason: 'NO_DELIVERY' });
  // no store location: areas still deliver (no distance shown)
  const noLoc = quote({ ...one, location: null }, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 20000 });
  assert.deepEqual(noLoc.ok && [noLoc.distanceKm, noLoc.deliveryFee], [null, 3000]);
  assert.deepEqual([deliversAnywhere({ ...one, location: null }), deliversAnywhere({ ...c, areas: [] }), mayDeliverTo(one, NEAR, null), mayDeliverTo(one, FAR, null)], [true, false, true, false]);
});

test('contract: by PIN code, the address PIN code picks the list; none given asks for it', () => {
  const c: ServiceabilityConfig = { ...base, mode: 'pincodes', pincodeAreas: [pins(), pins({ name: 'North', pincodes: ['560064'], deliveryFee: 5000 })] };
  const east = quote(c, { fulfilment: 'DELIVERY', to: FAR, itemsTotal: 20000, pincode: ' 560016 ' });
  assert.deepEqual(east.ok && [east.zone, east.deliveryFee, east.area, east.distanceKm], [0, 2500, 'East', 19.9]);
  const north = quote(c, { fulfilment: 'DELIVERY', itemsTotal: 20000, pincode: '560064' });
  assert.deepEqual(north.ok && [north.zone, north.deliveryFee, north.distanceKm], [1, 5000, null]);
  assert.deepEqual(quote(c, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 20000, pincode: '110001' }), { ok: false, reason: 'OUT_OF_AREA' });
  assert.deepEqual(quote(c, { fulfilment: 'DELIVERY', to: NEAR, itemsTotal: 20000 }), { ok: false, reason: 'NO_PINCODE' });
  assert.deepEqual([mayDeliverTo(c, NEAR, 1, null), mayDeliverTo(c, NEAR, 1, '560043'), mayDeliverTo(c, NEAR, 1, '110001')], [null, true, false]);
  // pickup is not affected by the delivery mode
  assert.equal(quote(c, { fulfilment: 'PICKUP', itemsTotal: 100 }).ok, true);
});

async function store(h: TestHub, serviceability: ServiceabilityConfig) {
  const s = (await h.call('POST', '/v1/admin/stores', { admin: true, body: { slug: 'demo-burger', name: 'Demo Burger Hub' } })).json;
  const key = (await h.call('POST', '/v1/pos/pair', { body: { code: s.pairingCode, deviceName: 'Counter 1' } })).json.deviceKey as string;
  const m = menu();
  const put = await h.call('PUT', '/v1/pos/menu', { key, body: { ...m, serviceability: { ...m.serviceability, ...serviceability, hours: m.serviceability.hours } } });
  assert.equal(put.status, 200, JSON.stringify(put.json));
  assert.equal((await h.call('PUT', '/v1/pos/status', { key, body: { accepting: true } })).status, 200);
  return key;
}
const burger = [{ itemId: 'burger', qtyMilli: 1000 }];

test('hub: a store that delivers by map area quotes by the area, shows its areas, and refuses outside them', async () => {
  const h = await startHub();
  try {
    await store(h, { ...base, mode: 'areas', areas: [area()] });
    const page = (await h.call('GET', '/v1/stores/demo-burger')).json;
    assert.deepEqual([page.delivery.mode, page.delivery.areas[0].name, page.delivery.areas[0].points.length], ['areas', 'Kalyan Nagar', 4]);
    const q = (await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', location: NEAR, lines: burger } })).json;
    assert.deepEqual([q.deliveryFee, q.distanceKm, q.total], [3000, 1, 15900]);
    const far = (await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', location: FAR, lines: burger } })).json;
    assert.deepEqual([far.error.code, far.error.message], ['OUT_OF_AREA', 'Sorry, this address is outside the delivery area.']);
  } finally { await h.close(); cleanup(h.dir); }
});

test('hub: a store that delivers by PIN code needs the PIN code to quote, and an order is priced by its address PIN code', async () => {
  const h = await startHub();
  try {
    const key = await store(h, { ...base, mode: 'pincodes', pincodeAreas: [pins()] });
    const pos = posStream(h.base, key); // a store is open for orders only while its POS is connected
    await new Promise((r) => setTimeout(r, 100));
    const none = (await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', location: FAR, lines: burger } })).json;
    assert.equal(none.error.code, 'NO_PINCODE');
    const other = (await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', location: FAR, pincode: '110001', lines: burger } })).json;
    assert.deepEqual([other.error.code, other.error.message], ['OUT_OF_AREA', 'We do not deliver to this PIN code yet.']);
    const q = (await h.call('POST', '/v1/stores/demo-burger/quote', { body: { fulfilment: 'DELIVERY', location: FAR, pincode: '560043', lines: burger } })).json;
    assert.deepEqual([q.deliveryFee, q.total], [2500, 15400]);

    const mobile = '9876543210';
    const sent = (await h.call('POST', '/v1/otp/send', { body: { mobile } })).json;
    const { otpToken } = (await h.call('POST', '/v1/otp/verify', { body: { mobile, otp: sent.devCode } })).json;
    const order = (pincode: string) => h.call('POST', '/v1/stores/demo-burger/orders', { body: { fulfilment: 'DELIVERY', payment: 'COD', customer: { name: 'Asha', mobile }, otpToken, location: FAR,
      address: { line1: '12, 4th Cross', city: 'Bengaluru', pincode }, lines: burger, menuVersion: 1, expectedTotal: 15400 } });
    const refused = await order('110001');
    assert.equal(refused.json.error.code, 'OUT_OF_AREA');
    const placed = await order('560043');
    assert.equal(placed.status, 201, JSON.stringify(placed.json));
    assert.deepEqual([placed.json.order.deliveryFee, placed.json.order.total], [2500, 15400]);
    await pos.close();
  } finally { await h.close(); cleanup(h.dir); }
});
