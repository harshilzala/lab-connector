import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../logger.js';
import type { MirthAcknowledgeItem, PatientDemographics, PendingOrders } from '../types.js';
import { safeSpoolId } from '../queue/spool.js';
import { FileTextCache } from '../queue/file-cache.js';
import type { Lane } from '../hmis/lanes.js';

// =============================================================================
// OrderStore — the connector's durable memory of every HMIS order row it has
// seen for one analyzer, keyed by barcode.
//
// Why this exists. The HMIS results endpoint files a value against a
// labResultId, and the ONLY place that id is ever offered is the pending row.
// The pending endpoint, in turn, only returns rows nobody has acknowledged yet.
// So the moment a row is acknowledged — by this connector after filing, or by
// anything else that has ever polled the gateway — the id is gone, and a result
// that arrives afterwards (a rerun, a correction, a result that reached us
// after a restart, an order the previous middleware acknowledged) has nothing
// to be filed against.
//
// The retired middleware solved this with a MySQL table that cached every row
// it pulled. This is the same idea with no database: one JSON file per barcode
// under spool/<analyzer>/orders/, written before anything is sent to the
// analyzer, read back at result time. It also remembers which assay codes have
// already been downloaded to the instrument, so the order poller can hand over
// only what is new instead of re-programming a sample on every tick.
//
// A cache, not the source of truth: HMIS is still consulted live whenever the
// store cannot answer, and entries age out after ORDER_RETENTION_DAYS.
// =============================================================================

/** How the rows for a barcode reached the store. Informational. */
export type OrderSource = 'poll' | 'query' | 'result' | 'import' | 'resend';

export interface StoredOrder {
  /** Canonical (trimmed, upper-cased) barcode — the file is named after it. */
  barcode: string;
  /** Barcode exactly as HMIS spells it, which is what the analyzer is sent. */
  sampleId: string;
  /** One row per ordered test, ready for the acknowledge body. */
  rows: MirthAcknowledgeItem[];
  testCodes: string[];
  patient: PatientDemographics | null;
  /** The patient each HMIS lane last gave for this tube, refreshed from that
   *  lane's rows on every upsert — so a patient corrected in HMIS clears the
   *  both-mode mismatch hold. `patient` above stays what the machine is sent. */
  patients?: Partial<Record<Lane, PatientDemographics | null>>;
  specimenType: string | null;
  priority: 'S' | 'R';
  /** Assay identifiers already handed to the analyzer. */
  downloaded: string[];
  firstSeenAt: string;
  updatedAt: string;
  source: OrderSource;
}

export interface UpsertResult {
  order: StoredOrder;
  /** Test codes present in `order` that the analyzer has not been given yet. */
  newCodes: string[];
}

/** Entries untouched for this long are dropped — an order this old will never
 *  be resulted, and the row it holds is already history in HMIS too. */
export const ORDER_RETENTION_DAYS = 30;

export function canonicalBarcode(barcode: string): string {
  return (barcode ?? '').trim().toUpperCase();
}

/** How assay identifiers are compared everywhere the store looks at them. */
export const codeKey = (identifier: string): string => (identifier ?? '').trim().toUpperCase();

export class OrderStore {
  /** Lazily filled by count(); null means "re-read the directory". */
  private cachedCount: number | null = null;

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
    /** The lane a row with no `source` belongs to — the analyzer's FIRST
     *  lane. Rows stored before lanes existed carry none. */
    private readonly defaultLane?: Lane,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  get(barcode: string): StoredOrder | null {
    const key = canonicalBarcode(barcode);
    if (!key) return null;
    return this.read(key);
  }

  /** Every stored order. Reads the directory — for the console, not the poll loop. */
  list(): StoredOrder[] {
    const out: StoredOrder[] = [];
    for (const file of this.listFiles()) {
      const o = this.read(file.replace(/\.json$/, ''));
      if (o) out.push(o);
    }
    return out;
  }

  /**
   * Merge freshly fetched pending rows into the stored order for a barcode.
   *
   * Rows are matched on their assay identifier. A row whose identifier is new
   * is added. A row whose identifier is already stored but whose labResultId
   * differs is a RE-ORDER (the old row was resulted or cancelled and the test
   * raised again) — it replaces the stale row and is offered for download
   * again. A row identical to what is stored changes nothing.
   *
   * Returns the codes the analyzer has not been given yet, in the order HMIS
   * listed them — minus `neverDownload` (orderPoll.excludeTestCodes): those
   * are stored like any other row, so a result can still be joined, but are
   * never reported as waiting to be programmed.
   */
  upsert(
    barcode: string,
    pending: PendingOrders,
    source: OrderSource,
    opts: {
      neverDownload?: ReadonlySet<string>;
      /** Both HMIS mode: how two lanes' spellings of one assay are folded
       *  together, so a RE-ORDER in either lane clears every spelling of it
       *  from `downloaded` and the instrument runs it again. */
      sameAssay?: (identifier: string) => string;
    } = {},
  ): UpsertResult {
    const key = canonicalBarcode(barcode);
    const now = new Date().toISOString();
    const existing = this.read(key);

    const order: StoredOrder = existing ?? {
      barcode: key,
      sampleId: pending.sampleId || barcode,
      rows: [],
      testCodes: [],
      patient: null,
      specimenType: null,
      priority: 'R',
      downloaded: [],
      firstSeenAt: now,
      updatedAt: now,
      source,
    };

    // ROWS ARE KEYED ON THE PARAMETER, NOT ON THE IDENTIFIER ALONE.
    //
    // One HMIS identifier can name TWO parameters of the same service, and
    // then keeping one row per identifier silently throws the other away.
    // PL2609240006, 24 Sep 2026: HMIS offered service 3141 with both
    // "RBC" #2152 (the peripheral-smear line) and "RBC" #2124 (RBC COUNT),
    // and both "WBC" #2166 and "WBC" #2123 — 26 rows. Keyed on the
    // identifier, 24 were stored and #2124 and #2123 were gone, because the
    // gateway returns the rows in a different order on every poll and the
    // last one of a pair won. #2152 is in that analyzer's
    // excludeParameterIds (it must never be filed into), so the instrument's
    // RBC then matched nothing, the "RBC COUNT" alias matched nothing, and
    // fillMissingOrderRows invented a row — which HMIS accepted at the API
    // and which never appeared on the report. "RBC Count not transferred",
    // intermittently, depending on which row won the coin flip that poll.
    //
    // With the parameter in the key both rows survive, and
    // excludeParameterIds then does exactly what it documents: RBC resolves
    // to #2124 and WBC to #2123, uniquely, carrying HMIS's own identifier
    // spelling and real labResultId. Nothing is rebuilt and no alias is
    // needed. A row with no parameterId (the "Numeric" services on the
    // VITROS) keys on its labResultId instead, which is what distinguishes
    // those, and falls back to the bare identifier if it has neither.
    const byCode = new Map<string, MirthAcknowledgeItem>();
    for (const row of order.rows) byCode.set(rowKey(row, this.defaultLane), row);
    const downloaded = new Set(order.downloaded.map(codeKey));

    let changed = existing === null;
    for (const row of pending.ackItems) {
      const k = rowKey(row, this.defaultLane);
      if (!k) continue;
      const have = byCode.get(k);
      // A row the C1 migration attributed is replaced by the same row coming
      // from the gateway itself — from then on its lane is known, not inferred.
      if (have && sameRow(have, row) && !(have.migrated && !row.migrated)) continue;
      if (have && have.labResultId !== row.labResultId) {
        // Re-ordered: the instrument must run it again.
        downloaded.delete(codeKey(row.identifier));
        if (opts.sameAssay) {
          const k = opts.sameAssay(row.identifier);
          for (const c of order.downloaded) if (opts.sameAssay(c) === k) downloaded.delete(codeKey(c));
        }
      }
      byCode.set(k, row);
      changed = true;
    }

    // Sample-level attributes: keep what we have, fill in what was missing.
    if (!order.patient && pending.patient) {
      order.patient = pending.patient;
      changed = true;
    }
    if (order.specimenType === null && pending.specimenType !== null) {
      order.specimenType = pending.specimenType;
      changed = true;
    }
    for (const [lane, pt] of Object.entries(pending.patients ?? {}) as Array<[Lane, PatientDemographics | null]>) {
      if (JSON.stringify(order.patients?.[lane] ?? null) === JSON.stringify(pt ?? null) && order.patients && lane in order.patients) continue;
      order.patients = { ...(order.patients ?? {}), [lane]: pt ?? null };
      changed = true;
    }
    if (order.priority === 'R' && pending.priority === 'S') {
      order.priority = 'S';
      changed = true;
    }

    // LOCAL-PATCH-ABG (2026-11-15, ported from the live bundle). Radiometer
    // ABL800, ABG service 2211 (BIO0000265): HMIS lists the six gas rows on
    // EC013 for under a minute and then drops them, so the 60 s poll often
    // missed them and the gas values stayed unfiled. HMIS still accepts posts
    // for those parameters under the order's labResultId, so any ABL800 order
    // that has 2211 rows gets the missing gas rows, cloned from a 2211 row.
    try {
      if (/radiometer-abl800/.test(String(this.dir))) {
        const gas: Array<[string, number]> = [['pH', 1332], ['pCO2', 1333], ['pO2', 1334], ['HCO3-', 1336], ['ABE', 1337], ['sO2', 1339]];
        const rows = [...byCode.values()];
        const ids = new Set(rows.map((r) => String(r.identifier || '').toLowerCase()));
        const pids = new Set(rows.filter((r) => Number(r.labServiceId) === 2211).map((r) => r.parameterId));
        const template = rows.find((r) => Number(r.labServiceId) === 2211 && r.resultType === 'PARAMETER' && !r.quarantined);
        if (template) {
          for (const [identifier, parameterId] of gas) {
            if (ids.has(identifier.toLowerCase()) || pids.has(parameterId as never)) continue;
            const row = { ...template, identifier, parameterId, localPatch: 'ABG' } as unknown as MirthAcknowledgeItem;
            const k = rowKey(row, this.defaultLane);
            if (k && !byCode.has(k)) {
              byCode.set(k, row);
              changed = true;
            }
          }
        }
      }
    } catch {
      /* a patch failure must never stop the order being stored */
    }

    order.rows = [...byCode.values()];
    // One entry per CODE, even though two rows may now share one: testCodes is
    // what the analyzer is programmed with and what "waiting" is counted from,
    // and the same assay must not be asked for twice.
    const codesSeen = new Set<string>();
    order.testCodes = order.rows
      .map((r) => r.identifier)
      .filter((c) => {
        const k = codeKey(c);
        if (!k || codesSeen.has(k)) return false;
        codesSeen.add(k);
        return true;
      });
    order.downloaded = order.downloaded.filter((c) => downloaded.has(codeKey(c)));
    const skip = opts.neverDownload ?? new Set<string>();
    const newCodes = order.testCodes.filter((c) => !downloaded.has(codeKey(c)) && !skip.has(codeKey(c)));

    if (changed) {
      order.updatedAt = now;
      order.source = source;
      this.write(order);
      // A brand-new barcode is the only thing here that moves the count;
      // re-writing an existing one does not.
      if (existing === null && this.cachedCount !== null) this.cachedCount += 1;
    }
    return { order, newCodes };
  }

  /** Record that these assay codes are now programmed on the analyzer. */
  markDownloaded(barcode: string, codes: string[]): void {
    const order = this.get(barcode);
    if (!order) return;
    const have = new Set(order.downloaded.map(codeKey));
    let changed = false;
    for (const c of codes) {
      const k = codeKey(c);
      if (!k || have.has(k)) continue;
      have.add(k);
      order.downloaded.push(c);
      changed = true;
    }
    if (changed) {
      order.updatedAt = new Date().toISOString();
      this.write(order);
    }
  }

  /**
   * How many barcodes the store holds.
   *
   * Cached, because this is read by the admin status endpoint, which the
   * dashboard polls every 5 seconds for every analyzer. Counting by listing the
   * directory meant a synchronous readdir over hundreds of files ~50,000 times
   * a day, on the same event loop that runs the ASTM and Kermit ACK timers —
   * blocking it there risks a link timing out, not just a slow page.
   *
   * The count only moves when a barcode is added (upsert) or swept, and both
   * update it, so the directory is read once per process rather than per poll.
   */
  count(): number {
    if (this.cachedCount === null) this.cachedCount = this.listFiles().length;
    return this.cachedCount;
  }

  /** Drop entries not touched within the retention window. Returns how many. */
  sweep(days = ORDER_RETENTION_DAYS, now = Date.now()): number {
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const file of this.listFiles()) {
      const path = join(this.dir, file);
      try {
        const st = statSync(path);
        let stamp = st.mtimeMs;
        try {
          const o = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredOrder>;
          const t = o.updatedAt ? Date.parse(o.updatedAt) : NaN;
          if (Number.isFinite(t)) stamp = t;
        } catch {
          /* unreadable — fall back to mtime */
        }
        if (stamp >= cutoff) continue;
        rmSync(path);
        this.texts.forget(path);
        removed++;
      } catch (err) {
        this.logger.warn({ path, err: err instanceof Error ? err.message : String(err) }, 'could not sweep an order entry');
      }
    }
    if (removed) {
      this.cachedCount = null; // recount lazily on the next status read
      this.logger.info({ removed, days }, 'expired order entries removed');
    }
    return removed;
  }

  /**
   * One-time lane attribution of rows written before lanes existed (addendum
   * C1). Runs only while `.lanes.json` is absent, then writes it, so it is
   * never guessed again: every row written since is tagged when it is stored.
   *
   * Started in SINGLE mode, the old rows can only have come from that one
   * lane: they are tagged with it and `migrated`. Started in BOTH mode there
   * is no telling — a site that ran GenX and then switched would otherwise
   * file HINAI values against GenX line ids — so they are QUARANTINED: kept,
   * but never used to file, acknowledge, certify, force or rebuild a row.
   */
  migrateLanes(lanes: readonly Lane[], log: Logger): { tagged: number; quarantined: number } {
    const marker = join(this.dir, '.lanes.json');
    const out = { tagged: 0, quarantined: 0 };
    if (existsSync(marker)) return out;
    const single = lanes.length === 1 ? lanes[0]! : null;
    for (const file of this.listFiles()) {
      const o = this.read(file.replace(/\.json$/, ''));
      if (!o) continue;
      let changed = false;
      for (const r of o.rows) {
        if (r.source !== undefined) continue;
        if (single) {
          r.source = single;
          r.migrated = true;
          out.tagged++;
        } else {
          r.source = null;
          r.quarantined = true;
          out.quarantined++;
        }
        changed = true;
      }
      if (changed) this.write(o);
    }
    try {
      writeFileSync(marker, JSON.stringify({ migratedAt: new Date().toISOString(), lanes: [...lanes] }, null, 2));
    } catch (err) {
      log.warn({ marker, err: err instanceof Error ? err.message : String(err) }, 'could not write the order-store lane marker — the migration runs again next start');
    }
    if (out.quarantined) {
      log.warn(
        { quarantined: out.quarantined, lanes },
        'cannot tell which HMIS these old order rows came from — start the new version in the mode the site ran before, then switch. They are kept but never used to file.',
      );
    } else if (out.tagged) {
      log.info({ tagged: out.tagged, lane: single }, 'order rows stored before HMIS lanes existed attributed to the analyzer’s one lane');
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  private fileFor(key: string): string {
    return join(this.dir, `${safeSpoolId(key)}.json`);
  }

  /** Order file text kept in memory, re-validated by stat (see FileTextCache). */
  private readonly texts = new FileTextCache();

  private read(key: string): StoredOrder | null {
    try {
      const raw = this.texts.read(this.fileFor(key));
      if (raw === null) return null;
      const o = JSON.parse(raw) as StoredOrder;
      if (!o || !Array.isArray(o.rows)) return null;
      // The file name is a LOSSY fold of the barcode: safeSpoolId rewrites the
      // characters Windows rejects, so "AB/CD" and "AB_CD" — or a QC id like
      // "KN TG 2 <0.02" and "KN TG 2 _0.02" — land on the same file. Returning
      // a neighbour's entry would hand this sample another sample's
      // labResultIds and file its results against the wrong lab order, so the
      // stored barcode has to agree with the one asked for.
      if (o.barcode !== key) {
        // upsert will now treat this barcode as new and overwrite the file, so
        // the cached total no longer reflects what is on disk.
        this.cachedCount = null;
        this.logger.warn(
          { asked: key, found: o.barcode, file: this.fileFor(key) },
          'order-store file name collision — ignoring the stored entry and falling back to a live HMIS lookup',
        );
        return null;
      }
      return o;
    } catch {
      return null;
    }
  }

  private write(order: StoredOrder): void {
    // temp file + rename inside: atomic on the same volume
    this.texts.write(this.fileFor(order.barcode), JSON.stringify(order, null, 2));
  }

  private listFiles(): string[] {
    try {
      // Dot files are bookkeeping (.lanes.json), not orders.
      return readdirSync(this.dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
    } catch {
      return [];
    }
  }
}

/**
 * Identity of one order row within a sample: the identifier plus the PARAMETER
 * it belongs to, and nothing else.
 *
 * Two rows of one service can share an identifier and differ only by
 * parameterId — HMIS names both #2152 and #2124 "RBC" (see the note in
 * upsert) — so the identifier alone is not an identity and both must survive.
 *
 * labResultId is deliberately NOT part of the key. A re-order of the same test
 * arrives as the same identifier and parameter with a NEW labResultId, and it
 * must REPLACE the old row so the instrument is asked to run it again
 * (test/order-store.test.ts). Keying on it left the stale row in place beside
 * the new one and the re-order was never offered. Rows carrying no
 * parameterId — the ECiQ's and VITROS's "Numeric" services — therefore share
 * one bucket per code, which is what they had before and all that can be told
 * apart about them.
 *
 * The LANE leads the key (both HMIS mode, 2026-10): HINAI and GenX each list
 * the same tube with their own labResultId, and both rows must survive — a
 * GenX row replacing a HINAI one would read as a re-order and file HINAI's
 * value against GenX's line. A row with no source belongs to the first lane.
 */
function rowKey(row: MirthAcknowledgeItem, defaultLane?: Lane): string {
  const k = codeKey(row.identifier);
  if (!k) return '';
  // A quarantined row (lane unknown) never shares a key with a real one, so a
  // fresh row is stored beside it rather than read as its re-order.
  const lane = row.quarantined ? 'quarantine' : (row.source ?? defaultLane ?? '');
  return `${lane}|${k}#${row.parameterId ?? ''}`;
}

function sameRow(a: MirthAcknowledgeItem, b: MirthAcknowledgeItem): boolean {
  return (
    a.labResultId === b.labResultId &&
    a.labServiceId === b.labServiceId &&
    a.parameterId === b.parameterId &&
    String(a.equipmentId ?? '') === String(b.equipmentId ?? '')
  );
}
