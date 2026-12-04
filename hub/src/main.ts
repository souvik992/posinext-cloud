// Starts PosiNext Cloud. Environment:
//   HUB_PORT (default 4900), HUB_HOST (default 0.0.0.0), HUB_DATA_DIR (default ./hub-data)
//   HUB_ADMIN_KEY      required for the admin page (/admin) and /v1/admin (stores, pairing codes, devices, settings)
//   HUB_METRICS_TOKEN  read-only key for GET /metrics (Prometheus text; Authorization: Bearer <token>; X-Admin-Key also
//                      works). Neither set: /metrics does not exist (404). Give a monitoring agent this, never the admin key.
//   HUB_PUBLIC_URL     the hub's https address as shops reach it, used in connection links (else taken from the admin's browser)
//   HUB_DEV_OTP=1      return OTP codes in responses (development and the demo page only; never in production)
//   HUB_ROUTING_URL    optional OSRM-compatible server for real road distances (else each store's road factor);
//                      only the starting value: a routing server saved on the admin page wins
//   HUB_ONLINE_PAYMENTS=1  online payment (phase 3; needs a payment gateway)
//   HUB_DEVICE_DOMAIN  P6-02: devices reach an outlet at https://<store>.<this domain> (default: the host of HUB_PUBLIC_URL)
//   HUB_OUTLET_SERVER  P6-04: the DinePOS server for hosted outlets (default: ../../outlet-server/server.mjs in this repository)
//   HUB_TIMEZONE       P6-04: hosted outlets' time zone (default Asia/Kolkata)
//   HUB_BREVO_API_KEY, HUB_MAIL_FROM (+ HUB_MAIL_FROM_NAME)  P7-01: email for customer accounts (Brevo). Not set: sign-up is closed
//   HUB_LICENCE_SIGNING_KEY_FILE  P7-02: the cloud's licence signing key (PEM; default <HUB_DATA_DIR>/licence-signing-key.pem if there)
//   HUB_BROWSER_DEMO=1 P7-04: offer the browser demo (off by default since P8-05: the trial is the Windows app)
//   HUB_MAX_DEMOS      P7-04: browser demos running at once (default 10); HUB_DEMO_SEED: the sample outlet (default ../../outlet-server/demo-seed.json)
//   HUB_DEV_MAIL=1     P7-01: development only: no email provider, codes go to this log and sign-up is open
//   HUB_SKIP_EMAIL_VERIFY=1  sign-up without the emailed code (signed in at once); for getting started before email is set up
//   HUB_ALERT_WEBHOOK  Slack / Discord / Google Chat webhook for alerts (hosted outlet down, backups failing)
//   HUB_PORTAL_DIR     P8-09: the built customer portal (deploy/portal.sh fetches it); HUB_PORTAL_DOMAIN: its address
//   HUB_SMTP_HOST, HUB_SMTP_USER, HUB_SMTP_PASS (+ HUB_SMTP_PORT, default 465)  email through a mailbox's SMTP server; or set it up on the admin page (Hub settings > Email). HUB_SMTP_SECURITY=tls|starttls (587: starttls)
//                      instead of Brevo (e.g. Zoho: smtppro.zoho.in, support@posinext.com, an app password)
//   HUB_DEMO_REQUEST_TO  where posinext.com "Book a Demo" requests are emailed (needs Brevo or SMTP above); never shown on the site
//   HUB_MSG91_AUTH_KEY, HUB_MSG91_TEMPLATE_ID (+ HUB_MSG91_OTP_VAR, default otp)  SMS codes through MSG91 (src/sms.ts). Not set:
//                      no SMS is sent, and the admin page cannot switch on checks that send SMS (security checks)
//   HUB_SUPPORT_NOTIFY_TO  the support inbox (e.g. support@posinext.com): gets each new portal ticket and customer reply; or set it on the admin page (Hub settings > Email)
//   HUB_IMAP_HOST, HUB_IMAP_USER, HUB_IMAP_PASS (+ HUB_IMAP_PORT, default 993)  the support mailbox, read every 2 minutes: each email to it gets a ticket number; or set it on the admin page (Hub settings > Email)
//   HUB_SHUTDOWN_GRACE_MS    how long running requests may take to finish on shutdown (default 10000)
//   HUB_SHUTDOWN_TIMEOUT_MS  the whole shutdown's limit, then the process exits with code 1 (default 30000)
//   GITHUB_TOKEN       P8-04: optional; downloads not uploaded yet come from GitHub Releases (60 requests an hour without it)
// Installers uploaded with `npm run release` (P8-11) are kept in <HUB_DATA_DIR>/downloads (the newest 3 of each).
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Hub } from './hub.ts';
import { createHubServer } from './http.ts';
import { smsFromEnv } from './sms.ts';
import { UrbanPiper } from './urbanpiper.ts';
import { Ownly } from './ownly.ts';
import { HostedOutlets } from './hosted.ts';
import { Monitor } from './monitor.ts';
import { mailerFromEnv } from './mailer.ts';
import { Downloads } from './downloads.ts';
import { Portal } from './portal.ts';
import { BackgroundJob, createShutdown, hubShutdownStages } from './lifecycle.ts';
import { logger } from './logger.ts';
import { runOperation } from './request-context.ts';
import { backgroundErrorInfo, classifyError, reportError } from './errors.ts';

const dir = process.env.HUB_DATA_DIR ?? './hub-data';
mkdirSync(dir, { recursive: true });
function signingKeyFile(): string | undefined {
  const f = process.env.HUB_LICENCE_SIGNING_KEY_FILE || join(dir, 'licence-signing-key.pem');
  return existsSync(f) ? f : undefined;
}
// structured JSON lines (src/logger.ts): HUB_LOG_LEVEL, HUB_ENVIRONMENT, HUB_INSTANCE_ID
const log = logger;
const hub = new Hub({
  dbPath: join(dir, 'hub.db'), devOtp: process.env.HUB_DEV_OTP === '1', onlinePayments: process.env.HUB_ONLINE_PAYMENTS === '1', log, sendSms: smsFromEnv(process.env),
  settingDefaults: { routingUrl: process.env.HUB_ROUTING_URL ?? '' },
  mailer: mailerFromEnv(process.env, log), licenceSigningKey: signingKeyFile(), allowLogMailer: process.env.HUB_DEV_MAIL === '1',
  skipEmailVerify: process.env.HUB_SKIP_EMAIL_VERIFY === '1',
});
if (process.env.HUB_SKIP_EMAIL_VERIFY === '1') log.warn('HUB_SKIP_EMAIL_VERIFY=1: sign-up does not check email addresses (set up email, then remove it)', { event: 'CONFIG_EMAIL_VERIFY_OFF' });
if (!process.env.HUB_ADMIN_KEY) log.warn('HUB_ADMIN_KEY is not set: store admin is disabled (use scripts/admin.ts on this machine)', { event: 'CONFIG_ADMIN_DISABLED' });
else log.info('hub admin page: /admin');
const urbanpiper = new UrbanPiper(hub, { log }); // Swiggy / Zomato (set up per store on the admin page)
const ownly = new Ownly(hub, { apiBase: process.env.OWNLY_API_BASE_URL, publicBase: process.env.OWNLY_API_BASE_URL ? process.env.HUB_PUBLIC_URL : undefined, defaultImage: process.env.OWNLY_DEFAULT_IMAGE_URL });
// P6-04: outlets with no main PC: their DinePOS server runs here, one per outlet, data in <HUB_DATA_DIR>/outlets
const hosted = new HostedOutlets(hub, {
  serverEntry: process.env.HUB_OUTLET_SERVER ?? join(import.meta.dirname, '..', '..', 'outlet-server', 'server.mjs'),
  dataRoot: join(dir, 'outlets'),
  timeZone: process.env.HUB_TIMEZONE ?? 'Asia/Kolkata',
  log,
});
hosted.start();
// alerts: hosted outlets down, backups failing (deploy/backup.sh writes backup-status.json every hour)
const monitor = new Monitor(hub, { hosted, backupStatusFile: join(dir, 'backup-status.json'), webhook: process.env.HUB_ALERT_WEBHOOK || undefined, log });
// background jobs (src/lifecycle.ts BackgroundJob): never overlapping, failures logged, stopped and waited for on shutdown
const monitorJob = new BackgroundJob('monitor', () => monitor.tick(), log);
const watcher = setInterval(() => void monitorJob.run(), 30_000);
watcher.unref();
const outletServerDir = join(import.meta.dirname, '..', '..', 'outlet-server');
// P8-04 / P8-11: Windows downloads: installers uploaded by `npm run release` (kept in <HUB_DATA_DIR>/downloads), else the
// newest GitHub Release (GITHUB_TOKEN optional: more API requests an hour)
const downloads = new Downloads(hub.db, { dir: join(dir, 'downloads'), githubToken: process.env.GITHUB_TOKEN || undefined, log });
const browserDemo = process.env.HUB_BROWSER_DEMO === '1' ? { seed: process.env.HUB_DEMO_SEED ?? join(outletServerDir, 'demo-seed.json'), max: Number(process.env.HUB_MAX_DEMOS ?? 10) || 10 } : undefined;
// P8-09: the customer portal on its own address (HUB_PORTAL_DOMAIN; else any portal.<host>)
const portal = process.env.HUB_PORTAL_DIR ? new Portal({ dir: process.env.HUB_PORTAL_DIR, hosts: (process.env.HUB_PORTAL_DOMAIN ?? '').split(',') }) : undefined;
const server = createHubServer(hub, { downloads, ...(portal ? { portal } : {}), ...(browserDemo ? { demo: browserDemo } : {}), hosted, monitor, adminKey: process.env.HUB_ADMIN_KEY, metricsToken: process.env.HUB_METRICS_TOKEN || undefined, publicUrl: process.env.HUB_PUBLIC_URL || undefined, deviceDomain: process.env.HUB_DEVICE_DOMAIN || undefined, extraDeviceDomains: (process.env.HUB_EXTRA_DOMAINS ?? '').split(',').filter((d) => d.trim()), urbanpiper, ownly, demoRequestTo: process.env.HUB_DEMO_REQUEST_TO || undefined, supportNotifyTo: process.env.HUB_SUPPORT_NOTIFY_TO || undefined,
  ...(process.env.HUB_IMAP_HOST && process.env.HUB_IMAP_USER && process.env.HUB_IMAP_PASS
    ? { supportMailbox: { host: process.env.HUB_IMAP_HOST, port: Number(process.env.HUB_IMAP_PORT) || 993, user: process.env.HUB_IMAP_USER, pass: process.env.HUB_IMAP_PASS } } : {}),
  log });
const sweeper = setInterval(() => runOperation('sweep', () => {
  try { hub.sweep(); } catch (e) { reportError(log, 'sweep failed', e, { event: 'SWEEP_FAILED' }, backgroundErrorInfo(e)); }
  // each integration on its own: one failing never stops the other or the sweep
  void urbanpiper.pump().catch((e) => reportError(log, 'urbanpiper outbox failed', e, { event: 'URBANPIPER_OUTBOX_FAILED' }, backgroundErrorInfo(e)));
  void ownly.pump().catch((e) => reportError(log, 'ownly sync failed', e, { event: 'OWNLY_SYNC_FAILED' }, backgroundErrorInfo(e)));
}), 5000);
// P7-04: browser demos past their 72 hours are stopped and deleted
const demoJob = new BackgroundJob('demo sweep', () => server.demos?.sweep(), log);
const demoSweeper = setInterval(() => void demoJob.run(), 60_000);
demoSweeper.unref();
// the support mailbox: each new email becomes a ticket (src/support.ts); nothing happens until a mailbox is set up
const mailboxJob = new BackgroundJob('support mailbox check', async () => {
  const r = await server.support.checkMailbox();
  if (r.error) log.warn('support mailbox check failed', { event: 'SUPPORT_MAILBOX_CHECK_FAILED', reason: r.error });
}, log);
const mailboxChecker = setInterval(() => void mailboxJob.run(), 120_000);
mailboxChecker.unref();
const port = Number(process.env.HUB_PORT ?? 4900);
server.listen(port, process.env.HUB_HOST ?? '0.0.0.0', () => log.info(`PosiNext Cloud on http://localhost:${port} (data: ${dir})`, { event: 'HUB_STARTED', port, dataDir: dir }));

// Graceful shutdown (src/lifecycle.ts hubShutdownStages), once however many signals arrive. In order: no new background
// runs and no outlet server restarts; HTTP drains (src/http.ts shutdown: tunnels, guest relay, event streams, running
// requests, up to HUB_SHUTDOWN_GRACE_MS); the monitor check, demo sweep, mailbox check and Swiggy/Zomato / Ownly rounds
// already running finish (what is still due stays in the outboxes for the next start); hosted outlets stop; then the
// database closes. HUB_SHUTDOWN_TIMEOUT_MS: the whole shutdown's hard limit (then exit 1, the database left to SQLite's
// recovery on the next start).
const msEnv = (v: string | undefined, d: number) => (Number(v) > 0 ? Number(v) : d);
const shutdown = createShutdown({
  log,
  deadlineMs: msEnv(process.env.HUB_SHUTDOWN_TIMEOUT_MS, 30_000),
  onDeadline: () => process.exit(1),
  stages: hubShutdownStages({
    timers: [watcher, sweeper, demoSweeper, mailboxChecker],
    jobs: [monitorJob, demoJob, mailboxJob],
    pumps: [urbanpiper, ownly],
    server,
    hosted,
    hub,
    graceMs: msEnv(process.env.HUB_SHUTDOWN_GRACE_MS, 10_000),
    log,
  }),
});
let crashed = false;
const stop = (signal: string) => void shutdown.stop(signal).then((r) => {
  process.exitCode = r.ok && !crashed ? 0 : 1;
  // the process ends by itself once nothing is left running; a stray handle (e.g. a mail server connection mid-check)
  // gets one more second
  setTimeout(() => process.exit(), 1000).unref();
});
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
// a rejection nobody caught, or a throw outside every handler: Node would end the process on the spot (open requests
// cut, the database not closed). It is logged once, with its stack, and the hub stops the usual way with exit code 1;
// systemd starts it again. A process in an unknown state does not go on serving.
const crash = (event: string) => (e: unknown) => {
  reportError(log, event === 'UNCAUGHT_EXCEPTION' ? 'uncaught exception' : 'unhandled rejection', e, { event }, { ...classifyError(e), level: 'error' });
  crashed = true;
  stop(event);
};
process.on('unhandledRejection', crash('UNHANDLED_REJECTION'));
process.on('uncaughtException', crash('UNCAUGHT_EXCEPTION'));
