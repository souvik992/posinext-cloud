/**
 * Graceful shutdown of the cloud process (src/main.ts): named stages run one after another, once, however many signals
 * arrive. A stage that fails is logged and the next one still runs (the database is closed even if a hosted outlet
 * would not stop). A hard deadline ends the process if the stages together take too long.
 */

import { runOperation } from './request-context.ts';
import { backgroundErrorInfo, reportError } from './errors.ts';
import { jobs as jobMetrics } from './metrics.ts';

export interface ShutdownStage { name: string; run: () => unknown }

/**
 * A job the cloud runs on a timer (monitor check, demo sweep, support mailbox): runs never overlap, a failure is logged
 * (never an unhandled rejection), and once stopped no new run starts. stop() resolves when the run in progress ends.
 */
export class BackgroundJob {
  readonly name: string;
  /** The operation kind on its log lines (the name as a slug: 'support mailbox check' -> support-mailbox-check). */
  readonly kind: string;
  private readonly fn: () => unknown;
  private readonly log: ShutdownLog;
  private running: Promise<void> | null = null;
  private stopped = false;
  runs = 0;

  constructor(name: string, fn: () => unknown, log: ShutdownLog) {
    this.name = name;
    this.kind = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'job';
    this.fn = fn;
    this.log = log;
  }

  get busy(): boolean { return this.running !== null; }

  /** Starts a run, unless stopped or one is still going (then that one's promise). Never rejects. */
  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    this.runs++;
    // each run is its own operation (src/request-context.ts): a new operation_id, never a request's id
    this.running = runOperation(this.kind, async () => {
      // the next run is still due: a failure is logged (error for a fault of the cloud, else warn) and the timer goes on
      const job = this.kind, t0 = performance.now();
      jobMetrics.running.inc({ job });
      let result = 'ok';
      try { await this.fn(); } catch (e) { result = 'failed'; reportError(this.log, `${this.name} failed`, e, { event: 'BACKGROUND_JOB_FAILED', job: this.name }, backgroundErrorInfo(e)); }
      finally {
        jobMetrics.running.dec({ job });
        jobMetrics.runs.inc({ job, result });
        jobMetrics.duration.observe({ job }, (performance.now() - t0) / 1000);
      }
    }).finally(() => { this.running = null; });
    return this.running;
  }

  /** No new runs; resolves once the run in progress (if any) has finished. Never rejects. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.running ?? Promise.resolve();
  }
}

/** What the cloud's shutdown stops (src/main.ts), by structure so tests can give the real parts or stand-ins. */
export interface HubParts {
  timers: NodeJS.Timeout[];
  jobs: BackgroundJob[];
  /** Outboxes (UrbanPiper, Ownly): stop() means no new rounds, resolves when the running round ends. */
  pumps: Array<{ stop(): Promise<void> }>;
  server: { shutdown(o?: { graceMs?: number }): Promise<{ unfinished: number }> };
  hosted?: { stopRestarts(): void; stop(): Promise<void> };
  hub: { close(): void };
  graceMs: number;
  log: ShutdownLog;
}

/**
 * The cloud's shutdown, in order. The database closes last, only after every job, outbox round and request that uses it
 * has finished (or the hard deadline in createShutdown ends the process first, leaving the database to SQLite's own
 * recovery on the next start: WAL, synchronous FULL).
 */
export function hubShutdownStages(p: HubParts): ShutdownStage[] {
  return [
    {
      name: 'background jobs stopped',
      run: () => {
        for (const t of p.timers) clearInterval(t);
        // no new runs from here; the ones in progress are waited for below, after HTTP
        for (const j of p.jobs) void j.stop();
        for (const x of p.pumps) void x.stop();
        // an outlet server that exits now (systemd signals the whole service) is not started again
        p.hosted?.stopRestarts();
      },
    },
    {
      name: 'http drained',
      run: async () => {
        const r = await p.server.shutdown({ graceMs: p.graceMs });
        if (r.unfinished) p.log.warn('shutdown: requests still running after the grace period', { event: 'SHUTDOWN_REQUESTS_UNFINISHED', unfinished: r.unfinished });
      },
    },
    {
      name: 'background work finished',
      run: async () => {
        const busy = p.jobs.filter((j) => j.busy).map((j) => j.name);
        if (busy.length) p.log.info('shutdown: waiting for background jobs', { event: 'SHUTDOWN_WAITING_FOR_JOBS', busy });
        await Promise.all([...p.jobs.map((j) => j.stop()), ...p.pumps.map((x) => x.stop())]);
      },
    },
    { name: 'hosted outlets stopped', run: () => p.hosted?.stop() },
    { name: 'database closed', run: () => p.hub.close() },
  ];
}
export interface ShutdownLog { info(m: string, d?: unknown): void; warn(m: string, d?: unknown): void; error?(m: string, d?: unknown): void }
export interface ShutdownOptions {
  stages: ShutdownStage[];
  log: ShutdownLog;
  /** The whole shutdown may take this long; then onDeadline is called (main.ts: exit with code 1). */
  deadlineMs: number;
  onDeadline: () => void;
  now?: () => number;
}
export interface ShutdownResult { ok: boolean; failed: string[]; ms: number }

export function createShutdown(o: ShutdownOptions): { stop(reason: string): Promise<ShutdownResult>; readonly started: boolean } {
  const now = o.now ?? Date.now;
  let running: Promise<ShutdownResult> | null = null;
  const fail = (m: string, d: unknown) => (o.log.error ?? o.log.warn).call(o.log, m, d);
  return {
    get started() { return running !== null; },
    stop(reason: string): Promise<ShutdownResult> {
      if (running) {
        o.log.warn(`shutdown: ${reason} received, already shutting down`, { event: 'SHUTDOWN_SIGNAL_REPEATED', signal: reason });
        return running;
      }
      running = runOperation('shutdown', async () => {
        const start = now();
        o.log.info(`shutdown: started (${reason})`, { event: 'SHUTDOWN_STARTED', signal: reason });
        const deadline = setTimeout(() => {
          fail(`shutdown: not finished after ${o.deadlineMs} ms; stopping now`, { event: 'SHUTDOWN_DEADLINE_EXCEEDED', deadline_ms: o.deadlineMs });
          o.onDeadline();
        }, o.deadlineMs);
        deadline.unref();
        const failed: string[] = [];
        for (const s of o.stages) {
          const t = now();
          try {
            await s.run();
            o.log.info(`shutdown: ${s.name} done`, { event: 'SHUTDOWN_STAGE_COMPLETED', stage: s.name, duration_ms: now() - t });
          } catch (e) {
            failed.push(s.name);
            fail(`shutdown: ${s.name} failed`, { event: 'SHUTDOWN_STAGE_FAILED', stage: s.name, error: e });
          }
        }
        clearTimeout(deadline);
        const ms = now() - start;
        if (failed.length) o.log.warn('shutdown: finished with errors', { event: 'SHUTDOWN_COMPLETED', failed, duration_ms: ms });
        else o.log.info('shutdown: complete', { event: 'SHUTDOWN_COMPLETED', duration_ms: ms });
        return { ok: failed.length === 0, failed, ms };
      });
      return running;
    },
  };
}
