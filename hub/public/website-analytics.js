function createWebsiteAnalytics({ root, api, h }) {
  const endpoint = '/v1/admin/website-analytics/';
  const reports = {
    overview: 'Overview', realtime: 'Live visitors', countries: 'Geography', 'traffic-sources': 'Acquisition',
    pages: 'Pages', devices: 'Devices', conversions: 'Conversions', 'search-console': 'Search Console', integrations: 'Settings',
  };
  const ranges = { today: 'Today', yesterday: 'Yesterday', '7d': 'Last 7 days', '30d': 'Last 30 days', '90d': 'Last 90 days', custom: 'Custom range' };
  const labels = {
    totalUsers: 'Total users', activeUsers: 'Active users', newUsers: 'New users', returningUsers: 'Returning users',
    sessions: 'Sessions', screenPageViews: 'Page views', sessionsPerUser: 'Sessions per active user',
    averageEngagement: 'Avg. engagement', bounceRate: 'Bounce rate', engagementRate: 'Engagement rate',
    sessionKeyEventRate: 'Session conversion rate', eventCount: 'Events', keyEvents: 'Key events',
    demo: 'Demo requests', trials: 'Trial signups', enquiries: 'Contact enquiries', conversions: 'Total conversions',
    active30: 'Active in last 30 min', active5: 'Active in last 5 min', clicks: 'Search clicks', impressions: 'Impressions',
    ctr: 'Average CTR', position: 'Average position', country: 'Country', share: 'Share of sessions', city: 'City', region: 'Region',
    sessionDefaultChannelGroup: 'Channel', sessionSourceMedium: 'Source / medium', pagePath: 'Page URL path', pageTitle: 'Page title',
    landingPage: 'Landing page', entrances: 'Landing sessions', deviceCategory: 'Device', browser: 'Browser',
    operatingSystem: 'Operating system', screenResolution: 'Screen resolution', eventName: 'Event', hostName: 'Website',
    query: 'Search query', page: 'Page', date: 'Date', minutesAgo: 'Minutes ago', unifiedScreenName: 'Page title',
  };
  const statuses = { connected: 'Connected', configured: 'Configured', not_configured: 'Not configured', authentication_failed: 'Authentication failed', api_unavailable: 'API unavailable' };
  const explain = {
    not_configured: 'Add the property in Analytics Settings and configure the Google service account on the Hub server.',
    authentication_failed: 'Check the service account key, enabled APIs and property access.',
    api_unavailable: 'The provider is temporarily unavailable. Check usage quotas and try again.',
  };
  const count = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 });
  const percentage = new Intl.NumberFormat('en-IN', { style: 'percent', maximumFractionDigits: 2 });
  const date = (v) => /^\d{8}$/.test(v) ? v.replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3') : v;
  const value = (key, v) => {
    if (v == null) return '—';
    if (key === 'date') return date(String(v));
    if (typeof v !== 'number') return v;
    if (['engagementRate', 'bounceRate', 'sessionKeyEventRate', 'share', 'ctr'].includes(key)) return percentage.format(v);
    if (key === 'averageEngagement') return `${Math.floor(v / 60)}m ${Math.floor(v % 60)}s`;
    return count.format(v);
  };
  const muted = (text) => h('p', { class: 'muted' }, text);
  const button = (text, action, attrs = {}) => h('button', { type: 'button', onclick: action, ...attrs }, text);
  const section = (title, ...children) => h('section', { class: 'card wa-card' }, h('h3', {}, title), children);
  const stats = (data, keys) => h('div', { class: 'wa-kpis' }, keys.map((key) =>
    h('div', { class: 'card wa-kpi' }, h('span', {}, labels[key]), h('strong', {}, value(key, data[key])))));
  const get = (data, key) => data[key]?.rows ?? [];
  const totals = (data, key = 'totals') => get(data, key)[0] ?? {};
  const average = (row) => row.activeUsers > 0 ? row.userEngagementDuration / row.activeUsers : null;
  const acquisition = ['totalUsers', 'sessions', 'engagementRate', 'keyEvents', 'sessionKeyEventRate'];
  const searchMetrics = ['clicks', 'impressions', 'ctr', 'position'];
  const noData = 'No data was reported for this selection.';
  let current = '', requestId = 0, cityId = 0, timer = null, lastLive = null, range = '30d', start = '', end = '', globe;
  const body = h('div', {});
  const feedback = h('p', { class: 'muted', role: 'status' });
  const tools = h('div', { class: 'row wa-tools' });
  const tabs = h('div', { class: 'wa-tabs', role: 'navigation', 'aria-label': 'Analytics reports' });
  root.replaceChildren(h('div', { class: 'wa-head' }, h('h2', {}, 'Website Analytics'), tools), tabs, feedback, body);

  function download(title, keys, rows) {
    const encode = (v) => {
      let text = String(v ?? '');
      if (typeof v !== 'number' && (/^\s*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text))) text = "'" + text;
      return '"' + text.replaceAll('"', '""') + '"';
    };
    const data = [keys.map((key) => labels[key] ?? key), ...rows.map((row) => keys.map((key) => row[key]))];
    const url = URL.createObjectURL(new Blob(['\uFEFF', data.map((row) => row.map(encode).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    const anchor = h('a', { href: url, download: title.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '.csv' });
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function table(title, keys, rows, { sort = '', total, country = false, empty = noData } = {}) {
    if (!rows.length) return section(title, muted(empty));
    const size = 12, collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
    let page = 0, descending = Boolean(sort), filtered;
    const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search ' + title.toLowerCase() });
    const pageLabel = h('span', { class: 'muted', 'aria-live': 'polite' });
    const prev = button('Previous', () => { page--; draw(); });
    const next = button('Next', () => { page++; draw(); });
    const csv = button('Export CSV', () => download(title, keys, filtered));
    const head = h('thead'), cells = h('tbody');
    function draw() {
      const term = search.value.trim().toLowerCase();
      filtered = rows.filter((r) => keys.some((key) => String(r[key] ?? '').toLowerCase().includes(term)));
      if (sort) filtered.sort((a, b) => {
        const x = a[sort], y = b[sort];
        if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
        const order = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y));
        return descending ? -order : order;
      });
      page = Math.max(0, Math.min(page, Math.ceil(filtered.length / size) - 1));
      head.replaceChildren(h('tr', {}, keys.map((key, index) => h('th', {
        scope: 'col', 'aria-sort': sort === key ? (descending ? 'descending' : 'ascending') : null,
      }, button((labels[key] ?? key) + (sort === key ? (descending ? ' ↓' : ' ↑') : ''), () => {
        descending = sort === key ? !descending : typeof rows[0][key] === 'number';
        sort = key; page = 0; draw();
        head.querySelectorAll('button')[index].focus();
      }, { class: 'link' })))));
      cells.replaceChildren(filtered.slice(page * size, (page + 1) * size).map((row) =>
        h('tr', {}, keys.map((key) => h('td', {}, country && key === 'country' && /^[A-Z]{2}$/.test(row.countryId)
          ? button(row.country, () => openCountry(row), { class: 'link' }) : value(key, row[key]))))));
      pageLabel.textContent = filtered.length
        ? `${page * size + 1}–${Math.min(filtered.length, (page + 1) * size)} of ${count.format(filtered.length)}` : 'No matching rows';
      prev.disabled = page === 0;
      next.disabled = (page + 1) * size >= filtered.length;
      csv.disabled = !filtered.length;
    }
    search.addEventListener('input', () => { page = 0; draw(); });
    draw();
    return section(title, h('div', { class: 'row wa-table-tools' }, search, csv),
      h('div', { class: 'wa-table-scroll', tabindex: '0', role: 'region', 'aria-label': title }, h('table', {}, head, cells)),
      h('div', { class: 'row wa-table-foot' }, pageLabel, prev, next),
      total > rows.length && muted(`Showing the top ${count.format(rows.length)} of ${count.format(total)} provider rows.`));
  }

  function bars(title, rows, label, key) {
    if (!rows.length) return section(title, muted(noData));
    const max = Math.max(1, ...rows.map((r) => r[key]));
    return section(title, h('div', { class: 'wa-bars' }, rows.map((r) => h('div', { class: 'wa-bar' },
      h('span', {}, r[label]), h('meter', { min: 0, max, value: r[key], 'aria-label': r[label] }), h('strong', {}, value(key, r[key]))))));
  }

  function trend(title, rows, keys, time = 'date') {
    if (!rows.length) return section(title, muted(noData));
    const ordered = rows.slice().sort((a, b) => String(a[time]).localeCompare(String(b[time]), 'en', { numeric: true }));
    if (time === 'minutesAgo') ordered.reverse();
    const colors = ['#b74409', '#08736b', '#4e5fa6'];
    const width = 900, height = 230, left = 75, top = 17, bottom = 37, right = 20;
    const max = Math.max(1, ...ordered.flatMap((r) => keys.map((key) => r[key])));
    const canvas = h('canvas', { width, height, role: 'img', 'aria-label': title + '. See chart data for values.' });
    const ctx = canvas.getContext('2d');
    const data = table(title + ' data', [time, ...keys], ordered);
    if (!ctx) return data;
    const periods = ordered.map((row) => time === 'minutesAgo' ? -Number(row[time]) : Date.parse(date(String(row[time]))));
    const duration = Math.max(1, periods.at(-1) - periods[0]);
    const x = (i) => left + (width - left - right) * (periods[i] - periods[0]) / duration;
    const y = (n) => top + (height - top - bottom) * (1 - n / max);
    ctx.font = '14px system-ui'; ctx.fillStyle = '#60544a';
    for (let i = 0; i <= 4; i++) {
      const n = max / 4 * i;
      ctx.strokeStyle = '#eadfd3'; ctx.beginPath(); ctx.moveTo(left, y(n)); ctx.lineTo(width - right, y(n)); ctx.stroke();
      ctx.fillText(count.format(n), 4, y(n) + 4);
    }
    keys.forEach((key, series) => {
      ctx.beginPath(); ctx.strokeStyle = colors[series]; ctx.lineWidth = 3;
      ordered.forEach((r, i) => i ? ctx.lineTo(x(i), y(r[key])) : ctx.moveTo(x(i), y(r[key])));
      ctx.stroke();
      if (ordered.length === 1) { ctx.fillStyle = colors[series]; ctx.fillRect(x(0) - 3, y(ordered[0][key]) - 3, 6, 6); }
    });
    const label = (row) => time === 'minutesAgo' ? row[time] + ' min ago' : date(String(row[time]));
    ctx.fillStyle = '#60544a';
    ctx.fillText(label(ordered[0]), left, height - 12);
    const last = label(ordered.at(-1));
    if (ordered.length > 1) ctx.fillText(last, width - right - ctx.measureText(last).width, height - 12);
    return section(title, canvas, h('div', { class: 'row wa-legend' }, keys.map((key, i) => h('span', {}, h('i', { style: 'background:' + colors[i] }), labels[key]))),
      h('details', {}, h('summary', {}, 'View chart data'), data));
  }
  function map(rows) {
    const canvas = h('canvas', { width: 1000, height: 455, role: 'img', 'aria-label': 'World map of sessions by country' });
    const note = muted('Select a shaded country to see its cities. The country table also opens city reports.');
    const panel = section('Sessions by country', canvas, note);
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    globe ??= fetch('/v1/admin-assets/world-countries.json').then((r) => {
      if (!r.ok) throw new Error('Map unavailable');
      return r.json();
    }).catch(() => { globe = null; return []; });
    globe.then((world) => {
      if (!panel.isConnected) return;
      if (!world.length) { canvas.remove(); note.textContent = 'Use the country table to view cities.'; return; }
      const countries = new Map(rows.map((r) => [r.countryId, r]));
      const max = Math.max(1, ...rows.map((r) => r.sessions));
      const paths = [];
      for (const [code, name, polygons] of world) {
        const shape = new Path2D();
        for (const ring of polygons.flat()) {
          ring.forEach(([lon, lat], i) => {
            const x = (lon + 180) / 360 * canvas.width, y = (84 - lat) / 144 * canvas.height;
            if (i) shape.lineTo(x, y); else shape.moveTo(x, y);
          });
          shape.closePath();
        }
        const row = countries.get(code);
        ctx.fillStyle = row?.sessions ? `rgba(186,72,16,${0.23 + 0.77 * Math.sqrt(row.sessions / max)})` : '#e9ded0';
        ctx.fill(shape, 'evenodd'); ctx.strokeStyle = '#fff'; ctx.lineWidth = 0.6; ctx.stroke(shape);
        paths.push({ shape, row, name });
      }
      function hit(e) {
        const rect = canvas.getBoundingClientRect();
        const x = (e.clientX - rect.left) * canvas.width / rect.width, y = (e.clientY - rect.top) * canvas.height / rect.height;
        return paths.find(({ shape }) => ctx.isPointInPath(shape, x, y, 'evenodd'));
      }
      canvas.addEventListener('pointermove', (e) => {
        const country = hit(e);
        canvas.style.cursor = country?.row ? 'pointer' : 'default';
        canvas.title = country?.row ? `${country.name} · ${count.format(country.row.sessions)} sessions` : country?.name ?? '';
      });
      canvas.addEventListener('click', (e) => { const country = hit(e); if (country?.row) openCountry(country.row); });
    });
    return panel;
  }

  async function openCountry(row) {
    if (!/^[A-Z]{2}$/.test(row.countryId)) return;
    const stamp = ++cityId;
    body.querySelector('.wa-country')?.remove();
    const detail = h('div', { class: 'wa-country', tabindex: '-1' });
    const content = h('div', {}, muted('Loading cities…'));
    const close = button('Close city report', () => {
      detail.remove(); tabs.querySelector('[aria-current="page"]')?.focus();
    });
    detail.append(close, content); body.prepend(detail); detail.focus(); detail.scrollIntoView({ block: 'nearest' });
    try {
      const result = await api('GET', endpoint + 'countries?' + query() + '&country=' + row.countryId);
      if (stamp !== cityId || !detail.isConnected) return;
      content.replaceChildren(result.status === 'connected'
        ? table('Cities in ' + row.country, ['city', 'region', 'totalUsers', 'sessions', 'screenPageViews', 'engagementRate', 'sessionKeyEventRate'],
          get(result.data, 'cities'), { sort: 'sessions', total: result.data.cities?.rowCount })
        : errorPanel(result.status));
    } catch (e) { content.replaceChildren(muted(e.message)); }
  }

  const errorPanel = (status) => section(statuses[status] ?? 'Report unavailable', muted(explain[status]),
    h('a', { href: '#website-analytics/integrations' }, 'Open Analytics Settings'));
  function outcomeCounts(rows) {
    const counts = Object.fromEntries(rows.map((r) => [r.eventName, r.eventCount]));
    const demo = counts.demo_request ?? 0, trials = counts.trial_signup ?? 0, enquiries = counts.contact_form_submit ?? 0;
    return { demo, trials, enquiries, conversions: demo + trials + enquiries };
  }

  function display(result) {
    const d = result.data;
    const grid = (title, report, columns, opts = {}) => table(title, columns, get(d, report), { total: d[report]?.rowCount, ...opts });
    const notice = Object.values(d).some((report) => report.thresholded)
      ? h('p', { class: 'banner info' }, 'GA4 applied privacy thresholds. Some rows may be withheld.') : null;
    let panels;
    switch (current) {
      case 'overview': {
        const metrics = ['totalUsers', 'activeUsers', 'newUsers', 'returningUsers', 'sessions', 'screenPageViews', 'sessionsPerUser', 'averageEngagement', 'bounceRate', 'engagementRate', 'demo', 'trials', 'sessionKeyEventRate'];
        const t = totals(d), initial = Object.fromEntries(metrics.map((key) => [key, 0]));
        panels = [
          stats({ ...initial, ...t, ...outcomeCounts(get(d, 'outcomes')), returningUsers: totals(d, 'returning').totalUsers ?? 0, averageEngagement: average(t) }, metrics),
          trend('Traffic over time', get(d, 'trend'), ['totalUsers', 'sessions', 'screenPageViews']),
          muted('Traffic covers the public website. Eligible customer portal events are included in demo and trial counts.'),
        ];
        break;
      }
      case 'realtime': {
        const counts = Object.fromEntries(get(d, 'totals').map((r) => [r.dateRange, r.activeUsers]));
        const active30 = counts.last_30 ?? counts.date_range_0 ?? 0, active5 = counts.last_5 ?? counts.date_range_1 ?? 0;
        panels = [
          stats({ active30, active5 }, ['active30', 'active5']),
          active30 === 0 && muted('There are no active visitors in the last 30 minutes.'),
          trend('Live activity', get(d, 'activity'), ['activeUsers'], 'minutesAgo'),
          grid('Pages viewed in the last 30 minutes', 'pages', ['unifiedScreenName', 'country', 'deviceCategory', 'activeUsers', 'screenPageViews'], { sort: 'activeUsers' }),
          muted('Traffic source, browser and landing page are available in the historical reports. GA4 does not report those dimensions in Realtime.'),
        ];
        break;
      }
      case 'countries': {
        const sessions = totals(d).sessions ?? 0;
        const rows = get(d, 'countries').map((r) => ({ ...r, share: sessions ? r.sessions / sessions : null }));
        panels = [rows.length > 0 && map(rows),
          table('Countries', ['country', 'totalUsers', 'sessions', 'screenPageViews', 'engagementRate', 'sessionKeyEventRate', 'share'], rows,
            { country: true, sort: 'sessions', total: d.countries.rowCount })];
        break;
      }
      case 'traffic-sources': {
        const channels = new Map(['Organic Search', 'Direct', 'Organic Social', 'Paid Search', 'Referral', 'Email', 'Display', 'Other'].map((key) => [key, 0]));
        for (const row of get(d, 'channels')) {
          const key = channels.has(row.sessionDefaultChannelGroup) ? row.sessionDefaultChannelGroup : 'Other';
          channels.set(key, channels.get(key) + row.sessions);
        }
        panels = [
          bars('Sessions by channel', get(d, 'channels').length ? [...channels].map(([label, sessions]) => ({ label, sessions })).sort((a, b) => b.sessions - a.sessions) : [], 'label', 'sessions'),
          grid('GA4 channels', 'channels', ['sessionDefaultChannelGroup', ...acquisition], { sort: 'sessions' }),
          grid('Traffic sources', 'sources', ['sessionSourceMedium', ...acquisition], { sort: 'sessions' }),
        ];
        break;
      }
      case 'pages': {
        const landing = get(d, 'landing'), entrances = new Map(landing.map((r) => [r.landingPage, r.sessions]));
        const rows = get(d, 'pages').map((r) => ({ ...r, averageEngagement: average(r), entrances: entrances.get(r.pagePath) }));
        const landingCols = ['landingPage', 'sessions', 'engagementRate', 'keyEvents', 'sessionKeyEventRate'];
        panels = [
          table('Most visited pages', ['pagePath', 'pageTitle', 'screenPageViews', 'totalUsers', 'averageEngagement', 'entrances', 'sessionKeyEventRate'],
            rows, { sort: 'screenPageViews', total: d.pages.rowCount }),
          grid('Top landing pages', 'landing', landingCols, { sort: 'keyEvents' }),
          table('Landing pages with low engagement', landingCols, landing.filter((r) => r.sessions >= 10 && r.engagementRate < 0.4),
            { sort: 'sessions', empty: 'No results with at least 10 sessions and an engagement rate below 40%.' }),
          muted('Landing sessions show where visits began. The GA4 core reporting API does not provide page exits.'),
        ];
        break;
      }
      case 'devices':
        panels = [bars('Sessions by device', get(d, 'deviceCategory'), 'deviceCategory', 'sessions'),
          h('div', { class: 'wa-pair' }, ['deviceCategory', 'browser', 'operatingSystem', 'screenResolution'].map((key) =>
            grid(labels[key], key, [key, 'totalUsers', 'sessions'], { sort: 'sessions' })))];
        break;
      case 'conversions':
        panels = [
          stats({ ...outcomeCounts(get(d, 'events')), sessionKeyEventRate: totals(d).sessionKeyEventRate ?? 0 }, ['conversions', 'demo', 'trials', 'enquiries', 'sessionKeyEventRate']),
          trend('Conversion trends', get(d, 'trend'), ['eventCount']),
          grid('Tracked events', 'events', ['eventName', 'eventCount']),
          grid('Recent conversion activity', 'recent', ['date', 'eventName', 'eventCount'], { sort: 'date' }),
          grid('Top converting pages', 'pages', ['hostName', 'pagePath', 'eventCount']),
          grid('Conversion sources', 'sources', ['sessionDefaultChannelGroup', 'sessionSourceMedium', 'eventCount']),
          muted('Conversions count demo requests, trial signups and contact enquiries. Signup completion is tracked separately. The session rate uses the key events marked in GA4.'),
        ];
        break;
      case 'search-console':
        panels = [muted('Google Search reports use Pacific time. Recent dates may still be processing.'),
          stats(totals(d), searchMetrics), trend('Search performance', get(d, 'trend'), ['impressions', 'clicks']),
          grid('Top search queries', 'queries', ['query', ...searchMetrics], { sort: 'clicks' }),
          grid('Top search pages', 'pages', ['page', ...searchMetrics], { sort: 'clicks' }),
          grid('Search performance by country', 'countries', ['country', ...searchMetrics], { sort: 'clicks' })];
        break;
    }
    body.replaceChildren(notice, panels);
  }
  function integrationForm(result) {
    const fields = [
      ['measurementId', 'GA4 Measurement ID', 'G-…'], ['propertyId', 'GA4 Property ID', 'Numeric property ID'],
      ['searchProperty', 'Search Console property', 'sc-domain:posinext.com'], ['clarityId', 'Clarity Project ID', 'Project ID'],
    ];
    const form = h('form', {});
    const submit = h('button', { type: 'submit', class: 'primary' }, 'Save settings');
    const message = h('p', { class: 'muted', role: 'status' });
    const input = ([key, label, placeholder]) => h('div', {}, h('label', { for: 'wa-' + key }, label),
      h('input', { id: 'wa-' + key, name: key, value: result.settings[key], placeholder, maxlength: 250, spellcheck: 'false' }));
    form.append(h('div', { class: 'wa-pair' }, fields.map(input)), h('div', { class: 'actions' }, submit), message);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true; message.textContent = 'Saving settings…';
      try {
        await api('PUT', endpoint + 'integrations', Object.fromEntries(new FormData(form)));
        if (current === 'integrations' && form.isConnected) await load();
      } catch (error) { message.textContent = error.message; }
      finally { submit.disabled = false; }
    });
    const status = (name, key) => h('div', { class: 'wa-provider' }, h('strong', {}, name),
      h('span', { class: 'chip ' + ({ connected: 'ok', configured: 'ok', authentication_failed: 'bad', api_unavailable: 'warn' }[key] ?? 'plain') }, statuses[key]));
    const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
    body.replaceChildren(
      section('Connection status', h('div', { class: 'wa-providers' },
        status('GA4 Data API', result.ga4.status), status('Google Search Console', result.searchConsole.status), status('Microsoft Clarity', result.clarity.status)),
        result.settings.clarityId && h('p', {}, link('https://clarity.microsoft.com/projects/view/' + encodeURIComponent(result.settings.clarityId) + '/dashboard', 'Open Clarity project')),
        muted('Verify recordings, click and scroll heatmaps, rage clicks and dead clicks in the Clarity project.')),
      section('Analytics Settings', form,
        muted(result.credentialsConfigured ? 'A service account credentials file is configured on the Hub server.' : 'Set HUB_GOOGLE_ANALYTICS_CREDENTIALS to the service account JSON file path on the Hub server.'),
        h('ul', {},
          h('li', {}, 'Enable the Analytics Data API, grant the service account Viewer access and set the property timezone to India. ', link('https://developers.google.com/analytics/devguides/reporting/data/v1/quickstart', 'GA4 setup')),
          h('li', {}, 'Enable Search Console API and grant the service account access to the verified property. ', link('https://developers.google.com/webmaster-tools/v1/how-tos/authorizing', 'Search Console setup')),
          h('li', {}, 'Create a project for posinext.com and enable consent mode and strict masking. ', link('https://learn.microsoft.com/en-us/clarity/setup-and-installation/consent-management', 'Clarity setup')))));
  }

  const query = () => new URLSearchParams(range === 'custom' ? { range, start, end } : { range });

  function controls() {
    const filtered = !['realtime', 'integrations'].includes(current);
    const select = h('select', { 'aria-label': 'Date range' }, Object.entries(ranges).map(([value, text]) => h('option', { value, selected: value === range }, text)));
    select.addEventListener('change', () => {
      range = select.value; controls(); load();
      tools.querySelector('select')?.focus();
    });
    const from = h('input', { type: 'date', value: start, 'aria-label': 'Start date' });
    const to = h('input', { type: 'date', value: end, 'aria-label': 'End date' });
    const apply = button('Apply', () => { start = from.value; end = to.value; load(); });
    tools.replaceChildren(filtered && select, filtered && range === 'custom' && [from, to, apply],
      button(current === 'integrations' ? 'Check connections' : 'Refresh', () => load()));
  }

  function lastRefresh(result) {
    return 'Last successful refresh ' + new Date(result.refreshedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Kolkata' }) + ' IST';
  }

  async function load(background = false) {
    if (!current || (background && document.hidden)) return;
    const stamp = ++requestId, report = current;
    if (!background) {
      feedback.textContent = 'Loading…';
      body.setAttribute('aria-busy', 'true');
      body.replaceChildren(h('div', { class: 'wa-skeleton', 'aria-hidden': 'true' }, [1, 2, 3, 4].map(() => h('div', { class: 'card' }))));
    }
    try {
      const dated = !['realtime', 'integrations'].includes(report);
      if (dated && range === 'custom' && (!start || !end)) throw new Error('Choose both dates and select Apply.');
      const result = await api('GET', endpoint + report + (dated ? '?' + query() : ''));
      if (stamp !== requestId) return;
      if (report === 'integrations') { integrationForm(result); feedback.textContent = ''; }
      else if (result.status === 'connected') {
        if (background && body.contains(document.activeElement)) return;
        if (report === 'realtime') lastLive = result;
        feedback.textContent = report === 'realtime' ? lastRefresh(result) : result.range.startDate + ' – ' + result.range.endDate;
        display(result);
      } else if (report === 'realtime' && lastLive) {
        if (!background) display(lastLive);
        feedback.textContent = lastRefresh(lastLive) + ' · ' + statuses[result.status];
      } else {
        feedback.textContent = '';
        body.replaceChildren(errorPanel(result.status));
      }
    } catch (e) {
      if (stamp !== requestId) return;
      if (report === 'realtime' && lastLive) { if (!background) display(lastLive); }
      else body.replaceChildren();
      feedback.textContent = (report === 'realtime' && lastLive ? lastRefresh(lastLive) + ' · ' : '') + e.message;
    } finally { if (stamp === requestId) body.removeAttribute('aria-busy'); }
  }

  return {
    activate(name) {
      if (name && !Object.hasOwn(reports, name)) name = 'overview';
      if (name === current) return;
      requestId++; current = name; clearInterval(timer);
      if (!name) { lastLive = null; feedback.textContent = ''; body.replaceChildren(); return; }
      tabs.replaceChildren(Object.entries(reports).map(([id, text]) =>
        h('a', { href: '#website-analytics/' + id, 'aria-current': name === id ? 'page' : null }, text)));
      controls(); load();
      if (name === 'realtime') timer = setInterval(() => load(true), 60_000);
    },
  };
}
