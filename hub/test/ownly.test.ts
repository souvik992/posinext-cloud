import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHubServer } from '../src/http.ts';
import { Hub } from '../src/hub.ts';
import { Ownly } from '../src/ownly.ts';
import { menu } from './helpers.ts';

test('Ownly store, catalogue, inventory and orders use authenticated hub routes', async (t) => {
  const clock = { now: Date.parse('2026-12-02T13:00:00+05:30') };
  const hub = new Hub({ dbPath: ':memory:', now: () => clock.now });
  const requests: Array<{ path: string; headers: Headers; body: any }> = [];
  let failStatusOnce = false;
  const ownly = new Ownly(hub, {
    publicBase: 'https://hub.example', apiBase: 'https://ownly.example', defaultImage: 'https://hub.example/dish.png',
    fetch: async (url, req) => {
      const endpoint = new URL(String(url));
      const path = endpoint.pathname;
      if (path.endsWith('/contact')) {
        assert.deepEqual(Object.fromEntries(endpoint.searchParams), { orderId: 'external-1', from: 'restaurant', to: 'customer' });
        return Response.json({ number: '08012345678', otp: '123456' });
      }
      requests.push({ path, headers: new Headers(req?.headers), body: JSON.parse(String(req?.body)) });
      if (path.endsWith('/order-status') && failStatusOnce) {
        failStatusOnce = false;
        return new Response(null, { status: 503 });
      }
      return Response.json({ message: 'Received' });
    },
  });
  const server = createHubServer(hub, { ownly, adminKey: 'ownly-test-admin' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); hub.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const store = hub.createStore('ownly-test', 'Ownly test outlet');
  const device = hub.pair(store.pairingCode, 'Test POS');
  const pos = { authorization: `Bearer ${device.deviceKey}` };
  const admin = { 'x-admin-key': 'ownly-test-admin' };
  const hook = { key: 'incoming-secret' };
  const adminPath = '/v1/admin/stores/ownly-test/ownly';
  const path = '/v1/ownly/ownly-test/api/v1';
  assert.equal((await req('GET', adminPath)).status, 403);
  const saved = await req('PUT', adminPath, { restaurantId: 'ownly-restaurant', apiKey: 'outgoing-secret', inventoryAuth: 'Basic dGVzdDpwdw==', webhookKey: hook.key, enabled: true }, admin);
  assert.equal(saved.status, 200);
  assert.equal(saved.json.webhooks.order, 'https://hub.example/v1/ownly/ownly-test/api/v1/order/');
  assert.doesNotMatch(JSON.stringify(saved.json), /secret|dGVzdDpwdw/);

  const m = menu();
  m.options.channels.ownly = true;
  m.options.ownlyPrepMinutes = 20;
  m.items[0] = { ...m.items[0]!, priceIncludesTax: false, prices: { ownly: 14000 }, channels: ['website', 'ownly'] };
  m.items[1] = { ...m.items[1]!, channels: ['website', 'ownly'] };
  const dev = hub.device(device.deviceKey);
  hub.streamOpened(dev.storeId);
  assert.equal((await req('PUT', '/v1/pos/menu', m, pos)).status, 200);
  assert.equal((await req('PUT', '/v1/pos/status', { accepting: true }, pos)).json.ownly.menuPublished, false);
  await ownly.pump();
  assert.equal(requests[0]!.body.orderingEnabled, false);
  const submission = requests.find((q) => q.path.endsWith('/menu'))!;
  assert.equal(submission.headers.get('key'), 'outgoing-secret');
  assert.equal(submission.body.categories[0].items[0].price, 140);
  assert.equal(submission.body.restaurant.minPrepTime, 20);
  assert.equal(submission.body.timings[0].days.length, 7);
  const callback = new URL(submission.body.callbackUrl).pathname;
  assert.equal((await req('POST', callback, { requestId: 'publish-1', success: true })).status, 200);
  await ownly.pump();
  assert.equal(requests.at(-1)!.body.orderingEnabled, true);

  m.version++;
  m.items[0]!.soldOutOn = ['ownly'];
  await req('PUT', '/v1/pos/menu', m, pos);
  await ownly.pump();
  const stock = requests.at(-1)!;
  assert.equal(stock.path, '/api/v1/item-status');
  assert.equal(stock.headers.get('authorization'), 'Basic dGVzdDpwdw==');
  assert.deepEqual(stock.body, { restId: 'ownly-restaurant', items: ['burger'], variants: [], addOns: [], inStock: false });
  assert.equal(hub.forChannel(m, 'website').items[0]!.available, true);

  const body = {
    orderInfo: { orderId: 'external-1', restId: 'ownly-restaurant', status: 'placed', total: 147 },
    payment: { status: 'paid', mode: 'online' }, customer: { firstName: 'Asha', phoneNumber: '98******10' },
    items: [{ itemId: 'burger', quantity: 1 }], otp: { pickup: 4321 },
    prepTimeDetails: { predictedPrepTime: 15, maxIncreaseThreshold: 3, maxDecreaseThreshold: 2 },
  };
  assert.equal((await req('POST', `${path}/order/`, body)).status, 401);
  assert.equal((await req('POST', `${path}/order/`, body, hook)).status, 200);
  assert.equal((await req('POST', `${path}/order/`, body, hook)).status, 200);
  const orders = (await req('GET', '/v1/pos/orders', undefined, pos)).json;
  assert.equal(orders.length, 1);
  const [order] = orders;
  assert.match(order.number, /^O-/);
  assert.equal(order.channel, 'ownly');
  assert.equal(order.total, 14700);
  assert.equal(order.external.otp, '4321');
  const contact = `/v1/pos/orders/${order.id}/ownly-contact?to=customer`;
  assert.equal((await req('GET', contact)).status, 401);
  assert.deepEqual((await req('GET', contact, undefined, pos)).json, { number: '08012345678', otp: '123456' });
  const action = (step: string, data: unknown) => req('POST', `/v1/pos/orders/${order.id}/${step}`, data, { ...pos, 'idempotency-key': step });
  assert.equal((await action('received', {})).status, 200);
  assert.equal((await action('accept', { posBillNo: 'POS-1', prepMinutes: 15 })).status, 200);
  assert.equal((await action('state', { to: 'READY' })).status, 200);
  failStatusOnce = true;
  await ownly.pump();
  const orderUpdates = () => requests.filter((q) => q.path.endsWith('/order-status')).map((q) => q.body.status);
  assert.deepEqual(orderUpdates(), ['RESTAURANT_ACCEPTED']);
  clock.now += 31_000;
  await ownly.pump();
  await ownly.pump();
  assert.deepEqual(orderUpdates(), ['RESTAURANT_ACCEPTED', 'RESTAURANT_ACCEPTED', 'FOOD_READY']);
  assert.equal(requests.find((q) => q.body.status === 'RESTAURANT_ACCEPTED')!.body.finalPrepTime, 15);

  assert.equal((await req('POST', `${path}/rider-status`, { orderId: 'external-1', status: 'OUT-FOR-DELIVERY', riderDetails: { name: 'Rider', phone: '98******12' } }, hook)).status, 200);
  assert.equal(hub.order(order.id)?.state, 'OUT_FOR_DELIVERY');
  await req('POST', `${path}/rider-status`, { orderId: 'external-1', status: 'DELIVERED', riderDetails: { name: 'Rider' } }, hook);
  assert.equal(hub.order(order.id)?.state, 'DELIVERED');

  await req('POST', `${path}/order/`, { ...body, orderInfo: { ...body.orderInfo, orderId: 'external-2' } }, hook);
  await req('POST', `${path}/order-status`, { orderId: 'external-2', status: 'CUSTOMER_CANCELLED' }, hook);
  assert.equal(hub.openOrders(dev).length, 0);
  assert.deepEqual(orderUpdates(), ['RESTAURANT_ACCEPTED', 'RESTAURANT_ACCEPTED', 'FOOD_READY']);
  m.version++;
  delete m.options.channels.ownly;
  await req('PUT', '/v1/pos/menu', m, pos);
  await ownly.pump();
  assert.equal(requests.at(-1)!.body.orderingEnabled, false);
  assert.equal((await req('POST', `${path}/order/`, { ...body, orderInfo: { ...body.orderInfo, orderId: 'external-3' } }, hook)).status, 400);
});

test('Ownly: the shop links its own Ownly restaurant from its POS (keys never shown back; its own store only)', async (t) => {
  const hub = new Hub({ dbPath: ':memory:', now: () => Date.parse('2026-12-05T13:00:00+05:30') });
  const off = new Ownly(hub, {}); // a hub without Ownly
  const ownly = new Ownly(hub, { publicBase: 'https://hub.example', apiBase: 'https://ownly.example', fetch: async () => Response.json({ message: 'Received' }) });
  const server = createHubServer(hub, { ownly, adminKey: 'ownly-test-admin' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); hub.close(); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const req = async (method: string, path: string, key?: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const mine = hub.pair(hub.createStore('spice', 'Spice').pairingCode, 'POS').deviceKey;
  const theirs = hub.pair(hub.createStore('other', 'Other').pairingCode, 'POS').deviceKey;
  const details = { restaurantId: 'ownly-spice', apiKey: 'outgoing-secret', inventoryAuth: 'Basic dGVzdDpwdw==', webhookKey: 'incoming-secret', enabled: true };

  assert.throws(() => off.posSave(hub.device(mine), details), /not available on this hub/);
  assert.equal((await req('GET', '/v1/pos/ownly')).status, 401);
  assert.equal((await req('GET', '/v1/pos/ownly', mine)).json.linked, false);
  assert.equal((await req('PUT', '/v1/pos/ownly', mine, { ...details, apiKey: '' })).status, 400, 'all keys are needed the first time');

  const saved = await req('PUT', '/v1/pos/ownly', mine, details);
  assert.equal(saved.status, 200);
  assert.equal(saved.json.linked, true);
  assert.equal(saved.json.webhooks.order, 'https://hub.example/v1/ownly/spice/api/v1/order/');
  assert.doesNotMatch(JSON.stringify(saved.json), /secret|dGVzdDpwdw/);
  // keys left empty keep the saved ones; the restaurant cannot move to another store
  assert.equal((await req('PUT', '/v1/pos/ownly', mine, { restaurantId: 'ownly-spice', enabled: false })).json.enabled, false);
  assert.equal((await req('PUT', '/v1/pos/ownly', theirs, details)).status, 409);
  assert.equal((await req('GET', '/v1/pos/ownly', theirs)).json.linked, false);
  // republish needs Ownly on in the POS and here
  assert.equal((await req('POST', '/v1/pos/ownly/menu', mine)).status, 409);
});
