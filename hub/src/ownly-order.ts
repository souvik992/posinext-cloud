import { priceOrder, type PublishedMenu } from '../../contract/src/menu.ts';
import type { ExternalOrder, Order } from '../../contract/src/types.ts';
import { HubError } from './hub.ts';

export type JsonObject = Record<string, unknown>;
export const object = (v: unknown): JsonObject => v && typeof v === 'object' && !Array.isArray(v) ? v as JsonObject : {};
const array = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
export const string = (v: unknown, limit = 200): string => typeof v === 'string' ? v.trim().slice(0, limit) : '';
export const identifier = (v: unknown): string => typeof v === 'string' && v.length <= 160 ? v.trim() : '';
const paise = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000_000 ? Math.round(v * 100) : 0;

export function ownlyOrder(body: JsonObject, menu: PublishedMenu, id: string) {
  const info = object(body.orderInfo), payment = object(body.payment), customer = object(body.customer);
  const selfDelivery = info.deliveryMode === 'self_delivery';
  const paid = string(payment.status).toLowerCase() === 'paid';
  const cod = /^(cash|cod|cash_on_delivery)$/i.test(string(payment.mode));
  if (!paid && !cod) throw new HubError('OWNLY_PAYMENT', 'Ownly must confirm payment before sending this order.', 400);
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 500 || typeof info.total !== 'number' || !Number.isFinite(info.total) || info.total < 0 || info.total > 10_000_000) {
    throw new HubError('VALIDATION', 'The Ownly order needs items and a valid total.', 400);
  }
  const discounts: ExternalOrder['discounts'] = [];
  const charges: ExternalOrder['charges'] = [];
  let deliveryFee = 0;
  const addCharge = (v: unknown) => {
    const charge = object(v);
    const title = string(charge.title);
    const amount = paise(charge.value);
    if (title && amount) charges.push({ title, amount });
    if (selfDelivery && /delivery/i.test(title) && charge.liability_on === 'restaurant') deliveryFee += amount;
  };
  array(info.charges).forEach(addCharge);
  const cart = body.items.map((v) => {
    const item = object(v);
    let itemId = identifier(item.itemId);
    const variants = array(item.variants);
    const modifierIds = array(item.addOns).map((a) => identifier(object(a).id));
    // DinePOS publishes each size as its own item. It has no nested variant groups on Ownly.
    if (variants.length === 1) {
      const variant = object(variants[0]);
      const variantId = identifier(variant.id);
      const sized = menu.items.find((m) => m.id === variantId || m.id === `${itemId}:${variantId}`);
      if (!sized || array(variant.variants).length) throw new HubError('OWNLY_MENU', 'An Ownly variant no longer matches the POS menu.', 400);
      itemId = sized.id;
      modifierIds.push(...array(variant.addOns).map((a) => identifier(object(a).id)));
    } else if (variants.length > 1) throw new HubError('OWNLY_MENU', 'An Ownly item has more than one variant.', 400);
    if (!itemId || typeof item.quantity !== 'number' || !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 999) {
      throw new HubError('VALIDATION', 'An Ownly item needs an id and a whole quantity.', 400);
    }
    for (const value of array(item.itemDiscounts)) {
      const discount = object(value);
      if (paise(discount.amount)) discounts.push({ title: string(discount.title) || 'Item discount', amount: paise(discount.amount), byStore: false });
    }
    array(item.charges).forEach(addCharge);
    return { itemId, qtyMilli: item.quantity * 1000, modifierIds, note: string(item.instruction) || null };
  });
  const subtotal = paise(info.subTotal);
  const discountedSubtotal = Math.max(0, subtotal - discounts.reduce((sum, d) => sum + d.amount, 0));
  for (const value of array(info.discounts)) {
    const d = object(value);
    if (d.scope !== 'CART') continue;
    const amount = d.type === 'PERCENTAGE' && typeof d.value === 'number' && d.value > 0 && d.value <= 100
      ? Math.round(discountedSubtotal * d.value / 100) : d.type === 'FIXED' ? paise(d.value) : 0;
    if (amount) discounts.push({ title: string(d.title) || 'Cart discount', amount, byStore: false });
  }
  const packagingFee = paise(info.totalPackingCharge);
  if (packagingFee && !charges.some((c) => /pack/i.test(c.title))) charges.push({ title: 'Packing Charge', amount: packagingFee });
  const priced = priceOrder({ ...menu, items: menu.items.map((i) => ({ ...i, available: true })) }, cart, { delivery: deliveryFee, packaging: packagingFee });
  if (!priced.ok) throw new HubError('OWNLY_MENU', priced.message, 400);
  const platformTotal = paise(info.total);
  const notes = [];
  if (platformTotal !== priced.total) notes.push('The Ownly customer total differs from the POS bill. Check platform charges and discounts.');
  const address = object(body.address);
  const line1 = string(address.line1);
  if (selfDelivery && !line1) notes.push('Ownly did not send a delivery address. Confirm the address before dispatch.');
  const otp = object(body.otp).pickup;
  const prep = object(body.prepTimeDetails);
  const predicted = prep.predictedPrepTime;
  const lower = prep.maxDecreaseThreshold, upper = prep.maxIncreaseThreshold;
  const prepTime = typeof predicted === 'number' && Number.isInteger(predicted) && predicted >= 1 && predicted <= 180
    ? { suggested: predicted, min: Math.max(1, predicted - (typeof lower === 'number' && Number.isSafeInteger(lower) && lower >= 0 ? lower : 0)),
        max: Math.min(180, predicted + (typeof upper === 'number' && Number.isSafeInteger(upper) && upper >= 0 ? upper : 0)) } : undefined;
  return {
    fulfilment: 'DELIVERY', payment: cod && !paid ? 'COD' : 'ONLINE', paid,
    customer: { name: [string(customer.firstName, 60), string(customer.lastName, 60)].filter(Boolean).join(' ').slice(0, 60) || null,
      mobile: string(customer.phoneNumber, 30), verified: false },
    address: line1 ? { line1, line2: string(address.line2) || null, landmark: string(address.landmark) || null,
      city: string(address.city, 80), pincode: string(address.pincode, 10) } : null,
    location: null, note: string(info.instruction) || null, lines: priced.lines, itemsTotal: priced.itemsTotal,
    deliveryFee, packagingFee, total: priced.total,
    external: { platform: 'ownly', orderId: id, deliveredBy: selfDelivery ? 'store' : 'platform',
      otp: typeof otp === 'number' && Number.isSafeInteger(otp) && otp >= 0 ? String(otp) : string(otp, 12) || null,
      platformTotal, charges, discounts, notes, ...(prepTime ? { prepTime } : {}) },
  } satisfies Pick<Order, 'fulfilment' | 'payment' | 'paid' | 'customer' | 'address' | 'lines' | 'note' | 'itemsTotal' | 'deliveryFee' | 'packagingFee' | 'total' | 'location'> & { external: ExternalOrder };
}
