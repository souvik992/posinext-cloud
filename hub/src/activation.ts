import { randomInt, randomUUID } from 'node:crypto';
import { normaliseHardwareId } from '../../packages/licensing/src/index.ts';
import { exec, hash, many, one, tx } from './db.ts';
import { HubError } from './hub.ts';
import type { Hub } from './hub.ts';
import { FREE_DAYS } from './licences.ts';
import type { Grant } from './licences.ts';
import { PRODUCTS, productOf, type ProductCode } from './products.ts';
import type { Support } from './support.ts';

/**
 * Activating a product's Windows app (DinePOS or quickPOS) from its licence settings (P7-03, P8-02; ADR-0007). The
 * app's server sends the account's email and password, the PC's hardware id and the product:
 *   trial   a 30-day trial key with every feature, once per product per account, per PC, per email and per mobile (trial_claim)
 *   signin  the key this account already has for this PC and product (a reinstall, a paid plan, an approved Free plan)
 * The Free plan (since 2026-11-30): nothing moves to it by itself. When the trial (or a plan) has ended, the PC stops
 * until the customer chooses a plan or presses "Request free licence" in the app (requestFree): that opens a support
 * ticket, and the Free key is made only when we approve it on the admin page (approveFree). The app then gets it with
 * "Sign in", or by itself through the outlet's licence slot when the PC is linked.
 * The first activation makes the account's store for that PC and, when asked, pairs the outlet with this cloud (the
 * device key), so later renewals reach it through GET /v1/pos/licence.
 */

export const TRIAL_DAYS = 30;

export interface ActivateInput { email?: unknown; password?: unknown; hardwareId?: unknown; outletName?: unknown; mode?: unknown; link?: unknown; product?: unknown }
export interface Activation {
  kind: Grant['kind'];
  product: ProductCode;
  key: string;
  expiresAt: number;
  store: { slug: string; name: string };
  /** Only when `link` was asked: the outlet's key for this cloud (sales sync, renewals). Shown once. */
  deviceKey: string | null;
}

export type FreeRequestStatus = 'pending' | 'approved' | 'declined';
/** A "Request free licence" from a POS app, as the admin page shows it. */
export interface FreeRequest {
  id: string; status: FreeRequestStatus; product: ProductCode; hardwareId: string; outletName: string; createdAt: number;
  decidedAt: number | null; decidedBy: string | null; reason: string | null;
  account: { id: string; name: string; email: string; phone: string };
  ticket: { id: string; number: number } | null;
  /** The account's bills over the last 365 days against the Free plan's limit (paise). */
  sales: { salesPaise: number; limitPaise: number; eligible: boolean };
  /** Other PCs of the account with a live key for this product (the Free plan is one PC). */
  otherLivePcs: number;
}
interface FreeRequestRow {
  id: string; account_id: string; user_id: string; hardware_id: string; product: ProductCode; outlet_name: string; status: FreeRequestStatus;
  ticket_id: string | null; created_at: number; decided_at: number | null; decided_by: string | null; reason: string | null; grant_id: string | null;
}

/** A trial claim's fingerprint. DinePOS claims keep the form they had before products existed, so they still count. */
const claimHash = (product: ProductCode, kind: string, value: string) =>
  hash(product === 'fine_dine' ? `trial-claim:${kind}:${value}` : `trial-claim:${product}:${kind}:${value}`);

const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;

export class Activations {
  private hub: Hub;
  private support: Support | undefined;
  constructor(hub: Hub, support?: Support) {
    this.hub = hub;
    this.support = support;
    exec(hub.db, `CREATE TABLE IF NOT EXISTS trial_claim (value_hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('hardware','email','phone')),
      account_id TEXT NOT NULL REFERENCES account(id), grant_id TEXT NOT NULL REFERENCES licence_grant(id), claimed_at INTEGER NOT NULL)`);
    const cols = new Set((hub.db.prepare('PRAGMA table_info(trial_claim)').all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols.has('product')) exec(hub.db, "ALTER TABLE trial_claim ADD COLUMN product TEXT NOT NULL DEFAULT 'fine_dine'");
    exec(hub.db, `CREATE TABLE IF NOT EXISTS free_request (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES account(id), user_id TEXT NOT NULL REFERENCES account_user(id),
      hardware_id TEXT NOT NULL, product TEXT NOT NULL, outlet_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','approved','declined')), ticket_id TEXT REFERENCES ticket(id),
      created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, reason TEXT, grant_id TEXT REFERENCES licence_grant(id))`);
    exec(hub.db, 'CREATE INDEX IF NOT EXISTS free_request_status ON free_request(status, created_at)');
    exec(hub.db, 'CREATE INDEX IF NOT EXISTS free_request_ticket ON free_request(ticket_id)');
  }

  /** The signed-in account behind an app's request (activation or a free licence request), checked the same way. */
  private async who(input: ActivateInput) {
    const user = await this.hub.accounts.checkLogin(input.email, input.password);
    const hardwareId = normaliseHardwareId(input.hardwareId);
    if (!hardwareId) throw new HubError('VALIDATION', 'This PC’s hardware id was not sent correctly.', 400);
    const product = productOf(input.product);
    if (!product) throw new HubError('VALIDATION', 'This app is not one PosiNext Cloud knows. Update it, or contact us.', 400);
    const app = PRODUCTS[product].app;
    const outletName = String(input.outletName ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || `${app} outlet`;
    const account = one<{ id: string; name: string; phone: string; status: string }>(this.hub.db, 'SELECT id, name, phone, status FROM account WHERE id = ?', user.account_id)!;
    if (account.status === 'suspended' || account.status === 'closed') throw new HubError('ACCOUNT_CLOSED', 'This account is not active. Please contact us.', 403);
    return { user, hardwareId, product, app, outletName, account };
  }

  /** The newest key this account has for this PC and product that has not ended (not a browser demo). */
  private liveKey(accountId: string, hardwareId: string, product: ProductCode) {
    return one<{ id: string; kind: Grant['kind'] }>(this.hub.db, `SELECT id, kind FROM licence_grant WHERE account_id = ? AND hardware_id = ? AND product = ?
      AND revoked_at IS NULL AND expires_at > ? AND kind != 'demo' ORDER BY expires_at DESC LIMIT 1`, accountId, hardwareId, product, this.hub.now());
  }

  async activate(input: ActivateInput): Promise<Activation> {
    const { user, hardwareId, product, app, outletName, account } = await this.who(input);
    const mode = input.mode === 'trial' ? 'trial' : 'signin';
    const free = !!PRODUCTS[product].freeSeats;
    const next = free ? 'Press “Request free licence” to ask for the Free plan, or choose a plan in your account at portal.posinext.com' : 'Choose a plan in your account at portal.posinext.com';

    // a reinstall, a paid key made in the portal, or an approved Free plan
    const existing = this.liveKey(account.id, hardwareId, product);
    if (existing) return this.answer(this.hub.licences.get(existing.id)!, input.link === true, outletName);
    // the account had keys for this product before (its trial, or a plan, has ended); a trial reset by the admin (revoked) starts again
    const hadKeys = one(this.hub.db, "SELECT 1 FROM licence_grant WHERE account_id = ? AND product = ? AND kind != 'demo' AND revoked_at IS NULL", account.id, product);
    if (mode === 'signin') {
      if (hadKeys) throw new HubError('NO_LICENCE', `This account has no live ${app} licence for this PC: its free trial or plan has ended. ${next}.`, 404, { freeLicence: free });
      throw new HubError('NO_LICENCE', `This account has no ${app} licence for this PC yet. Start the free trial, or choose a plan in your account at portal.posinext.com.`, 404);
    }

    const claims: Array<[string, string]> = [['hardware', hardwareId], ['email', user.email], ['phone', account.phone]];
    const taken = hadKeys ? ['account'] : claims.find(([k, v]) => one(this.hub.db, 'SELECT 1 FROM trial_claim WHERE value_hash = ?', claimHash(product, k, v)));
    if (taken) {
      const what = taken[0] === 'account' ? 'This account has' : taken[0] === 'hardware' ? 'This PC has' : taken[0] === 'email' ? 'This email has' : 'This mobile number has';
      throw new HubError('TRIAL_USED', `${what} already had its free 30-day ${app} trial. ${next}, or contact us.`, 409, { claim: taken[0], freeLicence: free });
    }
    const storeId = this.storeFor(account.id, hardwareId, product, outletName);
    const grant = tx(this.hub.db, () => {
      // every feature for 30 days: a trial key carries no plan limits (only the Free plan's key says plan:free)
      const g = this.hub.licences.issue({ storeId, accountId: account.id, hardwareId, kind: 'trial', days: TRIAL_DAYS, seats: PRODUCTS[product].trialSeats, licensee: account.name, by: `account:${user.email}`, product });
      for (const [k, v] of claims) {
        exec(this.hub.db, 'INSERT INTO trial_claim (value_hash, kind, account_id, grant_id, claimed_at, product) VALUES (?,?,?,?,?,?)', claimHash(product, k, v), k, account.id, g.id, this.hub.now(), product);
      }
      if (account.status === 'new') exec(this.hub.db, "UPDATE account SET status = 'trial' WHERE id = ?", account.id);
      return g;
    });
    return this.answer(grant, input.link === true, outletName);
  }

  // ---------------------------------------------------------------- the Free plan, on request (2026-11-30)

  /**
   * "Request free licence" in the app: a support ticket for the account (the customer gets its number by email, the
   * support inbox is told) and a pending request the admin page approves or declines. Asking again while one is
   * pending returns that one. Refused when this PC already has a paid, manual or Free key.
   */
  async requestFree(input: ActivateInput): Promise<{ ticket: number | null; status: FreeRequestStatus; again: boolean }> {
    const { user, hardwareId, product, app, outletName, account } = await this.who(input);
    if (!PRODUCTS[product].freeSeats) throw new HubError('NO_FREE_PLAN', `${app} has no Free plan. Choose a plan in your account at portal.posinext.com.`, 409);
    const live = this.liveKey(account.id, hardwareId, product);
    if (live && live.kind !== 'trial') throw new HubError('ALREADY_LICENSED', `This PC already has a ${app} licence. Press “Sign in” to install it.`, 409);
    const pending = one<FreeRequestRow>(this.hub.db, "SELECT * FROM free_request WHERE account_id = ? AND hardware_id = ? AND product = ? AND status = 'pending'", account.id, hardwareId, product);
    if (pending) return { ticket: this.ticketNumber(pending.ticket_id), status: 'pending', again: true };

    const sales = this.hub.licences.freeSales(account.id);
    const others = this.otherLivePcs(account.id, hardwareId, product);
    const id = randomUUID();
    exec(this.hub.db, "INSERT INTO free_request (id, account_id, user_id, hardware_id, product, outlet_name, status, created_at) VALUES (?,?,?,?,?,?,'pending',?)",
      id, account.id, user.id, hardwareId, product, outletName, this.hub.now());
    let ticket: number | null = null;
    if (this.support) {
      const body = [
        `Please give this PC the ${app} Free plan.`, '',
        `Business:     ${account.name}`, `Signed in as: ${user.email}`, `Mobile:       ${account.phone || '-'}`,
        `Product:      ${app} (${PRODUCTS[product].name})`, `Outlet:       ${outletName}`, `PC:           ${hardwareId}`,
        `Live key now: ${live ? `${live.kind} (until ${new Date(this.hub.licences.get(live.id)!.expiresAt).toISOString().slice(0, 10)})` : 'none'}`,
        `Sales, last 365 days: ${rupees(sales.salesPaise)} of the ${rupees(sales.limitPaise)} Free plan limit${sales.eligible ? '' : ' (ABOVE THE LIMIT)'}`,
        `Other PCs with a live ${app} key: ${others}${others ? ' (the Free plan is for one PC)' : ''}`, '',
        'Approve or decline on the admin page: Support, this ticket.',
      ].join('\n');
      const t = await this.support.fromPos({ accountId: account.id, userId: user.id, product, subject: `Free licence request: ${app}, ${outletName}`, body });
      exec(this.hub.db, 'UPDATE free_request SET ticket_id = ? WHERE id = ?', t.id, id);
      ticket = t.number;
    }
    return { ticket, status: 'pending', again: false };
  }

  /** The admin page: requests waiting first, then the latest decided ones. */
  freeRequests(): FreeRequest[] {
    return many<FreeRequestRow>(this.hub.db, "SELECT * FROM free_request ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 200").map((r) => this.view(r));
  }

  /** The request behind a ticket, if it is one (the admin page shows Approve and Decline on it). */
  freeRequestForTicket(ticketId: string): FreeRequest | null {
    const r = one<FreeRequestRow>(this.hub.db, 'SELECT * FROM free_request WHERE ticket_id = ? ORDER BY created_at DESC LIMIT 1', ticketId);
    return r ? this.view(r) : null;
  }

  /**
   * Approve: a Free key (FREE_DAYS, the product's free seats, plan:free) for that PC, in its outlet's slot, so a linked
   * PC gets it by itself within the hour and any PC gets it with "Sign in". The ticket gets our answer (emailed) and is closed.
   */
  async approveFree(id: string, by = 'admin'): Promise<FreeRequest> {
    const r = this.pendingRequest(id);
    const account = one<{ name: string; status: string }>(this.hub.db, 'SELECT name, status FROM account WHERE id = ?', r.account_id)!;
    if (account.status === 'suspended' || account.status === 'closed' || account.status === 'deleted') throw new HubError('ACCOUNT_CLOSED', 'This account is not active.', 409);
    const app = PRODUCTS[r.product].app;
    const storeId = this.storeFor(r.account_id, r.hardware_id, r.product, r.outlet_name);
    tx(this.hub.db, () => {
      const g = this.hub.licences.issue({ storeId, accountId: r.account_id, hardwareId: r.hardware_id, kind: 'free', days: FREE_DAYS, seats: PRODUCTS[r.product].freeSeats!, licensee: account.name, by: `${by}:free-request`, product: r.product });
      exec(this.hub.db, "UPDATE free_request SET status = 'approved', decided_at = ?, decided_by = ?, grant_id = ? WHERE id = ?", this.hub.now(), by, g.id, id);
    });
    if (r.ticket_id && this.support) {
      await this.support.adminReply(r.ticket_id, { close: true, name: 'PosiNext team', body: [
        `Good news: your ${app} Free plan is approved for the PC ${r.hardware_id} (${r.outlet_name}).`, '',
        `If the PC is linked to PosiNext Cloud it installs by itself within the hour. Or open ${app}, go to Settings › Licence, sign in with this account and press “Sign in”.`, '',
        'The Free plan is for one billing PC and businesses billing up to ₹12 lakh a year. It renews by itself.',
      ].join('\n') });
    }
    return this.view(one<FreeRequestRow>(this.hub.db, 'SELECT * FROM free_request WHERE id = ?', id)!);
  }

  /** Decline, with the reason the customer is told (emailed on the ticket, which is closed). */
  async declineFree(id: string, reason: unknown, by = 'admin'): Promise<FreeRequest> {
    const r = this.pendingRequest(id);
    const why = String(reason ?? '').replace(/\r\n/g, '\n').trim().slice(0, 1000);
    exec(this.hub.db, "UPDATE free_request SET status = 'declined', decided_at = ?, decided_by = ?, reason = ? WHERE id = ?", this.hub.now(), by, why || null, id);
    if (r.ticket_id && this.support) {
      const app = PRODUCTS[r.product].app;
      await this.support.adminReply(r.ticket_id, { close: true, name: 'PosiNext team', body: [
        `We could not give the PC ${r.hardware_id} the ${app} Free plan.`, ...(why ? ['', why] : []), '',
        'You can choose a plan in your account at portal.posinext.com. Reply to this email if you have a question.',
      ].join('\n') });
    }
    return this.view(one<FreeRequestRow>(this.hub.db, 'SELECT * FROM free_request WHERE id = ?', id)!);
  }

  private pendingRequest(id: string): FreeRequestRow {
    const r = one<FreeRequestRow>(this.hub.db, 'SELECT * FROM free_request WHERE id = ?', id);
    if (!r) throw new HubError('NOT_FOUND', 'No such free licence request.', 404);
    if (r.status !== 'pending') throw new HubError('ALREADY_DECIDED', `This request was already ${r.status}.`, 409);
    return r;
  }

  private ticketNumber(ticketId: string | null): number | null {
    return ticketId ? one<{ number: number }>(this.hub.db, 'SELECT number FROM ticket WHERE id = ?', ticketId)?.number ?? null : null;
  }

  private otherLivePcs(accountId: string, hardwareId: string, product: ProductCode): number {
    return one<{ n: number }>(this.hub.db, `SELECT COUNT(DISTINCT hardware_id) AS n FROM licence_grant WHERE account_id = ? AND product = ? AND hardware_id != ?
      AND revoked_at IS NULL AND kind != 'demo' AND expires_at > ?`, accountId, product, hardwareId, this.hub.now())!.n;
  }

  private view(r: FreeRequestRow): FreeRequest {
    const a = one<{ id: string; name: string; phone: string }>(this.hub.db, 'SELECT id, name, phone FROM account WHERE id = ?', r.account_id)!;
    const email = one<{ email: string }>(this.hub.db, 'SELECT email FROM account_user WHERE id = ?', r.user_id)?.email ?? '';
    const t = r.ticket_id ? one<{ id: string; number: number }>(this.hub.db, 'SELECT id, number FROM ticket WHERE id = ?', r.ticket_id) : undefined;
    return {
      id: r.id, status: r.status, product: r.product, hardwareId: r.hardware_id, outletName: r.outlet_name, createdAt: r.created_at,
      decidedAt: r.decided_at, decidedBy: r.decided_by, reason: r.reason,
      account: { id: a.id, name: a.name, email, phone: a.phone }, ticket: t ?? null,
      sales: this.hub.licences.freeSales(r.account_id), otherLivePcs: this.otherLivePcs(r.account_id, r.hardware_id, r.product),
    };
  }

  /**
   * Admin: lets the 30-day trial be started again (testing, or a customer we agree to give a second trial). For the account
   * of `email` (and/or one PC by its hardware id), for one product or both: its unexpired trial keys are revoked (keys are
   * never deleted; the app then finds no key on sign-in) and its trial claims (that email, mobile and PCs; the PC given)
   * are removed, so the next "Start 30-day free trial" makes a new trial. Paid and manual keys are not touched.
   */
  resetTrial(input: { email?: unknown; hardwareId?: unknown; product?: unknown }): { revokedKeys: number; clearedClaims: number; products: ProductCode[] } {
    const email = String(input.email ?? '').trim().toLowerCase();
    const hw = input.hardwareId ? normaliseHardwareId(String(input.hardwareId)) : null;
    if (input.hardwareId && !hw) throw new HubError('VALIDATION', 'That is not a hardware id (like AB12-CD34-EF56-7890).', 400, { fields: { hardwareId: 'Not a hardware id.' } });
    if (!email && !hw) throw new HubError('VALIDATION', 'Give the account email, the PC hardware id, or both.', 400);
    const products: ProductCode[] = input.product ? [productOf(input.product) ?? (() => { throw new HubError('VALIDATION', 'Unknown product.', 400); })()] : (Object.keys(PRODUCTS) as ProductCode[]);
    const user = email ? one<{ account_id: string; email: string }>(this.hub.db, 'SELECT account_id, email FROM account_user WHERE email = ?', email) : undefined;
    if (email && !user) throw new HubError('NOT_FOUND', `No account with the email ${email}.`, 404);
    const phone = user ? one<{ phone: string }>(this.hub.db, 'SELECT phone FROM account WHERE id = ?', user.account_id)?.phone : undefined;
    let revokedKeys = 0, clearedClaims = 0;
    tx(this.hub.db, () => {
      for (const product of products) {
        const where: string[] = [], args: unknown[] = [];
        if (user) { where.push('account_id = ?'); args.push(user.account_id); }
        if (hw) { where.push('hardware_id = ?'); args.push(hw); }
        const trials = this.hub.db.prepare(`SELECT id FROM licence_grant WHERE kind = 'trial' AND product = ? AND revoked_at IS NULL AND (${where.join(' OR ')})`).all(product, ...args) as Array<{ id: string }>;
        for (const g of trials) { this.hub.licences.revoke(g.id, 'trial reset by admin'); revokedKeys++; }
        const hashes = [
          ...(user ? [claimHash(product, 'email', user.email)] : []),
          ...(phone ? [claimHash(product, 'phone', phone)] : []),
          ...(hw ? [claimHash(product, 'hardware', hw)] : []),
        ];
        for (const h of hashes) clearedClaims += Number(this.hub.db.prepare('DELETE FROM trial_claim WHERE value_hash = ?').run(h).changes);
        // the account's other trial PCs too
        if (user) clearedClaims += Number(this.hub.db.prepare('DELETE FROM trial_claim WHERE account_id = ? AND product = ?').run(user.account_id, product).changes);
      }
    });
    return { revokedKeys, clearedClaims, products };
  }

  /** The account's store for this PC and product: the one an earlier key was for, else a new one (named after the outlet). */
  private storeFor(accountId: string, hardwareId: string, product: ProductCode, outletName: string): string {
    const before = one<{ store_id: string }>(this.hub.db, 'SELECT store_id FROM licence_grant WHERE account_id = ? AND hardware_id = ? AND product = ? ORDER BY issued_at DESC LIMIT 1', accountId, hardwareId, product);
    if (before) return before.store_id;
    const base = outletName.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'outlet';
    let slug = '';
    for (let i = 0; i < 20 && !slug; i++) {
      const s = `${base.length < 3 ? `${base}-outlet` : base}-${String(randomInt(1000, 10000))}`;
      if (!one(this.hub.db, 'SELECT 1 FROM store WHERE slug = ? UNION ALL SELECT 1 FROM brand WHERE slug = ?', s, s)) slug = s;
    }
    const st = this.hub.createStore(slug, outletName, product);
    exec(this.hub.db, 'INSERT INTO account_store (store_id, account_id, added_at) VALUES (?,?,?)', st.storeId, accountId, this.hub.now());
    return st.storeId;
  }

  private answer(g: Grant, link: boolean, outletName: string): Activation {
    const st = one<{ slug: string; name: string }>(this.hub.db, 'SELECT slug, name FROM store WHERE id = ?', g.storeId)!;
    let deviceKey: string | null = null;
    if (link) deviceKey = this.hub.pair(this.hub.newPairingCode(g.storeId), `${outletName.slice(0, 40)} (${PRODUCTS[g.product].app})`).deviceKey;
    return { kind: g.kind, product: g.product, key: g.key, expiresAt: g.expiresAt, store: st, deviceKey };
  }
}
