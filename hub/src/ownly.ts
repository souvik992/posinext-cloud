import { runOperation } from './request-context.ts';
import { outbox as outboxMetrics } from './metrics.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { TERMINAL } from '../../contract/src/order.ts';
import type { Order, RejectReason } from '../../contract/src/types.ts';
import { exec, many, one } from './db.ts';
import { HubError, type Hub, type StoreRow } from './hub.ts';
import { ownlyMenu } from './ownly-menu.ts';
import { identifier, object, ownlyOrder, string } from './ownly-order.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const REASONS: Record<RejectReason, string> = {
  ITEM_UNAVAILABLE: 'item_out_of_stock', TOO_BUSY: 'store_busy', CLOSING: 'store_closed',
  OUT_OF_DELIVERY_AREA: 'other', OTHER: 'other',
};
const RIDER_STATUS: Record<string, string> = {
  RIDER_ASSIGNED: 'Assigned', RIDER_AT_STORE: 'At store', OUT_FOR_DELIVERY: 'Out for delivery',
  REACHED_DROP_LOCATION: 'At delivery address', DELIVERED: 'Delivered',
};
const RETRY_MS = 30_000;
const CALLBACK_MS = 15 * 60_000;
type Link = {
  store_id: string; restaurant_id: string; api_key: string; inventory_auth: string; webhook_key_hash: string;
  enabled: number; menu_hash: string | null; stock_json: string | null; ordering: number | null;
  pending_token: string | null; pending_hash: string | null; pending_stock: string | null; pending_at: number | null;
  retry_at: number; last_error: string | null;
};
type Outbox = { id: number; store_id: string; body_json: string; attempts: number };

function httpsUrl(value?: string): string | undefined {
  if (!value) return;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return;
  return url.href.replace(/\/+$/, '');
}

class OwnlyRequestError extends Error {
  readonly status: number;
  constructor(status: number, path: string) {
    super(`Ownly ${path} returned HTTP ${status}.`);
    this.status = status;
  }
}

interface OwnlyOptions { apiBase?: string; publicBase?: string; defaultImage?: string; fetch?: typeof fetch }

export class Ownly {
  private readonly hub: Hub;
  private readonly request: typeof fetch;
  private readonly apiBase?: string;
  private readonly publicBase?: string;
  private readonly defaultImage?: string;
  private running: Promise<void> | null = null;

  constructor(hub: Hub, options: OwnlyOptions = {}) {
    this.hub = hub;
    this.request = options.fetch ?? fetch;
    this.apiBase = httpsUrl(options.apiBase);
    this.publicBase = httpsUrl(options.publicBase);
    this.defaultImage = httpsUrl(options.defaultImage);
    hub.bus.on('moving', (order: Order, by: string) => this.queueStatus(order, by));
    // metrics (src/metrics.ts), read when /metrics is asked for: pending rows only, through ownly_outbox_due (a covering
    // index). The outbox keeps no creation time, so its age is how long the most overdue item has been due.
    const depth = () => one<{ n: number; due: number | null }>(this.hub.db, 'SELECT COUNT(*) AS n, MIN(next_at) AS due FROM ownly_outbox WHERE done_at IS NULL');
    outboxMetrics.pending.collectWith(() => [[{ outbox: 'ownly' }, depth()?.n ?? 0]], 'ownly');
    outboxMetrics.overdue.collectWith(() => { const d = depth(); return [[{ outbox: 'ownly' }, d?.due == null ? 0 : Math.max(0, (this.hub.now() - d.due) / 1000)]]; }, 'ownly');
  }

  private link(id: string) { return one<Link>(this.hub.db, 'SELECT * FROM ownly_link WHERE store_id = ?', id); }

  posStatus(storeId: string) {
    const link = this.link(storeId);
    if (!link) return null;
    return { enabled: link.enabled === 1, menuPublished: Boolean(link.menu_hash), menuPending: Boolean(link.pending_token),
      ordering: link.ordering === null ? null : link.ordering === 1 };
  }

  view(slug: string) {
    const { id } = this.hub.store({ slug });
    const link = this.link(id);
    const prefix = this.publicBase ? `${this.publicBase}/v1/ownly/${encodeURIComponent(slug)}/api/v1` : null;
    const counts = one<{ pending: number; failed: number }>(this.hub.db,
      'SELECT COUNT(*) FILTER (WHERE done_at IS NULL) AS pending, COUNT(*) FILTER (WHERE done_at IS NOT NULL AND last_error IS NOT NULL) AS failed FROM ownly_outbox WHERE store_id = ?', id);
    return {
      ready: Boolean(this.apiBase && this.publicBase), restaurantId: link?.restaurant_id ?? '', linked: Boolean(link),
      enabled: link?.enabled === 1, menuPublished: Boolean(link?.menu_hash), menuPending: Boolean(link?.pending_token),
      ordering: link?.ordering === null || link?.ordering === undefined ? null : link.ordering === 1,
      lastError: link?.last_error ?? null, pendingUpdates: counts?.pending ?? 0, failedUpdates: counts?.failed ?? 0,
      webhooks: prefix ? { order: `${prefix}/order/`, status: `${prefix}/order-status`, rider: `${prefix}/rider-status` } : null,
    };
  }

  save(slug: string, input: unknown) {
    const { id } = this.hub.store({ slug });
    const old = this.link(id), data = object(input);
    const restaurantId = identifier(data.restaurantId);
    const key = string(data.apiKey, 512) || old?.api_key;
    const inventory = string(data.inventoryAuth, 1024) || old?.inventory_auth;
    const hook = string(data.webhookKey, 512);
    const hookHash = hook ? sha(hook) : old?.webhook_key_hash;
    if (!this.apiBase || !this.publicBase) throw new HubError('OWNLY_NOT_CONFIGURED', 'Set OWNLY_API_BASE_URL and HUB_PUBLIC_URL on the hub first.', 409);
    if (!restaurantId || !key || !inventory || !hookHash || !/^Basic [A-Za-z0-9+/]+=*$/i.test(inventory) || /[\x00-\x1f\x7f]/.test(key)) {
      throw new HubError('VALIDATION', 'Enter the restaurant ID, API key, Basic inventory authorization and inbound webhook key.');
    }
    if (old && old.restaurant_id !== restaurantId) throw new HubError('VALIDATION', 'The linked Ownly restaurant ID cannot be changed while this link exists.');
    const existing = one(this.hub.db, 'SELECT store_id FROM ownly_link WHERE restaurant_id = ? AND store_id <> ?', restaurantId, id);
    if (existing) throw new HubError('CONFLICT', 'That Ownly restaurant already belongs to another store.', 409);
    exec(this.hub.db, `INSERT INTO ownly_link (store_id, restaurant_id, api_key, inventory_auth, webhook_key_hash, enabled)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(store_id) DO UPDATE SET api_key = excluded.api_key,
      inventory_auth = excluded.inventory_auth, webhook_key_hash = excluded.webhook_key_hash, enabled = excluded.enabled, retry_at = 0`,
    id, restaurantId, key, inventory, hookHash, data.enabled === true ? 1 : 0);
    return this.view(slug);
  }

  republish(slug: string) {
    const store = this.hub.store({ slug });
    const link = this.link(store.id);
    if (!link?.enabled || !this.hub.menu(store)?.options.channels.ownly) throw new HubError('OWNLY_OFF', 'Enable Ownly in the hub and POS first.', 409);
    if (link.pending_token) throw new HubError('OWNLY_PENDING', 'Ownly is processing the previous menu.', 409);
    exec(this.hub.db, 'UPDATE ownly_link SET menu_hash = NULL, retry_at = 0 WHERE store_id = ?', store.id);
    return this.view(slug);
  }

  private canTake(store: StoreRow, link: Link) {
    const menu = this.hub.menu(store);
    return Boolean(link.enabled && menu?.options.channels.ownly && this.hub.availability(store, menu).open
      && menu.items.some((item) => item.available && item.channels?.includes('ownly') && !item.soldOutOn?.includes('ownly')));
  }

  webhook(slug: string, kind: 'order' | 'order-status' | 'rider-status', key: unknown, input: unknown) {
    const store = this.hub.store({ slug });
    const link = this.link(store.id);
    if (!link || typeof key !== 'string' || !timingSafeEqual(Buffer.from(sha(key), 'hex'), Buffer.from(link.webhook_key_hash, 'hex'))) {
      throw new HubError('UNAUTHORIZED', 'Invalid Ownly webhook key.', 401);
    }
    const body = object(input), data = kind === 'order' ? object(body.orderInfo) : body;
    const id = identifier(data.orderId), restaurant = identifier(data.restId);
    if (!id || (kind === 'order' && restaurant !== link.restaurant_id) || (data.restId !== undefined && restaurant !== link.restaurant_id)) {
      throw new HubError('VALIDATION', 'The Ownly restaurant or order ID is invalid.');
    }
    const saved = one<{ order_id: string }>(this.hub.db, 'SELECT order_id FROM ownly_order WHERE store_id = ? AND external_id = ?', store.id, id);
    const order = saved && this.hub.order(saved.order_id);
    if (kind === 'order') {
      if (order) return { message: 'Order already received.' };
      const menu = this.hub.menu(store);
      if (!menu || !link.menu_hash || link.ordering !== 1 || !this.canTake(store, link)) throw new HubError('STORE_OFF', 'This restaurant is closed on Ownly.', 400);
      if (data.status !== 'placed') throw new HubError('VALIDATION', 'Ownly must send a placed order.');
      const incoming = ownlyOrder(body, this.hub.forChannel(menu, 'ownly'), id);
      this.hub.createExternalOrder(store.id, incoming, (orderId) => {
        exec(this.hub.db, 'INSERT INTO ownly_order (store_id, external_id, order_id) VALUES (?, ?, ?)', store.id, id, orderId);
      });
      return { message: 'Order received.' };
    }
    if (!order) throw new HubError('NOT_FOUND', 'The Ownly order was not found.', 404);
    if (kind === 'order-status') {
      if (data.status !== 'CUSTOMER_CANCELLED') throw new HubError('VALIDATION', 'Unknown Ownly order status.');
      this.hub.aggregatorMove(store.id, order.id, 'CANCELLED', { reasonText: string(data.reasonDetails) || 'The customer cancelled on Ownly.' });
      return { message: 'Order status received.' };
    }
    const status = string(data.status).replace(/-/g, '_');
    if (!Object.hasOwn(RIDER_STATUS, status)) throw new HubError('VALIDATION', 'Unknown Ownly rider status.');
    if (!TERMINAL.includes(order.state) && order.external?.deliveredBy === 'platform') {
      const details = object(data.riderDetails), name = string(details.name, 60);
      if (order.state !== 'OUT_FOR_DELIVERY' || !['RIDER_ASSIGNED', 'RIDER_AT_STORE'].includes(status)) {
        this.hub.setRider(store.id, order.id, name ? { name, phone: string(details.phone, 20) || null } : order.rider, RIDER_STATUS[status]!);
      }
      if (status === 'DELIVERED') this.hub.aggregatorMove(store.id, order.id, 'DELIVERED');
      else if (status === 'OUT_FOR_DELIVERY' || status === 'REACHED_DROP_LOCATION') this.hub.aggregatorMove(store.id, order.id, 'OUT_FOR_DELIVERY');
    }
    return { message: 'Rider status received.' };
  }

  callback(token: string, input: unknown) {
    const link = one<Link>(this.hub.db, 'SELECT * FROM ownly_link WHERE pending_token = ?', token);
    if (!link) return { message: 'Menu callback already handled.' };
    const data = object(input);
    if (!identifier(data.requestId) || typeof data.success !== 'boolean') throw new HubError('VALIDATION', 'The Ownly callback needs a request ID and result.');
    const errors = Array.isArray(data.data) ? data.data.map((err) => string(object(err).reason, 150)).filter(Boolean) : [];
    const error = data.success ? null : (`Ownly could not publish the menu. ${errors.slice(0, 3).join(' ')}`).trim();
    exec(this.hub.db, `UPDATE ownly_link SET menu_hash = COALESCE(?, menu_hash), stock_json = COALESCE(?, stock_json),
      pending_token = NULL, pending_hash = NULL, pending_stock = NULL, pending_at = NULL, last_error = ?, retry_at = ? WHERE store_id = ?`,
    data.success ? link.pending_hash : null, data.success ? link.pending_stock : null, error, error ? this.hub.now() + RETRY_MS : 0, link.store_id);
    return { message: 'Menu result received.' };
  }

  async contact(storeId: string, orderId: string, target: string | null) {
    const order = this.hub.order(orderId);
    if (!order || order.storeId !== storeId || order.external?.platform !== 'ownly') throw new HubError('NOT_FOUND', 'Ownly order not found.', 404);
    if (TERMINAL.includes(order.state)) throw new HubError('ORDER_CLOSED', 'This Ownly order has finished.', 409);
    if (target !== 'customer' && target !== 'rider') throw new HubError('VALIDATION', 'Choose the customer or rider.');
    const link = this.link(storeId);
    if (!link || !this.apiBase) throw new HubError('OWNLY_NOT_CONFIGURED', 'Ownly is not connected for this store.', 409);
    const query = new URLSearchParams({ orderId: order.external.orderId, from: 'restaurant', to: target });
    try {
      const result = await this.request(`${this.apiBase}/api/v1/contact?${query}`, {
        headers: { key: link.api_key, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!result.ok) {
        await result.body?.cancel();
        throw new Error();
      }
      const data = object(await result.json());
      const number = string(data.number, 20), otp = string(data.otp, 12);
      if (!number || !otp) throw new Error();
      return { number, otp };
    } catch {
      throw new HubError('OWNLY_CONTACT', 'Ownly could not provide a contact number right now.', 502);
    }
  }

  private queueStatus(order: Order, by: string) {
    if (order.external?.platform !== 'ownly') return;
    if (by === 'aggregator') {
      if (order.state === 'CANCELLED') exec(this.hub.db, 'UPDATE ownly_outbox SET done_at = ? WHERE order_id = ? AND done_at IS NULL', this.hub.now(), order.id);
      return;
    }
    const link = this.link(order.storeId);
    if (!link) return;
    let update: Record<string, unknown>;
    if (order.state === 'ACCEPTED') {
      const range = order.external.prepTime;
      const prep = order.prepMinutes;
      update = { status: 'RESTAURANT_ACCEPTED', ...(prep ? { finalPrepTime: range ? Math.max(range.min, Math.min(range.max, prep)) : prep } : {}) };
    } else if (order.state === 'READY') update = { status: 'FOOD_READY' };
    else if (order.state === 'REJECTED' || order.state === 'AUTO_REJECTED' || order.state === 'CANCELLED') {
      const reason = order.state === 'AUTO_REJECTED' ? 'store_busy' : REASONS[order.rejectReason ?? 'OTHER'];
      update = { status: 'RESTAURANT_CANCELLED', reason, ...(reason === 'other' ? { reasonDetails: order.reasonText || 'The restaurant cannot fulfil this order.' } : {}) };
    } else return;
    exec(this.hub.db, 'INSERT INTO ownly_outbox (store_id, order_id, body_json, next_at) VALUES (?, ?, ?, ?)',
      order.storeId, order.id, JSON.stringify({ orderId: order.external.orderId, restId: link.restaurant_id, ...update }), this.hub.now());
  }

  private async post(link: Link, path: string, body: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (path === 'item-status') headers.Authorization = link.inventory_auth;
    else headers.key = link.api_key;
    let response: Response;
    try {
      response = await this.request(`${this.apiBase}/api/v1/${path}`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000), redirect: 'error',
      });
    } catch { throw new Error(`Ownly ${path} could not be reached.`); }
    await response.body?.cancel();
    if (!response.ok) throw new OwnlyRequestError(response.status, path);
  }

  pump(): Promise<void> {
    if (!this.apiBase || !this.publicBase || this.stopped) return Promise.resolve();
    // a round is its own operation: it sends whatever is due, not only what the request that kicked it queued
    this.running ??= runOperation('ownly-outbox', () => this.pumpOnce()).finally(() => { this.running = null; });
    return this.running;
  }
  private stopped = false;
  /** Shutdown: no new rounds start (the outbox keeps what is due for the next start); resolves when the round already running has finished. Never rejects. */
  stop(): Promise<void> {
    this.stopped = true;
    return (this.running ?? Promise.resolve()).catch(() => undefined);
  }

  private async pumpOnce() {
    const now = this.hub.now();
    const orders = many<Outbox>(this.hub.db, `SELECT OFirst.* FROM ownly_outbox AS OFirst WHERE OFirst.done_at IS NULL AND OFirst.next_at <= ?
      AND NOT EXISTS (SELECT 1 FROM ownly_outbox OEarlier WHERE OEarlier.done_at IS NULL AND OEarlier.order_id = OFirst.order_id AND OEarlier.id < OFirst.id)
      ORDER BY OFirst.id LIMIT 50`, now);
    const links = many<Link>(this.hub.db, 'SELECT * FROM ownly_link WHERE retry_at <= ?', now);
    const sendOrders = async (storeId: string, updates: Outbox[]) => {
      for (const row of updates) {
        const link = this.link(storeId);
        if (!link || !one(this.hub.db, 'SELECT id FROM ownly_outbox WHERE id = ? AND done_at IS NULL', row.id)) continue;
        try {
          await this.post(link, 'order-status', JSON.parse(row.body_json));
          exec(this.hub.db, 'UPDATE ownly_outbox SET done_at = ?, last_error = NULL WHERE id = ? AND done_at IS NULL', this.hub.now(), row.id);
          outboxMetrics.processed.inc({ outbox: 'ownly', result: 'sent' });
        } catch (e) {
          const permanent = e instanceof OwnlyRequestError && e.status >= 400 && e.status < 500 && ![401, 403, 408, 429].includes(e.status);
          const next = this.hub.now() + Math.min(5 * 60_000, RETRY_MS * 2 ** Math.min(row.attempts, 4));
          exec(this.hub.db, 'UPDATE ownly_outbox SET attempts = attempts + 1, next_at = ?, done_at = ?, last_error = ? WHERE id = ? AND done_at IS NULL',
            next, permanent ? this.hub.now() : null, (e as Error).message, row.id);
          outboxMetrics.processed.inc({ outbox: 'ownly', result: permanent ? 'failed' : 'retry' });
        }
      }
    };
    const byStore = Map.groupBy(orders, (row) => row.store_id);
    await Promise.all([
      ...[...byStore].map(([storeId, updates]) => sendOrders(storeId, updates)),
      ...links.map(async (link) => {
        try {
          await this.syncStore(link);
        } catch (e) {
          exec(this.hub.db, 'UPDATE ownly_link SET retry_at = ?, last_error = ? WHERE store_id = ?', this.hub.now() + RETRY_MS, (e as Error).message, link.store_id);
        }
      }),
    ]);
  }

  private async syncStore(link: Link) {
    const store = this.hub.store({ id: link.store_id }), menu = this.hub.menu(store);
    const canTake = this.canTake(store, link);
    const restId = link.restaurant_id;
    let ordering = link.ordering;
    const setOrdering = async (on: boolean) => {
      if (ordering === Number(on)) return;
      await this.post(link, 'store-status', { restId, orderingEnabled: on });
      ordering = Number(on);
      exec(this.hub.db, 'UPDATE ownly_link SET ordering = ? WHERE store_id = ?', ordering, store.id);
    };
    // Close before doing network work for a paused/offline store, or before the initial menu has been confirmed.
    if (!canTake || !link.menu_hash) await setOrdering(false);
    if (!menu?.options.channels.ownly || !link.enabled) return;
    if (link.pending_token && this.hub.now() - (link.pending_at ?? 0) < CALLBACK_MS) return;
    const prefix = `${this.publicBase}/v1/stores/${encodeURIComponent(store.slug)}/images`;
    const { body, stock } = ownlyMenu(this.hub.forChannel(menu, 'ownly'), restId, prefix, this.defaultImage);
    if (!body.categories.length) return;
    const sig = sha(JSON.stringify({ ...body, categories: body.categories.map((c) => ({ ...c, items: c.items.map(({ inStock: _stock, ...item }) => item) })) }));
    if (link.menu_hash !== sig) {
      const token = randomBytes(24).toString('base64url');
      exec(this.hub.db, 'UPDATE ownly_link SET pending_token = ?, pending_hash = ?, pending_stock = ?, pending_at = ? WHERE store_id = ?',
        token, sig, JSON.stringify(stock), this.hub.now(), store.id);
      try {
        await this.post(link, 'menu', { ...body, callbackUrl: `${this.publicBase}/v1/ownly-menu-result/${token}` });
      } catch (e) {
        exec(this.hub.db, 'UPDATE ownly_link SET pending_token = NULL, pending_hash = NULL, pending_stock = NULL, pending_at = NULL WHERE pending_token = ?', token);
        throw e;
      }
      return;
    }
    const previous: Record<string, boolean> = JSON.parse(link.stock_json ?? '{}');
    for (const inStock of [false, true]) {
      const items = Object.keys(stock).filter((id) => stock[id] === inStock && stock[id] !== previous[id]);
      if (!items.length) continue;
      await this.post(link, 'item-status', { restId, items, variants: [], addOns: [], inStock });
      for (const id of items) previous[id] = inStock;
      exec(this.hub.db, 'UPDATE ownly_link SET stock_json = ? WHERE store_id = ?', JSON.stringify(previous), store.id);
    }
    const current = this.link(store.id);
    if (current) await setOrdering(this.canTake(this.hub.store({ id: store.id }), current));
    exec(this.hub.db, 'UPDATE ownly_link SET last_error = NULL, pending_token = NULL, pending_hash = NULL, pending_stock = NULL, pending_at = NULL WHERE store_id = ?', store.id);
  }
}
