import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

/**
 * The hub's own metrics (PR 2), in memory and per process: they start at zero when the process starts and are read
 * in the Prometheus text format at GET /metrics (src/http.ts, token required). Nothing is sent anywhere.
 *
 * Small on purpose: counters, gauges and fixed-bucket histograms; label values only from fixed sets in the code
 * (method, route pattern, status, job name...), never a URL, an id, an address or anything a caller typed. Each metric
 * keeps at most maxSeries label combinations; past that, new ones are folded into one series whose labels are "other".
 * Values read at scrape time (connections are counted as they open and close; queue depths, hosted outlets and process
 * figures are read when /metrics is asked for) come from collectors; a collector that fails is skipped, never the page.
 *
 * Units: seconds for durations and ages, bytes for memory; counters end in _total.
 */

export type Labels = Record<string, string | number>;
const PREFIX = 'posinext_hub_';
const DEFAULT_MAX_SERIES = 500;
const OTHER = 'other';

const NAME = /^[a-z_][a-z0-9_]*$/;
/** A label value as stored: a string, at most 100 characters, no control characters. */
export function labelValue(v: unknown): string {
  const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '';
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100);
}
const escapeLabel = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const escapeHelp = (s: string) => s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
const fmt = (n: number) => (Number.isFinite(n) ? String(n) : n > 0 ? '+Inf' : n < 0 ? '-Inf' : 'NaN');

abstract class Metric {
  readonly name: string;
  readonly help: string;
  readonly labelNames: readonly string[];
  readonly maxSeries: number;
  abstract readonly type: 'counter' | 'gauge' | 'histogram';
  constructor(name: string, help: string, labelNames: readonly string[], maxSeries: number) {
    if (!NAME.test(name)) throw new Error(`bad metric name: ${name}`);
    for (const l of labelNames) if (!NAME.test(l) || l === 'le') throw new Error(`bad label name: ${l}`);
    this.name = PREFIX + name;
    this.help = help;
    this.labelNames = labelNames;
    this.maxSeries = maxSeries;
  }
  /** The series key for these labels (only the declared names, in order), or "other" once the metric is full. */
  protected key(labels: Labels | undefined, size: number, has: (k: string) => boolean): { key: string; values: string[] } {
    const values = this.labelNames.map((n) => labelValue(labels?.[n]));
    const key = JSON.stringify(values);
    if (has(key) || size < this.maxSeries) return { key, values };
    const other = this.labelNames.map(() => OTHER);
    return { key: JSON.stringify(other), values: other };
  }
  protected labelText(values: readonly string[], extra = ''): string {
    const parts = this.labelNames.map((n, i) => `${n}="${escapeLabel(values[i]!)}"`);
    if (extra) parts.push(extra);
    return parts.length ? `{${parts.join(',')}}` : '';
  }
  abstract lines(): string[];
}

export class Counter extends Metric {
  readonly type = 'counter';
  private readonly series = new Map<string, { values: string[]; n: number }>();
  /** Adds n (default 1; a negative or non-finite n is ignored: a counter only goes up). */
  inc(labels?: Labels, n = 1): void {
    if (!(n >= 0) || !Number.isFinite(n)) return;
    const { key, values } = this.key(labels, this.series.size, (k) => this.series.has(k));
    const s = this.series.get(key);
    if (s) s.n += n; else this.series.set(key, { values, n });
  }
  get(labels?: Labels): number { return this.series.get(JSON.stringify(this.labelNames.map((n) => labelValue(labels?.[n]))))?.n ?? 0; }
  get size(): number { return this.series.size; }
  lines(): string[] { return [...this.series.values()].map((s) => `${this.name}${this.labelText(s.values)} ${fmt(s.n)}`); }
}

export class Gauge extends Metric {
  readonly type = 'gauge';
  private readonly series = new Map<string, { values: string[]; n: number }>();
  private readonly collectors = new Map<string, () => Array<[Labels, number]> | number | undefined>();
  set(labels: Labels | undefined, n: number): void {
    if (!Number.isFinite(n)) return;
    const { key, values } = this.key(labels, this.series.size, (k) => this.series.has(k));
    const s = this.series.get(key);
    if (s) s.n = n; else this.series.set(key, { values, n });
  }
  inc(labels?: Labels, n = 1): void { this.set(labels, this.get(labels) + n); }
  /** Never below zero: a close counted twice cannot make a count of open things negative. */
  dec(labels?: Labels, n = 1): void { this.set(labels, Math.max(0, this.get(labels) - n)); }
  get(labels?: Labels): number { return this.series.get(JSON.stringify(this.labelNames.map((n) => labelValue(labels?.[n]))))?.n ?? 0; }
  /**
   * Values read when the metrics are asked for. One collector per key (e.g. one per outbox); a later one with the same
   * key replaces the earlier (the newest instance of a component is the one that counts).
   */
  collectWith(fn: () => Array<[Labels, number]> | number | undefined, key = ''): void { this.collectors.set(key, fn); }
  refresh(): void {
    for (const fn of this.collectors.values()) {
      try {
        const r = fn();
        if (typeof r === 'number') this.set(undefined, r);
        else if (Array.isArray(r)) for (const [l, n] of r) this.set(l, n);
      } catch { /* a value that cannot be read now (the database closed...) is left as it was */ }
    }
  }
  lines(): string[] { return [...this.series.values()].map((s) => `${this.name}${this.labelText(s.values)} ${fmt(s.n)}`); }
}

export class Histogram extends Metric {
  readonly type = 'histogram';
  readonly buckets: readonly number[];
  private readonly series = new Map<string, { values: string[]; counts: number[]; sum: number; count: number }>();
  constructor(name: string, help: string, labelNames: readonly string[], buckets: readonly number[], maxSeries: number) {
    super(name, help, labelNames, maxSeries);
    const b = [...buckets].filter((x) => Number.isFinite(x)).sort((a, z) => a - z);
    if (!b.length || b.some((x, i) => i > 0 && x === b[i - 1])) throw new Error(`bad buckets for ${name}`);
    this.buckets = b;
  }
  /** One observation (seconds for durations). Negative or non-finite values are ignored. */
  observe(labels: Labels | undefined, v: number): void {
    if (!Number.isFinite(v) || v < 0) return;
    const { key, values } = this.key(labels, this.series.size, (k) => this.series.has(k));
    let s = this.series.get(key);
    if (!s) { s = { values, counts: this.buckets.map(() => 0), sum: 0, count: 0 }; this.series.set(key, s); }
    // counts are per bucket here; the text format's cumulative counts are made when read
    const i = this.buckets.findIndex((b) => v <= b);
    if (i >= 0) s.counts[i]!++;
    s.sum += v;
    s.count++;
  }
  snapshot(labels?: Labels): { buckets: Array<[number, number]>; sum: number; count: number } | null {
    const s = this.series.get(JSON.stringify(this.labelNames.map((n) => labelValue(labels?.[n]))));
    if (!s) return null;
    let acc = 0;
    return { buckets: this.buckets.map((b, i) => [b, (acc += s.counts[i]!)] as [number, number]), sum: s.sum, count: s.count };
  }
  lines(): string[] {
    const out: string[] = [];
    for (const s of this.series.values()) {
      let acc = 0;
      this.buckets.forEach((b, i) => { acc += s.counts[i]!; out.push(`${this.name}_bucket${this.labelText(s.values, `le="${fmt(b)}"`)} ${acc}`); });
      out.push(`${this.name}_bucket${this.labelText(s.values, 'le="+Inf"')} ${s.count}`);
      out.push(`${this.name}_sum${this.labelText(s.values)} ${fmt(s.sum)}`);
      out.push(`${this.name}_count${this.labelText(s.values)} ${s.count}`);
    }
    return out;
  }
}

/** Seconds: 5 ms to 30 s (request handling, job runs). */
export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];
/** Seconds: 1 s to 1 day (how long a live connection stayed open). */
export const CONNECTION_BUCKETS = [1, 10, 60, 300, 1800, 3600, 6 * 3600, 24 * 3600];

export class Registry {
  private readonly metrics = new Map<string, Metric>();
  private readonly hooks = new Map<string, () => void>();
  /** Registered once; asking again for the same name and type returns the same metric. */
  private get<M extends Metric>(name: string, type: string, make: () => M): M {
    const m = this.metrics.get(PREFIX + name);
    if (m) { if (m.type !== type) throw new Error(`metric ${name} is a ${m.type}`); return m as M; }
    const n = make();
    this.metrics.set(n.name, n);
    return n;
  }
  counter(name: string, help: string, labelNames: readonly string[] = [], maxSeries = DEFAULT_MAX_SERIES): Counter {
    return this.get(name, 'counter', () => new Counter(name, help, labelNames, maxSeries));
  }
  gauge(name: string, help: string, labelNames: readonly string[] = [], maxSeries = DEFAULT_MAX_SERIES): Gauge {
    return this.get(name, 'gauge', () => new Gauge(name, help, labelNames, maxSeries));
  }
  histogram(name: string, help: string, labelNames: readonly string[] = [], buckets: readonly number[] = DURATION_BUCKETS, maxSeries = 200): Histogram {
    return this.get(name, 'histogram', () => new Histogram(name, help, labelNames, buckets, maxSeries));
  }
  /** Something to run before the metrics are read (e.g. the process figures); replaces an earlier hook of that name. */
  beforeRead(name: string, fn: () => void): void { this.hooks.set(name, fn); }
  /** The Prometheus text exposition format (version 0.0.4). */
  render(): string {
    for (const fn of this.hooks.values()) { try { fn(); } catch { /* skipped */ } }
    const out: string[] = [];
    for (const m of this.metrics.values()) {
      if (m instanceof Gauge) m.refresh();
      const lines = m.lines();
      if (!lines.length) continue;
      out.push(`# HELP ${m.name} ${escapeHelp(m.help)}`, `# TYPE ${m.name} ${m.type}`, ...lines);
    }
    return out.length ? `${out.join('\n')}\n` : '';
  }
}

/** The process's metrics: one registry per hub process, empty again after a restart. */
export const metrics = new Registry();

// ---------------------------------------------------------------- the hub's metrics (names in one place)

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
/** An HTTP method as a label: the usual ones, anything else "other" (a client can send any word). */
export const methodLabel = (m: string | undefined) => (m && METHODS.has(m) ? m : OTHER);
/** An HTTP status as a label: 100-599, anything else "other". */
export const statusLabel = (s: number) => (Number.isInteger(s) && s >= 100 && s <= 599 ? String(s) : OTHER);

export const http = {
  requests: metrics.counter('http_requests_total', 'HTTP requests answered, by method, route pattern and status (499: the client went away first).', ['method', 'route', 'status'], 2000),
  duration: metrics.histogram('http_request_duration_seconds', 'Time to answer an HTTP request, by method and route pattern (live streams are not included).', ['method', 'route'], DURATION_BUCKETS, 500),
  inFlight: metrics.gauge('http_requests_in_flight', 'HTTP requests being handled now (live streams not included).'),
  responses: metrics.counter('http_responses_total', 'HTTP error answers by class (4xx, 5xx).', ['class']),
  failures: metrics.counter('http_handler_failures_total', 'Requests that failed with a fault of the cloud or an outside service (a 5xx), by error kind (src/errors.ts).', ['kind']),
};

export type ConnectionType = 'sse' | 'device_stream' | 'tunnel' | 'hosted_stream';
export const connections = {
  active: metrics.gauge('connections_active', 'Live connections open now: sse (event streams), device_stream (a device\'s stream through an outlet tunnel), tunnel (outlet main PCs), hosted_stream (a device\'s stream to a hosted outlet).', ['type']),
  opened: metrics.counter('connections_opened_total', 'Live connections opened.', ['type']),
  closed: metrics.counter('connections_closed_total', 'Live connections closed, by reason: closed (either side ended it), replaced (an outlet connected again), shutdown (the hub stopping).', ['type', 'reason']),
  failed: metrics.counter('connections_failed_total', 'Live connections that could not be set up (a refused or broken handshake), by type and status.', ['type', 'status']),
  duration: metrics.histogram('connection_duration_seconds', 'How long live connections stayed open.', ['type'], CONNECTION_BUCKETS),
};

/**
 * One live connection: counted as open now, and as closed once (later calls do nothing), whatever closes it first.
 * Returns the function to call when it closes.
 */
export function trackConnection(type: ConnectionType, now: () => number = Date.now): (reason?: 'closed' | 'replaced' | 'shutdown') => void {
  const t0 = now();
  connections.active.inc({ type });
  connections.opened.inc({ type });
  let done = false;
  return (reason = 'closed') => {
    if (done) return;
    done = true;
    connections.active.dec({ type });
    connections.closed.inc({ type, reason });
    connections.duration.observe({ type }, (now() - t0) / 1000);
  };
}

export const jobs = {
  runs: metrics.counter('job_runs_total', 'Background job runs, by job and result (ok, failed).', ['job', 'result']),
  duration: metrics.histogram('job_duration_seconds', 'How long background job runs took.', ['job'], DURATION_BUCKETS, 50),
  running: metrics.gauge('jobs_running', 'Background jobs running now (0 or 1 each: runs never overlap).', ['job']),
};

export type OutboxName = 'urbanpiper' | 'ownly';
export const outbox = {
  processed: metrics.counter('outbox_processed_total', 'Outbox items handled, by outbox and result: sent, failed (given up), retry (tried again later).', ['outbox', 'result']),
  pending: metrics.gauge('outbox_pending', 'Outbox items not yet sent or given up (read when /metrics is asked for).', ['outbox']),
  overdue: metrics.gauge('outbox_overdue_seconds', 'How long the most overdue pending outbox item has been due (0 when none is due).', ['outbox']),
  oldest: metrics.gauge('outbox_oldest_age_seconds', 'Age of the oldest pending outbox item (UrbanPiper only: the Ownly outbox keeps no creation time).', ['outbox']),
};

export const hosted = {
  outlets: metrics.gauge('hosted_outlets', 'Hosted outlets: configured (enabled) and running (their server process is up).', ['state']),
  restarts: metrics.counter('hosted_outlet_restarts_total', 'Hosted outlet server processes that stopped unexpectedly and were restarted.'),
};

// ---------------------------------------------------------------- the process

const proc = {
  uptime: metrics.gauge('process_uptime_seconds', 'Seconds since this process started.'),
  rss: metrics.gauge('process_resident_memory_bytes', 'Resident set size: memory the process holds in RAM.'),
  heapUsed: metrics.gauge('process_heap_used_bytes', 'V8 heap in use.'),
  heapTotal: metrics.gauge('process_heap_total_bytes', 'V8 heap reserved.'),
  external: metrics.gauge('process_external_memory_bytes', 'Memory of C++ objects bound to JavaScript (Buffers included).'),
  cpu: metrics.gauge('process_cpu_seconds', 'CPU time used since the process started, by mode (user, system): cumulative, read as a rate.', ['mode']),
  loop: metrics.gauge('event_loop_delay_seconds', 'Event-loop delay over the last complete minute (p50, p99, max); high values mean requests wait for the CPU.', ['quantile']),
};
let loopMonitor: IntervalHistogram | null = null;
let loopWindow: { p50: number; p99: number; max: number } | null = null;
/** Starts measuring the event loop (once per process; the timer does not keep the process alive). */
export function startProcessMetrics(windowMs = 60_000): void {
  if (loopMonitor) return;
  try {
    loopMonitor = monitorEventLoopDelay({ resolution: 20 });
    loopMonitor.enable();
    const m = loopMonitor;
    setInterval(() => {
      // nanoseconds; a minute with no samples leaves the last figures
      if (m.count > 0) loopWindow = { p50: m.percentile(50) / 1e9, p99: m.percentile(99) / 1e9, max: m.max / 1e9 };
      m.reset();
    }, windowMs).unref();
  } catch { loopMonitor = null; }
}
metrics.beforeRead('process', () => {
  proc.uptime.set(undefined, process.uptime());
  const mem = process.memoryUsage();
  proc.rss.set(undefined, mem.rss);
  proc.heapUsed.set(undefined, mem.heapUsed);
  proc.heapTotal.set(undefined, mem.heapTotal);
  proc.external.set(undefined, mem.external);
  const cpu = process.cpuUsage();
  proc.cpu.set({ mode: 'user' }, cpu.user / 1e6);
  proc.cpu.set({ mode: 'system' }, cpu.system / 1e6);
  if (loopWindow) {
    proc.loop.set({ quantile: '0.5' }, loopWindow.p50);
    proc.loop.set({ quantile: '0.99' }, loopWindow.p99);
    proc.loop.set({ quantile: '1' }, loopWindow.max);
  }
});
/** For tests: the event-loop figures as if a window had just ended. */
export function _loopWindowForTests(w: { p50: number; p99: number; max: number } | null): void { loopWindow = w; }
