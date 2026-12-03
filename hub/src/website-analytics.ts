import { readFile } from 'node:fs/promises';
import { sign } from 'node:crypto';
import { type Hub, HubError } from './hub.ts';
import { exec, one } from './db.ts';

const DAY = 86_400_000;
const ANALYTICS = 'https://www.googleapis.com/auth/analytics.readonly';
const SEARCH = 'https://www.googleapis.com/auth/webmasters.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const PRESETS: Record<string, number> = { today: 1, yesterday: 1, '7d': 7, '30d': 30, '90d': 90 };
const EVENTS = ['demo_request', 'trial_signup', 'pricing_view', 'whatsapp_click', 'contact_form_submit', 'phone_click', 'email_click', 'signup_started', 'signup_completed'];
const OUTCOMES = ['demo_request', 'trial_signup', 'contact_form_submit'];
const TOTALS = ['totalUsers', 'activeUsers', 'newUsers', 'sessions', 'screenPageViews', 'sessionsPerUser', 'userEngagementDuration', 'bounceRate', 'engagementRate', 'sessionKeyEventRate'];
const ACQUISITION = ['totalUsers', 'sessions', 'engagementRate', 'keyEvents', 'sessionKeyEventRate'];
const GA_HOSTS = ['posinext.com', 'www.posinext.com', 'portal.posinext.com'];
export const WEBSITE_REPORTS = ['overview', 'realtime', 'countries', 'traffic-sources', 'pages', 'devices', 'conversions', 'search-console'] as const;
type ReportName = typeof WEBSITE_REPORTS[number];
type Status = 'connected' | 'not_configured' | 'authentication_failed' | 'api_unavailable';
type Row = Record<string, string | number>;
type Table = { rows: Row[]; rowCount: number; thresholded?: boolean };
type Settings = { measurementId: string; propertyId: string; searchProperty: string; clarityId: string };
type Range = { startDate: string; endDate: string };
type GaResponse = {
  dimensionHeaders?: { name: string }[]; metricHeaders?: { name: string }[];
  rows?: { dimensionValues?: { value: string }[]; metricValues?: { value: string }[] }[];
  rowCount?: number; metadata?: { subjectToThresholding?: boolean };
};
type SearchResponse = { rows?: { keys?: string[]; clicks: number; impressions: number; ctr: number; position: number }[] };
type Filter = { filter: { fieldName: string; inListFilter: { values: string[] } } };
const filter = (fieldName: string, values: string[]): Filter => ({ filter: { fieldName, inListFilter: { values } } });
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const validDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && day(Date.parse(v)) === v;
const bad = (msg: string) => new HubError('VALIDATION', msg, 400);

export function reportRange(query: URLSearchParams, now: number, search = false): Range {
  const preset = query.get('range') ?? '30d';
  // GA4's property should use India time. Search Console calendar days use Pacific time.
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: search ? 'America/Los_Angeles' : 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
  const date = parts.formatToParts(now);
  const today = ['year', 'month', 'day'].map((key) => date.find((piece) => piece.type === key)!.value).join('-');
  if (preset === 'custom') {
    const startDate = query.get('start') ?? '', endDate = query.get('end') ?? '';
    if (!validDate(startDate) || !validDate(endDate) || startDate > endDate || endDate > today || Date.parse(endDate) - Date.parse(startDate) >= 366 * DAY) {
      throw bad('Choose a valid date range of up to 366 days ending today or earlier.');
    }
    return { startDate, endDate };
  }
  if (!Object.hasOwn(PRESETS, preset)) throw bad('Unknown date range.');
  const end = Date.parse(today) - (preset === 'yesterday' ? DAY : 0);
  return { startDate: day(end - (PRESETS[preset]! - 1) * DAY), endDate: day(end) };
}

function readSettings(input: unknown): Settings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Send analytics settings as an object.');
  const value = input as Partial<Record<keyof Settings, unknown>>;
  const field = (name: keyof Settings, pattern: RegExp, label: string) => {
    const v = value[name] ?? '';
    if (typeof v !== 'string' || v.length > 250 || (v.trim() && !pattern.test(v.trim()))) throw bad('Enter a valid ' + label + '.');
    return v.trim();
  };
  return {
    measurementId: field('measurementId', /^G-[A-Z0-9]{4,20}$/, 'GA4 Measurement ID'),
    propertyId: field('propertyId', /^\d{1,20}$/, 'numeric GA4 Property ID'),
    searchProperty: field('searchProperty', /^(?:sc-domain:[a-z0-9.-]+|https?:\/\/[a-z0-9.-]+(?::\d+)?\/(?:[^?#\s]*\/)?)$/i, 'Search Console property, including its trailing slash for URL-prefix properties'),
    clarityId: field('clarityId', /^[a-z0-9]{4,32}$/i, 'Clarity Project ID'),
  };
}

class ProviderError extends Error {
  readonly status: Status;
  readonly providerStatus?: number;
  constructor(status: Status, providerStatus?: number) {
    super(status);
    this.status = status;
    this.providerStatus = providerStatus;
  }
}

function rows(report: GaResponse): Table {
  const data = (report.rows ?? []).map((r) => Object.fromEntries([
    ...(report.dimensionHeaders ?? []).map(({ name }, i) => [name, r.dimensionValues?.[i]?.value ?? '']),
    ...(report.metricHeaders ?? []).map(({ name }, i) => [name, Number(r.metricValues?.[i]?.value ?? 0)]),
  ]));
  return { rows: data, rowCount: report.rowCount ?? data.length, thresholded: report.metadata?.subjectToThresholding };
}

function core(range: Range, dimensions: string[], metrics: string[], order = metrics[0], extra?: Filter, includePortal = false, limit = 1000) {
  const host = filter('hostName', includePortal ? GA_HOSTS : GA_HOSTS.slice(0, 2));
  return {
    dateRanges: [range], dimensions: dimensions.map((name) => ({ name })), metrics: metrics.map((name) => ({ name })),
    limit, dimensionFilter: extra ? { andGroup: { expressions: [host, extra] } } : host,
    orderBys: order && [dimensions.includes(order) ? { dimension: { dimensionName: order } } : { metric: { metricName: order }, desc: true }],
  };
}

function realtime(dimensions: string[], metrics: string[], extra: Record<string, unknown> = {}) {
  return { dimensions: dimensions.map((name) => ({ name })), metrics: metrics.map((name) => ({ name })), ...extra };
}

export class WebsiteAnalytics {
  private readonly cache = new Map<string, { value: Promise<unknown>; expires: number }>();
  private readonly token = new Map<string, { value: Promise<string>; expires: number }>();
  private pending = 0;
  private readonly ttl: number;
  private readonly credentialPath: string;
  private readonly realtimeStream: string;

  private readonly hub: Hub;
  private readonly log?: { warn(message: string): void };
  private readonly request: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;

  constructor(hub: Hub, log?: { warn(message: string): void }, request: typeof fetch = fetch, env = process.env) {
    this.hub = hub;
    this.log = log;
    this.request = request;
    this.env = env;
    const ttl = Number(env.HUB_ANALYTICS_CACHE_SECONDS ?? 300);
    this.ttl = Number.isFinite(ttl) ? Math.min(3600, Math.max(60, ttl)) : 300;
    this.credentialPath = env.HUB_GOOGLE_ANALYTICS_CREDENTIALS ?? '';
    this.realtimeStream = /^\d{1,20}$/.test(env.HUB_GA4_REALTIME_STREAM_ID ?? '') ? env.HUB_GA4_REALTIME_STREAM_ID! : '';
  }

  settings(): Settings {
    const saved = one<{ value_json: string }>(this.hub.db, 'SELECT value_json FROM setting WHERE key = ?', 'websiteAnalytics');
    return saved ? readSettings(JSON.parse(saved.value_json)) : readSettings({
      measurementId: this.env.HUB_GA4_MEASUREMENT_ID, propertyId: this.env.HUB_GA4_PROPERTY_ID,
      searchProperty: this.env.HUB_SEARCH_CONSOLE_PROPERTY, clarityId: this.env.HUB_CLARITY_PROJECT_ID,
    });
  }

  save(input: unknown) {
    const settings = readSettings(input);
    exec(this.hub.db, 'INSERT INTO setting (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
      'websiteAnalytics', JSON.stringify(settings), this.hub.now());
    this.cache.clear();
    return settings;
  }

  publicConfig() {
    // This endpoint is public so the website can load tags only after consent.
    const { measurementId, clarityId } = this.settings();
    const portalMeasurementId = this.env.HUB_GA4_PORTAL_MEASUREMENT_ID ?? '';
    return { measurementId, clarityId, ...(/^G-[A-Z0-9]{4,20}$/.test(portalMeasurementId) ? { portalMeasurementId } : {}) };
  }

  private async json<T>(url: string, init: RequestInit): Promise<T> {
    try {
      const result = await this.request(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(9000) });
      if (!result.ok) {
        const payload = await result.json().catch(() => null);
        const reasons = [...(Array.isArray(payload?.error?.details) ? payload.error.details : []),
          ...(Array.isArray(payload?.error?.errors) ? payload.error.errors : [])]
          .map((detail) => String(detail?.reason ?? '').toLowerCase());
        const unavailable = reasons.some((reason) => /quota|ratelimit|rate_limit|service_disabled|accessnotconfigured|dailylimit/.test(reason));
        const auth = !unavailable && ([401, 403].includes(result.status) || (url === TOKEN_URL && result.status === 400));
        throw new ProviderError(auth ? 'authentication_failed' : 'api_unavailable', result.status);
      }
      return await result.json() as T;
    } catch (e) {
      throw e instanceof ProviderError ? e : new ProviderError('api_unavailable');
    }
  }

  private async getToken(scope: string): Promise<string> {
    if (!this.credentialPath) throw new ProviderError('not_configured');
    const now = Date.now(), cached = this.token.get(scope);
    if (cached && now < cached.expires) return cached.value;
    const value: Promise<string> = (async () => {
      let jwt: string;
      try {
        const credential = JSON.parse(await readFile(this.credentialPath, 'utf8'));
        if (credential.type !== 'service_account' || typeof credential.client_email !== 'string' || typeof credential.private_key !== 'string') throw new Error();
        const iat = Math.floor(now / 1000);
        const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const assertion = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iss: credential.client_email, scope, aud: TOKEN_URL, iat, exp: iat + 3600 });
        jwt = assertion + '.' + sign('RSA-SHA256', Buffer.from(assertion), credential.private_key).toString('base64url');
      } catch { throw new ProviderError('authentication_failed'); }
      const result = await this.json<{ access_token?: string; expires_in?: number }>(TOKEN_URL, {
        method: 'POST', body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
      });
      if (!result.access_token) throw new ProviderError('authentication_failed');
      const current = this.token.get(scope);
      if (current?.value === value) current.expires = Date.now() + Math.max(1, Math.min(3500, (result.expires_in ?? 3600) - 60)) * 1000;
      return result.access_token;
    })();
    this.token.set(scope, { value, expires: now + 12_000 });
    try { return await value; } catch (e) {
      if (this.token.get(scope)?.value === value) this.token.delete(scope);
      throw e;
    }
  }

  private async google<T>(scope: string, url: string, body?: object) {
    const token = await this.getToken(scope);
    try {
      return await this.json<T>(url, {
        method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      });
    } catch (e) {
      if (e instanceof ProviderError && e.providerStatus === 401) this.token.delete(scope);
      throw e;
    }
  }

  private ga<T>(settings: Settings, method: string, body: object) {
    if (!settings.propertyId) throw new ProviderError('not_configured');
    return this.google<T>(ANALYTICS, `https://analyticsdata.googleapis.com/v1beta/properties/${settings.propertyId}:${method}`, body);
  }

  private search(s: Settings, range: Range, dimensions: string[]) {
    if (!s.searchProperty) throw new ProviderError('not_configured');
    return this.google<SearchResponse>(SEARCH, 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(s.searchProperty) + '/searchAnalytics/query',
      { ...range, dimensions, type: 'web', dataState: 'final', rowLimit: 1000 });
  }

  private async cached<T>(key: string, seconds: number, operation: () => Promise<T>): Promise<T> {
    const now = Date.now(), entry = this.cache.get(key);
    if (entry && now < entry.expires) return entry.value as Promise<T>;
    if (this.pending >= 4) throw new ProviderError('api_unavailable');
    this.pending++;
    const value = Promise.resolve().then(operation).finally(() => this.pending--);
    const next = { value, expires: Infinity };
    this.cache.delete(key);
    if (this.cache.size >= 128) {
      const oldest = [...this.cache].find(([, item]) => item.expires !== Infinity);
      if (oldest) this.cache.delete(oldest[0]);
    }
    this.cache.set(key, next);
    try {
      const result = await value;
      next.expires = Date.now() + seconds * 1000;
      return result;
    } catch (e) {
      next.expires = Date.now() + 30_000;
      throw e;
    }
  }

  private async state<T>(provider: string, operation: () => Promise<T>) {
    try { return { status: 'connected' as const, ...(await operation()) }; } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.status !== 'not_configured') this.log?.warn(JSON.stringify({ event: 'website_analytics_provider_error', provider, status: e.status, httpStatus: e.providerStatus }));
      return { status: e.status };
    }
  }

  async integrations() {
    const settings = this.settings();
    const [ga4, searchConsole] = await Promise.all([
      this.state('ga4', () => this.cached('status-ga:' + settings.propertyId, this.ttl, async () => {
        if (!settings.propertyId) throw new ProviderError('not_configured');
        await this.google(ANALYTICS, `https://analyticsdata.googleapis.com/v1beta/properties/${settings.propertyId}/metadata`);
        return {};
      })),
      this.state('search-console', () => this.cached('status-search:' + settings.searchProperty, this.ttl, async () => {
        if (!settings.searchProperty) throw new ProviderError('not_configured');
        await this.google(SEARCH, 'https://www.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(settings.searchProperty));
        return {};
      })),
    ]);
    return { settings, credentialsConfigured: Boolean(this.credentialPath), ga4, searchConsole,
      clarity: { status: settings.clarityId ? 'configured' : 'not_configured' } };
  }

  async report(name: ReportName, query: URLSearchParams) {
    const s = this.settings();
    const range = name === 'realtime' ? null : reportRange(query, this.hub.now(), name === 'search-console');
    const country = query.get('country') ?? '';
    if (country && (name !== 'countries' || !/^[A-Z]{2}$/.test(country))) throw bad('Choose a valid two-letter country code.');
    const key = JSON.stringify([name, s.propertyId, s.searchProperty, range, country]);
    return this.state(name, () => this.cached(key, name === 'realtime' ? 55 : this.ttl, async () => {
      const data = name === 'realtime' ? await this.live(s) :
        name === 'search-console' ? await this.searchReports(s, range!) : await this.coreReports(s, name, range!, country);
      return { data, range, refreshedAt: new Date().toISOString() };
    }));
  }

  private async coreReports(s: Settings, name: Exclude<ReportName, 'realtime' | 'search-console'>, range: Range, country: string) {
    const outcome = filter('eventName', OUTCOMES);
    const plan: Record<string, ReturnType<typeof core>> = {};
    switch (name) {
      case 'overview':
        plan.totals = core(range, [], TOTALS);
        plan.returning = core(range, [], ['totalUsers'], undefined, filter('newVsReturning', ['returning']));
        plan.trend = core(range, ['date'], ['totalUsers', 'sessions', 'screenPageViews'], 'date');
        plan.outcomes = core(range, ['eventName'], ['eventCount'], 'eventCount', outcome, true);
        break;
      case 'countries':
        if (country) plan.cities = core(range, ['city', 'region'], [...ACQUISITION, 'screenPageViews'], 'sessions', filter('countryId', [country]));
        else {
          plan.countries = core(range, ['country', 'countryId'], [...ACQUISITION, 'screenPageViews'], 'sessions');
          plan.totals = core(range, [], ['totalUsers', 'sessions']);
        }
        break;
      case 'traffic-sources':
        plan.channels = core(range, ['sessionDefaultChannelGroup'], ACQUISITION, 'sessions');
        plan.sources = core(range, ['sessionSourceMedium'], ACQUISITION, 'sessions');
        break;
      case 'pages':
        plan.pages = core(range, ['pagePath', 'pageTitle'], ['screenPageViews', 'totalUsers', 'activeUsers', 'userEngagementDuration', 'sessionKeyEventRate']);
        plan.landing = core(range, ['landingPage'], ['sessions', 'engagementRate', 'keyEvents', 'sessionKeyEventRate']);
        break;
      case 'devices':
        for (const dim of ['deviceCategory', 'browser', 'operatingSystem', 'screenResolution']) plan[dim] = core(range, [dim], ['totalUsers', 'sessions']);
        break;
      case 'conversions':
        plan.totals = core(range, [], ['sessions', 'sessionKeyEventRate'], undefined, undefined, true);
        plan.events = core(range, ['eventName'], ['eventCount'], 'eventCount', filter('eventName', EVENTS), true);
        plan.trend = core(range, ['date'], ['eventCount'], 'date', outcome, true);
        plan.recent = core(range, ['date', 'eventName'], ['eventCount'], 'date', outcome, true);
        plan.pages = core(range, ['hostName', 'pagePath'], ['eventCount'], 'eventCount', outcome, true);
        plan.sources = core(range, ['sessionDefaultChannelGroup', 'sessionSourceMedium'], ['eventCount'], 'eventCount', outcome, true);
        break;
    }
    const reports = Object.entries(plan), result: Record<string, Table> = {};
    for (let offset = 0; offset < reports.length; offset += 5) {
      const batch = reports.slice(offset, offset + 5);
      const response = await this.ga<{ reports?: GaResponse[] }>(s, 'batchRunReports', { requests: batch.map(([, spec]) => spec) });
      if (response.reports?.length !== batch.length) throw new ProviderError('api_unavailable');
      batch.forEach(([key], index) => { result[key] = rows(response.reports![index]!); });
    }
    return result;
  }

  private async live(s: Settings) {
    // Realtime has no hostname dimension. Supply the website stream ID to isolate a shared property.
    const opts = this.realtimeStream ? { dimensionFilter: filter('streamId', [this.realtimeStream]) } : {};
    const minuteRanges = [{ name: 'last_30', startMinutesAgo: 29, endMinutesAgo: 0 }, { name: 'last_5', startMinutesAgo: 4, endMinutesAgo: 0 }];
    const query = async (dimensions: string[], metrics: string[], options: Record<string, unknown>) =>
      rows(await this.ga<GaResponse>(s, 'runRealtimeReport', realtime(dimensions, metrics, { ...opts, ...options })));
    const [totals, activity, pages] = await Promise.all([
      query([], ['activeUsers'], { minuteRanges }),
      query(['minutesAgo'], ['activeUsers'], { limit: 30 }),
      query(['unifiedScreenName', 'country', 'deviceCategory'], ['screenPageViews', 'activeUsers'],
        { limit: 100, orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }] }),
    ]);
    return { totals, activity, pages };
  }

  private async searchReports(s: Settings, range: Range) {
    const entries = { totals: [], trend: ['date'], queries: ['query'], pages: ['page'], countries: ['country'] };
    return Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([key, dimensions]) => {
      const response = await this.search(s, range, dimensions);
      const data = (response.rows ?? []).map(({ keys, clicks, impressions, ctr, position }) => ({
        ...Object.fromEntries(dimensions.map((dim, i) => [dim, keys?.[i] ?? ''])), clicks, impressions, ctr, position,
      }));
      return [key, { rows: data, rowCount: data.length }];
    })));
  }
}
