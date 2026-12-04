(() => {
  'use strict';
  const marketing = location.hostname === 'posinext.com' || location.hostname === 'www.posinext.com';
  const portal = location.hostname === 'portal.posinext.com' && /^\/(?:register|signup)\/?$/.test(location.pathname);
  if ((!marketing && !portal) || window.posinextWebsiteAnalytics) return;

  const consentCookie = 'posinext_analytics';
  const readConsent = () => document.cookie.split('; ').find((item) => item.startsWith(consentCookie + '='))?.split('=')[1];
  // Analytics is on by default. Only a visitor who turned it off in Analytics preferences is left out.
  const allowed = () => readConsent() !== 'no';
  const cookieScope = '; Path=/; Domain=posinext.com; Secure; SameSite=Lax';
  const api = marketing ? 'https://portal.posinext.com/v1/website/tracking' : '/v1/website/tracking';
  const canonical = new URL(portal ? '/register' : document.querySelector('link[rel=canonical]')?.href ?? '/', location.origin);
  if ((marketing && !['posinext.com', 'www.posinext.com'].includes(canonical.hostname)) || !/^\/[a-z0-9/\-]*$/i.test(canonical.pathname)) return;
  const page = canonical.origin + canonical.pathname;
  const ids = { measurementId: '', clarityId: '' };
  const actions = new Set(['demo_request', 'trial_signup', 'pricing_view', 'whatsapp_click', 'contact_form_submit',
    'phone_click', 'email_click', 'signup_started', 'signup_completed']);
  const buttonNames = new Set(['demo_form', 'contact_form', 'pricing_page', 'whatsapp_link', 'phone_link', 'email_link', 'registration_form']);
  const queue = [];
  let loaded = false, active = false, clarityLoaded = false, dedicatedPricingView = false;

  function tag(src) {
    const script = document.createElement('script');
    script.async = true;
    script.src = src;
    document.head.append(script);
  }

  function emit(name, buttonName) {
    if (!actions.has(name) || !buttonNames.has(buttonName) || !allowed()) return;
    if (!loaded) { if (queue.length < 12) queue.push([name, buttonName]); return; }
    if (active) window.gtag('event', name, { send_to: ids.measurementId, page_location: page, button_name: buttonName });
  }
  window.posinextWebsiteAnalytics = emit;
  document.addEventListener('posinext:analytics', (e) => emit(e.detail?.name, e.detail?.buttonName));

  function campaign() {
    const params = new URLSearchParams(location.search);
    // Only fixed marketing labels may leave the site. Query text, user-entered IDs and click IDs stay local.
    const approved = {
      campaign_source: ['google', 'bing', 'facebook', 'instagram', 'linkedin', 'newsletter', 'whatsapp'],
      campaign_medium: ['cpc', 'email', 'social', 'paid_social', 'referral', 'display', 'organic'],
      campaign_name: ['brand', 'free-plan', 'restaurant-pos', 'launch', 'newsletter'],
    };
    const names = { campaign_source: 'utm_source', campaign_medium: 'utm_medium', campaign_name: 'utm_campaign' };
    return Object.fromEntries(Object.entries(approved).flatMap(([key, values]) => {
      const v = params.get(names[key])?.toLowerCase();
      return values.includes(v) ? [[key, v]] : [];
    }));
  }

  function start() {
    if (!allowed()) return;
    if (ids.measurementId && !active) {
      active = true;
      window['ga-disable-' + ids.measurementId] = false;
      window.dataLayer = window.dataLayer || [];
      window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
      const ad = { ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' };
      window.gtag('consent', 'default', { ...ad, analytics_storage: 'denied' });
      window.gtag('consent', 'update', { ...ad, analytics_storage: 'granted' });
      window.gtag('js', new Date());
      let referrer = '';
      try { referrer = document.referrer ? new URL(document.referrer).origin + '/' : ''; } catch { /* no usable referrer */ }
      const settings = {
        page_location: page, page_referrer: referrer, page_title: portal ? 'Create your POSINEXT account' : document.title,
        allow_google_signals: false, allow_ad_personalization_signals: false, send_page_view: false, ...campaign(),
      };
      window.gtag('config', ids.measurementId, settings);
      tag('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(ids.measurementId));
      window.gtag('event', 'page_view', { ...settings, send_to: ids.measurementId });
      if (marketing && canonical.pathname === '/pricing/' && !dedicatedPricingView) {
        dedicatedPricingView = true;
        emit('pricing_view', 'pricing_page');
      }
      for (const [event, buttonName] of queue.splice(0)) emit(event, buttonName);
    }
    // Clarity observes the document URL and DOM. Restrict it to queryless public pages and mask the page.
    if (marketing && ids.clarityId && !clarityLoaded && !location.search && !location.hash && location.pathname === canonical.pathname) {
      clarityLoaded = true;
      document.body.setAttribute('data-clarity-mask', 'true');
      window.clarity = window.clarity || function () { (window.clarity.q = window.clarity.q || []).push(arguments); };
      window.clarity('consentv2', { ad_Storage: 'denied', analytics_Storage: 'granted' });
      tag('https://www.clarity.ms/tag/' + encodeURIComponent(ids.clarityId));
    }
  }

  function stop() {
    if (active) {
      window['ga-disable-' + ids.measurementId] = true;
      window.gtag('consent', 'update', { ad_storage: 'denied', analytics_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
      for (const key of document.cookie.split('; ').map((item) => item.split('=')[0]).filter((key) => /^_ga(?:_[A-Z0-9]+)?$/.test(key))) {
        document.cookie = key + '=; Max-Age=0' + cookieScope;
        document.cookie = key + '=; Max-Age=0; Path=/; Secure; SameSite=Lax';
      }
    }
    if (clarityLoaded) window.clarity('consentv2', { ad_Storage: 'denied', analytics_Storage: 'denied' });
    if (active || clarityLoaded) location.reload();
  }

  // A shared preference can change on another tab or the other POSINEXT subdomain.
  window.addEventListener('focus', () => {
    if (active || clarityLoaded) { if (!allowed()) stop(); }
    else if (loaded && allowed()) start();
  });

  function preferences() {
    const settings = document.querySelector('[data-analytics-preferences]');
    const panel = document.createElement('aside');
    panel.className = 'analytics-consent';
    panel.setAttribute('aria-label', 'Analytics preferences');
    const text = document.createElement('p');
    text.textContent = 'POSINEXT uses analytics to understand how people use the site. You can turn it off here.';
    const actions = document.createElement('div');
    const button = (label, allowed) => {
      const element = document.createElement('button');
      element.type = 'button'; element.textContent = label;
      element.addEventListener('click', () => {
        document.cookie = consentCookie + '=' + (allowed ? 'yes' : 'no') + '; Max-Age=15552000' + cookieScope;
        panel.hidden = true;
        if (allowed) start(); else stop();
        settings?.focus();
      });
      return element;
    };
    const privacy = document.createElement('a');
    privacy.href = '/privacy/'; privacy.textContent = 'Privacy notice';
    actions.append(button('Turn off analytics', false), button('Keep analytics on', true), privacy);
    panel.append(text, actions);
    panel.hidden = true; // no banner: the panel opens only from the footer's Analytics preferences link
    document.body.append(panel);
    if (settings) {
      settings.hidden = false;
      settings.addEventListener('click', () => {
        panel.hidden = !panel.hidden;
        if (!panel.hidden) actions.querySelector('button').focus();
      });
    }
  }

  if (marketing) {
    document.addEventListener('click', (e) => {
      const anchor = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!anchor) return;
      const { protocol, hostname } = new URL(anchor.href, location.href);
      if (protocol === 'mailto:') emit('email_click', 'email_link');
      else if (protocol === 'tel:') emit('phone_click', 'phone_link');
      else if (protocol === 'https:' && ['wa.me', 'api.whatsapp.com', 'www.whatsapp.com', 'web.whatsapp.com'].includes(hostname)) emit('whatsapp_click', 'whatsapp_link');
    });
  }
  if (portal && !allowed()) return;
  fetch(api, { credentials: 'omit', signal: AbortSignal.timeout(5000) }).then((r) => r.ok ? r.json() : null).then((config) => {
    if (!config) return;
    const measurementId = portal ? config.portalMeasurementId || config.measurementId : config.measurementId;
    if (/^G-[A-Z0-9]{4,20}$/.test(measurementId ?? '')) ids.measurementId = measurementId;
    if (/^[a-z0-9]{4,32}$/i.test(config.clarityId ?? '')) ids.clarityId = config.clarityId;
    loaded = true;
    if (marketing && (ids.measurementId || ids.clarityId)) preferences();
    start();
  }).catch(() => { loaded = true; queue.length = 0; });
})();
