import type { Collection } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { MirthAcknowledgeItem, PatientDemographics, PendingOrders } from '../types.js';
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
// it pulled. V2 keeps the same idea in the embedded DB: one document per
// barcode in the `orders` collection, tagged with its analyzer. Loaded into an
// in-memory map at startup (init) so reads stay synchronous on the hot path;
// every write updates the map AND is awaited to the DB, so a value is durable
// before the caller moves on. The old per-barcode JSON files — and the
// safeSpoolId filename fold that let "AB/CD" and "AB_CD" collide onto one file —
// are gone; the map is keyed on the exact canonical barcode.
//
// A cache, not the source of truth: HMIS is still consulted live whenever the
// store cannot answer, and entries age out after ORDER_RETENTION_DAYS.
// =============================================================================

/** How the rows for a barcode reached the store. Informational. */
export type OrderSource = 'poll' | 'query' | 'result' | 'import' | 'resend';

export interface StoredOrder {
  /** Canonical (trimmed, upper-cased) barcode — the document key. */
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

/** A stored order document: the order plus the analyzer it belongs to. */
export interface StoredOrderRow extends StoredOrder {
  _id: string;
  analyzerId: string;
}

export interface UpsertResult {
  order: StoredOrder;
  /** Test codes present in `order` that the analyzer has not been given yet. */
  newCodes: string[];
}

/** Entries untouched for this long are dropped — an order this old will never
 *  be resulted, and the row it holds is already history in HMIS too. Kept to
 *  7 days (V2): matches retention.policies.orders, the short window the lab
 *  asked for; an order unresulted for a week is not coming back. */
export const ORDER_RETENTION_DAYS = 7;

export function canonicalBarcode(barcode: string): string {
  return (barcode ?? '').trim().toUpperCase();
}

/** How assay identifiers are compared everywhere the store looks at them. */
export const codeKey = (identifier: string): string => (identifier ?? '').trim().toUpperCase();

/** Reserved document id of the one-time lane-migration marker (see migrateLanes). */
const LANES_MARKER = '__lanes__';

export class OrderStore {
  /** In-memory authoritative copy of this analyzer's orders, by canonical barcode. */
  private readonly cache = new Map<string, StoredOrder>();
  private loaded = false;

  constructor(
    private readonly col: Collection<StoredOrderRow>,
    private readonly analyzerId: string,
    private readonly logger: Logger,
    /** The lane a row with no `source` belongs to — the analyzer's FIRST
     *  lane. Rows stored before lanes existed carry none. */
    private readonly defaultLane?: Lane,
  ) {}

  /**
   * Load this analyzer's orders into memory, then run the one-time lane
   * migration. Call once before the store is used (orchestrator.start()).
   */
  async init(lanes?: readonly Lane[]): Promise<void> {
    if (this.loaded) return;
    const rows = await this.col.find({ analyzerId: this.analyzerId });
    for (const r of rows) {
      if (r._id === this.docId(LANES_MARKER)) continue; // the marker, not an order
      const o = stripMeta(r);
      if (o.barcode && Array.isArray(o.rows)) this.cache.set(o.barcode, o);
    }
    this.loaded = true;
    if (lanes) await this.migrateLanes(lanes, this.logger);
  }

  get(barcode: string): StoredOrder | null {
    const key = canonicalBarcode(barcode);
    if (!key) return null;
    return this.cache.get(key) ?? null;
  }

  /** Every stored order — for the console. */
  list(): StoredOrder[] {
    return [...this.cache.values()];
  }

  /**
   * Merge freshly fetched pending rows into the stored order for a barcode.
   *
   * Rows are matched on their assay identifier plus parameter. A row whose key
   * is new is added. A row whose key is stored but whose labResultId differs is
   * a RE-ORDER (the old row was resulted or cancelled and the test raised
   * again) — it replaces the stale row and is offered for download again. A row
   * identical to what is stored changes nothing.
   *
   * Returns the codes the analyzer has not been given yet, in the order HMIS
   * listed them — minus `neverDownload` (orderPoll.excludeTestCodes): those are
   * stored like any other row, so a result can still be joined, but are never
   * reported as waiting to be programmed.
   */
  async upsert(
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
  ): Promise<UpsertResult> {
    const key = canonicalBarcode(barcode);
    const now = new Date().toISOString();
    const existing = this.cache.get(key) ?? null;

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
      if (/radiometer-abl800/.test(this.analyzerId)) {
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
      this.cache.set(key, order);
      await this.persist(order);
    }
    return { order, newCodes };
  }

  /** Record that these assay codes are now programmed on the analyzer. */
  async markDownloaded(barcode: string, codes: string[]): Promise<void> {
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
      await this.persist(order);
    }
  }

  /** How many barcodes the store holds. O(1) from the in-memory map. */
  count(): number {
    return this.cache.size;
  }

  /** Drop entries not touched within the retention window. Returns how many. */
  async sweep(days = ORDER_RETENTION_DAYS, now = Date.now()): Promise<number> {
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const [key, order] of this.cache) {
      const stamp = order.updatedAt ? Date.parse(order.updatedAt) : NaN;
      if (Number.isFinite(stamp) && stamp >= cutoff) continue;
      this.cache.delete(key);
      removed++;
    }
    if (removed) {
      await this.col.remove({ analyzerId: this.analyzerId, updatedAt: { $lt: new Date(cutoff).toISOString() } }, { multi: true });
      this.logger.info({ removed, days }, 'expired order entries removed');
    }
    return removed;
  }

  /**
   * One-time lane attribution of rows written before lanes existed (addendum
   * C1). Runs only while the lane marker is absent, then writes it, so it is
   * never guessed again: every row written since is tagged when it is stored.
   *
   * Started in SINGLE mode, the old rows can only have come from that one
   * lane: they are tagged with it and `migrated`. Started in BOTH mode there
   * is no telling — a site that ran GenX and then switched would otherwise
   * file HINAI values against GenX line ids — so they are QUARANTINED: kept,
   * but never used to file, acknowledge, certify, force or rebuild a row.
   */
  async migrateLanes(lanes: readonly Lane[], log: Logger): Promise<{ tagged: number; quarantined: number }> {
    const out = { tagged: 0, quarantined: 0 };
    const marker = await this.col.findOne({ _id: this.docId(LANES_MARKER) });
    if (marker) return out;
    const single = lanes.length === 1 ? lanes[0]! : null;
    for (const o of this.cache.values()) {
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
      if (changed) await this.persist(o);
    }
    try {
      await this.col.update(
        { _id: this.docId(LANES_MARKER) },
        { _id: this.docId(LANES_MARKER), analyzerId: this.analyzerId, migratedAt: new Date().toISOString(), lanes: [...lanes] } as unknown as StoredOrderRow,
        { upsert: true },
      );
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, 'could not write the order-store lane marker — the migration runs again next start');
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
  private docId(barcode: string): string {
    return `${this.analyzerId}:${barcode}`;
  }

  /** Write one order through to the DB, keyed by analyzer+barcode. */
  private async persist(order: StoredOrder): Promise<void> {
    const id = this.docId(order.barcode);
    await this.col.update({ _id: id }, { _id: id, analyzerId: this.analyzerId, ...order }, { upsert: true });
  }
}

/** Drop the DB-only fields, leaving a plain StoredOrder. */
function stripMeta(row: StoredOrderRow): StoredOrder {
  const { _id, analyzerId, ...order } = row;
  void _id;
  void analyzerId;
  return order;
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
