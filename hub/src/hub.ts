import { EventEmitter } from 'node:events';
import { randomBytes, randomInt, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { exec, hash, many, one, openHubDb, tx } from './db.ts';
import { BackupStore } from './backups.ts';
import { SalesSync } from './sync.ts';
import { Analytics } from './analytics.ts';
import { Inventory } from './inventory.ts';
import type { Db } from './db.ts';
import { canTransition, label, needsRefund } from '../../contract/src/order.ts';
import type { OrderFacts, OrderState } from '../../contract/src/order.ts';
import { REJECT_REASONS } from '../../contract/src/types.ts';
import type { CustomerEvent, ExternalOrder, Order, PosEvent, RejectReason, Rider } from '../../contract/src/types.ts';
import { checkPlaceOrder, MOBILE_RE, normaliseMobile } from '../../contract/src/validate.ts';
import { checkServiceability, deliveryMode, deliversAnywhere, isOpen, quote } from '../../contract/src/serviceability.ts';
import { fulfilmentPriceOf, modifierGroupsFor, isFulfilmentChannel, offeredFor, onTimeAt, priceOrder, timesText, validTimes } from '../../contract/src/menu.ts';
import type { MenuItem, PublishedMenu } from '../../contract/src/menu.ts';
import type { Fulfilment } from '../../contract/src/order.ts';
import { checkSettings, fullChecks, orderingChannel, SETTING_DEFAULTS, SMS_CHECKS } from './settings.ts';
import type { Channel, HubSettings } from './settings.ts';
import { Captchas } from './captcha.ts';
import { msg91 } from './sms.ts';
import type { SendSms } from './sms.ts';
import { WhatsAppHub } from './whatsapp-bills.ts';
import { checkSite, readSite } from './site.ts';
import { osrmRoadKm } from './routing.ts';
import { Accounts, type PostalAddress } from './accounts.ts';
import { Licences, loadSigningKey } from './licences.ts';
import type { KeyObject } from 'node:crypto';
import { logMailer, securityForPort, smtpMailer } from './mailer.ts';
import type { Mail, Mailer, SmtpOptions, SmtpSecurity } from './mailer.ts';
import { checkTemplates, fullTemplates, MAIL_TEMPLATES, renderMail, templatesView } from './mail-templates.ts';
import type { MailTemplates } from './mail-templates.ts';
import { PRODUCTS, type ProductCode } from './products.ts';

/**
 * The online order hub: stores and their paired POS devices, published menus, customer orders, and the numbered event
 * log each POS reads over its event stream. Every order change follows contract/src/order.ts; anything else is refused.
 * Prices are always recomputed here from the published menu (contract/src/menu.ts); the POS bill stays the legal record.
 * Swiggy and Zomato orders come in through src/urbanpiper.ts, which listens to the bus ('moved', 'menu', 'status').
 */

/** A published item's optional pickup / delivery fields (website, app) have the right shape. */
function validWays(i: Pick<MenuItem, 'notFor' | 'fulfilmentPrices' | 'times'>): boolean {
  if (i.times !== undefined && !validTimes(i.times)) return false;
  const ways = ['PICKUP', 'DELIVERY'];
  const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (i.notFor !== undefined && (!obj(i.notFor) || !Object.values(i.notFor).every((v) => Array.isArray(v) && v.every((x) => ways.includes(x))))) return false;
  if (i.fulfilmentPrices !== undefined && (!obj(i.fulfilmentPrices) || !Object.values(i.fulfilmentPrices).every((v) => obj(v) && Object.entries(v).every(([k, p]) => ways.includes(k) && Number.isSafeInteger(p) && (p as number) >= 0)))) return false;
  return true;
}

export class HubError extends Error {
  code: string; status: number; details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) { super(message); this.code = code; this.status = status; this.details = details; }
}

/** MSG91 details saved from the admin page (setting "sms"). */
interface SmsSetup { authKey: string; templateId: string; otpVar: string }
/** SMTP details saved from the admin page (setting "mail"). */
interface MailSetup { host: string; port: number; security: SmtpSecurity; user: string; pass: string; from: string; fromName?: string }
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/;

export interface HubOptions {
  dbPath: string;
  now?: () => number;
  /** Return OTP codes in the API response (development and the demo page only). */
  devOtp?: boolean;
  /** SMS codes (order OTP, portal mobile verification and sign-in codes): MSG91 in production (src/sms.ts). */
  sendSms?: SendSms;
  /** The fetch used for MSG91 when it is set up from the admin page (tests). */
  smsFetch?: typeof fetch;
  /** The fetch used for WhatsApp (Meta or MSG91; tests). */
  waFetch?: typeof fetch;
  /** Added to the SMTP details saved on the admin page (tests: a plain stand-in server). */
  smtpOverrides?: Partial<SmtpOptions>;
  /** Road distance in km from a routing service, or null to use the store's road factor. Set: used instead of the routingUrl setting (tests). */
  roadKm?: (from: { lat: number; lng: number }, to: { lat: number; lng: number }) => Promise<number | null>;
  /** Online payment (phase 3) is off until a payment gateway is set up. */
  onlinePayments?: boolean;
  /** Defaults for settings never saved from the admin page (e.g. HUB_ROUTING_URL). */
  settingDefaults?: Partial<HubSettings>;
  log?: { info(m: string, d?: unknown): void; warn(m: string, d?: unknown): void };
  /** Online backups from the POS (default: a "backups" folder next to the hub database). */
  backupDir?: string;
  /** Backups kept per store (default 30) and the largest accepted upload in bytes (default 1 GB). */
  backupKeep?: number;
  backupMaxBytes?: number;
  /** P7-01: email for customer accounts (default: the log; sign-up stays closed unless allowLogMailer). */
  mailer?: Mailer;
  /** Accept the log mailer for sign-up (development, HUB_DEV_MAIL=1). */
  allowLogMailer?: boolean;
  /** Sign-up without the emailed code (HUB_SKIP_EMAIL_VERIFY=1; see AccountsOptions.skipEmailVerify). */
  skipEmailVerify?: boolean;
  /** P7-02: the cloud's licence signing key (Ed25519 private: a KeyObject, PEM text or a file path). Not set: no keys signed here. */
  licenceSigningKey?: KeyObject | string;
}
export interface DeviceRef { deviceId: string; storeId: string; slug: string }

export interface StoreRow { id: string; slug: string; name: string; menu_json: string | null; menu_version: number; accepting: number; accepting_reason: string | null; order_counter: number; last_seen_at: number | null; created_at: number; paused_reason: string | null;
  website_json: string | null; site_draft_json: string | null; site_published_at: number | null; site_draft_at: number | null; site_password_hash: string | null; pos_type: string | null; deleted_at: number | null }
interface OrderRow { id: string; store_id: string; number: string; state: OrderState; data_json: string; access_hash: string; accept_by: number | null }

const isProduct = (v: unknown): v is ProductCode => typeof v === 'string' && Object.hasOwn(PRODUCTS, v);
const SLUG = /^[a-z0-9][a-z0-9-]{2,40}$/;
/** Never a store address: outlets are at <store>.<cloud>, and these names are the cloud's own (portal.posinext.com, …). */
export const RESERVED_SLUGS = new Set(['portal', 'www', 'app', 'api', 'admin', 'mail', 'status', 'help', 'support', 'docs', 'blog', 'demo', 'cloud']);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** A website builder sign-in lasts 30 days. */
const SITE_SESSION_MS = 30 * 86_400_000;
/** Orders the store still has to act on (sent, being made, on the way). */
const OPEN_STATES = "'SENT_TO_STORE','RECEIVED','ACCEPTED','PREPARING','READY','OUT_FOR_DELIVERY'";
/** Admin page filters: which order states each one shows (failed and all also show failed order attempts). */
const ADMIN_FILTER: Record<string, string | null> = {
  open: `'PLACED','PAYMENT_PENDING',${OPEN_STATES}`, delivered: "'DELIVERED','PICKED_UP'", cancelled: "'REJECTED','CANCELLED'", failed: "'AUTO_REJECTED','PAYMENT_FAILED'", all: null,
};
const REJECT_LABEL: Record<string, string> = { ITEM_UNAVAILABLE: 'Item not available', TOO_BUSY: 'Too busy', CLOSING: 'Closing', OUT_OF_DELIVERY_AREA: 'Outside the delivery area', OTHER: 'Other' };
const ATTEMPT_DAYS = 30;
const mask = (mobile: string) => mobile.slice(0, 2) + '******' + mobile.slice(-2);

export type AdminStatus = 'placed' | 'accepted' | 'preparing' | 'in_transit' | 'delivered' | 'cancelled_store' | 'cancelled_customer' | 'failed';

/** One status for people (admin page): the order state, who cancelled it, and why it failed. */
function adminStatus(o: Order, f: { byCustomer: boolean; wasReceived: boolean }): { status: AdminStatus; statusDetail: string | null } {
  switch (o.state) {
    case 'PLACED': return { status: 'placed', statusDetail: 'Being placed' };
    case 'PAYMENT_PENDING': return { status: 'placed', statusDetail: 'Waiting for online payment' };
    case 'SENT_TO_STORE': return { status: 'placed', statusDetail: 'Not yet seen by the store' };
    case 'RECEIVED': return { status: 'placed', statusDetail: 'Seen by the store, waiting for it to accept' };
    case 'ACCEPTED': return { status: 'accepted', statusDetail: o.prepMinutes ? `Ready in about ${o.prepMinutes} min` : null };
    case 'PREPARING': return { status: 'preparing', statusDetail: null };
    case 'READY': return { status: 'preparing', statusDetail: o.fulfilment === 'PICKUP' ? 'Ready for pickup' : 'Ready, waiting for the rider' };
    case 'OUT_FOR_DELIVERY': return { status: 'in_transit', statusDetail: o.rider ? `Rider: ${o.rider.name}${o.rider.phone ? ` (${o.rider.phone})` : ''}` : null };
    case 'DELIVERED': return { status: 'delivered', statusDetail: null };
    case 'PICKED_UP': return { status: 'delivered', statusDetail: 'Picked up by the customer' };
    case 'REJECTED': return { status: 'cancelled_store', statusDetail: [o.rejectReason ? REJECT_LABEL[o.rejectReason] ?? o.rejectReason : null, o.reasonText].filter(Boolean).join(': ') || null };
    case 'CANCELLED': return { status: f.byCustomer ? 'cancelled_customer' : 'cancelled_store', statusDetail: o.reasonText };
    case 'AUTO_REJECTED': return { status: 'failed', statusDetail: f.wasReceived ? 'The store did not accept in time. Rejected automatically.' : 'The order did not reach the store: its POS was offline or had no internet. Rejected automatically.' };
    case 'PAYMENT_FAILED': return { status: 'failed', statusDetail: 'Online payment was not completed in time.' };
  }
}

const OTP_TTL = 5 * 60_000, OTP_TOKEN_TTL = 30 * 86_400_000, PAYMENT_TTL = 15 * 60_000;

export class Hub {
  db: Db;
  now: () => number;
  bus = new EventEmitter();
  backups: BackupStore;
  /** DinePOS outlets: sales sync up, licence renewals down */
  sync: SalesSync;
  /** the portal's sales analytics, kept up to date from the sales sync (src/analytics.ts) */
  analytics: Analytics;
  /** purchases and stock for the portal (src/inventory.ts) */
  inventory: Inventory;
  /** P7-01: customer accounts (the portal) */
  accounts: Accounts;
  /** WhatsApp: codes, bills sent to a number, the bill QR (src/whatsapp-bills.ts) */
  whatsapp: WhatsAppHub;
  /** P7-02: licence keys signed by this cloud */
  licences: Licences;
  /** P8-08: email to customers (account codes, support replies): the server's mailer, else SMTP set up on the admin page. */
  mailer: Mailer;
  /** The mailer from the server (HUB_BREVO_* / HUB_SMTP_*), or the log when none is set. */
  private baseMailer: Mailer;
  private opts: HubOptions;
  /** open POS event streams per store, and when the last one closed */
  private streams = new Map<string, number>();
  private closedAt = new Map<string, number>();
  private cachedSettings: HubSettings | null = null;
  private routing: { url: string; fn: NonNullable<HubOptions['roadKm']> } | null = null;

  constructor(opts: HubOptions) {
    this.opts = opts;
    this.db = openHubDb(opts.dbPath);
    this.now = opts.now ?? Date.now;
    this.bus.setMaxListeners(0);
    this.backups = new BackupStore({ dir: opts.backupDir ?? join(dirname(opts.dbPath), 'backups'), keep: opts.backupKeep, maxBytes: opts.backupMaxBytes, now: this.now });
    this.sync = new SalesSync(this.db, this.now);
    this.analytics = new Analytics(this.db, this.now, this.sync);
    this.inventory = new Inventory(this.db, this.now, this.sync, this.analytics);
    this.whatsapp = new WhatsAppHub(this.db, this.now, this.sync, { fetch: opts.waFetch, log: opts.log });
    const log = opts.log ?? { info: () => undefined, warn: () => undefined };
    const signing = opts.licenceSigningKey === undefined ? null : typeof opts.licenceSigningKey === 'string' ? loadSigningKey(opts.licenceSigningKey) : opts.licenceSigningKey;
    this.licences = new Licences(this.db, this.now, this.sync, signing);
    this.baseMailer = opts.mailer ?? logMailer(log);
    // every email goes through the mailer in use at that moment (the admin page can set SMTP up while the hub runs)
    const hub = this;
    this.mailer = { get kind() { return hub.mailSender().kind; }, send: (m: Mail) => hub.mailSender().send(m) };
    this.accounts = new Accounts(this.db, this.now, { mailer: this.mailer, allowLogMailer: opts.allowLogMailer, skipEmailVerify: opts.skipEmailVerify, checks: () => this.settings().checks, templates: () => this.mailTemplates(), sms: () => this.codeSender(), log });
    this.captchas = new Captchas(this.now);
  }
  /** The picture captcha (src/captcha.ts), asked where the security checks say (settings `checks.captcha`). */
  readonly captchas: Captchas;
  close() { this.db.close(); }

  // ---------------------------------------------------------------- stores, pairing, devices

  createStore(slug: string, name: string, posType: ProductCode | null = null) {
    if (!SLUG.test(slug)) throw new HubError('VALIDATION', 'The store address must be 3-41 lowercase letters, digits or dashes.');
    if (RESERVED_SLUGS.has(slug)) throw new HubError('SLUG_TAKEN', 'That address is kept for PosiNext Cloud itself. Choose another.', 409);
    if (!name.trim() || name.length > 80) throw new HubError('VALIDATION', 'Enter the store name.');
    if (one(this.db, 'SELECT 1 FROM store WHERE slug = ? UNION ALL SELECT 1 FROM brand WHERE slug = ?', slug, slug)) throw new HubError('SLUG_TAKEN', 'That address is already used by a store or a brand.', 409);
    const id = randomUUID();
    if (posType !== null && !isProduct(posType)) throw new HubError('VALIDATION', 'Choose the POS type.');
    exec(this.db, 'INSERT INTO store (id, slug, name, created_at, pos_type) VALUES (?,?,?,?,?)', id, slug, name.trim(), this.now(), posType);
    return { storeId: id, slug, name: name.trim(), posType, pairingCode: this.newPairingCode(id) };
  }

  /** The store's POS type (admin page): a product code, or null for not known. */
  setPosType(slug: string, posType: unknown) {
    const st = this.store({ slug });
    if (posType !== null && !isProduct(posType)) throw new HubError('VALIDATION', 'Choose the POS type.');
    exec(this.db, 'UPDATE store SET pos_type = ? WHERE id = ?', posType, st.id);
    return { slug, posType };
  }

  /** A one-time code (valid pairingCodeMinutes, 30 by default) the store types into its POS to connect it. */
  newPairingCode(storeId: string): string { return this.issuePairingCode(storeId).pairingCode; }
  private issuePairingCode(storeId: string) {
    if (!one(this.db, 'SELECT 1 FROM store WHERE id = ?', storeId)) throw new HubError('NOT_FOUND', 'No such store.', 404);
    const raw = Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
    const expiresAt = this.now() + this.settings().pairingCodeMinutes * 60_000;
    exec(this.db, 'INSERT INTO pairing_code (code_hash, store_id, expires_at) VALUES (?,?,?)', hash(raw), storeId, expiresAt);
    return { pairingCode: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
  }

  pairingCodeForSlug(slug: string): string { return this.newPairingCode(this.store({ slug }).id); }
  pairingCodeWithExpiry(slug: string) { return this.issuePairingCode(this.store({ slug }).id); }

  pair(code: string, deviceName: string) {
    const raw = String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return tx(this.db, () => {
      const p = one<{ store_id: string; expires_at: number; used_at: number | null }>(this.db, 'SELECT store_id, expires_at, used_at FROM pairing_code WHERE code_hash = ?', hash(raw));
      if (!p || p.used_at !== null || p.expires_at < this.now()) throw new HubError('BAD_PAIRING_CODE', 'This pairing code is wrong, already used or expired. Ask for a new one.', 400);
      exec(this.db, 'UPDATE pairing_code SET used_at = ? WHERE code_hash = ?', this.now(), hash(raw));
      const key = `tpk_${randomBytes(32).toString('base64url')}`;
      const deviceId = randomUUID();
      exec(this.db, 'INSERT INTO device (id, store_id, name, key_hash, created_at) VALUES (?,?,?,?,?)', deviceId, p.store_id, String(deviceName ?? 'POS').slice(0, 60) || 'POS', hash(key), this.now());
      const s = one<StoreRow>(this.db, 'SELECT * FROM store WHERE id = ?', p.store_id)!;
      return { storeId: s.id, slug: s.slug, name: s.name, deviceKey: key };
    });
  }

  device(key: string | undefined): DeviceRef {
    const d = key ? one<{ id: string; store_id: string; slug: string }>(this.db, 'SELECT d.id, d.store_id, s.slug FROM device d JOIN store s ON s.id = d.store_id WHERE d.key_hash = ? AND d.revoked_at IS NULL', hash(key)) : undefined;
    if (!d) throw new HubError('UNAUTHENTICATED', 'This POS is not connected to the hub. Pair it again.', 401);
    return { deviceId: d.id, storeId: d.store_id, slug: d.slug };
  }

  revokeDevice(deviceId: string) {
    if (!one(this.db, 'SELECT 1 FROM device WHERE id = ?', deviceId)) throw new HubError('NOT_FOUND', 'No such device.', 404);
    exec(this.db, 'UPDATE device SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?', this.now(), deviceId);
  }

  // ---------------------------------------------------------------- admin: settings, pause, overview

  /** OTP codes shown on screen on every ordering channel: HUB_DEV_OTP, or the admin page's switch (settings.showOtpCodes). */
  devOtpOn(): boolean { return Boolean(this.opts.devOtp || this.settings().showOtpCodes); }

  settings(): HubSettings {
    if (!this.cachedSettings) {
      const saved = Object.fromEntries(many<{ key: string; value_json: string }>(this.db, 'SELECT key, value_json FROM setting').map((r) => [r.key, JSON.parse(r.value_json)]));
      const merged: Record<string, unknown> = { ...SETTING_DEFAULTS, ...this.opts.settingDefaults, ...saved };
      // checks: box by box, so a check or channel added later gets its default; HUB_SKIP_EMAIL_VERIFY is the default for email
      const base = fullChecks({ emailVerification: { portal: !this.opts.skipEmailVerify } }, fullChecks(this.opts.settingDefaults?.checks));
      merged.checks = fullChecks(saved.checks, base);
      this.cachedSettings = Object.fromEntries(Object.keys(SETTING_DEFAULTS).map((k) => [k, merged[k]])) as unknown as HubSettings;
    }
    return { ...this.cachedSettings };
  }

  saveSettings(input: unknown): HubSettings {
    const c = checkSettings(input);
    if (!c.ok) throw new HubError('VALIDATION', Object.values(c.errors)[0]!, 400, { fields: c.errors });
    const value: Partial<HubSettings> = { ...c.value, checks: undefined };
    if (c.value.checks) {
      const before = this.settings().checks;
      const checks = fullChecks(c.value.checks, before);
      // a check that sends SMS cannot work without a provider: switching it on would lock customers out
      const sms = Boolean(this.codeSender() || this.devOtpOn() || this.opts.allowLogMailer);
      for (const [k, ch] of SMS_CHECKS) {
        if (checks[k][ch] && !before[k][ch] && !sms) throw new HubError('SMS_NOT_SET_UP', 'Set up the SMS provider (MSG91) before switching on checks that send SMS codes.', 400, { fields: { [`checks.${k}.${ch}`]: 'Needs an SMS provider.' } });
      }
      value.checks = checks;
    } else delete value.checks;
    tx(this.db, () => {
      for (const [k, v] of Object.entries(value)) exec(this.db, 'INSERT INTO setting (key, value_json, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at', k, JSON.stringify(v), this.now());
    });
    this.cachedSettings = null;
    this.opts.log?.info('hub settings changed', value);
    return this.settings();
  }

  // ---------------------------------------------------------------- admin: SMS provider (MSG91)
  // Set on the server (HUB_MSG91_AUTH_KEY, HUB_MSG91_TEMPLATE_ID: opts.sendSms) or else from the admin page, saved as the
  // setting "sms" (not part of settings(): its auth key is never sent back, only its last 4 characters).

  private smsCache: { json: string; send: SendSms } | null = null;
  private savedSms(): SmsSetup | null {
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'sms'");
    return r ? JSON.parse(r.value_json) as SmsSetup : null;
  }

  /** The SMS sender in use: the server's, else the one set up on the admin page, else none (codes are only logged). */
  smsSender(): SendSms | undefined {
    if (this.opts.sendSms) return this.opts.sendSms;
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'sms'");
    if (!r) return undefined;
    if (this.smsCache?.json !== r.value_json) {
      const c = JSON.parse(r.value_json) as SmsSetup;
      this.smsCache = { json: r.value_json, send: msg91({ authKey: c.authKey, templateId: c.templateId, otpVar: c.otpVar, fetch: this.opts.smsFetch }) };
    }
    return this.smsCache.send;
  }

  /** Codes (order OTP, portal codes) go out here: WhatsApp when it is on for codes (SMS as the fallback), else SMS. */
  codeSender(): SendSms | undefined { return this.whatsapp.codeSender(this.smsSender()); }

  smsSetup() {
    if (this.opts.sendSms) return { source: 'server' as const, configured: true };
    const c = this.savedSms();
    return c ? { source: 'admin' as const, configured: true, templateId: c.templateId, otpVar: c.otpVar, authKeyEnding: c.authKey.slice(-4) }
      : { source: 'none' as const, configured: false };
  }

  private smsOnServer() {
    if (this.opts.sendSms) throw new HubError('SET_ON_SERVER', 'MSG91 is set on the server (HUB_MSG91_AUTH_KEY in /etc/posinext-cloud.env): change it there.', 409);
  }

  /** Saves the MSG91 details from the admin page. An empty auth key keeps the saved one. */
  saveSmsSetup(input: unknown) {
    this.smsOnServer();
    const b = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    const before = this.savedSms();
    const errors: Record<string, string> = {};
    const authKey = typeof b.authKey === 'string' && b.authKey.trim() ? b.authKey.trim() : before?.authKey ?? '';
    if (!authKey) errors.authKey = 'Enter the MSG91 auth key.';
    else if (!/^[A-Za-z0-9]{10,100}$/.test(authKey)) errors.authKey = 'The auth key is letters and digits only (MSG91 > API > Auth key).';
    const templateId = String(b.templateId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{4,100}$/.test(templateId)) errors.templateId = 'Enter the template id (MSG91 > SMS > Templates).';
    const otpVar = String(b.otpVar ?? '').trim().replace(/^#+|#+$/g, '') || 'otp';
    if (!/^[A-Za-z0-9_]{1,40}$/.test(otpVar)) errors.otpVar = 'Letters, digits and _ only: the name between ## in the template.';
    if (Object.keys(errors).length) throw new HubError('VALIDATION', Object.values(errors)[0]!, 400, { fields: errors });
    const value: SmsSetup = { authKey, templateId, otpVar };
    exec(this.db, "INSERT INTO setting (key, value_json, updated_at) VALUES ('sms',?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at", JSON.stringify(value), this.now());
    this.opts.log?.info('SMS provider (MSG91) set up from the admin page', { templateId, otpVar });
    return this.smsSetup();
  }

  /** Removes the admin page's MSG91 details; refused while website checks that send SMS are on (they would lock people out). */
  removeSmsSetup() {
    this.smsOnServer();
    const c = this.settings().checks;
    if (!this.devOtpOn() && !this.opts.allowLogMailer && !(this.whatsapp.codesOn() && this.whatsapp.setup()?.codes === 'only') && SMS_CHECKS.some(([k, ch]) => c[k][ch])) {
      throw new HubError('SMS_IN_USE', 'Switch off the customer website checks that send SMS codes (OTP, mobile number verification) first: without SMS no one could sign in with them.', 409);
    }
    exec(this.db, "DELETE FROM setting WHERE key = 'sms'");
    this.opts.log?.info('SMS provider (MSG91) removed from the admin page');
    return this.smsSetup();
  }

  /** Sends a test code to a mobile through the SMS provider in use; MSG91's refusal comes back as the error. */
  async testSms(mobileIn: unknown) {
    const send = this.smsSender();
    if (!send) throw new HubError('SMS_NOT_SET_UP', 'Set up MSG91 first.', 400);
    const mobile = normaliseMobile(String(mobileIn ?? ''));
    if (!MOBILE_RE.test(mobile)) throw new HubError('VALIDATION', 'Enter a 10-digit mobile number.', 400, { fields: { mobile: 'Enter a 10-digit mobile number.' } });
    const code = String(randomInt(100000, 1000000));
    try { await send(mobile, `${code} is your PosiNext code. It expires in 10 minutes. Do not share it with anyone.`, code); }
    catch (e) { throw new HubError('SMS_FAILED', e instanceof Error ? e.message : String(e), 502); }
    return { sent: true, code };
  }

  /** Removes WhatsApp; refused while it is the only way codes go out and website checks that send codes are on. */
  removeWhatsApp() {
    const c = this.settings().checks;
    if (this.whatsapp.codesOn() && !this.smsSender() && !this.devOtpOn() && !this.opts.allowLogMailer && SMS_CHECKS.some(([k, ch]) => c[k][ch])) {
      throw new HubError('WHATSAPP_IN_USE', 'Codes only go out on WhatsApp and customer website checks that send codes are on: set up SMS or switch those checks off first.', 409);
    }
    return this.whatsapp.remove();
  }

  // ---------------------------------------------------------------- admin: email (SMTP) and email templates
  // Email set on the server (HUB_BREVO_* or HUB_SMTP_*: opts.mailer) wins; else a mailbox's SMTP server set up on the
  // admin page, saved as the setting "mail" (its password is never sent back, only its last 4 characters).

  private mailCache: { json: string; mailer: Mailer } | null = null;
  private savedMail(): MailSetup | null {
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'mail'");
    return r ? JSON.parse(r.value_json) as MailSetup : null;
  }

  /** The mailer in use: the server's, else the SMTP server set up on the admin page, else the log. */
  mailSender(): Mailer {
    if (this.baseMailer.kind !== 'log') return this.baseMailer;
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'mail'");
    if (!r) return this.baseMailer;
    if (this.mailCache?.json !== r.value_json) this.mailCache = { json: r.value_json, mailer: smtpMailer({ ...JSON.parse(r.value_json) as MailSetup, ...this.opts.smtpOverrides }) };
    return this.mailCache.mailer;
  }

  mailSetup() {
    if (this.baseMailer.kind !== 'log') return { source: 'server' as const, configured: true, kind: this.baseMailer.kind, ...(this.baseMailer.info ?? {}) };
    const c = this.savedMail();
    return c ? { source: 'admin' as const, configured: true, host: c.host, port: c.port, security: c.security, user: c.user, from: c.from, fromName: c.fromName ?? '', passwordEnding: c.pass.slice(-4) }
      : { source: 'none' as const, configured: false };
  }

  /** The admin page's SMTP login (host, user, password): the support mailbox reads the same mailbox with it (src/support.ts). */
  mailLogin(): { host: string; user: string; pass: string } | null {
    const c = this.savedMail();
    return c ? { host: c.host, user: c.user, pass: c.pass } : null;
  }

  private mailOnServer() {
    if (this.baseMailer.kind !== 'log') throw new HubError('SET_ON_SERVER', 'Email is set on the server (HUB_BREVO_* or HUB_SMTP_* in /etc/posinext-cloud.env): change it there.', 409);
  }

  /** Saves the SMTP details from the admin page. An empty password keeps the saved one. */
  saveMailSetup(input: unknown) {
    this.mailOnServer();
    const b = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    const before = this.savedMail();
    const str = (v: unknown) => typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
    const errors: Record<string, string> = {};
    const host = str(b.host).toLowerCase();
    if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(host)) errors.host = 'Enter the mail server, e.g. smtppro.zoho.in or smtp.gmail.com.';
    const port = str(b.port) ? Number(str(b.port)) : 465;
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'The port is a number, usually 465 or 587.';
    const security: SmtpSecurity = b.security === 'tls' || b.security === 'starttls' ? b.security : securityForPort(port);
    const user = str(b.user);
    if (!user || user.length > 200 || /[\r\n]/.test(user)) errors.user = 'Enter the user name (usually the mailbox address).';
    const pass = typeof b.pass === 'string' && b.pass ? b.pass : before?.pass ?? '';
    if (!pass) errors.pass = 'Enter the password (for Gmail and Zoho, an app password).';
    else if (pass.length > 500 || /[\r\n]/.test(pass)) errors.pass = 'That password cannot be right.';
    const from = (str(b.from) || (EMAIL.test(user) ? user : '')).toLowerCase();
    if (!EMAIL.test(from)) errors.from = 'Enter the address emails come from (the mailbox, or an alias it may send as).';
    const fromName = str(b.fromName).replace(/["\\]/g, '');
    if (fromName.length > 80 || /[\r\n]/.test(fromName)) errors.fromName = 'Keep the name to 80 characters.';
    if (Object.keys(errors).length) throw new HubError('VALIDATION', Object.values(errors)[0]!, 400, { fields: errors });
    const value: MailSetup = { host, port, security, user, pass, from, ...(fromName ? { fromName } : {}) };
    exec(this.db, "INSERT INTO setting (key, value_json, updated_at) VALUES ('mail',?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at", JSON.stringify(value), this.now());
    this.opts.log?.info('email (SMTP) set up from the admin page', { host, port, security, user, from });
    return this.mailSetup();
  }

  /** Removes the admin page's SMTP details; refused while email verification is on (sign-up would close). */
  removeMailSetup() {
    this.mailOnServer();
    if (this.settings().checks.emailVerification.portal && !this.opts.allowLogMailer) {
      throw new HubError('MAIL_IN_USE', 'Switch off Email verification (Security checks) first: without email no one could sign up.', 409);
    }
    exec(this.db, "DELETE FROM setting WHERE key = 'mail'");
    this.mailCache = null;
    this.opts.log?.info('email (SMTP) removed from the admin page');
    return this.mailSetup();
  }

  /** Sends one template, filled with example values, to an address through the mailer in use; the server's refusal is the error. */
  async testMail(toIn: unknown, templateIn: unknown) {
    const to = String(toIn ?? '').trim().toLowerCase();
    if (!EMAIL.test(to)) throw new HubError('VALIDATION', 'Enter an email address.', 400, { fields: { to: 'Enter an email address.' } });
    const id = (typeof templateIn === 'string' && templateIn in MAIL_TEMPLATES ? templateIn : 'verify') as keyof typeof MAIL_TEMPLATES;
    const sender = this.mailSender();
    if (sender.kind === 'log' && !this.opts.allowLogMailer) throw new HubError('MAIL_NOT_SET_UP', 'Set up email first.', 400);
    const m = renderMail(this.mailTemplates()[id], MAIL_TEMPLATES[id].vars);
    try { await sender.send({ ...m, to, subject: `[Test] ${m.subject}` }); }
    catch (e) { throw new HubError('MAIL_FAILED', e instanceof Error ? e.message : String(e), 502); }
    return { sent: true, to, template: id };
  }

  /** The support inbox saved on the admin page (setting "supportInbox"); HUB_SUPPORT_NOTIFY_TO on the server wins (src/support.ts). */
  supportInbox(): string | undefined {
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'supportInbox'");
    return r ? JSON.parse(r.value_json) as string : undefined;
  }

  /** Saves the support inbox; empty removes it (then no one is emailed about new tickets). */
  saveSupportInbox(toIn: unknown): string | undefined {
    const to = String(toIn ?? '').trim().toLowerCase();
    if (!to) exec(this.db, "DELETE FROM setting WHERE key = 'supportInbox'");
    else if (!EMAIL.test(to)) throw new HubError('VALIDATION', 'Enter the support email address.', 400, { fields: { supportInbox: 'Enter the support email address.' } });
    else exec(this.db, "INSERT INTO setting (key, value_json, updated_at) VALUES ('supportInbox',?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at", JSON.stringify(to), this.now());
    this.opts.log?.info('support inbox changed', { to: to || null });
    return this.supportInbox();
  }

  /** The customer emails as sent now (the admin page's changes over the defaults). */
  mailTemplates(): MailTemplates {
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'mailTemplates'");
    return fullTemplates(r ? JSON.parse(r.value_json) : undefined);
  }

  mailTemplatesView() { return templatesView(this.mailTemplates()); }

  /** Saves changed templates ({ verify: { subject, body, html }, ... }; null puts one back to the default). Only changes are kept. */
  saveMailTemplates(input: unknown) {
    const c = checkTemplates(input);
    if (!c.ok) throw new HubError('VALIDATION', Object.values(c.errors)[0]!, 400, { fields: c.errors });
    const r = one<{ value_json: string }>(this.db, "SELECT value_json FROM setting WHERE key = 'mailTemplates'");
    const saved = (r ? JSON.parse(r.value_json) : {}) as Record<string, unknown>;
    for (const [id, t] of Object.entries(c.value)) {
      const d = MAIL_TEMPLATES[id as keyof typeof MAIL_TEMPLATES];
      if (!t || (t.subject === d.subject && t.body === d.body && t.html === d.html)) delete saved[id]; else saved[id] = t;
    }
    exec(this.db, "INSERT INTO setting (key, value_json, updated_at) VALUES ('mailTemplates',?,?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at", JSON.stringify(saved), this.now());
    this.opts.log?.info('email templates changed', { changed: Object.keys(saved) });
    return this.mailTemplatesView();
  }

  /**
   * Deletes a customer account (admin). Its people go, with their sign-ins, codes, support tickets and download history,
   * and its outlets are unlinked (the stores stay). Licence keys are append-only, and trial records keep one free trial
   * per email, mobile and PC, so the account row stays as an empty "Deleted account" for them to point at. The email can
   * sign up again (without a second trial). revokeKeys: its keys still in use stop working too.
   */
  deleteAccount(accountId: string, o: { revokeKeys?: boolean } = {}) {
    const a = one<{ id: string; name: string; status: string }>(this.db, 'SELECT id, name, status FROM account WHERE id = ?', accountId);
    if (!a || a.status === 'deleted') throw new HubError('NOT_FOUND', 'No such account.', 404);
    const has = (table: string) => Boolean(one(this.db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table));
    return tx(this.db, () => {
      let revokedKeys = 0;
      if (o.revokeKeys) {
        for (const g of many<{ id: string }>(this.db, 'SELECT id FROM licence_grant WHERE account_id = ? AND revoked_at IS NULL', accountId)) { this.licences.revoke(g.id, 'Account deleted'); revokedKeys++; }
      }
      const users = "SELECT id FROM account_user WHERE account_id = ?";
      for (const t of ['account_session', 'email_code', 'sms_code', ...(has('download_log') ? ['download_log'] : [])]) exec(this.db, `DELETE FROM ${t} WHERE user_id IN (${users})`, accountId);
      if (has('ticket')) {
        exec(this.db, 'DELETE FROM ticket_message WHERE ticket_id IN (SELECT id FROM ticket WHERE account_id = ?)', accountId);
        exec(this.db, 'DELETE FROM ticket WHERE account_id = ?', accountId);
      }
      const people = Number(this.db.prepare('DELETE FROM account_user WHERE account_id = ?').run(accountId).changes);
      const outlets = Number(this.db.prepare('DELETE FROM account_store WHERE account_id = ?').run(accountId).changes);
      exec(this.db, "UPDATE account SET name = 'Deleted account', phone = '', address_json = NULL, gstin = NULL, phone_verified_at = NULL, status = 'deleted' WHERE id = ?", accountId);
      this.opts.log?.info('account deleted by the admin', { account: accountId, people, outlets, revokedKeys });
      return { deleted: true, people, outlets, revokedKeys };
    });
  }

  /**
   * Deletes a store (admin). Everything the hub keeps for it goes: devices and pairing codes (its POS is disconnected),
   * orders and their events, menu photos, sales and stock sent up, website sign-ins, UrbanPiper details, its brand and
   * account links, its cloud-hosted outlet row (the caller stops that server and removes its folder first). Licence keys
   * are append-only, so a store that has any stays as an empty, hidden tombstone ("Deleted store", slug freed) for them
   * to point at; one without keys is removed outright. revokeKeys: its keys still in use stop working too.
   */
  deleteStore(slug: string, o: { revokeKeys?: boolean } = {}) {
    const s = this.store({ slug });
    const tables = many<{ name: string }>(this.db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('store','licence_grant','trial_claim') AND name NOT LIKE 'sqlite_%'")
      .map((t) => t.name).filter((t) => many<{ name: string }>(this.db, `PRAGMA table_info(${t})`).some((c) => c.name === 'store_id'));
    const result = tx(this.db, () => {
      let revokedKeys = 0;
      if (o.revokeKeys) {
        for (const g of many<{ id: string }>(this.db, 'SELECT id FROM licence_grant WHERE store_id = ? AND revoked_at IS NULL', s.id)) { this.licences.revoke(g.id, 'Store deleted'); revokedKeys++; }
      }
      const orders = one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM orders WHERE store_id = ?', s.id)!.n;
      const devices = one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM device WHERE store_id = ? AND revoked_at IS NULL', s.id)!.n;
      for (const t of tables) exec(this.db, `DELETE FROM ${t} WHERE store_id = ?`, s.id);
      exec(this.db, 'UPDATE brand SET main_store_id = NULL WHERE main_store_id = ?', s.id);
      const keys = one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM licence_grant WHERE store_id = ?', s.id)!.n;
      if (keys > 0) {
        exec(this.db, `UPDATE store SET slug = ?, name = 'Deleted store', menu_json = NULL, accepting = 0, accepting_reason = NULL, paused_reason = NULL,
          website_json = NULL, site_draft_json = NULL, site_published_at = NULL, site_draft_at = NULL, site_password_hash = NULL, deleted_at = ? WHERE id = ?`,
          `~deleted-${s.id}`, this.now(), s.id);
      } else exec(this.db, 'DELETE FROM store WHERE id = ?', s.id);
      return { deleted: true, slug: s.slug, name: s.name, orders, devices, keptAsTombstone: keys > 0, revokedKeys };
    });
    this.bus.emit('status', s.id);
    this.opts.log?.info('store deleted by the admin', { store: s.id, slug: s.slug, ...result });
    return result;
  }

  /** One customer account for the admin page: its people and its outlets, each with the licence keys signed for it. */
  adminAccount(accountId: string) {
    const a = one<{ id: string; name: string; phone: string; address_json: string | null; gstin: string | null; status: string; created_at: number; products_json: string; phone_verified_at: number | null }>(this.db,
      "SELECT id, name, phone, address_json, gstin, status, created_at, products_json, phone_verified_at FROM account WHERE id = ? AND status != 'deleted'", accountId);
    if (!a) throw new HubError('NOT_FOUND', 'No such account.', 404);
    // passwords are scrypt hashes: never sent (nor could they be shown); the admin can set a new one instead
    const people = many<{ id: string; name: string; email: string; role: string; verified_at: number | null; created_at: number; last_used_at: number | null; sessions: number }>(this.db,
      `SELECT u.id, u.name, u.email, u.role, u.verified_at, u.created_at,
         (SELECT MAX(s.last_used_at) FROM account_session s WHERE s.user_id = u.id) AS last_used_at,
         (SELECT COUNT(*) FROM account_session s WHERE s.user_id = u.id AND s.expires_at >= ?) AS sessions
       FROM account_user u WHERE u.account_id = ? ORDER BY u.created_at`, this.now(), a.id)
      .map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, verified: u.verified_at !== null, verifiedAt: u.verified_at, createdAt: u.created_at, lastSignInAt: u.last_used_at, devicesSignedIn: u.sessions }));
    const keys = one<{ total: number; active: number }>(this.db, `SELECT COUNT(*) AS total, COALESCE(SUM(revoked_at IS NULL AND expires_at > ?), 0) AS active FROM licence_grant WHERE account_id = ? AND kind != 'demo'`, this.now(), a.id)!;
    const stores = many<StoreRow>(this.db, 'SELECT s.* FROM account_store x JOIN store s ON s.id = x.store_id WHERE x.account_id = ? AND s.deleted_at IS NULL ORDER BY s.name', a.id)
      .map((s) => ({ slug: s.slug, name: s.name, posType: s.pos_type, createdAt: s.created_at, lastSeenAt: s.last_seen_at, connected: this.connected(s.id), grants: this.licences.forStore(s.id).map(({ key: _key, ...g }) => g) }));
    return {
      account: { id: a.id, name: a.name, phone: a.phone, address: a.address_json ? JSON.parse(a.address_json) as PostalAddress : null, phoneVerifiedAt: a.phone_verified_at, gstin: a.gstin, status: a.status, createdAt: a.created_at, products: JSON.parse(a.products_json) as ProductCode[], keys: { total: keys.total, active: keys.active } },
      people, stores, signingReady: this.licences.ready,
    };
  }

  /** Stops (or restarts) a store's online orders from the hub, whatever its POS says. */
  pauseStore(slug: string, paused: boolean, reason?: unknown) {
    const s = this.store({ slug });
    const text = typeof reason === 'string' && reason.trim() ? reason.trim() : 'This store is not taking online orders right now.';
    if (text.length > 200) throw new HubError('VALIDATION', 'Keep the message for customers under 200 characters.');
    exec(this.db, 'UPDATE store SET paused_reason = ? WHERE id = ?', paused ? text : null, s.id);
    this.bus.emit('status', s.id);
    return { slug, pausedReason: paused ? text : null };
  }

  // ---------------------------------------------------------------- website builder (src/site.ts, the website's /admin page)

  /** A new website-editor password for one store, shown once. It signs out every builder of that store. */
  newSitePassword(slug: string): { slug: string; password: string } {
    const s = this.store({ slug });
    const raw = Array.from({ length: 12 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
    tx(this.db, () => {
      exec(this.db, 'UPDATE store SET site_password_hash = ? WHERE id = ?', hash(`site:${s.id}:${raw}`), s.id);
      exec(this.db, 'DELETE FROM site_session WHERE store_id = ?', s.id);
    });
    this.opts.log?.info('website editor password set', { slug });
    return { slug, password: `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}` };
  }

  siteLogin(slug: string, password: unknown) {
    const s = this.store({ slug });
    const raw = String(password ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const got = Buffer.from(hash(`site:${s.id}:${raw}`)), want = Buffer.from(s.site_password_hash ?? '');
    if (!s.site_password_hash || got.length !== want.length || !timingSafeEqual(got, want)) throw new HubError('BAD_PASSWORD', 'That password is not right. Ask the hub admin for the website editor password.', 401);
    const token = `tsw_${randomBytes(32).toString('base64url')}`, expiresAt = this.now() + SITE_SESSION_MS;
    exec(this.db, 'DELETE FROM site_session WHERE expires_at < ?', this.now());
    exec(this.db, 'INSERT INTO site_session (token_hash, store_id, expires_at, created_at) VALUES (?,?,?,?)', hash(token), s.id, expiresAt, this.now());
    return { token, expiresAt, store: { slug: s.slug, name: s.name } };
  }

  siteLogout(slug: string, token: string | undefined) {
    const s = this.siteStore(slug, token);
    exec(this.db, 'DELETE FROM site_session WHERE token_hash = ? AND store_id = ?', hash(token!), s.id);
    return { ok: true };
  }

  /** The store a builder sign-in belongs to; a token of another store, an ended or an expired one is refused. */
  private siteStore(slug: string, token: string | undefined): StoreRow {
    const s = this.store({ slug });
    const row = token ? one<{ expires_at: number }>(this.db, 'SELECT expires_at FROM site_session WHERE token_hash = ? AND store_id = ?', hash(token), s.id) : undefined;
    if (!row || row.expires_at < this.now()) throw new HubError('UNAUTHENTICATED', 'Sign in to the website builder again.', 401);
    return s;
  }

  private siteState(s: StoreRow) {
    const published = readSite(s.website_json);
    const draft = s.site_draft_json ? readSite(s.site_draft_json) : published;
    return { store: { slug: s.slug, name: s.name }, draft, published, draftSavedAt: s.site_draft_at, publishedAt: s.site_published_at, unpublished: JSON.stringify(draft) !== JSON.stringify(published) };
  }

  siteForEditor(slug: string, token: string | undefined) { return this.siteState(this.siteStore(slug, token)); }

  saveSiteDraft(slug: string, token: string | undefined, input: unknown) {
    const s = this.siteStore(slug, token);
    const c = checkSite(input);
    if (!c.ok) throw new HubError('VALIDATION', Object.values(c.errors)[0]!, 400, { fields: c.errors });
    exec(this.db, 'UPDATE store SET site_draft_json = ?, site_draft_at = ? WHERE id = ?', JSON.stringify(c.value), this.now(), s.id);
    return this.siteState(this.store({ id: s.id }));
  }

  /** The draft goes live: customers see it on their next page load. */
  publishSite(slug: string, token: string | undefined) {
    const s = this.siteStore(slug, token);
    const draft = s.site_draft_json ? readSite(s.site_draft_json) : readSite(s.website_json);
    exec(this.db, 'UPDATE store SET website_json = ?, site_draft_json = NULL, site_published_at = ? WHERE id = ?', JSON.stringify(draft), this.now(), s.id);
    this.opts.log?.info('website published', { slug });
    return this.siteState(this.store({ id: s.id }));
  }

  /** Throws the draft away: the builder shows the published website again. */
  discardSiteDraft(slug: string, token: string | undefined) {
    const s = this.siteStore(slug, token);
    exec(this.db, 'UPDATE store SET site_draft_json = NULL, site_draft_at = NULL WHERE id = ?', s.id);
    return this.siteState(this.store({ id: s.id }));
  }

  /** A photo for the website (logo, hero, gallery), kept with the store's menu photos; the design refers to it as hub:<name>. */
  putSiteImage(slug: string, token: string | undefined, name: string, dataBase64: unknown) {
    const s = this.siteStore(slug, token);
    this.saveImage(s.id, name, dataBase64);
    return { ok: true, ref: `hub:${name}` };
  }

  private storeSummary(s: StoreRow) {
    const dayAgo = this.now() - 86_400_000;
    const m = this.menu(s);
    const count = (sql: string, ...p: Array<string | number>) => one<{ n: number }>(this.db, sql, ...p)?.n ?? 0;
    return {
      slug: s.slug, name: s.name, posType: s.pos_type, createdAt: s.created_at, menuVersion: s.menu_version, menuItems: m?.items.length ?? 0,
      connected: this.connected(s.id), accepting: Boolean(s.accepting), acceptingReason: s.accepting_reason, lastSeenAt: s.last_seen_at,
      pausedReason: s.paused_reason, open: this.availability(s, m),
      openOrders: count(`SELECT COUNT(*) AS n FROM orders WHERE store_id = ? AND state IN (${OPEN_STATES})`, s.id),
      ordersLastDay: count('SELECT COUNT(*) AS n FROM orders WHERE store_id = ? AND created_at >= ?', s.id, dayAgo),
      devices: many<{ id: string; name: string; created_at: number; revoked_at: number | null }>(this.db, 'SELECT id, name, created_at, revoked_at FROM device WHERE store_id = ? ORDER BY created_at', s.id)
        .map((d) => ({ id: d.id, name: d.name, createdAt: d.created_at, revokedAt: d.revoked_at })),
    };
  }

  adminOverview() {
    const stores = many<StoreRow & { account_id: string | null; account_name: string | null }>(this.db, `SELECT s.*, a.id AS account_id, a.name AS account_name FROM store s
      LEFT JOIN account_store x ON x.store_id = s.id LEFT JOIN account a ON a.id = x.account_id WHERE s.deleted_at IS NULL ORDER BY s.slug`)
      .map((s) => ({ ...this.storeSummary(s), account: s.account_id ? { id: s.account_id, name: s.account_name } : null }));
    return {
      hub: { devOtp: this.devOtpOn(), devOtpEnv: Boolean(this.opts.devOtp), onlinePayments: Boolean(this.opts.onlinePayments), smsProvider: Boolean(this.codeSender()), whatsapp: this.whatsapp.forPos(), whatsappCodes: this.whatsapp.codesOn(), mailProvider: this.mailSender().kind !== 'log', routingOverridden: Boolean(this.opts.roadKm), now: this.now() },
      settings: this.settings(), stores,
      posTypes: Object.values(PRODUCTS).map((p) => ({ code: p.code, name: p.name, app: p.app })),
    };
  }

  /** One store with the settings its POS published (read-only here: the POS is where they are changed). */
  adminStore(slug: string) {
    const s = this.store({ slug });
    const m = this.menu(s);
    const perCategory = new Map<string | null, number>();
    for (const i of m?.items ?? []) perCategory.set(i.categoryId, (perCategory.get(i.categoryId) ?? 0) + 1);
    return {
      ...this.storeSummary(s),
      website: { editorPassword: Boolean(s.site_password_hash), publishedAt: s.site_published_at },
      published: m ? {
        options: m.options, serviceability: m.serviceability, feeTax: m.feeTax, roundToRupee: m.roundToRupee,
        menu: { items: m.items.length, unavailable: m.items.filter((i) => !i.available).length, categories: [...[...m.categories].sort((a, b) => a.sort - b.sort).map((c) => ({ name: c.name, items: perCategory.get(c.id) ?? 0 })), ...(perCategory.has(null) ? [{ name: 'No category', items: perCategory.get(null)! }] : [])] },
      } : null,
    };
  }

  /** Latest orders and failed order attempts, of one store or all, for the admin page (customer mobile masked). */
  adminOrders(o: { slug?: string; status?: string; limit?: number } = {}) {
    const filter = (o.status && o.status in ADMIN_FILTER) ? o.status : 'all';
    const limit = Math.min(Math.max(1, Math.trunc(o.limit ?? 100) || 100), 500);
    const storeId = o.slug ? this.store({ slug: o.slug }).id : null;
    const where: string[] = [], p: Array<string | number> = [];
    if (storeId) { where.push('o.store_id = ?'); p.push(storeId); }
    if (ADMIN_FILTER[filter]) where.push(`o.state IN (${ADMIN_FILTER[filter]})`);
    const orders = many<{ data_json: string; updated_at: number; slug: string; name: string; by_customer: number; was_received: number }>(this.db,
      `SELECT o.data_json, o.updated_at, s.slug, s.name,
         EXISTS (SELECT 1 FROM event e WHERE e.order_id = o.id AND e.type = 'order.cancelled') AS by_customer,
         EXISTS (SELECT 1 FROM event e WHERE e.order_id = o.id AND e.type = 'order.updated' AND json_extract(e.data_json, '$.state') = 'RECEIVED') AS was_received
       FROM orders o JOIN store s ON s.id = o.store_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.created_at DESC LIMIT ?`, ...p, limit)
      .map((r) => {
        const x = JSON.parse(r.data_json) as Order;
        return { kind: 'order' as const, id: x.id, number: x.number, store: { slug: r.slug, name: r.name }, state: x.state, label: label(x.state),
          ...adminStatus(x, { byCustomer: Boolean(r.by_customer), wasReceived: Boolean(r.was_received) }), errorCode: null,
          channel: x.channel, fulfilment: x.fulfilment, payment: x.payment, paid: x.paid,
          customerName: x.customer.name, mobile: mask(x.customer.mobile), verified: x.customer.verified,
          lines: x.lines.map((l) => ({ name: l.name, qtyMilli: l.qtyMilli, modifiers: l.modifiers.map((m) => m.name), note: l.note, lineTotal: l.lineTotal })),
          address: x.address, distanceKm: x.distanceKm, note: x.note, itemsTotal: x.itemsTotal, deliveryFee: x.deliveryFee, packagingFee: x.packagingFee, total: x.total,
          posBillNo: x.posBillNo, prepMinutes: x.prepMinutes, rider: x.rider, rejectReason: x.rejectReason, reasonText: x.reasonText, placedAt: x.placedAt, updatedAt: r.updated_at };
      });
    const attempts = filter === 'all' || filter === 'failed'
      ? many<{ id: number; at: number; channel: string | null; fulfilment: string | null; payment: string | null; customer_name: string | null; mobile_masked: string | null; total: number | null; code: string; message: string; slug: string; name: string }>(this.db,
        `SELECT a.*, s.slug, s.name FROM order_attempt a JOIN store s ON s.id = a.store_id ${storeId ? 'WHERE a.store_id = ?' : ''} ORDER BY a.at DESC, a.id DESC LIMIT ?`, ...(storeId ? [storeId] : []), limit)
        .map((a) => ({ kind: 'attempt' as const, id: `attempt-${a.id}`, number: null, store: { slug: a.slug, name: a.name }, state: null, label: 'Not placed',
          status: 'failed' as AdminStatus, statusDetail: a.code === 'INTERNAL' ? `Technical error on the hub: ${a.message}` : a.message, errorCode: a.code,
          channel: a.channel, fulfilment: a.fulfilment, payment: a.payment, paid: false, customerName: a.customer_name, mobile: a.mobile_masked, verified: false,
          lines: [], address: null, distanceKm: null, note: null, itemsTotal: null, deliveryFee: null, packagingFee: null, total: a.total,
          posBillNo: null, prepMinutes: null, rider: null, rejectReason: null, reasonText: null, placedAt: a.at, updatedAt: a.at }))
      : [];
    // newest first; at the same moment an attempt counts as later than an order (it came after the hub's last success)
    const all = [...orders, ...attempts].sort((a, b) => b.placedAt - a.placedAt || (a.kind === b.kind ? 0 : a.kind === 'attempt' ? -1 : 1));
    return { orders: all.slice(0, limit) };
  }

  /** Keeps a customer's order attempt that failed before an order existed (offline store, changed price, technical error). Never throws. */
  private recordFailedAttempt(slug: string, body: unknown, e: unknown) {
    try {
      const s = one<{ id: string }>(this.db, 'SELECT id FROM store WHERE slug = ?', slug);
      if (!s) return; // no such store: nothing to show
      const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const cust = (b.customer && typeof b.customer === 'object' ? b.customer : {}) as Record<string, unknown>;
      const pick = (v: unknown, allowed: string[]) => (typeof v === 'string' && allowed.includes(v) ? v : null);
      const mobile = typeof cust.mobile === 'string' ? normaliseMobile(cust.mobile) : '';
      const he = e instanceof HubError ? e : null;
      exec(this.db, 'INSERT INTO order_attempt (store_id, at, channel, fulfilment, payment, customer_name, mobile_masked, total, code, message) VALUES (?,?,?,?,?,?,?,?,?,?)',
        s.id, this.now(), pick(b.channel ?? 'website', ['app', 'website']), pick(b.fulfilment, ['PICKUP', 'DELIVERY']), pick(b.payment, ['COD', 'ONLINE']),
        typeof cust.name === 'string' ? cust.name.slice(0, 60) : null, MOBILE_RE.test(mobile) ? mask(mobile) : null,
        Number.isSafeInteger(b.expectedTotal) ? b.expectedTotal as number : null, he?.code ?? 'INTERNAL', String(he?.message ?? (e as Error)?.message ?? e).slice(0, 300));
    } catch (err) { this.opts.log?.warn('could not record a failed order attempt', String(err)); }
  }

  /** The road-distance service in use (options, or the routingUrl setting), or undefined: straight line x road factor. */
  roadKm(): HubOptions['roadKm'] {
    if (this.opts.roadKm) return this.opts.roadKm;
    const url = this.settings().routingUrl;
    if (!url) return undefined;
    if (this.routing?.url !== url) this.routing = { url, fn: osrmRoadKm(url) };
    return this.routing.fn;
  }

  store(by: { id?: string; slug?: string }): StoreRow {
    const s = by.id ? one<StoreRow>(this.db, 'SELECT * FROM store WHERE id = ?', by.id) : one<StoreRow>(this.db, 'SELECT * FROM store WHERE slug = ?', by.slug ?? '');
    if (!s || s.deleted_at !== null) throw new HubError('NOT_FOUND', 'No such store.', 404);
    return s;
  }
  menu(s: StoreRow): PublishedMenu | null { return s.menu_json ? JSON.parse(s.menu_json) as PublishedMenu : null; }
  /** The menu as one channel sells it (menu sync): items listed for that channel only, sold out where the POS switched them off (menu on/off). */
  /**
   * A channel's menu: its items at its prices, sold out where switched off for it. `at`: also unavailable outside their
   * menu timings then (a new order or the menu shown to guests); left out for orders the platforms already took.
   */
  forChannel(m: PublishedMenu, channel: Order['channel'], at?: number): PublishedMenu {
    // add-ons: those switched off on this channel left out, each at its price here
    const modifierGroups = modifierGroupsFor(m.modifierGroups, channel);
    const groupIds = new Set(modifierGroups.map((g) => g.id));
    return {
      ...m,
      modifierGroups,
      items: m.items
        .filter((i) => i.channels ? i.channels.includes(channel) : channel !== 'ownly')
        .map(({ soldOutOn, ...i }) => ({ ...i, modifierGroupIds: i.modifierGroupIds.filter((g) => groupIds.has(g)), price: i.prices?.[channel] ?? i.price, available: i.available && !(Array.isArray(soldOutOn) && soldOutOn.includes(channel)) && (at === undefined || onTimeAt(i, at)) })),
    };
  }
  /**
   * A channel's menu (forChannel) for one way of ordering on the website or app: items not offered for it are
   * unavailable, and items with their own pickup / delivery price there cost that. The platforms are unchanged.
   */
  forFulfilment(m: PublishedMenu, channel: Order['channel'], f: Fulfilment): PublishedMenu {
    if (!isFulfilmentChannel(channel)) return m;
    return { ...m, items: m.items.map((i) => ({ ...i, price: fulfilmentPriceOf(i, channel, f), available: i.available && offeredFor(i, channel, f) })) };
  }

  // ---------------------------------------------------------------- what a POS publishes

  publishMenu(dev: DeviceRef, m: PublishedMenu) {
    if (!m || typeof m !== 'object' || !Number.isSafeInteger(m.version) || m.version < 1) throw new HubError('VALIDATION', 'The menu needs a version number.');
    if (!Array.isArray(m.items) || !Array.isArray(m.categories) || !Array.isArray(m.modifierGroups) || !m.options || typeof m.roundToRupee !== 'boolean') throw new HubError('VALIDATION', 'The menu is incomplete.');
    for (const i of m.items) if (typeof i.id !== 'string' || typeof i.name !== 'string' || !Number.isSafeInteger(i.price) || i.price < 0 || !Number.isInteger(i.rateBp) || (i.soldOutOn !== undefined && !Array.isArray(i.soldOutOn)) || !validWays(i)) throw new HubError('VALIDATION', 'A menu item is not valid.');
    const svc = checkServiceability(m.serviceability);
    if (!svc.ok) throw new HubError('VALIDATION', 'The serviceability settings are not valid.', 400, { fields: svc.errors });
    const cur = this.store({ id: dev.storeId });
    // a lower version is an older publish arriving late only right after the newer one; later it is a POS whose count is
    // behind (a restored backup, a POS paired again): its menu is the newest, so it is kept, or the shop's changes never arrive
    const at = (cur as StoreRow & { menu_at?: number | null }).menu_at ?? 0;
    if (m.version < cur.menu_version && this.now() - at < 60_000) return { version: cur.menu_version, stale: true };
    exec(this.db, 'UPDATE store SET menu_json = ?, menu_version = ?, name = ?, menu_at = ? WHERE id = ?', JSON.stringify({ ...m, serviceability: svc.value }), m.version, String(m.storeName || cur.name).slice(0, 80), this.now(), dev.storeId);
    const keep = new Set(m.items.map((i) => i.image).filter((x): x is string => typeof x === 'string'));
    for (const r of many<{ name: string }>(this.db, 'SELECT name FROM image WHERE store_id = ?', dev.storeId)) if (!keep.has(r.name)) exec(this.db, 'DELETE FROM image WHERE store_id = ? AND name = ?', dev.storeId, r.name);
    this.bus.emit('menu', dev.storeId);
    return { version: m.version, stale: false };
  }

  // ---------------------------------------------------------------- menu photos

  /** Photos this store already has here (the POS sends only the missing ones). */
  imageNames(dev: DeviceRef): string[] {
    return many<{ name: string }>(this.db, 'SELECT name FROM image WHERE store_id = ?', dev.storeId).map((r) => r.name);
  }

  /** A menu photo from the POS. Its name is the SHA-256 of its bytes, so a wrong or damaged file is refused. */
  putImage(dev: DeviceRef, name: string, dataBase64: unknown) { return this.saveImage(dev.storeId, name, dataBase64); }
  private saveImage(storeId: string, name: string, dataBase64: unknown) {
    const m = /^([0-9a-f]{64})\.(jpg|png|webp)$/.exec(name);
    if (!m) throw new HubError('VALIDATION', 'Unknown photo name.');
    if (typeof dataBase64 !== 'string' || dataBase64.length > 2_000_000) throw new HubError('TOO_LARGE', 'The photo is too large.', 413);
    const bytes = Buffer.from(dataBase64, 'base64');
    if (createHash('sha256').update(bytes).digest('hex') !== m[1]) throw new HubError('VALIDATION', 'The photo does not match its name.');
    const kind = bytes.length < 12 ? null : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg' : bytes.readUInt32BE(0) === 0x89504e47 ? 'png' : bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : null;
    if (kind !== m[2]) throw new HubError('VALIDATION', 'This is not a JPG, PNG or WebP photo.');
    if ((one<{ n: number }>(this.db, 'SELECT COUNT(*) AS n FROM image WHERE store_id = ?', storeId)?.n ?? 0) >= 3000) throw new HubError('TOO_MANY', 'Too many photos for one store.', 409);
    exec(this.db, 'INSERT OR IGNORE INTO image(store_id, name, type, bytes, created_at) VALUES (?,?,?,?,?)', storeId, name, { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[kind], bytes, this.now());
    return { ok: true };
  }

  /** A store's photo for the ordering page. */
  image(slug: string, name: string): { type: string; bytes: Uint8Array } {
    const s = this.store({ slug });
    const r = one<{ type: string; bytes: Uint8Array }>(this.db, 'SELECT type, bytes FROM image WHERE store_id = ? AND name = ?', s.id, name);
    if (!r) throw new HubError('NOT_FOUND', 'Photo not found.', 404);
    return r;
  }

  setStatus(dev: DeviceRef, s: { accepting: boolean; reason?: string | null }) {
    exec(this.db, 'UPDATE store SET accepting = ?, accepting_reason = ?, last_seen_at = ? WHERE id = ?', s.accepting ? 1 : 0, s.accepting ? null : String(s.reason ?? 'Not taking orders right now.').slice(0, 200), this.now(), dev.storeId);
    this.bus.emit('status', dev.storeId);
    return { ok: true };
  }

  // ---------------------------------------------------------------- live streams (store online status)

  streamOpened(storeId: string) {
    this.streams.set(storeId, (this.streams.get(storeId) ?? 0) + 1);
    try { exec(this.db, 'UPDATE store SET last_seen_at = ? WHERE id = ?', this.now(), storeId); } catch { /* hub shutting down: last-seen is not essential */ }
  }
  streamClosed(storeId: string) {
    const n = (this.streams.get(storeId) ?? 1) - 1;
    if (n <= 0) { this.streams.delete(storeId); this.closedAt.set(storeId, this.now()); } else this.streams.set(storeId, n);
  }
  connected(storeId: string): boolean {
    if ((this.streams.get(storeId) ?? 0) > 0) return true;
    const closed = this.closedAt.get(storeId);
    return closed !== undefined && this.now() - closed < this.settings().offlineAfterSec * 1000;
  }

  /** Can this store take an order now (and why not)? */
  availability(s: StoreRow, m: PublishedMenu | null, o: { channel?: 'app' | 'website'; fulfilment?: 'PICKUP' | 'DELIVERY'; payment?: 'ONLINE' | 'COD' } = {}): { open: boolean; reason: string | null } {
    if (!m) return { open: false, reason: 'This store is not taking online orders yet.' };
    if (s.paused_reason) return { open: false, reason: s.paused_reason };
    if (!this.connected(s.id)) return { open: false, reason: 'The store is offline right now. Please try again later.' };
    if (!s.accepting) return { open: false, reason: s.accepting_reason ?? 'The store is not taking orders right now.' };
    if (!isOpen(m.serviceability.hours, this.now())) return { open: false, reason: 'The store is closed now. See the opening hours.' };
    if (o.channel && !m.options.channels[o.channel]) return { open: false, reason: 'Online orders are not available here right now.' };
    if (o.fulfilment === 'PICKUP' && !m.options.fulfilment.pickup) return { open: false, reason: 'This store does not offer pickup right now.' };
    if (o.fulfilment === 'DELIVERY' && (!m.options.fulfilment.delivery || !deliversAnywhere(m.serviceability))) return { open: false, reason: 'This store does not deliver right now.' };
    if (o.payment === 'COD' && !m.options.payments.cod) return { open: false, reason: 'Cash on delivery is not available. Choose online payment.' };
    if (o.payment === 'ONLINE' && (!m.options.payments.online || !this.opts.onlinePayments)) return { open: false, reason: 'Online payment is not available yet. Choose cash on delivery.' };
    return { open: true, reason: null };
  }

  /** What a channel asks for (GET /v1/checks), so an app or page shows the right steps. */
  checksFor(channel: Channel) {
    const c = this.settings().checks;
    return { channel, captcha: c.captcha[channel], otp: c.otp[channel], emailVerification: c.emailVerification[channel], mobileVerification: c.mobileVerification[channel], demoMode: c.demoMode[channel] };
  }

  /** The store page for customer apps. */
  storePublic(slug: string, channel: 'app' | 'website' = 'website') {
    const s = this.store({ slug });
    const full = this.menu(s);
    const m = full ? this.forChannel(full, channel) : null;
    const a = this.availability(s, m);
    const site = readSite(s.website_json); // the published website design
    if (!m) return { slug: s.slug, name: s.name, open: false, reason: a.reason, menu: null, site };
    const sv = m.serviceability;
    return {
      slug: s.slug, name: s.name, open: a.open, reason: a.reason, site,
      // each item says whether it is offered for pickup and for delivery here, and at what price (its own, else `price`)
      menu: {
        version: m.version, categories: m.categories, modifierGroups: m.modifierGroups,
        // outside its menu timings an item is listed unavailable, with when it is served ("07:00–11:00")
        items: m.items.filter((i) => i.available).map((i) => {
          const { rateBp: _r, cessBp: _c, priceIncludesTax: _p, channels: _ch, prices: _pr, soldOutOn: _so, notFor: _nf, fulfilmentPrices: _fp, times: _t, ...rest } = i;
          const served = timesText(i);
          return {
            ...rest,
            available: onTimeAt(i, this.now()), ...(served ? { servedText: served } : {}),
            pickup: offeredFor(i, channel, 'PICKUP'), delivery: offeredFor(i, channel, 'DELIVERY'),
            pickupPrice: fulfilmentPriceOf(i, channel, 'PICKUP'), deliveryPrice: fulfilmentPriceOf(i, channel, 'DELIVERY'),
          };
        }),
      },
      fulfilment: m.options.fulfilment, payments: { cod: m.options.payments.cod, online: m.options.payments.online && Boolean(this.opts.onlinePayments) },
      // mode: 'km' (zones by road distance), 'areas' (drawn on the map: the delivery point must be inside one) or
      // 'pincodes' (the address's PIN code must be listed; send it with the quote)
      delivery: {
        location: sv.location ? { lat: sv.location.lat, lng: sv.location.lng } : null, zones: sv.zones, packagingFee: sv.packagingFee, mode: deliveryMode(sv),
        areas: (sv.areas ?? []).map(({ name, points, deliveryFee, minOrder, freeDeliveryAbove, etaMinutes }) => ({ name, points, deliveryFee, minOrder, freeDeliveryAbove, etaMinutes })),
        pincodeAreas: (sv.pincodeAreas ?? []).map(({ name, pincodes, deliveryFee, minOrder, freeDeliveryAbove, etaMinutes }) => ({ name, pincodes, deliveryFee, minOrder, freeDeliveryAbove, etaMinutes })),
      },
      pickup: sv.pickup, hours: sv.hours, acceptMode: m.options.acceptMode,
      // the security checks for this channel: otp (cash on delivery needs a confirmed mobile), captcha
      checks: (({ otp, captcha, demoMode }) => ({ otp, captcha, demoMode }))(this.checksFor(orderingChannel(channel))),
    };
  }

  /**
   * Prices a cart with fees (for the app before ordering, and when placing). `itemsOnly`: the dishes alone, for the way
   * of ordering chosen, without fees or the delivery area (a basket before the guest has given an address).
   */
  async quote(slug: string, body: { fulfilment: 'PICKUP' | 'DELIVERY'; location?: { lat: number; lng: number } | null; pincode?: string | null; lines: Array<{ itemId: string; qtyMilli: number; modifierIds?: string[]; note?: string | null }>; channel?: 'app' | 'website'; itemsOnly?: boolean }) {
    const s = this.store({ slug });
    const m = this.menu(s);
    if (!m) throw new HubError('STORE_CLOSED', 'This store is not taking online orders yet.', 409);
    const channel = body.channel === 'app' ? 'app' : 'website';
    return this.priceWithFees(this.forChannel(m, channel, this.now()), body, channel);
  }

  private async priceWithFees(channelMenu: PublishedMenu, body: { fulfilment: 'PICKUP' | 'DELIVERY'; location?: { lat: number; lng: number } | null; pincode?: string | null; lines: Array<{ itemId: string; qtyMilli: number; modifierIds?: string[]; note?: string | null }> }, channel: Order['channel']) {
    // an item the store does not offer for this way of ordering (website / app): say so plainly
    const byId = new Map(channelMenu.items.map((i) => [i.id, i]));
    for (const l of body.lines) {
      const i = byId.get(l.itemId);
      if (i && !onTimeAt(i, this.now())) throw new HubError('ITEM_UNAVAILABLE', `${i.name} is served ${timesText(i)} only.`, 409, { itemId: i.id, reason: 'menu_times' });
      if (i && i.available && !offeredFor(i, channel, body.fulfilment)) throw new HubError('ITEM_UNAVAILABLE', `${i.name} is not available for ${body.fulfilment === 'PICKUP' ? 'pickup' : 'delivery'}.`, 409, { itemId: i.id, fulfilment: body.fulfilment });
    }
    const m = this.forFulfilment(channelMenu, channel, body.fulfilment);
    const items = priceOrder(m, body.lines);
    if (!items.ok) throw new HubError(items.reason, items.message, 409, { itemId: items.itemId });
    if ((body as { itemsOnly?: unknown }).itemsOnly === true) return { ...items, distanceKm: null, etaMinutes: null, minOrder: null, menuVersion: m.version };
    let measured: number | null = null;
    const roadKm = this.roadKm();
    if (body.fulfilment === 'DELIVERY' && body.location && m.serviceability.location && roadKm) {
      measured = await roadKm(m.serviceability.location, body.location).catch(() => null);
    }
    const pincode = typeof body.pincode === 'string' ? body.pincode.trim() : null;
    const q = quote(m.serviceability, { fulfilment: body.fulfilment, to: body.location ?? undefined, itemsTotal: items.itemsTotal, measuredRoadKm: measured, pincode });
    if (!q.ok) {
      if (q.reason === 'BELOW_MINIMUM') throw new HubError('BELOW_MINIMUM', `Add items worth Rs ${(q.shortBy! / 100).toFixed(2)} more (minimum order Rs ${(q.minOrder! / 100).toFixed(2)}).`, 409, q);
      if (q.reason === 'OUT_OF_AREA') {
        const where = deliveryMode(m.serviceability) === 'pincodes' ? 'We do not deliver to this PIN code yet.' : q.maxKm ? `Sorry, this address is outside the delivery area (up to ${q.maxKm} km).` : 'Sorry, this address is outside the delivery area.';
        throw new HubError('OUT_OF_AREA', where, 409, q);
      }
      if (q.reason === 'NO_PINCODE') throw new HubError('NO_PINCODE', 'Enter the delivery PIN code to see if we deliver there.', 409, q);
      throw new HubError('NO_DELIVERY', 'This store does not deliver right now.', 409, q);
    }
    const priced = priceOrder(m, body.lines, { delivery: q.deliveryFee, packaging: q.packagingFee });
    if (!priced.ok) throw new HubError(priced.reason, priced.message, 409);
    return { ...priced, distanceKm: q.distanceKm, etaMinutes: q.etaMinutes, minOrder: q.minOrder, menuVersion: m.version };
  }

  // ---------------------------------------------------------------- customer: OTP

  /** An order OTP by SMS. With the captcha on for the channel ("app" | "website"), its answer is checked first. */
  async otpSend(mobileIn: string, o: { channel?: unknown; captchaId?: unknown; captcha?: unknown } = {}) {
    const ch = orderingChannel(o.channel === 'app' ? 'app' : 'website');
    const checks = this.settings().checks;
    if (checks.captcha[ch]) this.captchas.check(o.captchaId, o.captcha);
    const mobile = normaliseMobile(String(mobileIn ?? ''));
    if (!MOBILE_RE.test(mobile)) throw new HubError('VALIDATION', 'Enter a 10-digit mobile number.');
    const now = this.now();
    const row = one<{ sends: number; window_start: number }>(this.db, 'SELECT sends, window_start FROM otp WHERE mobile = ?', mobile);
    const inWindow = row && now - row.window_start < 10 * 60_000;
    if (inWindow && row.sends >= 3) throw new HubError('OTP_LIMIT', 'Too many codes asked for. Try again in 10 minutes.', 429);
    const code = String(randomInt(100000, 1000000));
    exec(this.db, `INSERT INTO otp (mobile, code_hash, expires_at, attempts, sends, window_start) VALUES (?,?,?,0,1,?)
      ON CONFLICT(mobile) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0,
        sends = CASE WHEN ? THEN otp.sends + 1 ELSE 1 END, window_start = CASE WHEN ? THEN otp.window_start ELSE excluded.window_start END`,
      mobile, hash(mobile + code), now + OTP_TTL, now, inWindow ? 1 : 0, inWindow ? 1 : 0);
    await (this.codeSender() ?? (async (m, t) => this.opts.log?.info('OTP (no SMS provider set up)', { mobile: m.slice(0, 2) + '******' + m.slice(-2), text: t.replace(/\d{6}/, '******') })))(mobile, `${code} is your code to confirm your order. It expires in 5 minutes.`, code);
    // demo mode (per channel, admin page) or HUB_DEV_OTP: the code is shown on screen
    return { sent: true, ...(this.devOtpOn() || checks.demoMode[ch] ? { devCode: code } : {}) };
  }

  otpVerify(mobileIn: string, code: string) {
    const mobile = normaliseMobile(String(mobileIn ?? ''));
    const row = one<{ code_hash: string; expires_at: number; attempts: number }>(this.db, 'SELECT code_hash, expires_at, attempts FROM otp WHERE mobile = ?', mobile);
    if (!row || row.expires_at < this.now()) throw new HubError('OTP_EXPIRED', 'The code has expired. Ask for a new one.');
    if (row.attempts >= 5) throw new HubError('OTP_LOCKED', 'Too many wrong codes. Ask for a new one.', 429);
    if (hash(mobile + String(code ?? '').trim()) !== row.code_hash) {
      exec(this.db, 'UPDATE otp SET attempts = attempts + 1 WHERE mobile = ?', mobile);
      throw new HubError('OTP_WRONG', 'That code is not right.');
    }
    exec(this.db, 'DELETE FROM otp WHERE mobile = ?', mobile);
    const token = `otp_${randomBytes(24).toString('base64url')}`;
    exec(this.db, 'INSERT INTO otp_token (token_hash, mobile, expires_at) VALUES (?,?,?)', hash(token), mobile, this.now() + OTP_TOKEN_TTL);
    return { otpToken: token, mobile };
  }

  private verifiedMobile(token: string | null | undefined): string | null {
    if (!token) return null;
    const r = one<{ mobile: string; expires_at: number }>(this.db, 'SELECT mobile, expires_at FROM otp_token WHERE token_hash = ?', hash(token));
    return r && r.expires_at > this.now() ? r.mobile : null;
  }

  // ---------------------------------------------------------------- customer: orders

  async placeOrder(slug: string, body: unknown, idemKey: string | undefined) {
    try { return await this.placeOrderChecked(slug, body, idemKey); } catch (e) { this.recordFailedAttempt(slug, body, e); throw e; }
  }

  private async placeOrderChecked(slug: string, body: unknown, idemKey: string | undefined) {
    const scope = `place:${slug}`;
    const done = idemKey ? this.idemGet(scope, idemKey) : null;
    if (done) return done as { order: Order; accessToken: string };
    const c = checkPlaceOrder(body);
    if (!c.ok) throw new HubError('VALIDATION', Object.values(c.errors)[0]!, 400, { fields: c.errors });
    const req = c.value;
    const s = this.store({ slug });
    const m = this.menu(s);
    const channel = req.channel ?? 'website';
    const a = this.availability(s, m, { channel, fulfilment: req.fulfilment, payment: req.payment });
    if (!a.open) throw new HubError(req.payment === 'ONLINE' && /payment/i.test(a.reason ?? '') ? 'PAYMENT_NOT_AVAILABLE' : 'STORE_CLOSED', a.reason!, 409);
    // security checks for this channel: OTP for cash on delivery; the captcha for an order not confirmed by an OTP
    const checks = this.settings().checks, ch = orderingChannel(channel);
    const verified = this.verifiedMobile(req.otpToken) === req.customer.mobile;
    if (req.payment === 'COD' && checks.otp[ch] && !verified) throw new HubError('OTP_REQUIRED', 'Verify your mobile number with the OTP to pay cash on delivery.', 400);
    if (checks.captcha[ch] && !verified) { const b = body as { captchaId?: unknown; captcha?: unknown }; this.captchas.check(b.captchaId, b.captcha); }
    const priced = await this.priceWithFees(this.forChannel(m!, channel, this.now()), { fulfilment: req.fulfilment, location: req.location, pincode: req.address?.pincode ?? null, lines: req.lines }, channel);
    if (priced.total !== req.expectedTotal) throw new HubError('PRICE_CHANGED', `The total is now Rs ${(priced.total / 100).toFixed(2)}. Please check and order again.`, 409, { total: priced.total, menuVersion: priced.menuVersion });

    const now = this.now();
    const result = tx(this.db, () => {
      const n = one<{ order_counter: number }>(this.db, 'UPDATE store SET order_counter = order_counter + 1 WHERE id = ? RETURNING order_counter', s.id)!.order_counter;
      const id = randomUUID();
      const accessToken = `ord_${randomBytes(24).toString('base64url')}`;
      const manual = m!.options.acceptMode === 'manual';
      const state: OrderState = req.payment === 'COD' ? 'SENT_TO_STORE' : 'PAYMENT_PENDING';
      const order: Order = {
        id, number: `${channel === 'app' ? 'A' : 'W'}-${n}`, storeId: s.id, channel, state, fulfilment: req.fulfilment, payment: req.payment, paid: false,
        customer: { name: req.customer.name ?? null, mobile: req.customer.mobile, verified },
        address: req.address ?? null, lines: priced.lines, note: req.note ?? null,
        itemsTotal: priced.itemsTotal, deliveryFee: priced.deliveryFee, packagingFee: priced.packagingFee, total: priced.total,
        distanceKm: priced.distanceKm, location: req.location ?? null, prepMinutes: null, etaAt: null,
        menuVersion: m!.version, placedAt: now, acceptBy: state === 'SENT_TO_STORE' && manual ? now + m!.options.acceptTimeoutMin * 60_000 : null,
        rider: null, posBillNo: null, rejectReason: null, reasonText: null,
      };
      exec(this.db, 'INSERT INTO orders (id, store_id, number, state, data_json, access_hash, accept_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        id, s.id, order.number, state, JSON.stringify(order), hash(accessToken), order.acceptBy, now, now);
      const evs = state === 'SENT_TO_STORE' ? [this.addEvent(s.id, id, 'order.created', { order })] : [];
      const out = { order, accessToken };
      if (idemKey) this.idemPut(scope, idemKey, 201, out);
      return { out, evs };
    });
    for (const ev of result.evs) this.bus.emit('pos', s.id, ev);
    this.emitCustomer(result.out.order);
    return result.out;
  }

  /** The answer already given to this order request (same idempotency key at this store), or null. */
  placedBefore(slug: string, idemKey: string | undefined): { order: Order; accessToken: string } | null {
    return idemKey ? this.idemGet(`place:${slug}`, idemKey) as { order: Order; accessToken: string } | null : null;
  }

  orderForCustomer(id: string, token: string | undefined): Order {
    const r = one<OrderRow>(this.db, 'SELECT * FROM orders WHERE id = ?', id);
    if (!r || !token || hash(token) !== r.access_hash) throw new HubError('NOT_FOUND', 'Order not found.', 404);
    return JSON.parse(r.data_json) as Order;
  }

  cancelByCustomer(id: string, token: string | undefined, reasonText?: string | null) {
    const o = this.orderForCustomer(id, token);
    return this.move(o.storeId, id, 'CANCELLED', 'customer', { reasonText: reasonText ? String(reasonText).slice(0, 200) : 'Cancelled by the customer' });
  }

  // ---------------------------------------------------------------- Swiggy / Zomato orders (src/urbanpiper.ts)

  /**
   * A platform order, already priced: straight to the store (the platform has taken the customer's payment or cash
   * arrangement). onSaved runs in the same transaction: the caller records the platform's order id there, so a repeated
   * webhook can never make a second order.
   */
  createExternalOrder(storeId: string, f: Pick<Order, 'fulfilment' | 'payment' | 'paid' | 'customer' | 'address' | 'lines' | 'note' | 'itemsTotal' | 'deliveryFee' | 'packagingFee' | 'total' | 'location'> & { external: ExternalOrder }, onSaved: (orderId: string) => void): Order {
    const s = this.store({ id: storeId });
    const m = this.menu(s);
    const now = this.now();
    const res = tx(this.db, () => {
      const n = one<{ order_counter: number }>(this.db, 'UPDATE store SET order_counter = order_counter + 1 WHERE id = ? RETURNING order_counter', s.id)!.order_counter;
      const id = randomUUID();
      const manual = f.external.platform === 'ownly' || m?.options.acceptMode !== 'auto';
      const order: Order = {
        id, number: `${{ swiggy: 'S', zomato: 'Z', ownly: 'O' }[f.external.platform]}-${n}`, storeId: s.id, channel: f.external.platform, state: 'SENT_TO_STORE',
        fulfilment: f.fulfilment, payment: f.payment, paid: f.paid, customer: f.customer, address: f.address, lines: f.lines, note: f.note,
        itemsTotal: f.itemsTotal, deliveryFee: f.deliveryFee, packagingFee: f.packagingFee, total: f.total, distanceKm: null, location: f.location,
        prepMinutes: null, etaAt: null, menuVersion: m?.version ?? 0, placedAt: now, acceptBy: manual ? now + (m?.options.acceptTimeoutMin ?? 5) * 60_000 : null,
        rider: null, posBillNo: null, rejectReason: null, reasonText: null, external: f.external,
      };
      exec(this.db, 'INSERT INTO orders (id, store_id, number, state, data_json, access_hash, accept_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        id, s.id, order.number, order.state, JSON.stringify(order), hash(randomBytes(24).toString('base64url')), order.acceptBy, now, now);
      onSaved(id);
      return { order, ev: this.addEvent(s.id, id, 'order.created', { order }) };
    });
    this.bus.emit('pos', s.id, res.ev);
    return res.order;
  }

  /** The platform moved its order on (cancelled, picked up by its rider, delivered). False when that step does not apply now. */
  aggregatorMove(storeId: string, orderId: string, to: OrderState, patch: Partial<Order> = {}): boolean {
    try { this.move(storeId, orderId, to, 'aggregator', patch); return true; } catch (e) { if (e instanceof HubError && e.code === 'BAD_TRANSITION') return false; throw e; }
  }

  /** The platform's rider (name, phone) and how far it got, for the ODS. */
  setRider(storeId: string, orderId: string, rider: Rider | null, riderStatus: string | null) {
    const ev = tx(this.db, () => {
      const r = one<OrderRow>(this.db, 'SELECT * FROM orders WHERE id = ? AND store_id = ?', orderId, storeId);
      if (!r) throw new HubError('NOT_FOUND', 'Order not found.', 404);
      const o = JSON.parse(r.data_json) as Order;
      exec(this.db, 'UPDATE orders SET data_json = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...o, rider }), this.now(), orderId);
      return this.addEvent(storeId, orderId, 'order.rider', { orderId, rider, riderStatus });
    });
    this.bus.emit('pos', storeId, ev);
  }

  /** A message for the store about one order (shown on the ODS). */
  addNotice(storeId: string, orderId: string, text: string) {
    const ev = this.addEvent(storeId, orderId, 'order.notice', { orderId, text: text.slice(0, 300) });
    this.bus.emit('pos', storeId, ev);
  }

  order(orderId: string): Order | null {
    const r = one<{ data_json: string }>(this.db, 'SELECT data_json FROM orders WHERE id = ?', orderId);
    return r ? JSON.parse(r.data_json) as Order : null;
  }

  // ---------------------------------------------------------------- POS actions

  eventsSince(storeId: string, afterSeq: number): PosEvent[] {
    return many<{ seq: number; data_json: string }>(this.db, 'SELECT seq, data_json FROM event WHERE store_id = ? AND seq > ? ORDER BY seq LIMIT 500', storeId, afterSeq)
      .map((r) => ({ ...JSON.parse(r.data_json), seq: r.seq }) as PosEvent);
  }

  openOrders(dev: DeviceRef): Order[] {
    return many<{ data_json: string }>(this.db, `SELECT data_json FROM orders WHERE store_id = ? AND state IN (${OPEN_STATES}) ORDER BY created_at`, dev.storeId)
      .map((r) => JSON.parse(r.data_json) as Order);
  }

  posAction(dev: DeviceRef, orderId: string, action: 'received' | 'accept' | 'reject' | 'state', body: Record<string, unknown>, idemKey: string | undefined) {
    if (!idemKey) throw new HubError('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key with every change.', 400);
    const scope = `pos:${dev.storeId}`;
    const done = this.idemGet(scope, idemKey);
    if (done) return done;
    const r = one<OrderRow>(this.db, 'SELECT * FROM orders WHERE id = ? AND store_id = ?', orderId, dev.storeId);
    if (!r) throw new HubError('NOT_FOUND', 'Order not found.', 404);
    let out: unknown;
    if (action === 'received') {
      // several counters may confirm; only the first moves the order
      out = r.state === 'SENT_TO_STORE' ? this.move(dev.storeId, orderId, 'RECEIVED', 'pos', {}) : { orderId, state: r.state };
    } else if (action === 'accept') {
      const prep = Number(body.prepMinutes), bill = String(body.posBillNo ?? '');
      if (!Number.isInteger(prep) || prep < 1 || prep > 180) throw new HubError('VALIDATION', 'Preparation time must be 1 to 180 minutes.');
      if (!bill || bill.length > 40) throw new HubError('VALIDATION', 'The POS bill number is missing.');
      out = this.move(dev.storeId, orderId, 'ACCEPTED', 'pos', { prepMinutes: prep, posBillNo: bill });
    } else if (action === 'reject') {
      const reason = String(body.reason ?? '') as RejectReason;
      if (!(REJECT_REASONS as readonly string[]).includes(reason)) throw new HubError('VALIDATION', 'Choose a reason.');
      out = this.move(dev.storeId, orderId, 'REJECTED', 'pos', { rejectReason: reason, reasonText: body.reasonText ? String(body.reasonText).slice(0, 200) : null });
    } else {
      const to = String(body.to ?? '') as OrderState;
      if (!['PREPARING', 'READY', 'OUT_FOR_DELIVERY', 'DELIVERED', 'PICKED_UP', 'CANCELLED'].includes(to)) throw new HubError('VALIDATION', 'Unknown order step.');
      let rider: Rider | null = null;
      if (to === 'OUT_FOR_DELIVERY') {
        const rd = (body.rider ?? {}) as Record<string, unknown>;
        if (typeof rd.name !== 'string' || !rd.name.trim() || rd.name.length > 60) throw new HubError('VALIDATION', 'Enter the rider name.');
        rider = { name: rd.name.trim(), phone: typeof rd.phone === 'string' && rd.phone.trim() ? rd.phone.trim().slice(0, 15) : null };
      }
      if (to === 'CANCELLED' && !(typeof body.reasonText === 'string' && body.reasonText.trim())) throw new HubError('VALIDATION', 'Give a reason for cancelling.');
      out = this.move(dev.storeId, orderId, to, 'pos', { ...(rider ? { rider } : {}), ...(to === 'CANCELLED' ? { reasonText: String(body.reasonText).slice(0, 200) } : {}) });
    }
    this.idemPut(scope, idemKey, 200, out);
    return out;
  }

  /** One state change, checked against the contract, saved with its events in one transaction, then pushed live. */
  private move(storeId: string, orderId: string, to: OrderState, by: 'pos' | 'customer' | 'hub' | 'aggregator', patch: Partial<Order>) {
    const res = tx(this.db, () => {
      const r = one<OrderRow>(this.db, 'SELECT * FROM orders WHERE id = ? AND store_id = ?', orderId, storeId);
      if (!r) throw new HubError('NOT_FOUND', 'Order not found.', 404);
      const o = JSON.parse(r.data_json) as Order;
      const facts: OrderFacts = { fulfilment: o.fulfilment, payment: o.payment, deliveredBy: o.external?.deliveredBy };
      const ok = canTransition(facts, r.state, to, by);
      if (!ok.ok) throw new HubError('BAD_TRANSITION', ok.reason, 409, { state: r.state });
      const now = this.now();
      const next: Order = { ...o, ...patch, state: to };
      if (to === 'ACCEPTED' && typeof patch.prepMinutes === 'number') next.etaAt = now + patch.prepMinutes * 60_000;
      const keepTimer = to === 'RECEIVED';
      next.acceptBy = keepTimer ? o.acceptBy : null;
      if (!o.external && needsRefund({ ...facts, paid: o.paid }, to)) this.opts.log?.warn('refund needed (online payments: phase 3)', { order: o.number });
      exec(this.db, 'UPDATE orders SET state = ?, data_json = ?, accept_by = ?, updated_at = ? WHERE id = ?', to, JSON.stringify(next), next.acceptBy, now, orderId);
      const type = to === 'AUTO_REJECTED' ? 'order.auto_rejected' : (by === 'customer' || by === 'aggregator') && to === 'CANCELLED' ? 'order.cancelled' : 'order.updated';
      const data = type === 'order.cancelled' ? { orderId, by, reasonText: next.reasonText } : type === 'order.auto_rejected' ? { orderId } : { orderId, state: to, by: by === 'aggregator' ? 'aggregator' : 'pos' };
      const ev = this.addEvent(storeId, orderId, type, data);
      if (next.external?.platform === 'ownly') this.bus.emit('moving', next, by);
      return { next, ev, from: r.state };
    });
    this.bus.emit('pos', storeId, res.ev);
    this.bus.emit('moved', storeId, res.next, by, res.from);
    this.emitCustomer(res.next);
    return { orderId, state: res.next.state, order: res.next };
  }

  /** Timers: unanswered orders are auto-rejected (manual mode, F7); unpaid online orders expire. */
  sweep(): number {
    const now = this.now();
    let n = 0;
    for (const r of many<{ id: string; store_id: string }>(this.db, "SELECT id, store_id FROM orders WHERE state IN ('SENT_TO_STORE','RECEIVED') AND accept_by IS NOT NULL AND accept_by <= ?", now)) {
      try { this.move(r.store_id, r.id, 'AUTO_REJECTED', 'hub', { reasonText: 'The store did not answer in time.' }); n++; } catch { /* accepted meanwhile */ }
    }
    for (const r of many<{ id: string; store_id: string }>(this.db, "SELECT id, store_id FROM orders WHERE state = 'PAYMENT_PENDING' AND created_at <= ?", now - PAYMENT_TTL)) {
      try { this.move(r.store_id, r.id, 'PAYMENT_FAILED', 'hub', {}); n++; } catch { /* paid meanwhile */ }
    }
    exec(this.db, 'DELETE FROM order_attempt WHERE at < ?', now - ATTEMPT_DAYS * 86_400_000);
    this.accounts.sweep();
    // the Free plan: free keys ending get a new free key (src/licences.ts), every 10 minutes
    if (now - this.freeSweptAt >= 10 * 60_000) {
      this.freeSweptAt = now;
      try {
        const made = this.licences.sweepFree();
        if (made) this.opts.log?.info('free plan keys made', { made });
      } catch (e) { this.opts.log?.warn('free plan sweep failed', String(e)); }
    }
    return n;
  }
  private freeSweptAt = 0;

  // ---------------------------------------------------------------- helpers

  private addEvent(storeId: string, orderId: string | null, type: PosEvent['type'], data: Record<string, unknown>): PosEvent {
    const at = this.now();
    const body = { type, at, ...data };
    const seq = Number(exec(this.db, 'INSERT INTO event (store_id, order_id, type, data_json, at) VALUES (?,?,?,?,?)', storeId, orderId, type, JSON.stringify(body), at).lastInsertRowid);
    return { ...body, seq } as unknown as PosEvent;
  }
  private emitCustomer(o: Order) {
    const ev: CustomerEvent = { seq: Date.now(), type: 'order.state', at: this.now(), orderId: o.id, state: o.state, label: label(o.state), etaMinutes: o.etaAt ? Math.max(0, Math.round((o.etaAt - this.now()) / 60_000)) : null, rider: o.rider };
    this.bus.emit('customer', o.id, ev);
  }
  private idemGet(scope: string, key: string): unknown | null {
    const r = one<{ response_json: string }>(this.db, 'SELECT response_json FROM idem WHERE scope = ? AND key = ?', scope, key);
    return r ? JSON.parse(r.response_json) : null;
  }
  private idemPut(scope: string, key: string, status: number, body: unknown) {
    exec(this.db, 'INSERT OR IGNORE INTO idem (scope, key, status, response_json, at) VALUES (?,?,?,?,?)', scope, key, status, JSON.stringify(body), this.now());
  }
}
