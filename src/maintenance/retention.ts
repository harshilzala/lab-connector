import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../logger.js';
import type { Db, Query } from '../db/index.js';

// =============================================================================
// Retention sweeper — purges each DB collection past its keep-window, and
// clears pre-V2 leftovers still on disk.
//
// V2 keeps everything in the embedded DB (src/db). Each collection has its own
// window (retention.policies), and they are NOT equivalent:
//
//   hmislog        the evidence trail — every HMIS/lane transaction. The lab
//                  needs this for 30 days, so it is the longest window.
//   wirelog        per-frame wire capture. High volume, short window (7d).
//   orderlog       order activity. Short window (7d).
//   orders/results the operational caches. 7d.
//   spool          patient results that never reached HMIS. Purging one
//                  discards it permanently — there is no copy anywhere else —
//                  so every spool purge is logged at warn with its barcode
//                  BEFORE the row goes, and includeSpoolPending can hold the
//                  pending rows back while still clearing the failed ones.
//
// The legacy file sweeps still run: an upgraded site's old logs\*.log and the
// pre-migration spool\<id>\{pending,failed}\*.json files age out the same way,
// so nothing is left behind after the data has moved into the DB.
// =============================================================================

/** Each collection, its age field, and whether it is a *log (vs an operational
 *  store/spool) — which decides its fallback window. */
const COLLECTIONS: Array<{ name: string; field: string; isLog: boolean }> = [
  { name: 'wirelog', field: 'at', isLog: true },
  { name: 'hmislog', field: 'ts', isLog: true },
  { name: 'orderlog', field: 'ts', isLog: true },
  { name: 'orders', field: 'updatedAt', isLog: false },
  { name: 'results', field: 'receivedAt', isLog: false },
  { name: 'spool', field: 'createdAt', isLog: false },
];

export interface RetentionOptions {
  db: Db;
  /** Per-collection keep-window in days; 0 keeps that collection forever. */
  policies: Record<string, number>;
  /** Fallback window for a store/spool collection missing from `policies`. */
  fallbackDays: number;
  /** Fallback window for a *log collection missing from `policies`. */
  fallbackLogDays: number;
  /** Pre-V2 log directory; its leftover *.log files age out at fallbackLogDays. */
  logDir: string;
  /** Pre-migration file spool root; swept until empty at fallbackDays. */
  spoolRoot: string;
  /** How often to sweep. The first sweep runs at startup. */
  intervalMs: number;
  /** Purge the spool's pending rows too. False clears only the failed ones. */
  includeSpoolPending: boolean;
  logger: Logger;
}

export interface SweepReport {
  dbRowsPurged: number;
  logFilesDeleted: number;
  spoolItemsDeleted: number;
  bytesFreed: number;
  errors: number;
}

export class RetentionSweeper {
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: RetentionOptions) {}

  /** Sweep now, then on the configured interval. */
  start(): void {
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), this.opts.intervalMs);
    // Do not hold the event loop open just to run a cleanup.
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass. Never throws — a cleanup failure must not stop the connector. */
  async sweep(): Promise<SweepReport> {
    const report: SweepReport = { dbRowsPurged: 0, logFilesDeleted: 0, spoolItemsDeleted: 0, bytesFreed: 0, errors: 0 };
    const now = Date.now();

    await this.sweepCollections(now, report);
    this.sweepLegacyLogs(now - this.opts.fallbackLogDays * DAY, report);
    this.sweepLegacySpool(now - this.opts.fallbackDays * DAY, report);

    if (report.dbRowsPurged || report.logFilesDeleted || report.spoolItemsDeleted || report.errors) {
      this.opts.logger.info(
        {
          policies: this.opts.policies,
          dbRows: report.dbRowsPurged,
          logFiles: report.logFilesDeleted,
          spoolFiles: report.spoolItemsDeleted,
          freedKb: Math.round(report.bytesFreed / 1024),
          errors: report.errors,
        },
        'retention sweep complete',
      );
    }
    return report;
  }

  /** The keep-window for one collection, falling back by its kind. */
  private windowDays(name: string, isLog: boolean): number {
    const p = this.opts.policies[name];
    if (typeof p === 'number') return p;
    return isLog ? this.opts.fallbackLogDays : this.opts.fallbackDays;
  }

  // ---------------------------------------------------------------------------
  private async sweepCollections(now: number, report: SweepReport): Promise<void> {
    for (const { name, field, isLog } of COLLECTIONS) {
      const days = this.windowDays(name, isLog);
      if (days <= 0) continue; // 0 = keep this collection forever
      const cutoffIso = new Date(now - days * DAY).toISOString();
      try {
        if (name === 'spool') {
          report.dbRowsPurged += await this.purgeSpool(cutoffIso);
        } else {
          report.dbRowsPurged += await this.opts.db.collection(name).purgeOlderThan(field, cutoffIso);
        }
      } catch (err) {
        this.opts.logger.warn(
          { collection: name, err: err instanceof Error ? err.message : String(err) },
          'could not purge a collection',
        );
        report.errors++;
      }
    }
  }

  /** Spool purge: name every barcode at warn while the row is still readable —
   *  that line is all that survives it — then remove. */
  private async purgeSpool(cutoffIso: string): Promise<number> {
    const col = this.opts.db.collection('spool');
    const q: Query = { createdAt: { $lt: cutoffIso } };
    if (!this.opts.includeSpoolPending) q.state = 'failed';
    const doomed = await col.find(q);
    for (const d of doomed) {
      const payload = (d as { payload?: { barcode?: string; results?: unknown[] } }).payload;
      this.opts.logger.warn(
        {
          id: (d as { id?: string }).id,
          state: (d as { state?: string }).state,
          barcode: payload?.barcode,
          results: Array.isArray(payload?.results) ? payload!.results!.length : undefined,
        },
        'discarding an unfiled result past the retention window',
      );
    }
    return col.remove(q, { multi: true });
  }

  // ---- legacy on-disk cleanup (pre-V2 / pre-migration) ----------------------
  private sweepLegacyLogs(cutoff: number, report: SweepReport): void {
    for (const entry of this.entries(this.opts.logDir)) {
      if (!entry.endsWith('.log')) continue;
      const path = join(this.opts.logDir, entry);
      let size = 0;
      try {
        const st = statSync(path);
        if (!st.isFile() || st.mtimeMs >= cutoff) continue;
        size = st.size;
        rmSync(path);
      } catch (err) {
        this.opts.logger.debug(
          { path, err: err instanceof Error ? err.message : String(err) },
          'could not delete an expired log file',
        );
        report.errors++;
        continue;
      }
      report.logFilesDeleted++;
      report.bytesFreed += size;
    }
  }

  private sweepLegacySpool(cutoff: number, report: SweepReport): void {
    const buckets = this.opts.includeSpoolPending ? ['pending', 'failed'] : ['failed'];
    for (const analyzerId of this.entries(this.opts.spoolRoot)) {
      for (const bucket of buckets) {
        const dir = join(this.opts.spoolRoot, analyzerId, bucket);
        for (const file of this.entries(dir)) {
          if (!file.endsWith('.json')) continue;
          const path = join(dir, file);
          try {
            const st = statSync(path);
            if (!st.isFile()) continue;
            if (this.ageOf(path, st.mtimeMs) >= cutoff) continue;
            this.opts.logger.warn(
              { analyzer: analyzerId, bucket, id: file.slice(0, -5), ...this.describe(path) },
              'discarding an unfiled result past the retention window (legacy file spool)',
            );
            rmSync(path);
            report.spoolItemsDeleted++;
            report.bytesFreed += st.size;
          } catch (err) {
            this.opts.logger.warn(
              { path, err: err instanceof Error ? err.message : String(err) },
              'could not delete an expired spool item',
            );
            report.errors++;
          }
        }
      }
    }
  }

  /** Envelope `createdAt` when readable, else mtime — a retry rewrites the file
   *  and would otherwise make a stale item look perpetually fresh. */
  private ageOf(path: string, mtimeMs: number): number {
    try {
      const env = JSON.parse(readFileSync(path, 'utf8')) as { createdAt?: string };
      const created = env.createdAt ? Date.parse(env.createdAt) : NaN;
      return Number.isFinite(created) ? created : mtimeMs;
    } catch {
      return mtimeMs;
    }
  }

  private describe(path: string): { barcode?: string; results?: number; attempts?: number } {
    try {
      const env = JSON.parse(readFileSync(path, 'utf8')) as {
        attempts?: number;
        payload?: { barcode?: string; results?: unknown[] };
      };
      return {
        barcode: env.payload?.barcode,
        results: Array.isArray(env.payload?.results) ? env.payload.results.length : undefined,
        attempts: env.attempts,
      };
    } catch {
      return {};
    }
  }

  private entries(dir: string): string[] {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  }
}

const DAY = 24 * 60 * 60 * 1000;
