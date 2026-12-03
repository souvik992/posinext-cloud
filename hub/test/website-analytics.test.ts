import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebsiteAnalytics, WEBSITE_REPORTS, reportRange } from '../src/website-analytics.ts';
import { startHub } from './helpers.ts';

const prefix = '/v1/admin/website-analytics/';
const settings = { measurementId: 'G-TEST1234', propertyId: '12345', searchProperty: 'sc-domain:posinext.com', clarityId: 'test1234' };

test('website analytics routes use Hub admin authorization; public tracking returns only IDs', async (t) => {
  const hub = await startHub();
  t.after(hub.close);
  for (const path of [...WEBSITE_REPORTS, 'integrations']) {
    assert.equal((await hub.call('GET', prefix + path)).status, 403);
  }
  assert.equal((await hub.call('PUT', prefix + 'integrations', { body: settings })).status, 403);
  const admin = { admin: true, headers: { 'x-forwarded-for': '192.0.2.1' } };
  const absent = await hub.call('GET', prefix + 'overview', admin);
  assert.deepEqual(absent.json, { status: 'not_configured' });
  assert.equal((await hub.call('GET', prefix + 'countries?country=usa', admin)).status, 400);
  assert.equal((await hub.call('GET', prefix + 'pages?range=custom&start=2026-02-30&end=2026-03-04', admin)).status, 400);
  assert.equal((await hub.call('PUT', prefix + 'integrations', { ...admin, body: { ...settings, measurementId: 'javascript:bad' } })).status, 400);
  assert.deepEqual((await hub.call('PUT', prefix + 'integrations', { ...admin, body: settings })).json, { settings });
  assert.deepEqual((await hub.call('GET', '/v1/website/tracking')).json, { measurementId: settings.measurementId, clarityId: settings.clarityId });
  const status = (await hub.call('GET', prefix + 'integrations', admin)).json;
  assert.deepEqual(status, { settings, ga4: { status: 'not_configured' }, searchConsole: { status: 'not_configured' }, clarity: { status: 'configured' }, credentialsConfigured: false });
  assert.equal((await fetch(hub.base + '/v1/website/tracker.js')).status, 200);
  assert.match(await (await fetch(hub.base + '/admin')).text(), /data-tab="website-analytics"/);
});

test('analytics date filters use the provider timezone and inclusive ranges', () => {
  const now = Date.parse('2026-12-03T02:00:00Z');
  for (const [preset, startDate] of [['today', '2026-12-03'], ['7d', '2026-11-27'], ['30d', '2026-11-04'], ['90d', '2026-09-05']]) {
    assert.deepEqual(reportRange(new URLSearchParams({ range: preset! }), now), { startDate, endDate: '2026-12-03' });
  }
  assert.deepEqual(reportRange(new URLSearchParams({ range: 'today' }), now, true), { startDate: '2026-12-02', endDate: '2026-12-02' });
  assert.deepEqual(reportRange(new URLSearchParams({ range: 'yesterday' }), now), { startDate: '2026-12-02', endDate: '2026-12-02' });
  assert.throws(() => reportRange(new URLSearchParams({ range: 'constructor' }), now));
  assert.throws(() => reportRange(new URLSearchParams({ range: 'custom', start: '2025-10-01', end: '2026-12-03' }), now));
});

test('admin reports sign Google OAuth assertions, normalize provider responses and cache requests', async (t) => {
  const hub = await startHub();
  const dir = mkdtempSync(join(tmpdir(), 'hub-analytics-'));
  t.after(async () => { await hub.close(); rmSync(dir, { recursive: true, force: true }); });
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const path = join(dir, 'service-account.json');
  writeFileSync(path, JSON.stringify({ type: 'service_account', client_email: 'analytics@example.test', private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }) }));
  const calls: string[] = [], scopes: string[] = [];
  let failure = 0;
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push(url);
    if (url === 'https://oauth2.googleapis.com/token') {
      const form = init?.body as URLSearchParams;
      const [header, encoded, signature] = form.get('assertion')!.split('.');
      assert.ok(verify('RSA-SHA256', Buffer.from(header + '.' + encoded), publicKey, Buffer.from(signature!, 'base64url')));
      const payload = JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8'));
      scopes.push(payload.scope);
      assert.equal(payload.iss, 'analytics@example.test');
      assert.equal(payload.aud, url);
      return Response.json({ access_token: 'provider-token', expires_in: 3600 });
    }
    assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer provider-token');
    if (failure) return Response.json({ error: { message: 'provider-private-message' } }, { status: failure });
    if (url.includes('searchAnalytics/query')) {
      const q = JSON.parse(String(init?.body));
      return Response.json({ rows: [{ keys: q.dimensions.map(() => 'test-dimension'), clicks: 11, impressions: 100, ctr: 0.11, position: 7 }] });
    }
    if (url.endsWith('batchRunReports')) {
      const { requests } = JSON.parse(String(init?.body));
      assert.ok(requests.length <= 5);
      assert.ok(requests.every((r: { dateRanges: unknown[] }) => r.dateRanges.length === 1));
      return Response.json({ reports: requests.map((r: { dimensions: { name: string }[]; metrics: { name: string }[] }) => ({
        dimensionHeaders: r.dimensions, metricHeaders: r.metrics, rowCount: 1,
        rows: [{ dimensionValues: r.dimensions.map(() => ({ value: 'test-dimension' })), metricValues: r.metrics.map(() => ({ value: '12' })) }],
      })) });
    }
    if (url.endsWith('runRealtimeReport')) {
      const q = JSON.parse(String(init?.body));
      assert.deepEqual(q.dimensionFilter.filter.inListFilter.values, ['67890']);
      const names = q.minuteRanges?.map((range: { name: string }) => range.name);
      if (names) {
        assert.deepEqual(names, ['last_30', 'last_5']);
        return Response.json({
          dimensionHeaders: [{ name: 'dateRange' }], metricHeaders: [{ name: 'activeUsers' }],
          rows: names.map((name: string, i: number) => ({ dimensionValues: [{ value: name }], metricValues: [{ value: String(12 - i) }] })),
        });
      }
      return Response.json({ rows: [] });
    }
    return Response.json({});
  };
  const analytics = new WebsiteAnalytics(hub.hub, undefined, request, { HUB_GOOGLE_ANALYTICS_CREDENTIALS: path, HUB_GA4_REALTIME_STREAM_ID: '67890' });
  analytics.save(settings);
  const queries = new URLSearchParams({ range: '7d' });
  const [first, second] = await Promise.all([analytics.report('overview', queries), analytics.report('overview', queries)]);
  assert.equal(first.status, 'connected');
  assert.deepEqual(first, second);
  assert.equal(calls.filter((v) => v.endsWith('batchRunReports')).length, 1);
  if (first.status === 'connected' && 'data' in first) {
    assert.equal(first.data.totals.rows[0]?.totalUsers, 12);
  }
  for (const report of WEBSITE_REPORTS) {
    const result = await analytics.report(report, queries);
    assert.equal(result.status, 'connected');
  }
  const live = await analytics.report('realtime', queries);
  if (live.status === 'connected' && 'data' in live) {
    assert.deepEqual(live.data.totals.rows, [{ dateRange: 'last_30', activeUsers: 12 }, { dateRange: 'last_5', activeUsers: 11 }]);
  }
  assert.equal((await analytics.report('countries', new URLSearchParams('country=IN'))).status, 'connected');
  const links = await analytics.integrations();
  assert.equal(links.ga4.status, 'connected');
  assert.equal(links.searchConsole.status, 'connected');
  assert.deepEqual(scopes.sort(), ['https://www.googleapis.com/auth/analytics.readonly', 'https://www.googleapis.com/auth/webmasters.readonly']);
  assert.ok(calls.some((url) => url.includes('sc-domain%3Aposinext.com/searchAnalytics/query')));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const beforeExpiry = calls.length;
  t.mock.timers.tick(301_000);
  assert.equal((await analytics.report('overview', queries)).status, 'connected');
  assert.ok(calls.length > beforeExpiry);
  failure = 429;
  const failedQuery = new URLSearchParams('range=yesterday');
  assert.deepEqual(await analytics.report('devices', failedQuery), { status: 'api_unavailable' });
  const last = calls.length;
  assert.deepEqual(await analytics.report('devices', failedQuery), { status: 'api_unavailable' });
  assert.equal(calls.length, last);
  failure = 403;
  assert.deepEqual(await analytics.report('pages', failedQuery), { status: 'authentication_failed' });
});
