import type { Logger } from '../logger.js';
import type { HmisResultUpload, LisInboundResultRow, MirthAcknowledgeItem } from '../types.js';
import type { toLisResultRows } from '../mapping/mapper.js';
import { ResultStore, isLaneHold, isPatientHold, snapshotOf, summarize, uncertifiedGenxLines, type FiledValue, type StagedSample, type UploadSnapshot } from './store.js';
import { pairingVerdict, wasHeld, type PairingRule } from './pairing.js';
import { laneLabel, type Lane } from '../hmis/lanes.js';
import { HmisRefusedError } from '../hmis/client.js';

// =============================================================================
// StagedFiler — the filing pass for `filing.mode: "staged"`.
//
// The retired middleware's matching step, on the HMIS API: walk every sample
// with something left to file, join it to the order rows known right now,
// post what matches, acknowledge those rows, and leave the rest waiting. It
// runs on a timer, after every order poll (new rows may have arrived), and
// the moment a result comes in.
//
// The rules that make it behave like the old system rather than the queue:
//
//   * samples are independent — a failure or a missing order on one never
//     stops the next from being tried in the same pass;
//   * "no order row yet" is not an error and costs nothing — the order poll
//     brings the rows in on its own, and HMIS is only asked about a specific
//     barcode at a slow, fixed cadence (recheckMs) as a safety net;
//   * nothing is parked — a value waits until it files or ages out.
//
// A run of consecutive GATEWAY errors (not "no rows") does stop the pass, so
// an HMIS outage does not turn into one failed POST per sample every tick.
// =============================================================================

export type JoinResult = ReturnType<typeof toLisResultRows>;

export interface FilerDeps {
  store: ResultStore;
  /** Order rows for a barcode; `refresh` forces a live HMIS lookup. */
  orderRows(barcode: string, opts: { refresh: boolean }): Promise<MirthAcknowledgeItem[]>;
  /** The analyzer's join — aliases, ignore list, allow-list, unit scaling.
   *  `lane` is passed in both HMIS mode, where the rows are one lane's. */
  join(upload: HmisResultUpload, rows: MirthAcknowledgeItem[], lane?: Lane): JoinResult;
  postResults(rows: LisInboundResultRow[]): Promise<{ filed: number; message: string; unmatched?: string[] }>;
  acknowledge(rows: MirthAcknowledgeItem[]): Promise<void>;
  log: Logger;
  /** Minimum gap between two live HMIS lookups for the same waiting barcode. */
  recheckMs: number;
  /** The analyzer's barcodeCompletion rule, if it has one: the full HMIS
   *  barcode a short instrument id stands for, or null when the id is not of
   *  that shape. See src/results/complete.ts. */
  completeBarcode?: (barcode: string, receivedAt: Date) => string | null;
  /** Instruments that must all have reported before a sample is filed — the
   *  Sysmex U-WAM's UC-3500 + UF-4000 pair, and nothing else in this
   *  deployment. Null or an empty device list means no hold, which is what
   *  every other analyzer gets. See src/results/pairing.ts. */
  pairing?: PairingRule | null;
  /** Single HMIS mode: the analyzer's one lane, recorded on every value it
   *  files (StagedValue.lanes) beside filedAt. */
  lane?: Lane;
  /** Both HMIS mode: one gateway per lane. Present = the sample is filed lane
   *  by lane, each lane as soon as it has the order (see fileLanes). */
  lanes?: LaneFilerDeps;
  /** Are this lane's order rows GenX-style (GenX, or Tatva reading its own
   *  worklist)? Absent = only the "genx" lane is. */
  genxRows?: (lane: Lane) => boolean;
  /** A value the lane's HMIS REFUSED (GenX/Tatva unmatched, "filed 0") is
   *  sent again no sooner than this after the last refusal. Absent =
   *  recheckMs, the cadence HINAI's waiting samples are re-asked at. */
  refusedRetryMs?: number;
  /** ...and not automatically at all once this long has passed since the
   *  FIRST refusal: the sample is held for staff ("File now" still sends it).
   *  0 = never stop. Absent = 24 h. */
  refusedGiveUpMs?: number;
  /** GenX auto-certify of one result line (analyzer genxAutoCertify, with
   *  genx among its lanes). Throws when GenX refuses or is down. */
  certify?: (lineId: number, barcode: string) => Promise<void>;
  /** Minimum gap between two certify-only looks at a fully filed sample
   *  (the analyzer's passIntervalMs). */
  certifyRecheckMs?: number;
  /** Both mode: the hold message when HINAI and GenX name different patients
   *  for the barcode (addendum C2), else null. */
  patientMismatch?: (barcode: string) => string | null;
  /** Both mode, "File now" (D3): does this lane hold ANY row for the code
   *  (its alias and canonical spelling included, excluded rows too)? A code
   *  with a row is withheld or ambiguous, never skipped. */
  hasRowFor?: (rows: MirthAcknowledgeItem[], code: string) => boolean;
}

/** Both HMIS mode: what the filer needs per lane. */
export interface LaneFilerDeps {
  /** The analyzer's lanes, HINAI first. */
  names: readonly Lane[];
  /** That lane's order rows only; `refresh` forces a live lookup. */
  orderRows(lane: Lane, barcode: string, opts: { refresh: boolean; cachedOnly?: boolean }): Promise<MirthAcknowledgeItem[]>;
  postResults(lane: Lane, rows: LisInboundResultRow[]): Promise<{ filed: number; message: string; unmatched?: string[] }>;
  acknowledge(lane: Lane, rows: MirthAcknowledgeItem[]): Promise<void>;
}

export interface FilerReport {
  reason: string;
  samples: number;
  filed: number;
  partial: number;
  waiting: number;
  /** Samples deliberately not filed this pass because the other instrument on
   *  a paired analyzer has not reported yet. U-WAM only. */
  held: number;
  errors: number;
  skipped: boolean;
}

export type SampleOutcome = 'filed' | 'partial' | 'waiting' | 'held' | 'error' | 'nothing';

/** Gateway failures in a row before the pass gives up until the next tick. */
const MAX_CONSECUTIVE_ERRORS = 3;

/** Both mode: how long after a tube's first result a lane other than the
 *  first (GenX) with NO order for it is still asked per barcode (at
 *  recheckMs). After that only that lane's order poll brings the order in. */
/** Filing: how long a lane after the first is waited for before the pass goes on without it. */
const OTHER_LANE_FILING_WAIT_MS = 3_000;
const wait = (ms: number) => new Promise<void>((res) => { const t = setTimeout(res, ms); t.unref?.(); });
const MISSING_LANE_LOOKUP_MS = 6 * 60 * 60_000;

export class StagedFiler {
  private running = false;
  /** Barcodes asked for while a pass was already running — handled at the
   *  end of that pass rather than dropped, so a result that lands mid-pass is
   *  still tried straight away. */
  private readonly followUp = new Set<string>();
  /** Both mode: consecutive gateway failures per lane in the current pass.
   *  A lane that reaches MAX_CONSECUTIVE_ERRORS is skipped for the rest of
   *  the pass, while the other lane carries on — a GenX outage must not
   *  stop HINAI filing, and the reverse. */
  private readonly laneFailures = new Map<Lane, number>();
  /** When each fully filed sample was last looked at for GenX certify. */
  private readonly certifyCheckedAt = new Map<string, number>();
  /** Lines skipped for a migrated row — logged once each. */
  private readonly migratedWarned = new Set<string>();

  constructor(private readonly deps: FilerDeps) {}

  /**
   * One pass. `only` limits it to a single barcode (a result just arrived, or
   * the operator pressed "file now"); that barcode is always allowed one live
   * HMIS lookup regardless of the recheck cadence.
   */
  async run(reason: string, only?: string): Promise<FilerReport> {
    const report: FilerReport = { reason, samples: 0, filed: 0, partial: 0, waiting: 0, held: 0, errors: 0, skipped: false };
    if (this.running) {
      // The operator's "File now" is not folded into the next pass under that
      // pass's reason — it would lose what makes it the operator's (D6). It
      // waits for the running pass, then runs as asked.
      if (reason === 'operator' && only) {
        await this.acquire();
      } else {
        if (only) this.followUp.add(only);
        report.skipped = true;
        return report;
      }
    } else {
      this.running = true;
    }
    this.laneFailures.clear();
    try {
      const targets = only ? [this.deps.store.get(only)].filter((s): s is StagedSample => !!s) : this.deps.store.waiting({ certifyGenx: !!this.deps.certify });
      // Anything that arrived during the previous pass rides along with this one.
      for (const b of this.followUp) {
        const s = this.deps.store.get(b);
        if (s && !targets.some((t) => t.barcode === s.barcode)) targets.push(s);
      }
      this.followUp.clear();
      let consecutiveErrors = 0;
      // A result that arrives DURING this pass is filed next, not after the
      // whole backlog and the next timer tick. EC013, 18 Nov 2026: ~244
      // tubes waiting for an order made each new ABL800 result wait 20–60 s.
      const queue = targets.map((s) => ({ sample: s, why: reason, forced: only !== undefined }));
      while (queue.length) {
        // Let socket I/O run between samples. A sample settled from the local
        // stores never leaves the microtask queue, so without this a whole
        // pass ran without ACKing an analyzer frame: the U-WAM, 19 Nov 2026,
        // gave up mid-message and reconnected 48 times, dropping results.
        await new Promise<void>((r) => setImmediate(r));
        if (this.followUp.size) {
          const urgent = [...this.followUp].reverse();
          this.followUp.clear();
          for (const b of urgent) {
            const s = this.deps.store.get(b);
            if (!s) continue;
            for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.sample.barcode === b) queue.splice(i, 1);
            queue.unshift({ sample: s, why: 'message', forced: true });
          }
        }
        const { sample, why, forced } = queue.shift()!;
        report.samples++;
        const outcome = await this.fileOne(sample, why, forced);
        if (outcome === 'error') {
          report.errors++;
          // Both mode stops a failing LANE, not the pass (see laneFailures).
          if (!this.deps.lanes && ++consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            this.deps.log.warn(
              { reason, consecutiveErrors },
              'filing pass stopped — the HMIS gateway is failing; the rest will be tried on the next pass',
            );
            break;
          }
          continue;
        }
        consecutiveErrors = 0;
        if (outcome === 'filed') report.filed++;
        else if (outcome === 'partial') report.partial++;
        else if (outcome === 'waiting') report.waiting++;
        else if (outcome === 'held') report.held++;
      }
      if (report.filed || report.partial || report.errors) {
        this.deps.log.info(report, 'filing pass complete');
      } else if (report.samples) {
        this.deps.log.debug(report, 'filing pass complete — everything is still waiting for order rows');
      }
      return report;
    } finally {
      this.running = false;
      // Arrived during the very last sample of the pass: file it now.
      const next = this.followUp.values().next();
      if (!next.done) setImmediate(() => void this.run('message', next.value));
    }
  }

  /** Wait until no pass is running, then hold the lock. The check and the
   *  set happen in one turn of the event loop, so two waiters cannot both
   *  take it. */
  private async acquire(): Promise<void> {
    while (this.running) await new Promise((r) => setTimeout(r, 20));
    this.running = true;
  }

  /** Run `fn` under the filing lock — never alongside a pass (D6: the
   *  console's Force). */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.running = false;
    }
  }

  private async fileOne(sample: StagedSample, reason: string, forced: boolean): Promise<SampleOutcome> {
    const { store, log } = this.deps;
    const barcode = sample.barcode;
    const upload = store.pendingUpload(sample, `${barcode}-${Date.now()}`);
    if (upload.results.length === 0) {
      // Everything is filed; only GenX certification may be owed (a certify
      // that failed, or auto-certify switched on later). Looked at no more
      // often than certifyRecheckMs, and never re-posts a result.
      if (this.deps.certify && uncertifiedGenxLines(sample).length) {
        const last = this.certifyCheckedAt.get(barcode) ?? 0;
        if (forced || Date.now() - last >= (this.deps.certifyRecheckMs ?? 15_000)) {
          if (this.certifyCheckedAt.size > 20_000) this.certifyCheckedAt.clear(); // bounded memory
          this.certifyCheckedAt.set(barcode, Date.now());
          await this.retryCertify(sample);
        }
      }
      // Complete, but still labelled with a hold or a wait from before (a
      // lane dropped from config, C3): the label no longer holds.
      if (sample.lastError && (isLaneHold(sample.lastError) || isPatientHold(sample.lastError) || sample.lastError.startsWith('no order row yet'))) {
        await store.recordAttempt(barcode, { error: null });
      }
      return 'nothing';
    }

    // ---- paired instruments (Sysmex U-WAM) ---------------------------------
    // One urine tube, two analyzers behind one link. Filing the half that
    // arrived first flips the sample to "result interfaced" in HMIS and the
    // report prints with the other instrument's rows blank, so the sample is
    // held until both have reported or the wait expires. No HMIS call is made
    // while a sample is held, and the operator's "file now" overrides it.
    // Every analyzer that is not the U-WAM has no pairing rule and skips this
    // whole block. See src/results/pairing.ts.
    const pairing = pairingVerdict(sample, this.deps.pairing ?? null);
    if (pairing.hold && reason !== 'operator') {
      if (!wasHeld(sample.lastError)) {
        log.info(
          {
            barcode,
            missing: pairing.missing,
            values: upload.results.length,
            since: sample.firstReceivedAt,
            filesInMs: pairing.remainingMs,
          },
          'holding this sample — the other instrument on this tube has not reported yet',
        );
      }
      await store.recordAttempt(barcode, { error: pairing.reason });
      return 'held';
    }
    if (pairing.expired && wasHeld(sample.lastError)) {
      log.warn(
        { barcode, missing: pairing.missing, values: upload.results.length, since: sample.firstReceivedAt },
        'filing without the other instrument — it never reported on this tube within the pairing window',
      );
    }
    if (pairing.hold && reason === 'operator') {
      log.warn(
        { barcode, missing: pairing.missing },
        'operator filed this sample now — going to HMIS without the other instrument on this tube',
      );
    }

    try {
      // A short id keyed on the instrument ("SF0054") is tried under the full
      // barcode it stands for ("SF2608290054") BEFORE anything else — but only
      // moved there if HMIS actually has an order under that barcode. A sample
      // an operator already re-keyed is never completed again.
      let liveLookupUsed = false;
      if (this.deps.completeBarcode && sample.rekeyedFrom === null) {
        const full = this.deps.completeBarcode(barcode, new Date(sample.firstReceivedAt));
        if (full && full !== barcode) {
          let fullRows = await this.deps.orderRows(full, { refresh: false });
          if (fullRows.length === 0 && this.mayRecheck(sample, forced)) {
            fullRows = await this.deps.orderRows(full, { refresh: true });
            liveLookupUsed = true;
          }
          if (fullRows.length > 0) {
            const moved = await store.rekey(barcode, full, new Date().toISOString(), 'completion');
            if (moved) return this.fileOne(moved, reason, forced);
          } else if (liveLookupUsed) {
            // Spend this pass's live lookup on the full barcode, not the short
            // one — HMIS never has an order under "SF0054".
            await store.recordAttempt(barcode, { error: `no order under ${full} yet (from short id ${barcode})`, checkedHmis: true });
            return 'waiting';
          }
        }
      }

      // Both HMIS mode: filed lane by lane, each as soon as it has the order.
      if (this.deps.lanes) return await this.fileLanes(sample, reason, forced, this.deps.lanes);

      let rows = await this.deps.orderRows(barcode, { refresh: false });
      let joined = this.deps.join(upload, rows);
      let checked = false;

      // Nothing matched from the cache, or only part of it did: ask HMIS
      // itself, but only at the recheck cadence — or once, straight away, for
      // a sample that just arrived or that the operator pointed at.
      if (joined.unmatched.length > 0 && this.mayRecheck(sample, forced)) {
        rows = await this.deps.orderRows(barcode, { refresh: true });
        joined = this.deps.join(upload, rows);
        checked = true;
      }

      // Values that will never file, whatever the order says.
      if (joined.ignored.length) {
        await store.markDropped(barcode, joined.ignored, 'ignored');
        log.debug({ barcode, ignored: joined.ignored }, 'codes not interfaced to HMIS dropped — not filed, not retried');
      }
      if (joined.voided.length) {
        await store.markDropped(barcode, joined.voided, 'void');
        log.warn({ barcode, voided: joined.voided }, 'analyzer reported no value for these assays — not filed; the rerun will file');
      }
      if (joined.rounded.length) {
        log.info({ barcode, rounded: joined.rounded }, 'values rounded to whole numbers or fixed decimals before filing');
      }
      if (joined.translated.length) {
        log.info({ barcode, translated: joined.translated }, 'qualitative values reported in the lab\'s words before filing');
      }
      if (joined.scaled.length) {
        log.info({ barcode, scaled: joined.scaled }, 'unit conversion applied before filing');
      }

      // D5 (single GenX lane): a corrected value for an already certified line
      // waits for staff; "File now" sends it.
      let certifiedHold: string | null = null;
      if (this.deps.lane === 'genx' && reason !== 'operator') {
        const split = holdCertifiedLines(joined, sample);
        if (split.blocked.length) {
          joined = split.joined;
          certifiedHold = `GenX result line ${split.blocked.join(', ')} is already certified — the corrected value needs staff; 'File now' sends it`;
          if (sample.lastError !== certifiedHold) log.warn({ barcode, lines: split.blocked, codes: split.codes }, certifiedHold);
        }
      }

      // A value this HMIS refused is retried at the recheck cadence, not on
      // every pass, and held for staff once refusedGiveUpMs has passed.
      const refusal = this.holdRefused(joined, sample, this.deps.lane, reason === 'operator');
      joined = refusal.joined;

      if (joined.rows.length > 0) {
        let res: Awaited<ReturnType<FilerDeps['postResults']>>;
        try {
          res = await this.deps.postResults(joined.rows);
        } catch (err) {
          if (err instanceof HmisRefusedError) await this.recordRefused(store, barcode, this.deps.lane, joined, err.refused, snapshotOf(sample));
          throw err;
        }
        await this.recordRefused(store, barcode, this.deps.lane, joined, res.unmatched, snapshotOf(sample));
        // GenX: only what it placed is filed (D2), each with its line's code
        // list (D1). HINAI never reports `unmatched`: its rows go as before. A
        // value replaced while the post was in flight stays pending (D6).
        // Tatva v1 posting for the HINAI lane answers `unmatched` the same
        // way, so whenever the gateway names unplaced codes they stay pending.
        const filed = this.genxRows(this.deps.lane) || res.unmatched?.length ? genxFiled(joined.filedCodes, rows, res.unmatched) : joined.filedCodes;
        await store.markFiled(barcode, filed as typeof joined.filedCodes, undefined, this.deps.lane, snapshotOf(sample));
        log.info(
          { barcode, filed: res.filed, sent: joined.rows.length, stillWaiting: joined.unmatched, message: res.message, reason },
          'results filed to HMIS',
        );
        // Acknowledge LAST, and never fatally: the values are already saved.
        try {
          await this.deps.acknowledge(joined.matched);
          log.info({ barcode, rows: joined.matched.length }, 'pending rows acknowledged after filing');
        } catch (err) {
          log.error(
            { barcode, rows: joined.matched.length, err: err instanceof Error ? err.message : String(err) },
            'acknowledge failed AFTER results were filed — rows stay pending and may be downloaded again',
          );
        }
      }
      // Single GenX lane with genxAutoCertify: certify each line whose values
      // are now all filed (and retry one that failed on an earlier pass).
      if (this.deps.certify && this.deps.lane === 'genx' && (joined.rows.length > 0 || uncertifiedGenxLines(sample).length)) {
        await this.certifyLines(barcode, rows);
      }

      const after = summarize(store.get(barcode) ?? sample, store.lanes);
      if (after.waiting === 0) {
        await store.recordAttempt(barcode, { error: null, checkedHmis: checked });
        return joined.rows.length > 0 ? 'filed' : 'nothing';
      }

      // Still waiting for order rows. Not an error — say so once per change
      // of state rather than on every pass.
      const held = new Set(refusal.held);
      const noRow = after.waitingCodes.filter((c) => !held.has(c));
      const why =
        certifiedHold ??
        ([refusal.note, noRow.length ? `no order row yet for: ${noRow.join(', ')}` : ''].filter(Boolean).join('; ') ||
          `no order row yet for: ${after.waitingCodes.join(', ')}`);
      if (sample.lastError !== why) {
        log.info(
          { barcode, waiting: after.waitingCodes, filed: after.filed, known: rows.map((r) => r.identifier), checkedHmis: checked },
          'results waiting for their HMIS order — will file when the order appears',
        );
      }
      await store.recordAttempt(barcode, { error: why, checkedHmis: checked });
      return joined.rows.length > 0 ? 'partial' : 'waiting';
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await store.recordAttempt(barcode, { error: message });
      log.warn({ barcode, err: message, reason }, 'filing failed for this sample — will retry on the next pass');
      return 'error';
    }
  }

  /**
   * Both HMIS mode: file one sample into HINAI and GenX, each independently.
   *
   * NO CROSS-LANE HOLD (the lab's rule since 2026-11-17, replacing the
   * October "both systems must have the order" hold): whichever lane has the
   * order for the tube is filed straight away. A lane with no order yet keeps
   * the values pending for it and files them when it lists the tube (re-checked
   * every pass); a lane that is down is retried. The operator's "File now"
   * closes the sample, marking values skipped in a lane that has no order.
   *
   * Each lane joins its OWN rows (its own
   * labResultIds), posts, is marked and acknowledged on its own. A lane that
   * fails is retried next pass; the other lane's filing is never undone and,
   * because each value remembers the lanes it is filed in, never repeated.
   */
  private async fileLanes(sample: StagedSample, reason: string, forced: boolean, lanes: LaneFilerDeps): Promise<SampleOutcome> {
    const { store, log } = this.deps;
    const barcode = sample.barcode;
    const names = lanes.names;
    const operator = reason === 'operator';
    const may = this.mayRecheck(sample, forced);
    let checked = false;
    const rows = new Map<Lane, MirthAcknowledgeItem[]>();
    const errors = new Map<Lane, string>();
    /** Lanes failing this pass whose CACHED rows were used (D4): no network
     *  call is made to them, and that alone does not make the sample an error. */
    const deferred = new Set<Lane>();
    const refreshed = new Set<Lane>();
    const downNote = (lane: Lane) => `${laneLabel(lane)}: gateway failing — tried again on the next pass`;

    /** A lane given up on for this pass (too slow): its late answer is ignored
     *  here — the order cache it fills is used by the next pass. */
    const abandoned = new Set<Lane>();
    const put = <V>(m: Map<Lane, V>, lane: Lane, v: V) => {
      if (!abandoned.has(lane)) m.set(lane, v);
    };
    const mark = (set: Set<Lane>, lane: Lane) => {
      if (!abandoned.has(lane)) set.add(lane);
    };
    const lookup = async (lane: Lane, refresh: boolean): Promise<void> => {
      if (this.laneDown(lane)) {
        // D4: a lane that is failing this pass is not asked again, but what
        // the cache already knows about the tube still counts.
        try {
          put(rows, lane, await lanes.orderRows(lane, barcode, { refresh: false, cachedOnly: true }));
        } catch {
          put(rows, lane, rows.get(lane) ?? []);
        }
        mark(deferred, lane);
        return;
      }
      try {
        // Not a refresh = the cache only. Without cachedOnly an empty cache
        // fell through to a live lookup on EVERY pass (every 15 s, for every
        // waiting sample) — GenX answered that with HTTP 429 (240/min).
        // Live lookups happen only as `refresh`, at the recheck cadence.
        put(rows, lane, await lanes.orderRows(lane, barcode, refresh ? { refresh: true } : { refresh: false, cachedOnly: true }));
        if (refresh) {
          mark(refreshed, lane);
          if (!abandoned.has(lane)) checked = true;
        }
        this.laneFailures.set(lane, 0);
      } catch (err) {
        this.laneFailed(lane);
        // Whatever the cache holds still shows whether the lane has the tube.
        if (!rows.has(lane) && !abandoned.has(lane)) {
          try {
            put(rows, lane, await lanes.orderRows(lane, barcode, { refresh: false, cachedOnly: true }));
          } catch {
            put(rows, lane, []);
          }
        }
        // D4: with the tube in the cache this lane is just deferred — the
        // other lane files, this one waits; with nothing cached it is unknown.
        if ((rows.get(lane) ?? []).length) mark(deferred, lane);
        else put(errors, lane, `${laneLabel(lane)}: ${errText(err)}`);
      }
    };

    // 1. Each lane's rows: the cache, then a live lookup at the recheck
    //    cadence (or straight away on a first look / for the operator).
    //    A lane that still has no order for a tube older than
    //    MISSING_LANE_LOOKUP_MS is not asked per barcode any more: with no
    //    cross-lane hold most such tubes are simply not ordered there, and
    //    the lane's order poll still brings a late order into the cache
    //    (every poll re-runs this pass). Nothing is filed or skipped by this.
    //    The FIRST lane (HINAI) keeps its recheck with no age limit: an
    //    analyzer without a HINAI order poll (Maglumi) relies on it.
    const young = Date.now() - Date.parse(sample.firstReceivedAt) < MISSING_LANE_LOOKUP_MS;
    // All lanes are asked at once. The first lane (HINAI) is always waited
    // for; another lane gets OTHER_LANE_FILING_WAIT_MS, then is treated as
    // deferred for this pass so a slow GenX never holds up the HINAI filing
    // (LB2611180882: 16 s GenX lookup before HINAI was posted, 18 Nov 2026).
    const stepFor = async (lane: Lane) => {
      await lookup(lane, false);
      if (!errors.has(lane) && !deferred.has(lane) && (rows.get(lane) ?? []).length === 0 && may && (young || forced || lane === names[0])) await lookup(lane, true);
    };
    const steps = names.map((lane) => ({ lane, done: stepFor(lane) }));
    for (const [i, { lane, done }] of steps.entries()) {
      if (i === 0) {
        await done;
        continue;
      }
      const inTime = await Promise.race([done.then(() => true), wait(OTHER_LANE_FILING_WAIT_MS).then(() => false)]);
      if (!inTime) {
        abandoned.add(lane);
        if (!rows.has(lane)) rows.set(lane, []);
        deferred.add(lane);
        errors.delete(lane);
      }
    }

    // 2a. Patient cross-check (C2): the two systems must name the same
    //     patient for this barcode. Nothing — not File now, not Force —
    //     files a sample while they differ; re-checked every pass, and again
    //     right before every post (D8).
    const mismatchHold = (): SampleOutcome | null => {
      const mismatch = this.deps.patientMismatch?.(barcode) ?? null;
      if (!mismatch) return null;
      if ((store.get(barcode) ?? sample).lastError !== mismatch) log.warn({ barcode, reason }, mismatch);
      // Fire-and-forget: this closure is synchronous, and recording an attempt
      // is non-critical bookkeeping (the mismatch is re-derived every pass).
      void store.recordAttempt(barcode, { error: mismatch, checkedHmis: checked });
      return 'held';
    };
    const held0 = mismatchHold();
    if (held0) return held0;

    const has = (lane: Lane) => (rows.get(lane) ?? []).length > 0;
    const missing = names.filter((l) => !has(l) && !errors.has(l) && !deferred.has(l));
    const unknown = names.filter((l) => !has(l) && (errors.has(l) || deferred.has(l)));
    const present = names.filter(has);

    // 2b. NO cross-lane hold (lab rule, 2026-11-17). A lane that has the
    //     order for the tube is filed now, whether or not the other lane has
    //     it too. A lane with no order yet keeps its values pending and files
    //     them the moment that lane lists the tube; a lane that cannot be
    //     asked is retried on the next pass. Neither ever holds the other back.
    if (present.length === 0) {
      if (unknown.length) {
        const message = unknown.map((l) => errors.get(l) ?? downNote(l)).join('; ');
        await store.recordAttempt(barcode, { error: message, checkedHmis: checked });
        log.warn({ barcode, err: message, reason }, 'filing failed for this sample — an HMIS lane could not be asked; will retry on the next pass');
        return 'error';
      }
      const why = `no order row yet in ${names.map(laneLabel).join(' or ')} — files to whichever lists the tube first`;
      if (sample.lastError !== why) {
        log.info(
          { barcode, lanes: names, values: store.pendingUpload(sample, '').results.length, checkedHmis: checked },
          'results waiting for their HMIS order — will file when the order appears',
        );
      }
      await store.recordAttempt(barcode, { error: why, checkedHmis: checked });
      return 'waiting';
    }
    if (missing.length || unknown.length) {
      log.debug(
        { barcode, filingTo: present, noOrderIn: missing, unreachable: unknown },
        'filing to the HMIS lane(s) that have the order — the other lane files when it lists the tube',
      );
    }

    // 3. File each lane that has the tube, on its own rows.
    let filedAny = false;
    let notedDrops = false;
    let postedGenx = false;
    let certifiedHold: string | null = null;
    const refusalNotes: string[] = [];
    const refusedHeld = new Map<Lane, Set<string>>();
    for (const lane of names) {
      let laneRows = rows.get(lane) ?? [];
      if (!laneRows.length) continue;
      const current = store.get(barcode) ?? sample;
      const upload = store.pendingUploadFor(current, `${barcode}-${lane}-${Date.now()}`, lane);
      if (!upload.results.length) continue;
      const snapshot = snapshotOf(current);
      let joined = this.deps.join(upload, laneRows, lane);
      if (joined.unmatched.length > 0 && may && !refreshed.has(lane) && !deferred.has(lane) && !errors.has(lane)) {
        await lookup(lane, true);
        if (refreshed.has(lane)) {
          laneRows = rows.get(lane) ?? laneRows;
          joined = this.deps.join(upload, laneRows, lane);
        }
      }
      // Dropped codes are a property of the code, not the lane: noted once.
      if (!notedDrops) {
        notedDrops = true;
        if (joined.ignored.length) await store.markDropped(barcode, joined.ignored, 'ignored');
        if (joined.voided.length) {
          await store.markDropped(barcode, joined.voided, 'void');
          log.warn({ barcode, voided: joined.voided }, 'analyzer reported no value for these assays — not filed; the rerun will file');
        }
      }
      if (joined.scaled.length) log.info({ barcode, lane, scaled: joined.scaled }, 'unit conversion applied before filing');
      // D5: a corrected value for a GenX line that is already certified is
      // not sent on the connector's own initiative.
      if (lane === 'genx' && !operator) {
        const split = holdCertifiedLines(joined, current);
        joined = split.joined;
        if (split.blocked.length) {
          certifiedHold = `GenX result line ${split.blocked.join(', ')} is already certified — the corrected value needs staff; 'File now' sends it`;
          if (sample.lastError !== certifiedHold) log.warn({ barcode, lines: split.blocked, codes: split.codes }, certifiedHold);
        }
      }
      // Refused by this lane recently / given up on: not re-sent this pass.
      const refusal = this.holdRefused(joined, current, lane, operator);
      joined = refusal.joined;
      if (refusal.note) {
        refusalNotes.push(refusal.note);
        refusedHeld.set(lane, new Set(refusal.held));
      }
      if (!joined.rows.length) continue;
      if (deferred.has(lane) || this.laneDown(lane)) {
        deferred.add(lane); // D4: left pending, not an error by itself
        continue;
      }
      // D8: the patient check again, right before anything is posted.
      const heldNow = mismatchHold();
      if (heldNow) return heldNow;

      let res: { filed: number; message: string; unmatched?: string[] };
      try {
        res = await lanes.postResults(lane, joined.rows);
        this.laneFailures.set(lane, 0);
      } catch (err) {
        if (err instanceof HmisRefusedError) {
          // A verdict on these values, not an outage: the lane is fine, the
          // values wait for the recheck cadence (see holdRefused).
          this.laneFailures.set(lane, 0);
          await this.recordRefused(store, barcode, lane, joined, err.refused, snapshot);
        } else {
          this.laneFailed(lane);
        }
        errors.set(lane, `${laneLabel(lane)}: ${errText(err)}`);
        log.warn(
          { barcode, lane, err: errText(err), reason },
          'filing failed in this HMIS lane — the other lane is not affected; this one is retried on the next pass',
        );
        continue;
      }
      const filed = this.genxRows(lane) || res.unmatched?.length ? genxFiled(joined.filedCodes, laneRows, res.unmatched) : joined.filedCodes;
      await store.markLaneFiled(barcode, lane, filed, names, undefined, { expect: snapshot });
      await this.recordRefused(store, barcode, lane, joined, res.unmatched, snapshot);
      filedAny = true;
      log.info(
        { barcode, lane, filed: res.filed, sent: joined.rows.length, stillWaiting: joined.unmatched, unplaced: res.unmatched?.length ? res.unmatched : undefined, message: res.message, reason },
        'results filed to HMIS',
      );
      // Acknowledge LAST, and never fatally: the values are already saved.
      try {
        await lanes.acknowledge(lane, joined.matched);
        log.info({ barcode, lane, rows: joined.matched.length }, 'pending rows acknowledged after filing');
      } catch (err) {
        log.error(
          { barcode, lane, rows: joined.matched.length, err: errText(err) },
          'acknowledge failed AFTER results were filed — rows stay pending and may be downloaded again',
        );
      }
      if (lane === 'genx' && this.deps.certify) {
        postedGenx = true;
        await this.certifyLines(barcode, laneRows);
      }
    }

    // GenX lines still owed a certify (an earlier failure), nothing new posted.
    const genxRows = rows.get('genx') ?? [];
    if (this.deps.certify && !postedGenx && !deferred.has('genx') && !errors.has('genx') && genxRows.length && uncertifiedGenxLines(store.get(barcode) ?? sample).length) {
      await this.certifyLines(barcode, genxRows);
    }

    // 4. "File now" closes the sample (B2, D3): in a lane with no order for
    //    the tube every value is skipped; in a lane that has the tube, only a
    //    value with NO row at all for its code is skipped. A withheld value
    //    (its row excluded in config) or an ambiguous one (two candidate rows)
    //    keeps waiting, as in single mode. A lane that failed this pass is
    //    left alone — it is retried, not skipped. (A tube in neither lane
    //    returned 'waiting' above: nothing is posted or skipped.)
    if (operator) {
      for (const lane of names) {
        if (errors.has(lane) || deferred.has(lane)) continue;
        const laneRows = rows.get(lane) ?? [];
        const current = store.get(barcode) ?? sample;
        const codes = store
          .pendingUploadFor(current, '', lane)
          .results.map((r) => r.testCode)
          .filter((code) => !laneRows.length || !(this.deps.hasRowFor?.(laneRows, code) ?? false));
        if (!codes.length) continue;
        await store.markLaneFiled(barcode, lane, codes.map((testCode) => ({ testCode, identifier: null, labResultId: null })), names, undefined, { skipped: 'operator' });
        log.warn(
          { barcode, lane, values: codes, tubeInLane: has(lane) },
          has(lane)
            ? 'operator filed this sample now — this HMIS system has no order row for these values, so they were NOT sent there and count as done for it'
            : 'operator filed this sample now — this HMIS system has no order for it, so these values were NOT sent there and count as done for it',
        );
      }
    }

    const after = summarize(store.get(barcode) ?? sample, store.lanes);
    if (errors.size) {
      const message = [...errors.values()].join('; ');
      await store.recordAttempt(barcode, { error: message, checkedHmis: checked });
      return 'error';
    }
    if (after.waiting === 0) {
      await store.recordAttempt(barcode, { error: null, checkedHmis: checked });
      return filedAny ? 'filed' : 'nothing';
    }
    const now = store.get(barcode) ?? sample;
    const perLane = names
      .filter((l) => !deferred.has(l))
      .map((l) => [l, store.pendingUploadFor(now, '', l).results.map((r) => r.testCode).filter((c) => !refusedHeld.get(l)?.has(c))] as const)
      .filter(([, codes]) => codes.length)
      .map(([l, codes]) => (has(l) ? `${codes.join(', ')} (${laneLabel(l)})` : `${laneLabel(l)} has no order for this tube (${codes.length} value${codes.length === 1 ? '' : 's'})`));
    const why =
      certifiedHold ??
      [...refusalNotes, perLane.length ? `no order row yet for: ${perLane.join('; ')}` : '', ...[...deferred].map(downNote)].filter(Boolean).join('; ');
    if (sample.lastError !== why) {
      log.info(
        { barcode, waiting: after.waitingCodes, filed: after.filed, deferred: [...deferred], checkedHmis: checked },
        'results waiting for their HMIS order — will file when the order appears',
      );
    }
    await store.recordAttempt(barcode, { error: why || null, checkedHmis: checked });
    return filedAny ? 'partial' : 'waiting';
  }

  /**
   * GenX auto-certify. A GenX result line (labResultId on the GenX rows =
   * GenX sampleLineId) is certified once EVERY code the line expands to —
   * its full list from the worklist (`lineCodes`, D1), not only the rows that
   * survived de-duplication and the interface filter — has a value filed in
   * GenX under THAT line's id. Never a partly filed line, never a line with a
   * code GenX could not place (D2), never a line behind a migrated row (C1),
   * never twice. A failure is kept and tried again next pass; it never
   * un-files anything.
   */
  private async certifyLines(barcode: string, genxRows: MirthAcknowledgeItem[]): Promise<void> {
    const certify = this.deps.certify;
    if (!certify) return;
    const { store, log } = this.deps;
    const s = store.get(barcode);
    if (!s) return;
    const done = new Set(s.certified?.genx ?? []);
    const byLine = new Map<number, MirthAcknowledgeItem[]>();
    for (const r of genxRows) {
      if (r.labResultId === null || r.labResultId === undefined) continue;
      if (r.source && r.source !== 'genx') continue;
      const list = byLine.get(r.labResultId) ?? [];
      list.push(r);
      byLine.set(r.labResultId, list);
    }
    const k = (v: string | null | undefined) => (v ?? '').trim().toUpperCase();
    const values = Object.values(s.values);
    const once = (key: string, ctx: Record<string, unknown>, msg: string) => {
      if (this.migratedWarned.has(key)) return;
      this.migratedWarned.add(key);
      log.warn(ctx, msg);
    };
    for (const [lineId, lineRows] of byLine) {
      if (done.has(lineId)) continue;
      // A line backed by a row the C1 migration tagged (not by a GenX
      // response) is never certified: certification cannot be undone, and
      // that attribution was inferred. Left for HMIS staff.
      if (lineRows.some((r) => r.migrated)) {
        once(`${barcode}#${lineId}#m`, { barcode, lineId }, 'GenX line not auto-certified — its order row predates HMIS lanes; certify it in GenX by hand');
        continue;
      }
      const listed = lineRows.flatMap((r) => r.lineCodes ?? []);
      const codes = [...new Set((listed.length ? listed : lineRows.map((r) => r.identifier)).map(k))].filter(Boolean);
      // A code of the line that this tube's GenX rows do not carry under it
      // (outside the interface, or filed under another line) can never be
      // filed here: the line is left for staff.
      const carried = new Set(lineRows.map((r) => k(r.identifier)));
      const never = codes.filter((c) => !carried.has(c));
      if (never.length) {
        once(`${barcode}#${lineId}#n`, { barcode, lineId, codes: never }, 'GenX line not auto-certified — part of it is not filed by this interface; certify it in GenX by hand');
        continue;
      }
      const ready = codes.every((code) =>
        values.some((v) => {
          const e = v.lanes?.genx;
          return !!e?.filedAt && !e.skipped && e.labResultId === lineId && k(e.identifier) === code;
        }),
      );
      if (!ready) continue;
      try {
        await certify(lineId, barcode);
        await store.markCertified(barcode, lineId);
        log.info({ barcode, lineId }, 'GenX result line certified — every value of it is filed in GenX');
      } catch (err) {
        await store.recordCertifyFailure(barcode, lineId, errText(err));
        log.warn({ barcode, lineId, err: errText(err) }, 'GenX certify failed — the values stay filed; tried again on the next pass');
      }
    }
  }

  /** A sample with nothing left to file but a GenX certify still owed. */
  private async retryCertify(sample: StagedSample): Promise<void> {
    try {
      const rows = this.deps.lanes
        ? await this.deps.lanes.orderRows('genx', sample.barcode, { refresh: false })
        : await this.deps.orderRows(sample.barcode, { refresh: false });
      await this.certifyLines(sample.barcode, rows);
    } catch (err) {
      this.deps.log.warn({ barcode: sample.barcode, err: errText(err) }, 'GenX certify retry could not read the order rows — tried again on the next pass');
    }
  }

  /** Take out of `joined` the values this lane's HMIS refused recently (or
   *  gave up on), so they are not re-posted on every pass. "File now"
   *  (operator) sends everything. Returns the codes held, and a note. */
  private holdRefused(
    joined: JoinResult,
    sample: StagedSample,
    lane: Lane | undefined,
    operator: boolean,
  ): { joined: JoinResult; held: string[]; note: string | null } {
    if (!lane || operator) return { joined, held: [], note: null };
    const retryMs = this.deps.refusedRetryMs ?? this.deps.recheckMs;
    const giveUpMs = this.deps.refusedGiveUpMs ?? 24 * 60 * 60_000;
    const now = Date.now();
    const waiting: string[] = [];
    const gaveUp: string[] = [];
    const keep = joined.filedCodes.map((f) => {
      const e = sample.values[f.testCode]?.lanes?.[lane];
      if (!e || e.filedAt || !e.refusedLastAt) return true;
      const first = Date.parse(e.refusedFirstAt ?? e.refusedLastAt);
      if (giveUpMs > 0 && now - first >= giveUpMs) {
        gaveUp.push(f.testCode);
        return false;
      }
      if (now - Date.parse(e.refusedLastAt) < retryMs) {
        waiting.push(f.testCode);
        return false;
      }
      return true;
    });
    if (keep.every(Boolean)) return { joined, held: [], note: null };
    const keptIds = new Set(joined.rows.filter((_, i) => keep[i]).map((r) => codeOf(r.identifier)));
    const heldIds = new Set(joined.rows.filter((_, i) => !keep[i]).map((r) => codeOf(r.identifier)));
    const label = laneLabel(lane);
    const notes: string[] = [];
    if (gaveUp.length) {
      notes.push(
        `${label} did not accept ${gaveUp.join(', ')} for ${span(giveUpMs)} — automatic retries stopped; ` +
          `fix the parameter mapping in ${label}, then 'File now'`,
      );
    }
    if (waiting.length) notes.push(`${label} did not accept ${waiting.join(', ')} — retried every ${span(retryMs)}`);
    return {
      joined: {
        ...joined,
        rows: joined.rows.filter((_, i) => keep[i]),
        filedCodes: joined.filedCodes.filter((_, i) => keep[i]),
        matched: joined.matched.filter((m) => !heldIds.has(codeOf(m.identifier)) || keptIds.has(codeOf(m.identifier))),
      },
      held: [...gaveUp, ...waiting],
      note: notes.join('; '),
    };
  }

  /** Record what the lane refused: from the answer's `unmatched`, or from a
   *  refusal error (nothing filed at all). */
  private async recordRefused(store: ResultStore, barcode: string, lane: Lane | undefined, joined: JoinResult, refusedCodes: string[] | undefined, expect?: UploadSnapshot): Promise<void> {
    if (!lane || !refusedCodes?.length) return;
    const refused = new Set(refusedCodes.map(codeOf));
    const codes = joined.filedCodes.filter((f) => refused.has(codeOf(f.identifier))).map((f) => f.testCode);
    if (!codes.length) return;
    await store.markRefused(barcode, lane, codes, undefined, expect);
    this.deps.log.warn(
      { barcode, lane, refused: codes, retryEveryMs: this.deps.refusedRetryMs ?? this.deps.recheckMs },
      `${laneLabel(lane)} refused these values — not re-sent on every pass; retried at the recheck cadence`,
    );
  }

  private genxRows(lane: Lane | undefined): boolean {
    if (!lane) return false;
    return this.deps.genxRows ? this.deps.genxRows(lane) : lane === 'genx';
  }

  private laneDown(lane: Lane): boolean {
    return (this.laneFailures.get(lane) ?? 0) >= MAX_CONSECUTIVE_ERRORS;
  }

  private laneFailed(lane: Lane): void {
    const n = (this.laneFailures.get(lane) ?? 0) + 1;
    this.laneFailures.set(lane, n);
    if (n === MAX_CONSECUTIVE_ERRORS) {
      this.deps.log.warn({ lane, consecutiveErrors: n }, 'HMIS lane failing — skipped for the rest of this filing pass; the other lane carries on');
    }
  }

  private mayRecheck(sample: StagedSample, forced: boolean): boolean {
    if (sample.lastCheckedAt === null) return true; // first look at this barcode
    if (forced) return true;
    return Date.now() - Date.parse(sample.lastCheckedAt) >= this.deps.recheckMs;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const codeOf = (v: string | null | undefined) => (v ?? '').trim().toUpperCase();

/** 300000 → "5 min", 86400000 → "24 h", 20000 → "20 s". */
function span(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.max(1, Math.round(ms / 1000))} s`;
}

/**
 * What the GenX lane may mark filed after a post (D2): not the codes GenX
 * reported it could not place — they stay pending and are sent again — and
 * each carries its line's full code list and migrated flag for certify (D1).
 */
export function genxFiled(
  filedCodes: JoinResult['filedCodes'],
  rows: MirthAcknowledgeItem[],
  unmatched: string[] | undefined,
): FiledValue[] {
  const unplaced = new Set((unmatched ?? []).map(codeOf));
  return filedCodes
    .filter((f) => !unplaced.has(codeOf(f.identifier)))
    .map((f) => {
      const line = f.labResultId === null ? [] : rows.filter((r) => r.labResultId === f.labResultId);
      const codes = [...new Set(line.flatMap((r) => r.lineCodes ?? []))];
      const out: FiledValue = { ...f };
      if (codes.length) out.lineCodes = codes;
      if (line.some((r) => r.migrated)) out.migrated = true;
      return out;
    });
}

/**
 * D5: keep a value for a GenX line that is ALREADY certified out of an
 * automatic post — a certified result corrected behind staff's back is
 * their call. The rows, filedCodes and matched lists stay in lockstep.
 */
function holdCertifiedLines(joined: JoinResult, sample: StagedSample): { joined: JoinResult; blocked: number[]; codes: string[] } {
  const certified = new Set(sample.certified?.genx ?? []);
  if (!certified.size) return { joined, blocked: [], codes: [] };
  const keep = joined.rows.map((r) => !(r.labResultId != null && certified.has(r.labResultId)));
  if (keep.every(Boolean)) return { joined, blocked: [], codes: [] };
  const blocked = [...new Set(joined.rows.filter((_, i) => !keep[i]).map((r) => r.labResultId as number))];
  const codes = joined.filedCodes.filter((_, i) => !keep[i]).map((f) => f.testCode);
  const keptLines = new Set(joined.rows.filter((_, i) => keep[i]).map((r) => r.labResultId));
  return {
    joined: {
      ...joined,
      rows: joined.rows.filter((_, i) => keep[i]),
      filedCodes: joined.filedCodes.filter((_, i) => keep[i]),
      matched: joined.matched.filter((m) => !(m.labResultId != null && certified.has(m.labResultId)) || keptLines.has(m.labResultId)),
    },
    blocked,
    codes,
  };
}
