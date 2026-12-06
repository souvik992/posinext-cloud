// Online order contract v1: the menu a POS publishes to the hub, and pricing an order from it.
// Pricing uses the POS's own tax calculation (src/core/tax.ts, pure) on the same lines the POS will bill (items merged the
// way the POS merges them, then the delivery and packaging fee lines), so the customer's total equals the POS bill.
import { computeInvoice } from '../../core/tax.ts';
import { mulDivRound } from '../../core/money.ts';
import type { TaxableLineInput } from '../../core/tax.ts';
import type { OrderLine, SalesChannel } from './types.ts';
import type { Fulfilment } from './order.ts';
import type { ServiceabilityConfig } from './serviceability.ts';

export interface MenuItem {
  id: string; categoryId: string | null; name: string; price: number; unit: string; isVeg: boolean | null;
  rateBp: number; cessBp: number; priceIncludesTax: boolean; modifierGroupIds: string[]; available: boolean;
  /** The item's photo: "<sha256 of the bytes>.<jpg|png|webp>"; the hub serves it at /v1/stores/<slug>/images/<image>. */
  image?: string | null;
  /** A short description for the online menu. */
  description?: string | null;
  /** The sales channels that list this item (menu sync per channel). Missing: every channel. */
  channels?: SalesChannel[];
  /** Menu on/off: channels where this item is sold out although `available` is true (the others still sell it). Missing: none. */
  soldOutOn?: SalesChannel[];
  /** A channel's own price for this item (paise) when the channel does not use the POS price. */
  prices?: Partial<Record<SalesChannel, number>>;
  /** Website and app: ways of ordering this item is not offered for there (pickup / delivery). Missing: both. */
  notFor?: Partial<Record<FulfilmentChannel, Fulfilment[]>>;
  /** Website and app: its own pickup / delivery price there (paise); a missing one uses the channel price. */
  fulfilmentPrices?: Partial<Record<FulfilmentChannel, Partial<Record<Fulfilment, number>>>>;
  /**
   * Menu timings: when the item sells (IST, like the opening hours). Each list is a set of windows (the item's own, its
   * category's …) and every list must allow it: breakfast 07:00–11:00 inside an all-day category. Missing: all day.
   */
  times?: MenuTimes[];
}

/** One time window: on these weekdays (0 = Sunday), from `from` until `to` ("HH:MM"); `to` before `from` runs past
 * midnight and belongs to the day it starts on. */
export interface MenuTimeWindow { days: number[]; from: string; to: string }
export type MenuTimes = MenuTimeWindow[];

const IST_MS = 330 * 60_000;
const minuteOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Are these timings well formed (as the POS sends them)? */
export function validTimes(t: unknown): t is MenuTimes[] {
  if (!Array.isArray(t) || t.length > 6) return false;
  return t.every((ws) => Array.isArray(ws) && ws.length >= 1 && ws.length <= 6 && ws.every((w) =>
    typeof w === 'object' && w !== null && Array.isArray(w.days) && w.days.length >= 1 && w.days.every((d: unknown) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)
    && typeof w.from === 'string' && typeof w.to === 'string' && HHMM.test(w.from) && HHMM.test(w.to) && w.from !== w.to));
}

/** Does the item sell at `at` (ms)? Every list of windows must allow it; no times: always. */
export function onTimeAt(i: Pick<MenuItem, 'times'>, at: number): boolean {
  if (!Array.isArray(i.times) || i.times.length === 0) return true;
  const d = new Date(at + IST_MS);
  const day = d.getUTCDay(), minute = d.getUTCHours() * 60 + d.getUTCMinutes(), yesterday = (day + 6) % 7;
  return i.times.every((ws) => ws.some((w) => {
    const from = minuteOf(w.from), to = minuteOf(w.to);
    if (from < to) return w.days.includes(day) && minute >= from && minute < to;
    return (w.days.includes(day) && minute >= from) || (w.days.includes(yesterday) && minute < to);
  }));
}

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function daysText(days: number[]): string {
  const d = [...new Set(days)].sort((a, b) => a - b);
  if (d.length === 7) return '';
  const run = d.length >= 3 && d.every((v, n) => n === 0 || v === d[n - 1]! + 1);
  return `${run ? `${DAY[d[0]!]}–${DAY[d[d.length - 1]!]}` : d.map((v) => DAY[v]).join(', ')} `;
}
/** When the item sells, for guests: "07:00–11:00", "Sat, Sun 08:00–12:00 · 18:00–23:00". Empty: all day. */
export function timesText(i: Pick<MenuItem, 'times'>): string {
  if (!Array.isArray(i.times)) return '';
  return i.times.map((ws) => ws.map((w) => `${daysText(w.days)}${w.from}–${w.to}`).join('; ')).join(' · ');
}

/** The channels whose guests choose pickup or delivery (the platforms always deliver). */
export type FulfilmentChannel = 'website' | 'app';
export const isFulfilmentChannel = (c: string): c is FulfilmentChannel => c === 'website' || c === 'app';

/** Is the item offered for this way of ordering on this channel? */
export const offeredFor = (i: Pick<MenuItem, 'notFor'>, channel: string, f: Fulfilment): boolean =>
  !isFulfilmentChannel(channel) || !(Array.isArray(i.notFor?.[channel]) && i.notFor![channel]!.includes(f));

/** The item's price for this way of ordering on this channel: its own price there, else the channel price. */
export function fulfilmentPriceOf(i: Pick<MenuItem, 'price' | 'prices' | 'fulfilmentPrices'>, channel: string, f: Fulfilment): number {
  const own = isFulfilmentChannel(channel) ? i.fulfilmentPrices?.[channel]?.[f] : undefined;
  if (Number.isSafeInteger(own) && own! >= 0) return own!;
  return i.prices?.[channel as SalesChannel] ?? i.price;
}

/** How a channel prices the menu: the POS price, or the POS price plus a percentage (to whole rupees) with per-item prices. */
export interface ChannelPricing { pricing: 'same' | 'custom'; markupBp: number; prices: Record<string, number> }

/** An item's price on a channel (paise). One rule for the POS (its bill) and the hub (the customer's total). */
export function channelPrice(itemId: string, posPrice: number, p: ChannelPricing): number {
  if (p.pricing !== 'custom') return posPrice;
  const own = p.prices[itemId];
  if (Number.isSafeInteger(own) && own! >= 0) return own!;
  if (!p.markupBp) return posPrice;
  const raised = mulDivRound(posPrice, 10000 + p.markupBp, 10000);
  return Math.max(0, raised + 50 - ((raised + 50) % 100)); // to the nearest rupee
}
/**
 * An option (add-on). `prices`: a channel's own price where it is not `price`; `offOn`: channels it is switched off on
 * (not offered there). Absent: the same on every channel.
 */
export interface MenuModifier { id: string; name: string; price: number; prices?: Partial<Record<SalesChannel, number>>; offOn?: SalesChannel[] }
export interface MenuModifierGroup { id: string; name: string; minSelect: number; maxSelect: number; modifiers: MenuModifier[] }

/**
 * The option groups as one channel sells them: options switched off there left out, each at its price there. A group
 * left with fewer options than it asks for asks for at most what is left; a group left with none is dropped.
 */
export function modifierGroupsFor(groups: readonly MenuModifierGroup[], channel: string): MenuModifierGroup[] {
  const out: MenuModifierGroup[] = [];
  for (const g of groups) {
    const modifiers = g.modifiers
      .filter((m) => !(Array.isArray(m.offOn) && m.offOn.includes(channel as SalesChannel)))
      .map(({ prices, offOn: _o, ...m }) => {
        const own = prices?.[channel as SalesChannel];
        return { ...m, price: Number.isSafeInteger(own) && own! >= 0 ? own! : m.price };
      });
    if (!modifiers.length) continue;
    out.push(modifiers.length === g.modifiers.length ? { ...g, modifiers } : { ...g, modifiers, minSelect: Math.min(g.minSelect, modifiers.length), maxSelect: Math.max(1, Math.min(g.maxSelect, modifiers.length)) });
  }
  return out;
}
export interface StoreOptions {
  acceptMode: 'manual' | 'auto'; acceptTimeoutMin: number;
  channels: { app: boolean; website: boolean; swiggy: boolean; zomato: boolean; ownly?: boolean };
  ownlyPrepMinutes?: number;
  fulfilment: { pickup: boolean; delivery: boolean }; payments: { online: boolean; cod: boolean };
}
/** Everything a POS publishes (PUT /v1/pos/menu). `version` increases with every change. */
export interface PublishedMenu {
  version: number;
  storeName: string;
  categories: Array<{ id: string; name: string; sort: number }>;
  items: MenuItem[];
  modifierGroups: MenuModifierGroup[];
  roundToRupee: boolean;
  /** GST on delivery and packaging charges (null: no fees can be charged). */
  feeTax: { rateBp: number; cessBp: number; priceIncludesTax: boolean } | null;
  options: StoreOptions;
  serviceability: ServiceabilityConfig;
}

export type Priced =
  | { ok: true; lines: OrderLine[]; itemsTotal: number; deliveryFee: number; packagingFee: number; total: number }
  | { ok: false; reason: 'ITEM_UNAVAILABLE' | 'OPTION_INVALID'; itemId: string; message: string };

/** Prices cart lines (and optional fees) from a published menu. Never trusts prices from the app. */
export function priceOrder(menu: Pick<PublishedMenu, 'items' | 'modifierGroups' | 'roundToRupee' | 'feeTax'>, cart: Array<{ itemId: string; qtyMilli: number; modifierIds?: string[]; note?: string | null }>, fees: { delivery: number; packaging: number } = { delivery: 0, packaging: 0 }): Priced {
  const items = new Map(menu.items.map((i) => [i.id, i]));
  const groups = new Map(menu.modifierGroups.map((g) => [g.id, g]));
  // merge identical lines exactly like the POS does (same item, same options, same note)
  const merged: Array<{ item: MenuItem; qtyMilli: number; mods: Array<{ id: string; name: string; price: number }>; note: string | null; key: string }> = [];
  for (const l of cart) {
    const item = items.get(l.itemId);
    if (!item || !item.available) return { ok: false, reason: 'ITEM_UNAVAILABLE', itemId: l.itemId, message: `${item?.name ?? 'An item'} is not available right now.` };
    const ids = [...new Set(l.modifierIds ?? [])];
    const mods: Array<{ id: string; name: string; price: number; groupId: string }> = [];
    for (const id of ids) {
      const g = item.modifierGroupIds.map((gid) => groups.get(gid)).find((x) => x?.modifiers.some((m) => m.id === id));
      const m = g?.modifiers.find((x) => x.id === id);
      if (!g || !m) return { ok: false, reason: 'OPTION_INVALID', itemId: item.id, message: `An option for ${item.name} is not available.` };
      mods.push({ ...m, groupId: g.id });
    }
    for (const gid of item.modifierGroupIds) {
      const g = groups.get(gid);
      if (!g) continue;
      const n = mods.filter((m) => m.groupId === gid).length;
      if (n < g.minSelect || n > g.maxSelect) return { ok: false, reason: 'OPTION_INVALID', itemId: item.id, message: `Choose ${g.minSelect === g.maxSelect ? g.minSelect : `${g.minSelect} to ${g.maxSelect}`} option(s) for ${g.name} (${item.name}).` };
    }
    mods.sort((a, b) => (a.id < b.id ? -1 : 1));
    const note = l.note?.trim() ? l.note.trim().slice(0, 120) : null;
    const key = `${item.id}|${mods.map((m) => m.id).join(',')}|${note ?? ''}`;
    const same = merged.find((x) => x.key === key);
    if (same) same.qtyMilli += l.qtyMilli;
    else merged.push({ item, qtyMilli: l.qtyMilli, mods: mods.map(({ id, name, price }) => ({ id, name, price })), note, key });
  }
  const tax = menu.feeTax;
  if ((fees.delivery > 0 || fees.packaging > 0) && !tax) return { ok: false, reason: 'ITEM_UNAVAILABLE', itemId: 'fees', message: 'Delivery is not set up for this store yet.' };
  const inputs: TaxableLineInput[] = merged.map((m, i) => ({ id: String(i), qtyMilli: m.qtyMilli, unitPrice: m.item.price + m.mods.reduce((s, x) => s + x.price, 0), rateBp: m.item.rateBp, cessBp: m.item.cessBp, priceIncludesTax: m.item.priceIncludesTax }));
  const itemCalc = computeInvoice(inputs, { intraState: true, roundToRupee: false });
  const feeInputs: TaxableLineInput[] = [];
  if (fees.delivery > 0) feeInputs.push({ id: 'delivery', qtyMilli: 1000, unitPrice: fees.delivery, rateBp: tax!.rateBp, cessBp: tax!.cessBp, priceIncludesTax: tax!.priceIncludesTax });
  if (fees.packaging > 0) feeInputs.push({ id: 'packaging', qtyMilli: 1000, unitPrice: fees.packaging, rateBp: tax!.rateBp, cessBp: tax!.cessBp, priceIncludesTax: tax!.priceIncludesTax });
  const all = computeInvoice([...inputs, ...feeInputs], { intraState: true, roundToRupee: menu.roundToRupee });
  const feeLine = (id: string) => all.lines.find((l) => l.id === id)?.lineTotal ?? 0;
  return {
    ok: true,
    lines: merged.map((m, i) => ({ itemId: m.item.id, name: m.item.name, qtyMilli: m.qtyMilli, unitPrice: inputs[i]!.unitPrice, modifiers: m.mods, note: m.note, lineTotal: all.lines[i]!.lineTotal })),
    itemsTotal: itemCalc.lines.reduce((s, l) => s + l.lineTotal, 0),
    deliveryFee: feeLine('delivery'), packagingFee: feeLine('packaging'),
    total: all.grandTotal,
  };
}
