import { dirname, join } from 'node:path';
import type { Logger } from '../logger.js';
import type { AnalyzerConfig } from '../config.js';
import type { HmisGateway } from '../hmis/client.js';
import { LANES, laneLabel, type HmisMode, type Lane } from '../hmis/lanes.js';
import type { HmisResultUpload, HostQuery, MirthAcknowledgeItem, OrderDownload, ParsedMessage, PatientDemographics, PendingOrders } from '../types.js';
import type { ProtocolLink, WireEvent } from '../codec/types.js';
import { createTransport } from '../transport/index.js';
import type { Transport } from '../transport/types.js';
import { createProtocolLink } from '../codec/index.js';
import { SpoolQueue, type SpoolDoc } from '../queue/spool.js';
import { ResultStore, snapshotOf, isLaneHold, isPatientHold, laneCounts, summarize, type StagedSample, type StagedSummary } from '../results/store.js';
import { StagedFiler, genxFiled } from '../results/filer.js';
import { compileCompletion } from '../results/complete.js';
import {
  interfacedCodeFilter,
  isQcSample,
  isVoidResult,
  keepInterfacedResults,
  normalizeBarcode,
  rerunBaseBarcode,
  strippedRerunBarcode,
  trimToBarcodeFormat,
  toLisResultRows,
  toResultUploads,
  willSyncIdentifier,
} from '../mapping/mapper.js';
import {
  formatApiDate,
  formatApiDateDaysAgo,
  groupPendingByBarcode,
  mergePending,
  normalizePending,
  unwrapRows,
} from '../hmis/pending.js';
import { assayKey } from '../codec/astm/records.js';
import { encodeTestCode } from '../codec/kermit/vitros250.js';
import { OrderStore, ORDER_RETENTION_DAYS, codeKey, type StoredOrder, type StoredOrderRow } from '../orders/store.js';
import type { StagedDoc } from '../results/store.js';
import { ParameterCatalogue } from '../orders/parameters.js';
import { WireAudit, type WireLogRow } from './wire-audit.js';
import { openDb, type Db } from '../db/index.js';
import { PatientHistory, type HistoryPatient } from './patient-history.js';
import { DailyLogFile } from '../maintenance/daily-log.js';

/** How often the order store drops entries past ORDER_RETENTION_DAYS. */
const ORDER_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** First poll waits for the link to settle before pushing orders down it. */
const FIRST_POLL_DELAY_MS = 5000;

// ---- Order-download circuit breaker ----------------------------------------
// An analyzer that is powered off, or out of host-communication mode, still
// presents a healthy TCP socket when it sits behind a Moxa serial-device
// server: the Moxa accepts the connection whether or not anything is alive on
// the serial side. Every download then burns its full retry budget before
// failing — for the VITROS 250 that is 5 Kermit retries x 10s ACK timeout,
// ~50s per order. That floods the log and, because a tick cannot overlap
// itself, starves the 30s order poll so HMIS stops being read for that
// analyzer at all.
//
// After DOWNLOAD_FAIL_THRESHOLD consecutive failures the PUSH is suspended for
// a doubling interval. Polling itself never stops: orders keep flowing into the
// order store, so nothing is missed and a result arriving later is still
// joinable to its labResultId. The breaker resets on the first success and on
// reconnect, so a machine coming back is picked up immediately.
const DOWNLOAD_FAIL_THRESHOLD = 3;
const DOWNLOAD_BACKOFF_BASE_MS = 2 * 60_000; // first pause, after the threshold
const DOWNLOAD_BACKOFF_MAX_MS = 30 * 60_000; // ceiling on the doubling

// A VITROS that answers a download with E 0000 RECEIVER BUSY is alive and
// talking; Ortho's spec says to "attempt the session again after a minute or
// longer has elapsed". E 0002 RECEIVER DISABLED means an operator has turned
// RECEIVE TESTS off at the console, which no amount of retrying fixes. Neither
// is evidence of a dead link, so neither counts toward the breaker — the push
// simply waits.
/** An order the receiver REFUSED (HL7 MSA AE/AR) is offered again after this
 *  long, not on every poll: a refusal is a verdict on the order, usually a
 *  test code the receiver does not know, and repeating it each minute only
 *  fills both logs. */
const REFUSED_RETRY_MS = 10 * 60_000;

/** Both mode, host query: how long the analyzer's reply waits for the second
 *  lane (GenX UAT answers in 0.5–15 s). HINAI, the first lane, is always
 *  waited for in full. */
const HOST_QUERY_OTHER_LANE_MS = 5_000;
/** Order poll: how long a cycle waits for a lane after the first one (see pollOrders). */
const POLL_OTHER_LANE_MS = 5_000;
const delay = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); });

/** How long the console's "tubes waiting" figure is reused before the order
 *  store is read again. */
const WAITING_COUNT_TTL_MS = 15_000;

/** True for a send the receiver answered with a refusal — see Hl7OrderRejected. */
function isRefusal(err: unknown): err is Error & { linkAlive: true } {
  return err instanceof Error && (err as { linkAlive?: unknown }).linkAlive === true;
}

/** What one order-poll tick did, for its debug line. */
interface PollTally {
  samples: number;
  pushed: number;
  held: number;
  notOurs: number;
  notInterfaced: number;
  refused: number;
}

const VITROS_BUSY_WAIT_MS = 60_000;
const VITROS_DISABLED_WAIT_MS = 5 * 60_000;

export interface WireLogEntry {
  at: string;
  direction: 'IN' | 'OUT';
  text: string;
  /** Packet-level exchange behind the frame, where the protocol has one. */
  trace?: string;
}

export interface AnalyzerStatus {
  id: string;
  equipmentCode: string;
  protocol: string;
  endpoint: string;
  connected: boolean;
  /** "connected"  — a socket to the instrument is open now;
   *  "listening"  — server mode, no socket right now, but the port is open and
   *                 the instrument dials in when it has something to send (the
   *                 GH900 does exactly that — normal, not a fault);
   *  "offline"    — client mode and the dial is failing, or the listener is
   *                 down. `linkError` says why when known. */
  link: 'connected' | 'listening' | 'offline';
  linkError: string | null;
  lastMessageAt: string | null;
  /** VITROS 250 only: when the analyzer last said it can accept downloads. */
  lastSolicitAt: string | null;
  spool: { pending: number; failed: number };
  /** See config `filing.mode`. */
  filing: 'queue' | 'staged';
  /** Staged analyzers only: samples still waiting / fully filed. */
  staged: { waiting: number; complete: number } | null;
  orders: OrderPollStatus;
  /** What this machine is scoped to send — the console's "parameters" line. */
  interface: InterfaceScope;
  /** The same scope checked against what HMIS has actually offered, which is
   *  what the console's parameter chips are coloured from. */
  filter: FilterScope;
  /** Set on a machine reached over two channels (IM): one the connector
   *  dials to SEND orders, one it listens on to RECEIVE results. Null on
   *  every machine that does both on a single connection. */
  channels: ChannelStatus | null;
  /** "single" — one HMIS lane; "both" — HINAI and GenX side by side. */
  hmisMode: HmisMode;
  /** Each HMIS lane this analyzer uses, HINAI first, with its last order
   *  poll — a lane that fails does not stop the other (both mode). */
  lanes: LaneStatus[];
}

export interface LaneStatus {
  lane: Lane;
  ok: boolean;
  lastError: string | null;
  lastPollAt: string | null;
}

/** The gateways an analyzer files into, one per lane it uses. */
export type LaneGateways = Partial<Record<Lane, HmisGateway>>;

/** The HMIS side of a two-channel machine (IM), for the Auto Certify page. */
export interface ChannelHmis {
  mode: HmisMode;
  /** Lane names only ("hinai" / "genx"); the page spells them. */
  lanes: Array<LaneStatus & { filed: number; waiting: number; skipped: number }>;
  /** Samples held because only one HMIS system has the order (both mode). */
  held: number;
  /** GenX auto-certify (analyzer genxAutoCertify), since start. */
  certify: {
    enabled: boolean;
    certified: number;
    failed: number;
    lastCertifiedAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
  };
}

/** The two links of a two-channel machine, as the console shows them. */
export interface ChannelStatus {
  /** Orders out. Null when the block does not push orders. */
  orders: {
    /** Where the connector dials: "tcp://10.11.4.231:10011 (client)". */
    endpoint: string;
    link: 'connected' | 'listening' | 'offline';
    /** Why the last dial failed, while the link is down. */
    linkError: string | null;
    /** False while the block collects orders without sending them
     *  (orderPoll off, or orderPoll.download false). */
    sending: boolean;
    /** "ORM^O01" or "OML^O21". */
    messageType: string;
    /** Tubes the receiver accepted (MSA AA/CA) since start. */
    sent: number;
    /** Tubes the receiver answered with a refusal (MSA AE/AR). */
    refused: number;
    /** Sends that got no answer, or lost the socket. */
    failed: number;
    /** Tubes HMIS lists whose tests have not all been accepted yet. */
    waiting: number;
    lastSentAt: string | null;
    lastSentBarcode: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    /** Set while the download breaker holds the push back. */
    pausedUntil: string | null;
  } | null;
  /** Results in. Null when the block has no resultTransport. */
  results: {
    /** Where the connector listens: "tcp://0.0.0.0:10012 (server)". */
    endpoint: string;
    link: 'connected' | 'listening' | 'offline';
    linkError: string | null;
    /** Result messages received since start. */
    messages: number;
    /** Values inside them. */
    values: number;
    lastReceivedAt: string | null;
    lastReceivedBarcode: string | null;
  } | null;
  /** The HMIS lanes this machine files into, and how filing is going. */
  hmis?: ChannelHmis;
}

export interface FilterScope {
  /** allowTestCodes as configured; empty means "no allow-list". */
  allow: string[];
  /** Instrument channels configured as non-results. */
  ignore: string[];
  /** HMIS identifiers this analyzer's pending rows have actually carried. An
   *  allowed code missing from here is a master-data gap, not a wiring fault —
   *  the console shows those amber rather than hiding them. */
  hmis: string[];
}

export interface InterfaceScope {
  /** allowTestCodes as configured; empty means "everything the instrument
   *  sends that is not ignored". */
  syncCodes: string[];
  /** Instrument code → HMIS identifier it is filed as, where they differ. */
  aliases: Record<string, string>;
  /** HMIS identifiers this machine never files into. */
  excluded: string[];
  /** Instrument channels configured as non-results. */
  ignored: string[];
}

/** What the console's "Force" push did for one sample. */
export interface ForceReport {
  barcode: string;
  /** Interfaced values the sample holds (filed + waiting). */
  values: number;
  /** How many of them resolved to an HMIS parameter and were sent. */
  sent: number;
  /** How many HMIS reported accepted. */
  accepted: number;
  /** The gateway's message, or why nothing was sent. */
  message: string;
  /** Analyzer codes that resolved to no parameter — not sent, not guessed. */
  unresolved: string[];
  rows: Array<{ testCode: string; identifier: string; parameterId: number | null; value: string }>;
  /** Both HMIS mode: the same report for each lane, from that lane's cached
   *  rows. The fields above are then their totals. */
  lanes?: Array<ForceReport & { lane: Lane }>;
}

/** One order (barcode) as the console shows it: every HMIS row, marked. */
export interface OrderView {
  barcode: string;
  sampleId: string;
  firstSeenAt: string;
  updatedAt: string;
  source: string;
  rows: Array<{
    identifier: string;
    parameterId: number | null;
    labResultId: number | null;
    /** Will this analyzer file into this row? */
    sync: boolean;
    /** Already sent to the instrument (download). */
    downloaded: boolean;
  }>;
  syncCount: number;
  noSyncCount: number;
}

/** What the console's "Re-send" did for one barcode. */
export interface ResendReport {
  barcode: string;
  /** Every assay identifier handed to the analyzer — the whole order, not
   *  just what the poller had not sent yet. */
  tests: string[];
  /** 'hmis' when the rows came from a live lookup made for this push; 'store'
   *  when HMIS offered nothing for the barcode now and the cached order went. */
  source: 'hmis' | 'store';
}

export interface OrderPollStatus {
  /** What the pending calls are keyed on — BOTH are sent, and a reply that
   *  is empty for this pair is taken as "no work here", never widened. */
  eqCodes: string[];
  /** The analyzer's own siteId, else the site-wide one — kept for readers of
   *  the old shape; `siteIds` is what the calls actually carry. */
  siteId: string | null;
  /** EVERY site the pending calls are repeated over — the analyzer's own
   *  `siteIds`, else its `siteId`, else the site-wide list — exactly what
   *  `siteIds()` resolves for the poll and the per-sample lookups. Empty means
   *  one unfiltered call (every site). The Maglumi runs referred tubes from
   *  Vadodara and Anand and lists four sites; showing "no siteId" for it
   *  (2026-09-27) was this field's absence. */
  siteIds: string[];
  /** Barcodes held in the order store. */
  stored: number;
  pollEnabled: boolean;
  lastPollAt: string | null;
  /** Last poll's failure, or null once a poll succeeds again. */
  lastPollError: string | null;
  /** Samples handed to the analyzer by the poller since start. */
  downloaded: number;
  /** Set while the download circuit breaker is open — the analyzer holds a
   *  socket but is not answering, so pushes are suspended until this time.
   *  Order COLLECTION continues throughout; only the push pauses. */
  downloadPausedUntil: string | null;
  /** Consecutive failed downloads. 0 once one succeeds. */
  downloadFailStreak: number;
  /** How many HMIS services, and parameters within them, this analyzer has
   *  learned the shape of. Only used to rebuild a withdrawn order row, and only
   *  when `fillMissingOrderRows` is on, but always collected — so the console
   *  shows whether the catalogue is warm before the flag is turned on. */
  parameterCatalogue: { services: number; parameters: number; enabled: boolean };
}

// =============================================================================
// AnalyzerRuntime — everything for ONE analyzer: the byte transport, the
// protocol link, order download (host-query and proactive), and durable result
// upload.
//
//   order poll      → GET  {pendingPath} per code+day → order store
//                                                     → sendOrders() what is new
//   inbound query   → GET  {pendingPath} → order store → sendOrders() back
//   inbound results → spool.enqueue      → order store (or live lookup)
//                                        → worker POSTs {resultsPath}
//                                        → POST {acknowledgePath}
//                                          (durable store-and-forward)
//
// The acknowledge is the LAST step, not part of the download. A pending row is
// retired when its RESULT is filed, not when the order is handed to the
// analyzer — so an order that is downloaded and then never resulted stays
// pending and is offered again, rather than being silently retired with no
// value against it.
// =============================================================================
export class AnalyzerRuntime {
  private readonly link: ProtocolLink;
  private readonly transport: Transport;
  private readonly spool: SpoolQueue<HmisResultUpload>;
  private readonly log: Logger;
  /** The embedded DB backing every store (the passed one, or in-memory for tests). */
  private readonly db: Db;
  private readonly wireLog: WireLogEntry[] = [];
  /** Durable copy of the same frames in the `wirelog` collection. The ring
   *  buffer above is 200 entries and is lost on restart, so it cannot answer
   *  "the machine says it sent that sample" — the DB can. */
  private readonly wireAudit: WireAudit | null;
  private lastMessageAt: string | null = null;
  /** Last NAK ZERO download solicitation from a VITROS 250; null on other links. */
  private lastSolicitAt: string | null = null;
  /** Every order row this analyzer has been offered, keyed by barcode, so a
   *  result can be joined to its labResultId long after the row was
   *  acknowledged — see src/orders/store.ts. */
  private readonly orders: OrderStore;
  /** What each HMIS service's parameter list looks like — see
   *  src/orders/parameters.ts. Always LEARNED, so switching
   *  `fillMissingOrderRows` on takes effect immediately instead of after a
   *  warm-up; only READ when that flag is set. */
  private readonly parameters: ParameterCatalogue;
  /** history.enabled (BC-6000): the patient-history MySQL copy — see
   *  ./patient-history.ts. Null when off. */
  private readonly history: PatientHistory | null;
  /** logs/history-<id>-<date>.log: one JSON line per host query with the
   *  patient's previous runs. Null without history or a wire log path. */
  private readonly historyLog: DailyLogFile | null;
  /** filing.mode "staged": the per-sample result store and its filing pass.
   *  Null on a "queue" analyzer, which delivers through the spool instead. */
  private readonly staged: ResultStore | null;
  private readonly filer: StagedFiler | null;
  private fileTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private polling = false;
  /** A tick arrived while a cycle was running: run again as soon as it ends
   *  instead of idling until the next tick (cycles past intervalMs). */
  private pollAgain = false;
  /** A non-first lane's poll still running past POLL_OTHER_LANE_MS: kept and
   *  used by a later cycle instead of asking that lane again. */
  private pollInFlight = new Map<Lane, { calls: { eqCode: string; result: Promise<unknown> }[]; all: Promise<unknown> }>();
  private lastPollAt: string | null = null;
  private lastPollError: string | null = null;
  private downloadedCount = 0;
  /** Circuit breaker for order download — see `pauseDownloads`. */
  private downloadFailStreak = 0;
  private downloadPausedUntil = 0;
  /** Orders the receiver refused, by canonical barcode, and when each may be
   *  offered again. Memory only: a restart simply offers them once more. */
  private readonly refusedUntil = new Map<string, number>();
  /** The RESULT channel of a two-channel machine — see config resultTransport.
   *  Null on every machine that receives on the link it sends on. */
  private readonly resultTransport: Transport | null;
  private readonly resultLink: ProtocolLink | null;
  /** What the order channel has done since start, for the console. */
  private readonly pushStats = {
    sent: 0,
    refused: 0,
    failed: 0,
    lastSentAt: null as string | null,
    lastSentBarcode: null as string | null,
    lastError: null as string | null,
    lastErrorAt: null as string | null,
  };
  /** channelStatus() counts the tubes still waiting by reading the order
   *  store, and the console asks every few seconds: counted at most this
   *  often. */
  private waitingCount = { at: 0, value: 0 };
  /** What the result channel has received since start. */
  private readonly resultStats = {
    messages: 0,
    values: 0,
    lastReceivedAt: null as string | null,
    lastReceivedBarcode: null as string | null,
  };
  /** The HMIS lanes this analyzer uses, HINAI first (src/hmis/lanes.ts). */
  private readonly lanes: Lane[];
  private readonly gateways: LaneGateways;
  /** Both HMIS mode — more than one lane. */
  private readonly both: boolean;
  /** The FIRST lane's gateway: in single mode the one gateway, exactly the
   *  object every code path used before lanes existed. */
  private readonly hmis: HmisGateway;
  /** Per-lane order-poll state, for the console. */
  private readonly laneState = new Map<Lane, { lastError: string | null; lastPollAt: string | null }>();
  /** GenX auto-certify since start (genxAutoCertify). */
  private readonly certifyStats = {
    certified: 0,
    failed: 0,
    lastCertifiedAt: null as string | null,
    lastError: null as string | null,
    lastErrorAt: null as string | null,
  };
  private hmisChannelCache: { at: number; value: Pick<ChannelHmis, 'held'> & { counts: Map<Lane, { filed: number; waiting: number; skipped: number }> } } | null = null;

  constructor(
    private readonly cfg: AnalyzerConfig,
    /** One gateway per lane. A bare gateway (every test written before lanes
     *  existed) is single mode on lane hinai. */
    hmis: HmisGateway | LaneGateways,
    spoolRoot: string,
    logger: Logger,
    /** The embedded DB. Omitted (most tests, ad-hoc runs) = no wire log. */
    db?: Db,
    /** retention.days — how long a staged value waits for its order before it
     *  is discarded. */
    private readonly retentionDays = 7,
    /** hmis.patientCheck (D9): off = no both-mode patient cross-check. */
    private readonly patientCheck = true,
    /** Directory for the optional per-analyzer patient-history log. Omitted =
     *  no history log file (the history feature can still run in memory). */
    historyLogDir?: string,
  ) {
    this.log = logger.child({ analyzer: cfg.id });
    this.gateways = typeof (hmis as HmisGateway).getPending === 'function' ? { hinai: hmis as HmisGateway } : (hmis as LaneGateways);
    this.lanes = LANES.filter((l) => this.gateways[l]);
    if (!this.lanes.length) throw new Error(`analyzer "${cfg.id}": no HMIS gateway was given`);
    this.both = this.lanes.length > 1;
    this.hmis = this.gateways[this.lanes[0]!]!;
    for (const l of this.lanes) this.laneState.set(l, { lastError: null, lastPollAt: null });
    this.interfacedIdentifiers = AnalyzerRuntime.interfacedIdentifiersFor(cfg);
    this.transport = createTransport(cfg.transport, this.log);
    this.link = createProtocolLink(cfg, this.transport, this.log);
    // The DB backs every store. A test that passes none gets an in-memory DB,
    // so the stores behave identically without touching the disk.
    this.db = db ?? openDb(null, this.log);
    this.spool = new SpoolQueue<HmisResultUpload>(
      this.db.collection<SpoolDoc<HmisResultUpload>>('spool', [{ fieldName: 'analyzerId' }, { fieldName: 'state' }, { fieldName: 'createdAt' }]),
      cfg.id,
      join(spoolRoot, cfg.id),
      this.log,
    );
    this.orders = new OrderStore(
      this.db.collection<StoredOrderRow>('orders', [{ fieldName: 'analyzerId' }, { fieldName: 'updatedAt' }]),
      cfg.id,
      this.log,
      this.lanes[0],
    );
    // Rows written before lanes existed are attributed once, in start() via
    // this.orders.init() — after the store has loaded from the DB.
    this.parameters = new ParameterCatalogue(ParameterCatalogue.fileFor(join(spoolRoot, cfg.id)), this.log);
    this.wireAudit = new WireAudit(
      this.db.collection<WireLogRow>('wirelog', [{ fieldName: 'analyzerId' }, { fieldName: 'at' }]),
      cfg.id,
      this.log,
    );
    this.history = cfg.history?.enabled ? new PatientHistory(cfg.history, this.log.child({ part: 'history' })) : null;
    this.historyLog = this.history && historyLogDir ? new DailyLogFile(join(historyLogDir, `history-${cfg.id}.log`), this.log) : null;
    // The console's Wire log is seeded from the DB in start(), so a restart does
    // not blank it while the analyzer's last exchanges are still relevant.

    // Both HMIS mode files only through the staged store: a value has to
    // remember which systems it has reached, and the queue cannot.
    if (this.both && cfg.filing.mode !== 'staged') {
      this.log.info({ filingMode: cfg.filing.mode }, 'both HMIS mode files through the staged store');
    }
    if (cfg.filing.mode === 'staged' || this.both) {
      this.staged = new ResultStore(
        this.db.collection<StagedDoc>('results', [{ fieldName: 'analyzerId' }, { fieldName: 'updatedAt' }, { fieldName: 'firstReceivedAt' }]),
        cfg.id,
        this.log,
        this.lanes,
      );
      // The staged store is loaded, and C3-settled, in start() via init().
      this.filer = new StagedFiler({
        store: this.staged,
        // Both mode: the union of the lanes' rows, for barcode completion only.
        orderRows: (barcode, opts) => (this.both ? this.allLaneRows(barcode, opts) : this.resolveOrderRows(barcode, opts)),
        join: (upload, rows, lane) => this.joinRows(upload, rows, { lane }),
        postResults: (rows) => this.hmis.postResults(rows, this.cfg.equipmentCode),
        acknowledge: (rows) => this.hmis.acknowledge(rows, this.cfg.equipmentCode),
        log: this.log,
        recheckMs: cfg.filing.recheckMs,
        // Optional-chained like pairing below: hand-built test configs may not
        // carry these, and the filer's defaults then apply.
        refusedRetryMs: cfg.filing.refusedRetryMs ?? undefined,
        refusedGiveUpMs: cfg.filing.refusedGiveUpMs,
        completeBarcode: cfg.barcodeCompletion ? compileCompletion(cfg.barcodeCompletion) : undefined,
        // Optional-chained: the schema always fills this in, but the test
        // harnesses build an analyzer config by hand and must not have to
        // know about a feature only one machine uses.
        pairing: cfg.filing.pairing?.devices.length ? cfg.filing.pairing : null,
        lane: this.both ? undefined : this.lanes[0],
        lanes: this.both
          ? {
              names: this.lanes,
              orderRows: (lane, barcode, opts) => this.resolveOrderRows(barcode, opts, lane),
              postResults: (lane, rows) => this.gateway(lane).postResults(rows, this.cfg.equipmentCode),
              acknowledge: (lane, rows) => this.gateway(lane).acknowledge(rows, this.cfg.equipmentCode),
            }
          : undefined,
        genxRows: (lane) => this.genxRows(lane),
        certify: this.genxCertifier(),
        hasRowFor: (rows, code) => this.hasRowFor(rows, code),
        patientMismatch: (barcode) => {
          const m = this.patientMismatch(barcode);
          return m ? AnalyzerRuntime.mismatchMessage(m) : null;
        },
        certifyRecheckMs: cfg.filing.passIntervalMs,
      });
      if (cfg.barcodeCompletion) {
        this.log.info(
          { short: cfg.barcodeCompletion.short, full: cfg.barcodeCompletion.full },
          'barcode completion enabled — short instrument ids are tried under the full HMIS barcode',
        );
      }
      if (cfg.filing.pairing?.devices.length) {
        this.log.info(
          { devices: cfg.filing.pairing.devices, maxWaitMs: cfg.filing.pairing.maxWaitMs },
          cfg.filing.pairing.maxWaitMs === null
            ? 'paired instruments — a sample is not sent to HMIS until every one of them has reported on it (no time limit)'
            : 'paired instruments — a sample is not sent to HMIS until every one of them has reported on it',
        );
      }
    } else {
      this.staged = null;
      this.filer = null;
    }

    // A reconnect is the cheapest evidence the instrument may be back, so give
    // it an immediate attempt rather than waiting out the backoff.
    this.transport.on('connect', () => this.resumeDownloads('the analyzer link reconnected'));

    this.link.on('message', (m: ParsedMessage) => {
      const stored = this.onMessage(m);
      // File-based links (NEO Iris) archive the source only once it is stored.
      if (m.onStored) {
        const onStored = m.onStored;
        stored.then(onStored, (e: Error) => this.log.error({ err: e.message }, 'message not stored — source left in place for a retry'));
      }
    });
    this.link.on('wire', (w: WireEvent) => this.recordWire(w));
    this.link.on('error', (e: Error) => this.log.error({ err: e.message }, 'protocol link error'));

    // Two-channel machine: a second link that only ever receives. It shares
    // everything behind the link — the order store, the result store, the
    // wire log — so a result arriving here is joined to the order that went
    // out on the other channel.
    if (cfg.resultTransport) {
      const log = this.log.child({ channel: 'results' });
      this.resultTransport = createTransport(cfg.resultTransport, log);
      this.resultLink = createProtocolLink(
        {
          ...cfg,
          transport: cfg.resultTransport,
          // Nothing is ever sent on this channel but acknowledgements.
          hostQuery: false,
          hl7: { ...cfg.hl7, orderPush: { ...cfg.hl7.orderPush, enabled: false } },
        },
        this.resultTransport,
        log,
      );
      // Counted inside onMessage, after the sample id is trimmed to the HMIS
      // barcode, so the console names the tube as it was filed.
      this.resultLink.on('message', (m: ParsedMessage) => void this.onMessage(m, { resultChannel: true }));
      this.resultLink.on('wire', (w: WireEvent) => this.recordWire(w));
      this.resultLink.on('error', (e: Error) => log.error({ err: e.message }, 'result channel link error'));
    } else {
      this.resultTransport = null;
      this.resultLink = null;
    }
    // VITROS 250 NAK ZERO: the analyzer says, once a minute while idle, that
    // it can accept sample programs. That is the strongest possible evidence
    // it is receptive, so anything the breaker is holding goes now.
    this.link.on('solicit', () => {
      this.lastSolicitAt = new Date().toISOString();
      if (this.downloadPausedUntil === 0) return;
      this.resumeDownloads('the analyzer solicited a download');
      void this.pollOrders();
    });
  }

  /** The gateway of one of this analyzer's lanes. */
  private gateway(lane: Lane): HmisGateway {
    const gw = this.gateways[lane];
    if (!gw) throw new Error(`analyzer "${this.cfg.id}" has no ${laneLabel(lane)} gateway`);
    return gw;
  }

  /** Rows of one lane. A row with no `source` (stored before lanes existed)
   *  belongs to the first lane — in single mode that is every such row. */
  private rowsOfLane(rows: MirthAcknowledgeItem[], lane: Lane): MirthAcknowledgeItem[] {
    const first = this.lanes[0];
    // A quarantined row (lane unknown, C1) belongs to no lane at all.
    return rows.filter((r) => !r.quarantined && r.source !== null && (r.source ?? first) === lane);
  }

  /**
   * Both mode: the two systems name DIFFERENT patients for this barcode
   * (addendum C2) — a barcode reused, or a tube registered on the wrong
   * patient in one of them. Compared on the patient id each lane last gave,
   * ignoring case and spaces; no check while either side has none.
   */
  private patientMismatch(barcode: string): Partial<Record<Lane, string>> | null {
    if (!this.both || !this.patientCheck) return null;
    const p = this.orders.get(barcode)?.patients;
    // Whichever two lanes this analyzer uses (HINAI + GenX, HINAI + Tatva,
    // GenX + Tatva).
    const ids = this.lanes.map((l) => [l, (p?.[l]?.patientId ?? '').trim()] as const);
    if (ids.length < 2 || ids.some(([, v]) => !v)) return null;
    const norm = (v: string) => v.replace(/\s+/g, '').toUpperCase();
    const first = norm(ids[0]![1]);
    return ids.every(([, v]) => norm(v) === first) ? null : (Object.fromEntries(ids) as Partial<Record<Lane, string>>);
  }

  /** Does any of these rows answer to this analyzer code — its own spelling
   *  or its alias, on the join's canonical key, excluded rows included? Used
   *  by "File now" in both mode (D3): only a code with NO row is skipped. */
  private hasRowFor(rows: MirthAcknowledgeItem[], code: string): boolean {
    const key = this.assayJoinKey();
    const names = new Set([key(code)]);
    const alias = this.aliasFor(code);
    if (alias) names.add(key(alias));
    return rows.some((r) => names.has(key(r.identifier)));
  }

  private static mismatchMessage(m: Partial<Record<Lane, string>>): string {
    const named = LANES.filter((l) => m[l] !== undefined).map((l) => `${laneLabel(l)} (${m[l]})`);
    return `patient differs between ${named.join(' and ')} for this barcode — not filed; correct it in HMIS`;
  }

  /** True when this lane's order rows are GenX-style (GenX, or Tatva reading
   *  its own worklist) — see HmisGateway.rowStyle. */
  private genxRows(lane: Lane | undefined): boolean {
    return !!lane && this.gateways[lane]?.rowStyle === 'genx';
  }

  /**
   * GenX auto-certify, when this analyzer asks for it (genxAutoCertify) AND
   * files into GenX. Counted for the Auto Certify page. HINAI certification is
   * not done here: it stays the Oracle certify job (autoCertify block).
   */
  private genxCertifier(): ((lineId: number, barcode: string) => Promise<void>) | undefined {
    if (!this.cfg.genxAutoCertify) return undefined;
    const gw = this.gateways.genx;
    if (!gw?.autoCertify) {
      this.log.warn('genxAutoCertify is set but GenX is not one of this analyzer\'s HMIS lanes — nothing is certified in GenX');
      return undefined;
    }
    this.log.info('GenX auto-certify enabled — each GenX result line is certified once all its values are filed');
    return async (lineId, barcode) => {
      try {
        await gw.autoCertify!(lineId, this.cfg.equipmentCode, barcode);
        this.certifyStats.certified++;
        this.certifyStats.lastCertifiedAt = new Date().toISOString();
      } catch (err) {
        this.certifyStats.failed++;
        this.certifyStats.lastError = `${barcode} line ${lineId}: ${err instanceof Error ? err.message : String(err)}`;
        this.certifyStats.lastErrorAt = new Date().toISOString();
        throw err;
      }
    };
  }

  /**
   * Load every store's in-memory cache from the DB, attribute pre-lanes rows
   * (C1), settle lanes (C3) and seed the console's wire log. Idempotent (each
   * store's init guards itself). start() calls this first; tests that drive the
   * runtime's internals without start() call it to get the same loaded state.
   */
  async init(): Promise<void> {
    await this.orders.init(this.lanes);
    await this.spool.init();
    if (this.staged) {
      await this.staged.init();
      // A value owed only to a lane this analyzer no longer uses is done (C3).
      await this.staged.settleLanes();
    }
    // Seed the console's Wire log from the DB, so a restart does not blank it
    // while the analyzer's last exchanges are still relevant.
    if (this.wireAudit) {
      const history = await this.wireAudit.recent(200);
      this.wireLog.unshift(...history);
      if (this.wireLog.length > 200) this.wireLog.length = 200;
    }
  }

  async start(): Promise<void> {
    // Load the stores from the DB before anything reads, polls or drains them.
    await this.init();
    // A staged analyzer files from its result store (see startStaged); a
    // queued one delivers spooled items in order — a throw here keeps the
    // item queued.
    this.history?.start();
    if (this.staged && this.filer) {
      await this.startStaged(this.staged, this.filer);
    } else this.spool.start(async (payload) => {
      // The results endpoint files against labResultId, which only the order
      // row carries — so join the analyzer's values back to the pending rows
      // for this barcode before sending. Done HERE, at delivery time, so a
      // lookup failure is retried by the spool rather than losing the result.
      const join = (orderRows: MirthAcknowledgeItem[]) => this.joinRows(payload, orderRows);

      let orderRows = await this.resolveOrderRows(payload.barcode);
      let { rows, unmatched, matched, voided, ignored, scaled } = join(orderRows);
      if (unmatched.length) {
        // The store may simply be behind: a test added to the order after the
        // rows were cached. Ask HMIS once more before giving up on the codes.
        orderRows = await this.resolveOrderRows(payload.barcode, { refresh: true });
        ({ rows, unmatched, matched, voided, ignored, scaled } = join(orderRows));
      }

      // Not a warning: these are configured as non-results, or fall outside the
      // analyzer's allowTestCodes list, so their absence from HMIS is expected
      // rather than something the lab should chase.
      if (ignored.length) {
        this.log.debug({ barcode: payload.barcode, ignored }, 'codes not interfaced to HMIS dropped — not filed, not retried');
      }

      // Logged at info, not debug: a unit conversion changes the number that
      // reaches the patient report, so the lab must be able to see it happened
      // and check it against the analyzer printout.
      if (scaled.length) {
        this.log.info({ barcode: payload.barcode, scaled }, "unit conversion applied before filing");
      }

      if (voided.length) {
        this.log.warn({ barcode: payload.barcode, voided }, 'analyzer reported no value for these assays — not filed; the rerun will file');
      }

      // Nothing filable and nothing outstanding — every value in this item was
      // a placeholder or a configured non-result. Returning clears it from the
      // spool; throwing would retry a message that can never produce a row.
      if (rows.length === 0 && unmatched.length === 0) return;

      if (unmatched.length) {
        this.log.warn(
          { barcode: payload.barcode, unmatched, known: orderRows.map((r) => r.identifier) },
          'no pending order row for these assay codes — they cannot be filed',
        );
      }
      if (rows.length === 0) {
        // A repeat the operator marked on the sample id can never match a row,
        // so retrying it 50 times only delays the day it is discarded unnamed.
        const base = rerunBaseBarcode(payload.barcode, (b) => this.orders.get(b) !== null);
        if (base) {
          this.reportRerun(payload, base);
          return;
        }
        // Throwing keeps the item spooled: the order may simply not be raised
        // in HMIS yet. It parks in failed/ once attempts run out.
        throw new Error(`no order rows matched barcode ${payload.barcode} — nothing to file`);
      }

      // eqCode rides along so the audit entry names the interface that filed
      // the value — without it a result line in hmis.log cannot be attributed
      // to a machine, only inferred from the identifier's spelling.
      const res = await this.hmis.postResults(rows, this.cfg.equipmentCode);
      this.log.info(
        { barcode: payload.barcode, filed: res.filed, sent: rows.length, message: res.message },
        'results filed to HMIS',
      );

      // Acknowledge LAST — only rows whose result the server has actually
      // filed are marked transmitted. A row stays pending until its value is
      // in, so an order that is downloaded but never resulted (analyzer error,
      // sample recollected, connector restarted mid-run) is still offered on
      // the next host query instead of being silently retired.
      //
      // Deliberately NOT fatal: the results are already saved, so throwing
      // would requeue the item and re-POST them. The cost of a failure here is
      // that the rows stay pending and may be downloaded again — the same cost
      // the acknowledge has always had, and much cheaper than a double file.
      try {
        await this.hmis.acknowledge(matched, this.cfg.equipmentCode);
        this.log.info({ barcode: payload.barcode, rows: matched.length }, 'pending rows acknowledged after filing');
      } catch (err) {
        this.log.error(
          { barcode: payload.barcode, rows: matched.length, err: err instanceof Error ? err.message : String(err) },
          'acknowledge failed AFTER results were filed — rows stay pending and may be downloaded again',
        );
      }

      // A partial file must not drop the rest. The assays with no order row
      // yet (the order was raised for some tests before others, or under a
      // code that was only registered later) go back into the queue as their
      // own item, so they keep being retried until their rows appear — and
      // park visibly in failed/ if they never do. Seen live: three thyroid
      // values were lost when only the PSA on the same tube had a row.
      if (unmatched.length) {
        const keep = new Set(unmatched);
        const remainder: HmisResultUpload = {
          ...payload,
          results: payload.results.filter((r) => keep.has(r.testCode)),
          messageId: `${payload.messageId}-r${unmatched.length}`,
          // Carry the running total, so the console can show this item as the
          // leftovers of a sample that is already interfaced rather than as an
          // upload that never reached HMIS. Accumulated, because a remainder
          // that later files some of its codes splits again.
          filedAnalytes: (payload.filedAnalytes ?? 0) + rows.length,
        };
        await this.spool.enqueue(remainder, remainder.messageId);
        this.log.warn(
          { barcode: payload.barcode, requeued: unmatched, id: remainder.messageId },
          'results without an order row re-queued on their own — they will file once the order exists',
        );
      }
    });
    await this.link.start();
    if (this.resultLink && this.resultTransport) {
      await this.resultLink.start();
      this.log.info({ endpoint: this.resultTransport.describe }, 'result channel started');
    }

    const sweep = async () => {
      await this.orders.sweep(ORDER_RETENTION_DAYS);
      if (this.staged) {
        const r = await this.staged.sweep(this.retentionDays, this.cfg.filing.keepFiledDays);
        if (r.discarded || r.cleared) {
          this.log.info(
            { ...r, unfiledDays: this.retentionDays, filedDays: this.cfg.filing.keepFiledDays },
            'staged result store swept',
          );
        }
      }
    };
    void sweep();
    this.sweepTimer = setInterval(() => void sweep(), ORDER_SWEEP_INTERVAL_MS);

    if (this.cfg.orderPoll.enabled) {
      const { intervalMs, lookbackDays, download } = this.cfg.orderPoll;
      this.pollTimer = setTimeout(() => {
        void this.pollOrders();
        this.pollTimer = setInterval(() => void this.pollOrders(), intervalMs);
      }, FIRST_POLL_DELAY_MS);
      // Log the sites the pending calls will really carry.
      this.log.info(
        {
          codes: this.equipmentCodes(),
          siteIds: this.siteIds().map((s) => s ?? null),
          intervalMs,
          lookbackDays,
          download,
        },
        'order polling enabled',
      );
    }

    this.log.info({ endpoint: this.cfg.transport.type }, 'analyzer runtime started');
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.fileTimer) clearInterval(this.fileTimer);
    this.fileTimer = null;
    this.spool.stop();
    await this.link.stop();
    await this.resultLink?.stop();
    await this.history?.stop();
  }

  status(): AnalyzerStatus {
    const stagedCounts = this.staged?.counts() ?? null;
    return {
      id: this.cfg.id,
      equipmentCode: this.cfg.equipmentCode,
      protocol: this.cfg.protocol,
      endpoint: describeTransport(this.cfg),
      connected: this.transport.connected,
      link: this.transport.connected ? 'connected' : this.transport.listening ? 'listening' : 'offline',
      linkError: this.transport.connected ? null : (this.transport.lastDialError ?? null),
      lastMessageAt: this.lastMessageAt,
      lastSolicitAt: this.lastSolicitAt,
      channels: this.channelStatus(),
      // On a staged analyzer "pending" is the samples still waiting for an
      // order row, so the console tiles keep meaning "not yet in HMIS".
      spool: stagedCounts ? { pending: stagedCounts.waiting, failed: this.spool.counts().failed } : this.spool.counts(),
      // Both HMIS mode always files staged, whatever filing.mode says.
      filing: this.staged ? 'staged' : this.cfg.filing.mode,
      staged: stagedCounts,
      hmisMode: this.both ? 'both' : 'single',
      lanes: this.laneStatuses(),
      interface: {
        syncCodes: [...this.cfg.allowTestCodes],
        aliases: { ...this.cfg.testCodeAliases },
        excluded: [...this.cfg.excludeIdentifiers, ...this.cfg.excludeParameterIds.map((id) => `param ${id}`)],
        ignored: [...this.cfg.ignoreTestCodes],
      },
      orders: {
        eqCodes: this.equipmentCodes(),
        siteId: this.cfg.siteId ?? this.hmis.siteId ?? null,
        siteIds: this.siteIds().filter((s): s is string => !!s),
        stored: this.orders.count(),
        pollEnabled: this.cfg.orderPoll.enabled,
        lastPollAt: this.lastPollAt,
        lastPollError: this.lastPollError,
        downloaded: this.downloadedCount,
        downloadPausedUntil: this.downloadPausedUntil ? new Date(this.downloadPausedUntil).toISOString() : null,
        downloadFailStreak: this.downloadFailStreak,
        parameterCatalogue: { ...this.parameters.counts(), enabled: this.cfg.fillMissingOrderRows },
      },
      filter: {
        allow: [...this.cfg.allowTestCodes],
        ignore: [...this.cfg.ignoreTestCodes],
        hmis: this.parameters.identifiers(),
      },
    };
  }

  private laneStatuses(): LaneStatus[] {
    return this.lanes.map((lane) => {
      const st = this.laneState.get(lane) ?? { lastError: null, lastPollAt: null };
      return { lane, ok: st.lastError === null, lastError: st.lastError, lastPollAt: st.lastPollAt };
    });
  }

  /** The HMIS half of a two-channel machine's cards: lanes, values filed per
   *  lane, held samples and GenX certify counts. The staged store is read at
   *  most every WAITING_COUNT_TTL_MS — the console asks every few seconds. */
  private channelHmis(): ChannelHmis {
    if (!this.hmisChannelCache || Date.now() - this.hmisChannelCache.at > WAITING_COUNT_TTL_MS) {
      const counts = new Map<Lane, { filed: number; waiting: number; skipped: number }>();
      for (const l of this.lanes) counts.set(l, { filed: 0, waiting: 0, skipped: 0 });
      let held = 0;
      for (const s of this.staged?.list() ?? []) {
        // Only both mode holds; a stale reason after a switch to single is not one.
        if (this.both && (isLaneHold(s.lastError) || isPatientHold(s.lastError))) held++;
        for (const c of laneCounts(s, this.lanes)) {
          const t = counts.get(c.lane)!;
          t.filed += c.filed;
          t.waiting += c.waiting;
          t.skipped += c.skipped;
        }
      }
      this.hmisChannelCache = { at: Date.now(), value: { held, counts } };
    }
    const { held, counts } = this.hmisChannelCache.value;
    return {
      mode: this.both ? 'both' : 'single',
      lanes: this.laneStatuses().map((l) => ({ ...l, ...(counts.get(l.lane) ?? { filed: 0, waiting: 0, skipped: 0 }) })),
      held,
      certify: { enabled: !!(this.cfg.genxAutoCertify && this.gateways.genx), ...this.certifyStats },
    };
  }

  /** The two links of a two-channel machine; null on any other. */
  private channelStatus(): ChannelStatus | null {
    // Optional-chained: a hand-built test config may carry no orderPush.
    const push = this.cfg.protocol === 'hl7' && this.cfg.hl7.orderPush?.enabled ? this.cfg.hl7.orderPush : null;
    const rt = this.resultTransport;
    if (!push && !rt) return null;
    const linkOf = (t: Transport): 'connected' | 'listening' | 'offline' =>
      t.connected ? 'connected' : t.listening ? 'listening' : 'offline';
    if (push && Date.now() - this.waitingCount.at > WAITING_COUNT_TTL_MS) {
      const never = this.neverDownload();
      // The same prefix rule the poll applies: a tube outside
      // orderPoll.downloadPrefixes is cached but never sent, so it is not
      // "waiting to be sent" either.
      const { downloadPrefixes } = this.cfg.orderPoll;
      const ours = (b: string) =>
        downloadPrefixes.length === 0 || downloadPrefixes.some((p) => b.toUpperCase().startsWith(p.toUpperCase()));
      const value = this.orders.list().filter((o) => {
        if (!ours(o.sampleId)) return false;
        const given = new Set(o.downloaded.map(codeKey));
        return o.testCodes.some((c) => !given.has(codeKey(c)) && !never.has(codeKey(c)));
      }).length;
      this.waitingCount = { at: Date.now(), value };
    }
    const waiting = this.waitingCount.value;
    return {
      orders: push
        ? {
            endpoint: describeTransport(this.cfg),
            link: linkOf(this.transport),
            linkError: this.transport.connected ? null : (this.transport.lastDialError ?? null),
            sending: this.cfg.orderPoll.enabled && this.cfg.orderPoll.download,
            messageType: push.messageType,
            ...this.pushStats,
            waiting,
            pausedUntil: this.downloadPausedUntil ? new Date(this.downloadPausedUntil).toISOString() : null,
          }
        : null,
      results: rt
        ? {
            endpoint: rt.describe,
            link: linkOf(rt),
            linkError: rt.connected ? null : (rt.lastDialError ?? null),
            ...this.resultStats,
          }
        : null,
      hmis: this.channelHmis(),
    };
  }

  /** Every HMIS equipment code this machine's orders may be registered under. */
  private equipmentCodes(): string[] {
    return [this.cfg.equipmentCode, ...this.cfg.extraEquipmentCodes];
  }

  /** The HMIS sites every pending call is repeated over: the analyzer's own
   *  `siteIds`, else its `siteId`, else the site-wide list (`hmis.siteIds`
   *  / `hmis.siteId`), else one unfiltered call. */
  private siteIds(): (string | undefined)[] {
    if (this.cfg.siteIds.length) return this.cfg.siteIds;
    if (this.cfg.siteId) return [this.cfg.siteId];
    // A client without the list (a test double) means one unfiltered call.
    return this.hmis.defaultSiteIds ?? [undefined];
  }

  // ---------------------------------------------------------------------------
  // Proactive order download. One tick: ask HMIS for each code × each day in
  // the look-back window, fold every row into the order store, and push to the
  // analyzer only the tests it has not been given. Nothing is acknowledged —
  // that still happens after the result is filed — so the same rows come back
  // on the next tick and the store is what makes the download idempotent.
  //
  // Per HMIS lane (src/hmis/lanes.ts). HINAI is asked per code x site x day as
  // always; a gateway that ignores site and date (GenX) once per code. In both
  // mode every lane is read FIRST and the pushes follow, so a tube both
  // systems list goes to the machine as ONE order with the union of their
  // tests, delta-only as ever; a lane that fails does not stop the other.
  // Single mode pushes as it reads, exactly as before.
  // ---------------------------------------------------------------------------
  private async pollOrders(): Promise<void> {
    if (this.polling) {
      this.pollAgain = true; // a slow gateway must not stack ticks — one catch-up run instead
      return;
    }
    this.polling = true;
    const { lookbackDays } = this.cfg.orderPoll;
    const neverDownload = this.neverDownload();
    // samples / pushed / held (breaker open) / notOurs (outside
    // downloadPrefixes) / notInterfaced (every row outside allowTestCodes) /
    // refused (the receiver read the order and answered no)
    const tally: PollTally = { samples: 0, pushed: 0, held: 0, notOurs: 0, notInterfaced: 0, refused: 0 };
    const collected = this.both ? new Map<string, { order: StoredOrder; newCodes: string[]; eqCode: string }>() : null;
    const laneErrors: string[] = [];
    // Every request of this cycle goes out at once; the answers are then
    // processed in the same lane / code / site / day order as before. Asked one
    // after another, a slow HINAI or GenX call (15 s timeout each) stretched a
    // cycle to 40–100 s, and HMIS shows a new EC026 APTT row for only 0–35 s
    // before moving it — ZC2611180102, HE2611180390, HE2611180400 were never
    // seen (18 Nov 2026). Same number of calls, cycle = the slowest one.
    type Fetched = { ok: true; body: Awaited<ReturnType<HmisGateway['getPending']>> } | { ok: false; err: unknown };
    const plan = this.lanes.map((lane) => {
      const carried = this.pollInFlight.get(lane);
      if (carried) return { lane, calls: carried.calls as { eqCode: string; result: Promise<Fetched> }[], carried: true };
      const gw = this.gateway(lane);
      const sites = gw.ignoresPollFilters ? [undefined] : this.siteIds();
      const days = gw.ignoresPollFilters ? 0 : lookbackDays;
      const calls: { eqCode: string; result: Promise<Fetched> }[] = [];
      for (const eqCode of this.equipmentCodes()) {
        for (const siteId of sites) {
          for (let daysAgo = 0; daysAgo <= days; daysAgo++) {
            const result: Promise<Fetched> = gw
              .getPending({
                sampleId: '',
                eqCode,
                siteId,
                showCulture: this.cfg.showCulture,
                date: formatApiDateDaysAgo(daysAgo),
              })
              .then((body) => ({ ok: true as const, body }), (err: unknown) => ({ ok: false as const, err }));
            calls.push({ eqCode, result });
          }
        }
      }
      return { lane, calls, carried: false };
    });
    try {
      for (const [index, { lane, calls }] of plan.entries()) {
        // Both mode: the first lane is always waited for. Another lane (GenX
        // UAT down or slow, 15 s timeouts) must not hold up the next cycle —
        // it held EC026's HINAI polls 30+ s apart (18 Nov 2026). Past the
        // deadline its answer is kept for a later cycle, not asked again.
        if (index > 0) {
          const all = Promise.all(calls.map((c) => c.result));
          // A call carried over from an earlier cycle has had its wait already.
          const wait = plan[index]!.carried ? 0 : POLL_OTHER_LANE_MS;
          const ready = await Promise.race([all.then(() => true), delay(wait).then(() => false)]);
          if (!ready) {
            if (!this.pollInFlight.has(lane)) this.pollInFlight.set(lane, { calls, all });
            this.log.debug({ lane }, 'order poll: lane slow — its answer is used on a later cycle');
            continue;
          }
          this.pollInFlight.delete(lane);
        }
        try {
          for (const { eqCode, result } of calls) {
            {
              {
                const got = await result;
                if (!got.ok) throw got.err;
                const body = got.body;
                const groups = groupPendingByBarcode(body, {
                  eqCode,
                  equipmentId: this.cfg.equipmentId ?? null,
                  ipAddress: this.ackIpAddress,
                  portNo: this.ackPortNo,
                  source: lane,
                });
                for (const [, offered] of groups) {
                  tally.samples++;
                  const pending = this.interfacedOnly(offered);
                  if (!pending.found) {
                    // Every row HMIS raised for this tube is for a parameter this
                    // interface does not carry — nothing to store, nothing to wait
                    // for, and nothing to acknowledge.
                    tally.notInterfaced++;
                    continue;
                  }
                  // The poll is where a complete panel is most likely to be seen, so
                  // it is the catalogue's main source.
                  this.parameters.learn(pending.ackItems, { excludeParameterIds: this.cfg.excludeParameterIds });
                  // `neverDownload` (orderPoll.excludeTestCodes) has to be passed
                  // here as well as on the query path: the row is stored either way
                  // so a result can still be joined, but the code must not come back
                  // as waiting to be programmed. Leaving it off is what put the
                  // derived values into the VITROS 250's sample program.
                  const { order, newCodes } = await this.orders.upsert(pending.sampleId, pending, 'poll', { neverDownload, sameAssay: this.foldAssays() });
                  void this.history?.recordPatient(pending.sampleId, pending.patient);
                  if (collected) {
                    // The LAST upsert of a tube sees every lane's rows, so its
                    // newCodes are the union still to be sent.
                    collected.set(order.barcode, { order, newCodes, eqCode });
                    continue;
                  }
                  if ((await this.pushPolled(order, newCodes, eqCode, tally)) === 'stop') break;
                }
              }
            }
          }
          this.laneState.set(lane, { lastError: null, lastPollAt: new Date().toISOString() });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.laneState.set(lane, { lastError: message, lastPollAt: this.laneState.get(lane)?.lastPollAt ?? null });
          if (!this.both) throw err;
          laneErrors.push(`${laneLabel(lane)}: ${message}`);
          this.log.error({ lane, err: message }, 'order poll failed for this HMIS lane — the other lane carries on');
        }
      }
      if (collected) {
        for (const { order, newCodes, eqCode } of collected.values()) {
          if ((await this.pushPolled(order, newCodes, eqCode, tally)) === 'stop') break;
        }
      }
      if (laneErrors.length < this.lanes.length) this.lastPollAt = new Date().toISOString();
      if (laneErrors.length) {
        this.lastPollError = laneErrors.join('; ');
      } else {
        if (this.lastPollError) this.log.info('order polling recovered');
        this.lastPollError = null;
      }
      // New rows may have arrived for a staged sample that was waiting.
      if (this.filer) void this.filer.run('poll');
      const { samples, pushed, held, notOurs, notInterfaced, refused } = tally;
      if (samples || pushed || held || notOurs || notInterfaced || refused) {
        this.log.debug({ samples, pushed, held, notOurs, notInterfaced, refused }, 'order poll complete');
      }
    } catch (err) {
      this.lastPollError = err instanceof Error ? err.message : String(err);
      this.log.error({ err: this.lastPollError }, 'order poll failed — new orders are not reaching this analyzer');
    } finally {
      this.polling = false;
      if (this.pollAgain && this.pollTimer) {
        this.pollAgain = false;
        setImmediate(() => void this.pollOrders());
      }
    }
  }

  /**
   * Push one polled tube's new tests to the analyzer. Returns 'stop' when the
   * download breaker has just opened — the rest of this batch of orders is
   * then left for the next tick.
   */
  private async pushPolled(order: StoredOrder, newCodes: string[], eqCode: string, tally: PollTally): Promise<'stop' | void> {
    const { download, downloadPrefixes } = this.cfg.orderPoll;
    const downloadable = (barcode: string): boolean =>
      downloadPrefixes.length === 0 ||
      downloadPrefixes.some((p) => barcode.toUpperCase().startsWith(p.toUpperCase()));
    if (!download || newCodes.length === 0) return;
    // Both HMIS mode: a tube ordered in HINAI and in GenX is run ONCE.
    //   * A code that is another lane's spelling of an assay ALREADY
    //     programmed (it is in `downloaded`, which only ever holds codes that
    //     really went down, or their spellings) is recorded as downloaded
    //     and not sent.
    //   * Two spellings new in this same delta: one is sent; the other is
    //     marked downloaded only AFTER that send succeeds (`alsoDone`), so a
    //     failed or skipped download never loses the assay.
    const alsoDone: string[] = [];
    if (this.both) {
      const key = this.sameAssayKey();
      const programmed = new Set(order.downloaded.map(key));
      const ofProgrammed = newCodes.filter((c) => programmed.has(key(c)));
      if (ofProgrammed.length) {
        await this.orders.markDownloaded(order.sampleId, ofProgrammed);
        this.log.info(
          { barcode: order.sampleId, alreadyOrdered: ofProgrammed },
          'same assay ordered in both HMIS systems — already programmed, not sent again',
        );
      }
      const fresh = newCodes.filter((c) => !programmed.has(key(c)));
      const unique = this.oneRunPerAssay(fresh);
      alsoDone.push(...fresh.filter((c) => !unique.includes(c)));
      newCodes = unique;
      if (newCodes.length === 0) return;
    }
    if (!downloadable(order.sampleId)) {
      // The gateway lists this barcode under our eqCode, but the
      // analyzer does not run it (see orderPoll.downloadPrefixes). The
      // rows stay cached for result-time joins; nothing is programmed.
      tally.notOurs++;
      return;
    }
    if (!this.transport.connected) {
      // Leave it un-downloaded; the next tick after reconnect sends it.
      this.log.warn({ barcode: order.sampleId, tests: newCodes }, 'order waiting — analyzer link is down');
      return;
    }
    if (this.downloadsPaused()) {
      // The instrument is not answering. Keep the order in the store,
      // un-downloaded, so it goes out as soon as the breaker closes.
      tally.held++;
      return;
    }
    // What goes on the wire. An analyzer that keeps ONE program per
    // sample and lets a later download replace it (VITROS 250, see
    // KermitLink.downloadReplacesProgram) must be given the whole
    // panel every time — a delta of the newly seen tests would wipe
    // the ones it already had. Everything else takes just the delta.
    const panel = this.programmable(order.testCodes);
    const codes = this.link.downloadReplacesProgram ? (this.both ? this.oneRunPerAssay(panel) : panel) : newCodes;
    // Replace-program link in both mode: the spellings folded out of the
    // panel are done once the panel is down.
    if (this.link.downloadReplacesProgram && this.both) alsoDone.push(...panel.filter((c) => !codes.includes(c)));
    if ((this.refusedUntil.get(order.barcode) ?? 0) > Date.now()) return; // refused a moment ago
    this.refusedUntil.delete(order.barcode);
    try {
      await this.link.sendOrders([
        {
          sampleId: order.sampleId,
          // `codes`, not `newCodes`: on a replace-program link the whole
          // panel goes down every time, and downloadCodeAliases is
          // applied to whatever is actually being sent.
          testCodes: this.downloadCodes(codes),
          priority: order.priority,
          patient: this.cfg.sendDemographics ? order.patient : null,
          specimenType: order.specimenType,
        },
      ]);
      await this.orders.markDownloaded(order.sampleId, [...codes, ...alsoDone]);
      if (alsoDone.length) {
        this.log.info(
          { barcode: order.sampleId, sent: codes, sameAssay: alsoDone },
          'same assay ordered in both HMIS systems — the analyzer was asked for it once',
        );
      }
      this.downloadedCount++;
      tally.pushed++;
      this.pushStats.sent++;
      this.pushStats.lastSentAt = new Date().toISOString();
      this.pushStats.lastSentBarcode = order.sampleId;
      this.resumeDownloads('an order was accepted');
      this.log.info(
        { barcode: order.sampleId, tests: codes, ...(codes.length !== newCodes.length ? { added: newCodes } : {}), eqCode },
        'order downloaded to analyzer',
      );
    } catch (err) {
      if (isRefusal(err)) {
        // The receiver read the order and said no. The line is
        // fine, so this is not the breaker's business and the
        // tubes behind this one still go. The order stays
        // un-downloaded and is offered again after a wait.
        this.refusedUntil.set(order.barcode, Date.now() + REFUSED_RETRY_MS);
        tally.refused++;
        this.pushStats.refused++;
        this.pushStats.lastError = order.sampleId + ': ' + err.message;
        this.pushStats.lastErrorAt = new Date().toISOString();
        this.log.error(
          { barcode: order.sampleId, tests: newCodes, err: err.message, retryInMs: REFUSED_RETRY_MS },
          'order refused by the receiver — the other orders continue, this one is tried again later',
        );
        return;
      }
      // Not marked downloaded, so it is retried once the breaker closes.
      this.downloadFailStreak++;
      this.pushStats.failed++;
      this.pushStats.lastError = order.sampleId + ': ' + (err instanceof Error ? err.message : String(err));
      this.pushStats.lastErrorAt = new Date().toISOString();
      this.log.error(
        {
          barcode: order.sampleId,
          tests: newCodes,
          consecutiveFailures: this.downloadFailStreak,
          err: err instanceof Error ? err.message : String(err),
        },
        'order download failed — will retry on the next poll',
      );
      if (this.downloadFailStreak >= DOWNLOAD_FAIL_THRESHOLD) {
        this.pauseDownloads();
        return 'stop'; // stop hammering the rest of this tick's orders
      }
    }
  }

  // ---- what may be programmed ---------------------------------------------

  /** orderPoll.excludeTestCodes, normalised the way the order store compares codes. */
  private neverDownload(): ReadonlySet<string> {
    return new Set(this.cfg.orderPoll.excludeTestCodes.map(codeKey));
  }

  /** The codes of a panel that this analyzer may actually be given. */
  private programmable(codes: readonly string[]): string[] {
    const skip = this.neverDownload();
    return codes.filter((c) => !skip.has(codeKey(c)));
  }

  // ---- order-download circuit breaker ---------------------------------------

  /** True while downloads are suspended. Logs once, as it closes. */
  private downloadsPaused(): boolean {
    if (this.downloadPausedUntil === 0) return false;
    if (Date.now() < this.downloadPausedUntil) return true;
    this.log.info(
      { afterFailures: this.downloadFailStreak },
      'order download backoff elapsed — trying the analyzer again',
    );
    this.downloadPausedUntil = 0;
    return false;
  }

  /**
   * Suspend downloads for a doubling interval. The streak is NOT reset here:
   * one more failure after the pause elapses doubles the next wait, so a
   * machine that stays off settles at one attempt every 30 minutes instead of
   * one every 30 seconds.
   */
  private pauseDownloads(): void {
    const steps = this.downloadFailStreak - DOWNLOAD_FAIL_THRESHOLD;
    const wait = Math.min(DOWNLOAD_BACKOFF_BASE_MS * 2 ** Math.max(0, steps), DOWNLOAD_BACKOFF_MAX_MS);
    this.downloadPausedUntil = Date.now() + wait;
    this.log.warn(
      { consecutiveFailures: this.downloadFailStreak, pausedForMs: wait, resumesAt: new Date(this.downloadPausedUntil).toISOString() },
      'order download suspended — the analyzer is connected but not answering. ' +
        'Orders keep being collected and will be sent when it responds again.',
    );
  }

  /** Close the breaker: the analyzer is talking to us again. */
  private resumeDownloads(why: string): void {
    if (this.downloadFailStreak === 0 && this.downloadPausedUntil === 0) return;
    this.log.info({ why, afterFailures: this.downloadFailStreak }, 'order download resumed');
    this.downloadFailStreak = 0;
    this.downloadPausedUntil = 0;
  }

  recentWire(limit = 50): WireLogEntry[] {
    return this.wireLog.slice(-limit);
  }

  /** Empties the in-memory wire log so the operator can watch one exchange in
   *  isolation. The rolling file log keeps the full record either way. */
  clearWire(): void {
    this.wireLog.length = 0;
  }

  spoolPending(limit = 100) {
    return this.spool.listPending(limit);
  }

  spoolFailed(limit = 100) {
    return this.spool.listFailed(limit);
  }

  async retryFailed(id: string): Promise<boolean> {
    return this.spool.requeueFailed(id);
  }

  /** Drops a queued or parked sample — it will never be sent to the HMIS. */
  async discardSpooled(id: string): Promise<boolean> {
    const dropped = await this.spool.discard(id);
    if (dropped) this.log.warn({ id }, 'spool item removed from the queue by an operator');
    return dropped;
  }

  // ---- staged result store (filing.mode "staged") ---------------------------

  /** Null on a queued analyzer. */
  /** allowTestCodes / ignoreTestCodes as one predicate — see mapper.ts. */
  private get codeFilter() {
    return interfacedCodeFilter({
      allowTestCodes: this.cfg.allowTestCodes,
      ignoreTestCodes: this.cfg.ignoreTestCodes,
      canonicalCode: this.cfg.protocol === 'astm' ? assayKey(this.cfg.astm.dialect) : undefined,
    });
  }

  /** The stored orders, newest first, each HMIS row marked sync / no-sync. */
  ordersView(limit = 50): OrderView[] {
    const cfg = {
      allowTestCodes: this.cfg.allowTestCodes,
      ignoreTestCodes: this.cfg.ignoreTestCodes,
      testCodeAliases: this.cfg.testCodeAliases,
      testCodeCopies: this.cfg.testCodeCopies,
      excludeIdentifiers: this.cfg.excludeIdentifiers,
      excludeParameterIds: this.cfg.excludeParameterIds,
      canonicalCode: this.cfg.protocol === 'astm' ? assayKey(this.cfg.astm.dialect) : undefined,
    };
    return this.orders
      .list()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((o) => {
        const downloaded = new Set(o.downloaded.map((d) => d.trim().toUpperCase()));
        const rows = o.rows.map((r) => ({
          identifier: r.identifier,
          parameterId: r.parameterId ?? null,
          labResultId: r.labResultId ?? null,
          sync: willSyncIdentifier(r.identifier, cfg, r.parameterId),
          downloaded: downloaded.has((r.identifier ?? '').trim().toUpperCase()),
        }));
        return {
          barcode: o.barcode,
          sampleId: o.sampleId,
          firstSeenAt: o.firstSeenAt,
          updatedAt: o.updatedAt,
          source: o.source,
          rows,
          syncCount: rows.filter((r) => r.sync).length,
          noSyncCount: rows.filter((r) => !r.sync).length,
        };
      });
  }

  /**
   * Operator "Re-send": push one barcode's order to the analyzer again, now.
   * The poller only ever hands over what the instrument has not been given
   * yet, so an order the machine lost — a worklist cleared on the instrument,
   * a download that was ACKed but never took — sits in the store as
   * "downloaded" and is never offered twice. This is the way to offer it.
   *
   * The rows are read from HMIS afresh (a test added since the poll is
   * included), and the WHOLE order goes, not just the un-downloaded part; the
   * cached order is the fallback when HMIS has nothing for the barcode now.
   * Skips the download breaker on purpose — the operator is asking to try —
   * and a success closes it. Throws with a plain-language reason when the
   * push cannot be made; returns null for a barcode neither side knows.
   */
  async resendOrder(barcode: string): Promise<ResendReport | null> {
    const lookup = normalizeBarcode(barcode);
    if (this.cfg.protocol === 'hl7' && !this.cfg.hl7.orderPush?.enabled) {
      // Without order push the HL7 link can only answer a query the
      // instrument opened — there is no unsolicited worklist message it will
      // accept.
      throw new Error('this analyzer only takes a worklist in reply to its own host query — it cannot be pushed from here');
    }
    if (!this.transport.connected) throw new Error('the analyzer link is down');
    const { downloadPrefixes } = this.cfg.orderPoll;
    if (downloadPrefixes.length > 0 && !downloadPrefixes.some((p) => lookup.startsWith(p.toUpperCase()))) {
      throw new Error(`barcode is outside this analyzer's downloadPrefixes (${downloadPrefixes.join(', ')})`);
    }

    let pending: PendingOrders | null = null;
    try {
      // includeTransmitted: a re-send is exactly the case where HMIS may
      // already have flagged the rows as handed over.
      pending = await this.fetchPending(lookup, true);
    } catch (err) {
      this.log.warn(
        { barcode: lookup, err: err instanceof Error ? err.message : String(err) },
        're-send: HMIS lookup failed — using the cached order',
      );
    }
    const source: ResendReport['source'] = pending?.found ? 'hmis' : 'store';
    const stored = pending?.found ? (await this.orders.upsert(lookup, pending, 'resend', { sameAssay: this.foldAssays() })).order : this.orders.get(lookup);
    if (!stored) return null;
    const order: OrderDownload = {
      sampleId: stored.sampleId,
      // Both mode: each assay once, however many lanes ordered it.
      testCodes: this.both ? this.oneRunPerAssay(this.programmable(stored.testCodes)) : this.programmable(stored.testCodes),
      priority: stored.priority,
      patient: this.cfg.sendDemographics ? stored.patient : null,
      specimenType: stored.specimenType,
    };
    if (order.testCodes.length === 0) throw new Error('the order has no tests to send');

    this.log.warn({ barcode: lookup, tests: order.testCodes, source }, 're-send requested by an operator');
    try {
      await this.link.sendOrders([order]);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isRefusal(err)) this.pushStats.refused++;
      else this.pushStats.failed++;
      this.pushStats.lastError = order.sampleId + ': ' + message;
      this.pushStats.lastErrorAt = new Date().toISOString();
      this.log.error({ barcode: lookup, tests: order.testCodes, err: message }, 're-send failed — the analyzer did not take the order');
      throw new Error(`the analyzer did not accept the order: ${message}`);
    }
    await this.orders.markDownloaded(lookup, this.both ? this.programmable(stored.testCodes) : order.testCodes);
    this.downloadedCount++;
    this.pushStats.sent++;
    this.pushStats.lastSentAt = new Date().toISOString();
    this.pushStats.lastSentBarcode = order.sampleId;
    this.resumeDownloads('an operator re-sent an order');
    this.log.info({ barcode: lookup, tests: order.testCodes, source }, 'order re-sent to analyzer');
    return { barcode: order.sampleId, tests: order.testCodes, source };
  }

  stagedSummaries(): StagedSummary[] | null {
    if (this.both && this.staged) {
      // Both mode: per-lane counts and the hold reason, so the Results tab
      // can say "held: only in HINAI".
      return this.staged.list().map((sample) => {
        const s = this.markWithheld(summarize(sample, this.lanes));
        const m = isPatientHold(sample.lastError) ? this.patientMismatch(sample.barcode) : null;
        const held = m ? { mismatch: m } : isLaneHold(sample.lastError) ? this.holdLanes(sample.barcode) : null;
        return { ...s, lanes: laneCounts(sample, this.lanes), held };
      });
    }
    const list = this.staged?.summaries() ?? null;
    return list ? list.map((s) => this.markWithheld(s)) : null;
  }

  /**
   * Re-label the waiting values that are held back on purpose. A code is
   * WITHHELD when the cached order rows for the sample do name it (directly,
   * or as its alias target) but every such row is excluded by
   * excludeParameterIds / excludeIdentifiers — ZHPN001's "PCT" is parameter
   * 2162, the peripheral-smear platelet line, so plateletcrit is never filed
   * into it. Such a value is not waiting for an order that may yet arrive; it
   * waits for the HMIS master to be corrected, and the console says so. Only
   * the view changes: the filer still retries it, so fixing HMIS files it.
   */
  private markWithheld(s: StagedSummary): StagedSummary {
    if (!s.waiting) return s;
    const rows = this.orders.get(s.barcode)?.rows ?? [];
    if (!rows.length) return s;
    const key = this.assayJoinKey();
    const exIds = new Set(this.cfg.excludeIdentifiers.map(key));
    const exParams = new Set(this.cfg.excludeParameterIds.map(Number));
    const reasonFor = (code: string): string | null => {
      const names = new Set([key(code)]);
      const alias = this.aliasFor(code);
      if (alias) names.add(key(alias));
      const hits = rows.filter((r) => names.has(key(r.identifier)));
      if (!hits.length) return null;
      const blocked = hits.filter((r) => exIds.has(key(r.identifier)) || (r.parameterId != null && exParams.has(Number(r.parameterId))));
      if (blocked.length !== hits.length) return null;
      const ids = [...new Set(blocked.map((r) => r.parameterId).filter((p) => p != null))];
      return `withheld — HMIS row "${blocked[0]!.identifier}"${ids.length ? ' (parameter ' + ids.join(', ') + ')' : ''} is excluded in config; fix the HMIS master to file it`;
    };
    const withheldCodes: string[] = [];
    const values = s.values.map((v) => {
      if (v.state !== 'waiting') return v;
      const note = reasonFor(v.testCode);
      if (!note) return v;
      withheldCodes.push(v.testCode);
      return { ...v, state: 'withheld' as const, note };
    });
    if (!withheldCodes.length) return s;
    const waitingCodes = s.waitingCodes.filter((c) => !withheldCodes.includes(c));
    return {
      ...s,
      values,
      waiting: waitingCodes.length,
      waitingCodes,
      withheld: withheldCodes.length,
      withheldCodes,
      complete: waitingCodes.length === 0,
    };
  }

  /** Which lanes a held sample's tube is in, by lane name — the page spells
   *  "held: only in HINAI" from it. */
  private holdLanes(barcode: string): { in: Lane[]; waitingFor: Lane[] } {
    const rows = this.orders.get(barcode)?.rows ?? [];
    const present = this.lanes.filter((l) => this.rowsOfLane(rows, l).length > 0);
    return { in: present, waitingFor: this.lanes.filter((l) => !present.includes(l)) };
  }

  /** Operator "file now": one immediate pass for this barcode, with a live
   *  HMIS lookup regardless of the recheck cadence. */
  async stagedFileNow(barcode: string): Promise<boolean> {
    if (!this.staged || !this.filer) return false;
    const s = this.staged.get(barcode);
    if (!s) return false;
    await this.filer.run('operator', s.barcode);
    // The operator cannot override a patient mismatch (C2): say so.
    const m = this.patientMismatch(s.barcode);
    if (m) throw new Error(AnalyzerRuntime.mismatchMessage(m));
    return true;
  }

  /** Move a mistyped sample to its real barcode and file it. Returns the
   *  barcode it now sits under, or null when `from` is unknown. */
  async stagedRekey(from: string, to: string): Promise<string | null> {
    if (!this.staged || !this.filer) return null;
    const moved = await this.staged.rekey(from, to);
    if (!moved) return null;
    void this.filer.run('rekey', moved.barcode);
    return moved.barcode;
  }

  /** Drops a staged sample — its unfiled values will never reach HMIS. */
  async stagedRemove(barcode: string): Promise<boolean> {
    const ok = (await this.staged?.remove(normalizeBarcode(barcode))) ?? false;
    if (ok) this.log.warn({ barcode: normalizeBarcode(barcode) }, 'staged sample removed by an operator');
    return ok;
  }

  /**
   * Operator "Force": push EVERY interfaced value of a staged sample to the
   * HMIS results endpoint now, filed or not, without asking HMIS for the
   * sample's pending rows. The parameter ids come from the order rows already
   * cached for the barcode and, for anything those do not cover, from the
   * parameter catalogue (the way fillMissingOrderRows rebuilds a withdrawn
   * row) — so a value HMIS has stopped offering a row for can still be filed
   * against the parameter it belongs to. Values that resolve to nothing are
   * reported back, not guessed. The rows sent are acknowledged afterwards, as
   * a normal filing is. Returns null for an unknown barcode.
   */
  async stagedForce(barcode: string): Promise<ForceReport | null> {
    if (!this.staged) return null;
    // Never alongside a filing pass (D6): the two would post the same values.
    return this.filer ? this.filer.exclusive(() => this.stagedForceLocked(barcode)) : this.stagedForceLocked(barcode);
  }

  private async stagedForceLocked(barcode: string): Promise<ForceReport | null> {
    if (!this.staged) return null;
    const s = this.staged.get(normalizeBarcode(barcode));
    if (!s) return null;
    if (this.both) {
      // Force cannot override a patient mismatch either (C2).
      const m = this.patientMismatch(s.barcode);
      if (m) throw new Error(AnalyzerRuntime.mismatchMessage(m));
      return this.stagedForceLanes(this.staged, s);
    }
    const upload = this.staged.forceUpload(s, `${s.barcode}-force-${Date.now()}`);
    const cached = this.rowsOfLane(this.orders.get(s.barcode)?.rows ?? [], this.lanes[0]!);
    const joined = this.joinRows(upload, cached, { force: true });
    const report: ForceReport = {
      barcode: s.barcode,
      values: upload.results.length,
      sent: joined.rows.length,
      accepted: 0,
      message: '',
      unresolved: joined.unmatched,
      // rows and filedCodes are built in lockstep by the mapper: index i of
      // each is the same value.
      rows: joined.rows.map((r, i) => ({
        testCode: joined.filedCodes[i]?.testCode ?? r.identifier,
        identifier: r.identifier,
        parameterId: r.parameterId,
        value: r.resultValue,
      })),
    };
    this.log.warn(
      { barcode: s.barcode, values: report.values, sending: report.sent, unresolved: joined.unmatched, cachedRows: cached.length },
      'FORCE push to HMIS from the admin console — pending rows NOT checked; ids from the cached order rows and the parameter catalogue',
    );
    if (joined.rows.length === 0) {
      report.message = 'nothing could be mapped to an HMIS parameter from the cached order rows or the catalogue';
      return report;
    }
    const res = await this.hmis.postResults(joined.rows, this.cfg.equipmentCode);
    report.accepted = res.filed;
    report.message = res.message;
    // GenX marks only what it placed (D2); a value replaced meanwhile stays
    // pending (D6).
    const filed = this.genxRows(this.lanes[0]) ? genxFiled(joined.filedCodes, cached, res.unmatched) : joined.filedCodes;
    await this.staged.markFiled(s.barcode, filed as typeof joined.filedCodes, undefined, this.lanes[0], snapshotOf(s));
    try {
      await this.hmis.acknowledge(joined.matched, this.cfg.equipmentCode);
    } catch (err) {
      this.log.error(
        { barcode: s.barcode, err: err instanceof Error ? err.message : String(err) },
        'acknowledge failed AFTER a forced push — results are filed, rows may still show pending',
      );
    }
    this.log.warn({ barcode: s.barcode, accepted: res.filed, sent: joined.rows.length, message: res.message }, 'FORCE push: HMIS answered');
    return report;
  }

  /**
   * "Force" in both HMIS mode: the same push, once per lane, each from that
   * lane's own cached rows (and, for HINAI, the parameter catalogue) and to
   * that lane's gateway. A lane with nothing mappable, or one that fails, is
   * reported in its entry and does not stop the other. The top-level fields
   * are the totals, so the console's dialog reads as before.
   */
  private async stagedForceLanes(store: ResultStore, s: StagedSample): Promise<ForceReport> {
    const upload = store.forceUpload(s, `${s.barcode}-force-${Date.now()}`);
    const cachedAll = this.orders.get(s.barcode)?.rows ?? [];
    const lanes: Array<ForceReport & { lane: Lane }> = [];
    for (const lane of this.lanes) {
      const cached = this.rowsOfLane(cachedAll, lane);
      const joined = this.joinRows(upload, cached, { force: true, lane });
      const entry: ForceReport & { lane: Lane } = {
        lane,
        barcode: s.barcode,
        values: upload.results.length,
        sent: joined.rows.length,
        accepted: 0,
        message: '',
        unresolved: joined.unmatched,
        rows: joined.rows.map((r, i) => ({
          testCode: joined.filedCodes[i]?.testCode ?? r.identifier,
          identifier: r.identifier,
          parameterId: r.parameterId,
          value: r.resultValue,
        })),
      };
      lanes.push(entry);
      this.log.warn(
        { barcode: s.barcode, lane, values: entry.values, sending: entry.sent, unresolved: joined.unmatched, cachedRows: cached.length },
        'FORCE push from the admin console to this HMIS lane — pending rows NOT checked',
      );
      if (joined.rows.length === 0) {
        entry.message = `nothing could be mapped to a ${laneLabel(lane)} row from the cached order rows`;
        continue;
      }
      const gw = this.gateway(lane);
      let unplaced: string[] | undefined;
      try {
        const res = await gw.postResults(joined.rows, this.cfg.equipmentCode);
        unplaced = res.unmatched;
        entry.accepted = res.filed;
        entry.message = res.message;
      } catch (err) {
        entry.message = `${laneLabel(lane)} refused or failed: ${err instanceof Error ? err.message : String(err)}`;
        this.log.error({ barcode: s.barcode, lane, err: entry.message }, 'FORCE push failed in this HMIS lane');
        continue;
      }
      const filed = this.genxRows(lane) ? genxFiled(joined.filedCodes, cached, unplaced) : joined.filedCodes;
      store.markLaneFiled(s.barcode, lane, filed, this.lanes, undefined, { expect: snapshotOf(s) });
      try {
        await gw.acknowledge(joined.matched, this.cfg.equipmentCode);
      } catch (err) {
        this.log.error(
          { barcode: s.barcode, lane, err: err instanceof Error ? err.message : String(err) },
          'acknowledge failed AFTER a forced push — results are filed, rows may still show pending',
        );
      }
      this.log.warn({ barcode: s.barcode, lane, accepted: entry.accepted, sent: entry.sent, message: entry.message }, 'FORCE push: HMIS answered');
    }
    return {
      barcode: s.barcode,
      values: upload.results.length,
      sent: lanes.reduce((n, l) => n + l.sent, 0),
      accepted: lanes.reduce((n, l) => n + l.accepted, 0),
      message: lanes.map((l) => `${laneLabel(l.lane)}: ${l.message || 'no answer'}`).join(' | '),
      unresolved: [...new Set(lanes.flatMap((l) => l.unresolved))],
      rows: lanes.flatMap((l) => l.rows),
      lanes,
    };
  }

  /**
   * Bring up staged filing. Whatever the upload queue still holds from before
   * the switch is folded into the store — every value it carried, under its
   * original receipt time — so nothing already received is lost and the
   * queue is left empty. Then the filing pass runs on its timer; it also runs
   * after every order poll and on every inbound result.
   */
  private async startStaged(store: ResultStore, filer: StagedFiler): Promise<void> {
    let imported = 0;
    for (const env of [...this.spool.listPending(10_000), ...this.spool.listFailed(10_000)]) {
      const { changed } = await store.upsert(env.payload, env.createdAt);
      await this.spool.discard(env.id);
      imported++;
      this.log.info(
        { id: env.id, barcode: env.payload.barcode, values: changed.length, attempts: env.attempts },
        'queued item moved into the staged result store',
      );
    }
    if (imported) this.log.warn({ imported, ...store.counts() }, 'upload queue migrated into the staged result store');

    this.fileTimer = setInterval(() => void filer.run('timer'), this.cfg.filing.passIntervalMs);
    setTimeout(() => void filer.run('startup'), FIRST_POLL_DELAY_MS);
    this.log.info(
      { ...store.counts(), passIntervalMs: this.cfg.filing.passIntervalMs, recheckMs: this.cfg.filing.recheckMs },
      'staged result filing enabled — results wait for their order instead of queueing',
    );
  }

  /** The analyzer's result-to-order join: aliases, ignore list, allow-list,
   *  unit scaling, and the dialect's canonical assay key — HMIS spells a
   *  VITROS identifier as the full "1.000000+032+1" where the codec reports
   *  "032", so the two meet on the canonical form. */
  private joinRows(payload: HmisResultUpload, orderRows: MirthAcknowledgeItem[], opts: { force?: boolean; lane?: Lane } = {}) {
    const canonical = this.cfg.protocol === 'astm' ? assayKey(this.cfg.astm.dialect) : undefined;
    const join = (rows: MirthAcknowledgeItem[]) =>
      toLisResultRows(
        payload,
        rows,
        canonical,
        this.cfg.testCodeAliases,
        this.cfg.ignoreTestCodes,
        this.cfg.testCodeScale,
        this.cfg.allowTestCodes,
        this.cfg.excludeIdentifiers,
        this.cfg.excludeParameterIds,
        this.cfg.testValueMap,
        this.cfg.testCodeDecimals,
        this.cfg.fixedParameters,
        this.cfg.testCodeCopies,
      );

    const joined = join(orderRows);
    if (joined.ambiguous.length) {
      // Loud on purpose: values are being held back because the HMIS master
      // offers the same identifier on more than one parameter for this sample.
      this.log.warn(
        { barcode: payload.barcode, ambiguous: joined.ambiguous },
        'HMIS names several parameters the same — these values are NOT filed until the master is unambiguous (or the wrong row is listed in excludeParameterIds)',
      );
    }
    // A forced push always tries the catalogue: the whole point of it is a
    // row HMIS is no longer offering.
    if ((!this.cfg.fillMissingOrderRows && !opts.force) || joined.unmatched.length === 0) return joined;
    // Never for GenX rows in both mode: the catalogue holds HINAI's parameter
    // ids, and a GenX line is not a HINAI panel.
    if (this.genxRows(opts.lane)) return joined;

    // Every value here is one HMIS is not currently offering a row for. If the
    // catalogue has seen the parameter on this service before, the row can be
    // rebuilt from it plus this sample's own labResultId — see
    // src/orders/parameters.ts for why that is exact rather than a guess.
    //
    // Both spellings are offered: the analyzer's own code, and the alias the
    // config maps it to, because either may be how HMIS names the parameter.
    const candidates: string[] = [];
    for (const code of joined.unmatched) {
      candidates.push(code);
      const alias = this.aliasFor(code);
      if (alias) candidates.push(alias);
    }

    const { rows: rebuilt, unknown } = this.parameters.synthesize(orderRows, candidates, canonical, {
      excludeParameterIds: this.cfg.excludeParameterIds,
    });
    if (rebuilt.length === 0) return joined;

    const filled = join([...orderRows, ...rebuilt]);
    this.log.warn(
      {
        barcode: payload.barcode,
        rebuilt: rebuilt.map((r) => r.identifier),
        labResultIds: [...new Set(rebuilt.map((r) => r.labResultId))],
        stillUnknown: filled.unmatched,
        fixInHmis: unknown.length > 0 ? unknown : undefined,
      },
      'HMIS is not offering an order row for these parameters — rebuilt from the parameter catalogue so the values file instead of leaving the report blank',
    );
    return filled;
  }

  /** The test codes to put in an order DOWNLOAD: the HMIS codes as they are,
   *  plus, for each one that has a downloadCodeAliases entry, the code the
   *  instrument recognises. Both go, so results still return under the HMIS
   *  spelling and an unrecognised extra costs nothing. Order preserved,
   *  duplicates dropped case-insensitively. */
  private downloadCodes(codes: string[]): string[] {
    const aliases = Object.entries(this.cfg.downloadCodeAliases);
    if (!aliases.length) return codes;
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (c: string) => {
      const k = c.trim().toUpperCase();
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push(c);
    };
    for (const code of codes) {
      add(code);
      const k = code.trim().toUpperCase();
      for (const [from, to] of aliases) {
        if (from.trim().toUpperCase() !== k) continue;
        for (const t of Array.isArray(to) ? to : [to]) add(t);
      }
    }
    return out;
  }

  /** The configured alias for an analyzer assay code, matched the way the
   *  mapper matches it: case-insensitively, exact spelling. */
  private aliasFor(code: string): string | null {
    const k = (code ?? '').trim().toUpperCase();
    if (!k) return null;
    for (const [from, to] of Object.entries(this.cfg.testCodeAliases)) {
      if ((from ?? '').trim().toUpperCase() === k) return to;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  private async onMessage(msg: ParsedMessage, opts: { resultChannel?: boolean } = {}): Promise<void> {
    this.lastMessageAt = new Date().toISOString();
    // The instrument just spoke to us, so it is plainly alive — the strongest
    // signal there is that a suspended download should be tried again.
    //
    // Not on a two-channel machine's RESULT channel, though. That is a
    // different socket: IM delivering results says nothing about whether its
    // ORDER port answers, and resetting the breaker on every result would
    // keep it from ever staying open while the order side hangs — each poll
    // spending its full ACK timeout on tube after tube.
    if (!opts.resultChannel) this.resumeDownloads('the analyzer sent us a message');

    // 1) Host-query → answer with the ordered tests.
    if (msg.queries.length > 0) {
      if (!this.cfg.hostQuery) {
        this.log.warn('received host query but hostQuery is disabled — ignoring');
      } else {
        for (const q of msg.queries) await this.answerQuery(q);
      }
    }

    // 2) Results → durable upload.
    if (msg.results.length > 0) {
      msg = this.normalizeSampleIds(msg);
      if (this.history) {
        // QC runs have no patient; keep them out of the history.
        void this.history.recordResults(msg.results.filter((r) => r.sampleId && !isQcSample(normalizeBarcode(r.sampleId), this.cfg.qc)));
      }
      if (opts.resultChannel) {
        this.resultStats.messages++;
        this.resultStats.values += msg.results.length;
        this.resultStats.lastReceivedAt = new Date().toISOString();
        this.resultStats.lastReceivedBarcode = msg.results[0]!.sampleId;
      }
      const voids = msg.results.filter((r) => isVoidResult(r.value));
      if (voids.length) {
        this.log.warn(
          {
            samples: [...new Set(voids.map((r) => r.sampleId))],
            // With the analyzer's own condition code where it gives one — the
            // VITROS 250's "76 (060MENSPF)" is the difference between a short
            // sample and an assay the instrument cannot run at all.
            codes: voids.map((r) => (r.abnormalFlag ? `${r.testCode} (${r.abnormalFlag})` : r.testCode)),
          },
          'analyzer reported no value for these assays — not filed; the rerun will file',
        );
      }
      // Not for a machine we PUSH orders to (IM). That report exists for an
      // analyzer that runs one programme per tube and answers it in one
      // message (VITROS 250, ECiQ). IM fronts a whole line: one tube's tests
      // come back from different analyzers in separate messages, and under
      // OBX-3's text name rather than the code the order carried, so every
      // message would name the rest of the panel as "did not run".
      if (!(this.cfg.protocol === 'hl7' && this.cfg.hl7.orderPush?.enabled)) this.reportOutstandingProgrammedAssays(msg);
      const uploads = toResultUploads(this.cfg, msg);
      for (const full of uploads) {
        // A control run has no order row in HMIS. Filing it would query pending
        // for a barcode the gateway has never heard of, find nothing, and retry
        // the upload for as long as the spool allows — which is exactly what
        // sample 89772 did. The legacy app dropped these at the same point.
        if (full.isQc && !this.cfg.qc.upload) {
          this.log.info({ barcode: full.barcode, count: full.results.length }, 'QC/control run — not sent to HMIS');
          continue;
        }

        // Only the parameters the interface is scoped to go any further. The
        // instrument's other channels (a BC-5150 sends 60 numeric values, 22
        // interfaced) are dropped here — not stored, not counted, not waited
        // for — so the console shows "x of 22", not "x of 60".
        const { upload: u, dropped } = keepInterfacedResults(full, this.codeFilter);
        if (dropped.length) {
          this.log.debug({ barcode: u.barcode, dropped }, 'codes not interfaced to HMIS dropped at intake — not stored');
        }
        if (u.results.length === 0) {
          this.log.info(
            { barcode: u.barcode, received: full.results.length },
            'message carried no interfaced parameter — nothing to file',
          );
          continue;
        }
        if (this.staged && this.filer) {
          // Stored first, filed after — the old middleware's order of events.
          const { changed, unchanged } = await this.staged.upsert(u);
          this.log.info(
            { barcode: u.barcode, values: u.results.length, changed: changed.length, unchanged: unchanged.length },
            changed.length ? 'results staged for filing' : 'results re-sent by the analyzer — already held, nothing new',
          );
          void this.filer.run('message', u.barcode);
          continue;
        }
        await this.spool.enqueue(u, u.messageId); // messageId is deterministic → idempotent
        this.log.info({ barcode: u.barcode, count: u.results.length, qc: u.isQc }, 'results queued for upload');
      }
    }
  }

  /**
   * Name the assays an analyzer was PROGRAMMED with and then answered without.
   *
   * An assay the instrument simply omits — no value and not even the
   * "NO RESULT" placeholder — leaves no trace anywhere: the sample files its
   * other values, HMIS keeps the missing row pending for ever, and the lab
   * reasonably concludes the worklist never reached the machine at all. That
   * is what "the VITROS 250 is working one-directional" meant on 2026-09-23.
   * It was not: between 16 and 23 Sep every one of 10/10 sample programs was
   * acknowledged packet by packet and every result came back on the same
   * barcode. What did not come back were particular ASSAYS — 107, 108 and 109
   * (the calculated members of HMIS service 3221) programmed 7 times each and
   * returned zero times, while 36, 37 and 89 on the very same tubes filed
   * normally, and 76 programmed 29 times across 12 samples with never a value.
   *
   * So the difference the log must show is "the order reached the analyzer and
   * this assay did not run" versus "the order never got there". Logged per
   * transmission, which is also per rerun: an assay still missing on the third
   * run of a tube is worth saying three times.
   *
   * Both sides are compared on the dialect's CANONICAL assay key, for the same
   * reason joinRows does it: HMIS spells an ECiQ assay as the full
   * "1.000000+035+1" where the analyzer's R record reports "035". Compared
   * raw, every assay that did come back was also named as outstanding — 31
   * such false alarms on the ECiQ between 16 and 27 Sep 2026, beside 33
   * genuine ones on the VITROS 250, which reports bare codes and was never
   * affected.
   */
  private reportOutstandingProgrammedAssays(msg: ParsedMessage): void {
    const key = this.assayJoinKey();
    for (const sampleId of new Set(msg.results.map((r) => r.sampleId))) {
      const order = this.orders.get(normalizeBarcode(sampleId));
      if (!order?.downloaded.length) continue; // never programmed from here
      const returned = new Set(
        msg.results.filter((r) => r.sampleId === sampleId).map((r) => key(r.testCode)),
      );
      const outstanding = order.downloaded
        // A code the wire could never carry was dropped before transmission, so
        // "the order did reach it" would be a lie about this one. markDownloaded
        // records it all the same — deliberately, or the poller would re-send it
        // every 30s for ever — so the exclusion belongs here. HMIS code 986 on
        // PL2609240002 (2026-09-24) is the case: no single byte can hold it.
        .filter((c) => this.couldReachAnalyzer(c))
        .filter((c) => !returned.has(key(c)));
      if (!outstanding.length) continue;
      this.log.warn(
        { barcode: order.sampleId, outstanding, returned: [...returned] },
        'analyzer answered this sample without these programmed assays — the order did reach it; these assays did not run',
      );
    }
  }

  /**
   * Bring every result's sample id to the barcode HMIS holds, BEFORE anything
   * else sees it — so the outstanding-assay report, the staged store / spool
   * and the messageId all work on the real barcode.
   *
   *   1. sampleIdFormat (site-wide, e.g. "[A-Z]{2}[0-9]{10}"): an id that
   *      starts with a barcode of that shape and carries anything more —
   *      "PL2609280007R" (BC-5150 rerun), "PL2609240011/R" (VITROS 250) — is
   *      cut back to the barcode. An id of another shape (QC "8001") is kept.
   *   2. rerunSuffix "strip" (per analyzer): the rerun-mark rule, for sites
   *      with no fixed barcode format.
   *
   * Logged per sample, so a trimmed id can always be traced back to what the
   * instrument sent.
   */
  private normalizeSampleIds(msg: ParsedMessage): ParsedMessage {
    const format = this.cfg.sampleIdFormat ?? null;
    const strip = this.cfg.rerunSuffix === 'strip';
    if (!format && !strip) return msg;
    const known = (b: string) => this.orders.get(b) !== null;
    const renamed = new Map<string, { to: string; rule: string }>();
    const results = msg.results.map((r) => {
      if (!r.sampleId) return r;
      let to: string | null = null;
      let rule = '';
      if (format) {
        to = trimToBarcodeFormat(r.sampleId, format);
        rule = 'sampleIdFormat';
      }
      if (!to && strip) {
        to = strippedRerunBarcode(r.sampleId, known);
        rule = 'rerunSuffix = strip';
      }
      if (!to) return r;
      renamed.set(r.sampleId, { to, rule });
      return { ...r, sampleId: to };
    });
    if (renamed.size === 0) return msg;
    for (const [from, { to, rule }] of renamed) {
      this.log.warn(
        {
          barcode: from,
          filedAs: to,
          rule,
          values: msg.results.filter((r) => r.sampleId === from).map((r) => `${r.testCode}=${r.value}`),
        },
        'sample id trimmed to the HMIS barcode — these values are filed under the barcode alone',
      );
    }
    return { ...msg, results };
  }

  /**
   * A repeat the operator keyed with a suffix — "PL2609240011/R" for a rerun of
   * PL2609240011 — put on the record instead of thrown away.
   *
   * HMIS holds no such barcode, so the join finds nothing, and until now the
   * item retried 50 times, parked in failed/ and was then discarded past the
   * retention window without ever being named: that is how 32=117 on
   * PL2609190003R went missing on 20 Sep 2026.
   *
   * The suffix is NOT stripped and the values are NOT filed under the base
   * barcode. Every rerun seen here repeated an assay HMIS had already accepted
   * — PL2609240011 filed 90=57 and its rerun said 56; PL2609260017 filed 46=1.3
   * and its rerun said 1.3 — so filing them would overwrite an acknowledged
   * result with a duplicate or a near-miss, silently, on a judgement that is
   * the lab's to make. What the connector owes is the record: which barcode
   * this repeats, what the instrument now reports, and which of those assays
   * the original order covers. Warn, drop the item, let the lab decide.
   */
  private reportRerun(payload: HmisResultUpload, base: string): void {
    const key = this.assayJoinKey();
    const ordered = new Set((this.orders.get(base)?.downloaded ?? []).map(key));
    const values = payload.results.map((r) => `${r.testCode}=${r.value}`);
    this.log.warn(
      {
        barcode: payload.barcode,
        rerunOf: base,
        values,
        onOriginalOrder: payload.results.filter((r) => ordered.has(key(r.testCode))).map((r) => r.testCode),
      },
      'rerun of an existing barcode — HMIS has no such sample, so these values were NOT filed; check them against the original at the instrument and re-key under the base barcode if the repeat should stand',
    );
  }

  /**
   * How an assay identifier is compared, whichever side named it.
   *
   * HMIS and the instrument do not always spell the same assay alike: on the
   * ECiQ the pending row's identifier is the full "1.000000+035+1" where the
   * analyzer's R record reports "035". Everything that matches a returned code
   * against an ordered one goes through here, for the same reason joinRows
   * does it — compared raw, an assay that did come back looks like one that
   * never ran.
   */
  private assayJoinKey(): (identifier: string) => string {
    const canonical = this.cfg.protocol === 'astm' ? assayKey(this.cfg.astm.dialect) : undefined;
    return (identifier) => codeKey(canonical ? canonical(identifier) : identifier);
  }

  /**
   * ONE RUN PER ASSAY. In both HMIS mode the same tube can be ordered in HINAI
   * and in GenX, and the two may spell one assay differently — HINAI by its
   * eqIdntifier (the HMIS side of testCodeAliases, "FO2Hb"), GenX by the
   * machine test code ("O2Hb"). This key folds both onto the analyzer's code,
   * so the instrument is asked for the assay once, never once per lane.
   */
  private sameAssayKey(): (identifier: string) => string {
    const base = this.assayJoinKey();
    const toAnalyzer = new Map<string, string>();
    for (const [code, alias] of Object.entries(this.cfg.testCodeAliases ?? {})) {
      if (typeof alias === 'string' && alias.trim()) toAnalyzer.set(base(alias), base(code));
    }
    return (identifier) => {
      const k = base(identifier);
      return toAnalyzer.get(k) ?? k;
    };
  }

  /** Both mode: the same-assay fold for the order store; undefined in single mode (unchanged). */
  private foldAssays(): ((identifier: string) => string) | undefined {
    return this.both ? this.sameAssayKey() : undefined;
  }

  /** `codes` with every later spelling of an assay already in the list (or in
   *  `already`) dropped. The first spelling seen is the one kept. */
  private oneRunPerAssay(codes: readonly string[], already: readonly string[] = []): string[] {
    const key = this.sameAssayKey();
    const seen = new Set(already.map(key));
    const out: string[] = [];
    for (const c of codes) {
      const k = key(c);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(c);
    }
    return out;
  }

  /** Whether this assay code can physically go down this link. The VITROS 250
   *  carries a code as ONE byte, so anything outside 1–126 is dropped by the
   *  codec before the transfer (see unencodableTestCodes) — it was ordered in
   *  HMIS but never programmed on the instrument. */
  private couldReachAnalyzer(code: string): boolean {
    return this.cfg.protocol === 'kermit' ? encodeTestCode(code) !== null : true;
  }

  /**
   * LOCAL-PATCH-APTT-ADOPT (2026-11-18, approved by the lab). HMIS routes some
   * APTT orders for our HE/ZC tubes to other equipment lists only and never to
   * EC026 (ZC2611180113: 163 polls, HE2611180441: 370 polls, never under
   * EC026), so the CS-2500 ran PT only. HMIS does accept an APTT result filed
   * as EC026 / APTT-FS / parameter 9504 against the order's labResultId even
   * when EC026 is not listing it (HE2611180402/436/444/450 cleared that way).
   *
   * When the CS-2500 asks about a tube whose saved EC026 order has no APTT-FS,
   * read the tube's pending APTT order from HINAI (any equipment list, OUR
   * sites only) and save it as an EC026 APTT-FS row: same labResultId and
   * labServiceId, EC026's equipmentId / ip / port, parameter 9504. Nothing is
   * ever filed or acknowledged under another equipment. The LOCAL-PATCH-APTT
   * block below then programs it, and the filer files it from the saved row.
   */
  private async adoptApttOrder(lookup: string, pending: PendingOrders): Promise<void> {
    const APTT_ID = 'APTT-FS';
    const APTT_PARAMETER_EC026 = 9504;
    try {
      const saved = this.orders.get(lookup);
      const has = (codes: readonly string[]) => codes.some((c) => c.toUpperCase() === APTT_ID);
      if (has(pending.testCodes) || (saved && has(saved.rows.map((x) => x.identifier)))) return;
      // EC026's own equipmentId, from an EC026 row of this tube (PT) or any saved row.
      const ecItem = pending.ackItems.find((a) => a.equipmentId != null) ?? saved?.rows.find((x) => x.equipmentId != null);
      const equipmentId = ecItem?.equipmentId ?? this.cfg.equipmentId ?? null;
      if (equipmentId == null) return;
      const gw = this.gateway('hinai');
      const sites = this.siteIds().filter((x): x is string => !!x);
      const bodies = await Promise.all(
        (sites.length ? sites : [undefined]).map((siteId) =>
          gw.getPending({ sampleId: lookup, eqCode: '', siteId }).catch(() => null),
        ),
      );
      const ours = new Set(sites);
      const rows = bodies.flatMap((b) => (b ? unwrapRows(b) : [])).filter((row) => {
        const r = row as Record<string, unknown>;
        if (String(r.SampleID ?? r.sampleId ?? '').trim().toUpperCase() !== lookup) return false;
        if (r.isTransmitted === true) return false;
        if (ours.size && r.siteId != null && !ours.has(String(r.siteId))) return false; // other locations' tubes: never
        return r.serviceCode === 'HEM0000006' || /Activated Partial Thromboplastin/i.test(String(r.labServiceName ?? ''));
      });
      const src = rows.find((row) => (row as Record<string, unknown>).labResultId != null) as Record<string, unknown> | undefined;
      if (!src) return;
      const row = {
        ...src,
        equipmentCode: this.cfg.equipmentCode,
        eqIdntifier: APTT_ID,
        parameterId: APTT_PARAMETER_EC026,
        equipmentId,
        ipAddress: this.ackIpAddress,
        portNo: this.ackPortNo,
        isTransmitted: false,
      };
      const adopted = normalizePending({ status: 'success', data: [row] }, {
        sampleId: lookup,
        eqCode: this.cfg.equipmentCode,
        equipmentId,
        ipAddress: this.ackIpAddress,
        portNo: this.ackPortNo,
        source: 'hinai',
      });
      if (!adopted.found) return;
      await this.orders.upsert(lookup, adopted, 'query', { neverDownload: this.neverDownload(), sameAssay: this.foldAssays() });
      this.log.warn(
        { barcode: lookup, labResultId: src.labResultId, fromEquipment: src.equipmentCode, fromParameter: src.parameterId },
        'LOCAL PATCH: APTT order not listed under EC026 — saved as EC026 APTT-FS (parameter 9504) for this tube',
      );
    } catch (err) {
      this.log.warn({ barcode: lookup, err: String(err) }, 'LOCAL PATCH APTT adopt failed');
    }
  }

  private async answerQuery(query: HostQuery): Promise<void> {
    const barcode = query.sampleId;
    // HMIS matches barcodes case-sensitively; look up with the canonical
    // uppercase form so a lowercase-entered sample still resolves its order.
    const lookup = normalizeBarcode(barcode);

    // A control barcode has no order in HMIS. Asking anyway just adds a round
    // trip per retry (89772 produced 100 identical pending queries), so answer
    // the instrument locally with no order instead.
    if (isQcSample(lookup, this.cfg.qc)) {
      // The instrument is still waiting for an answer: a query left hanging
      // holds its sampler until the host timeout. The Maglumi X6's "$lc$"
      // control query of 2026-09-17 19:52Z got nothing back at all. Send the
      // empty download, exactly as for a barcode with no order.
      this.log.info({ barcode: lookup }, 'QC/control barcode — not queried against HMIS, answered with an empty download');
      try {
        await this.link.sendOrders([]);
      } catch (err) {
        this.log.error({ barcode, err: err instanceof Error ? err.message : String(err) }, 'host-query reply failed');
      }
      return;
    }
    try {
      // One row per pending test — collapse the rows for this barcode into a
      // single order, keeping each row so it can be acknowledged afterwards.
      // The analyzer is waiting on the line: GenX gets HOST_QUERY_OTHER_LANE_MS.
      const pending = await this.fetchPending(lookup, false, this.lanes, HOST_QUERY_OTHER_LANE_MS);

      // Remember the rows: the result comes back in a LATER message and needs
      // their labResultId to be filable.
      if (pending.ackItems.length) await this.orders.upsert(lookup, pending, 'query', { neverDownload: this.neverDownload(), sameAssay: this.foldAssays() });
      if (pending.found) void this.history?.recordPatient(lookup, pending.patient);

      // HMIS drops a sample's rows from the pending list and offers them
      // again later. LB2609180027, 2026-09-17: 21 rows on the 18:42Z poll,
      // none on the live lookup at 19:08Z when the U-WAM asked (the reply
      // was an empty download), 27 values filed from the CACHED rows at
      // 19:48Z. The order store holds every row this analyzer was ever
      // offered, so a barcode HMIS cannot see right now is still answered
      // from there — the rule resolveOrderRows already applies when filing.
      // Only a barcode neither side knows gets the empty download.
      if (this.cfg.id === 'sysmex-cs2500') await this.adoptApttOrder(lookup, pending);
      const stored = pending.found ? null : this.orders.get(lookup);
      let source = pending.found ? pending : stored?.rows.length ? stored : null;

      // LOCAL-PATCH-APTT (2026-11-14, ported from the live bundle). HMIS lists a
      // new APTT order under EC026 (APTT-FS) for only seconds, then moves it to
      // another equipment code, so the CS-2500 host query no longer saw it.
      // Add a saved APTT-FS row (order first seen < 24 h ago) to the reply.
      // Risk: a cancelled APTT still gets run.
      if (source && pending.found && this.cfg.id === 'sysmex-cs2500') {
        try {
          const saved = this.orders.get(lookup);
          const keep = ['APTT-FS'];
          const firstSeen = saved ? Date.parse(saved.firstSeenAt) : NaN;
          if (saved && firstSeen && Date.now() - firstSeen < 864e5) {
            const have = new Set((source.testCodes || []).map((x) => String(x).toLowerCase()));
            const add = [...new Set((saved.rows || []).map((x) => x.identifier).filter((x) => keep.includes(x) && !have.has(String(x).toLowerCase())))];
            if (add.length) {
              source = { ...source, testCodes: [...(source.testCodes || []), ...add] };
              this.log.warn({ barcode: lookup, added: add }, 'LOCAL PATCH: APTT added from the saved order — HMIS no longer lists it for EC026');
            }
          }
        } catch (err) {
          this.log.warn({ err: String(err) }, 'LOCAL PATCH APTT failed');
        }
      }

      if (!source) {
        // Patient history: a tube HMIS has no order for still gets the
        // patient's demographics when an earlier poll/query (or the retired
        // middleware) knew them.
        const known = this.cfg.sendDemographics ? await this.history?.findPatient(lookup) : null;
        if (known) {
          await this.link.sendOrders([{ sampleId: barcode, testCodes: [], patient: known, queryReply: true, specimenIdField: query.specimenIdField }]);
          this.log.info({ barcode, lookup, from: `history (${known.source})` }, 'no pending orders — patient sent from the patient history');
        } else {
          this.log.info({ barcode, lookup }, 'no pending orders — sending empty download');
          await this.link.sendOrders([]); // header + terminator = "no work"
        }
        this.logHistoryQuery(barcode, lookup, known ?? null, known ? `history (${known.source})` : 'none');
        return;
      }

      // Both HMIS mode: the reply carries each assay once, however many lanes
      // ordered it and however each spells it.
      if (this.both) source = { ...source, testCodes: this.oneRunPerAssay(source.testCodes) };

      let patient: PatientDemographics | null = this.cfg.sendDemographics ? (source.patient ?? null) : null;
      let patientFrom = patient ? (pending.found ? 'hmis' : 'order store') : 'none';
      if (this.cfg.sendDemographics && !patient && this.history) {
        const known = await this.history.findPatient(lookup);
        if (known) [patient, patientFrom] = [known, `history (${known.source})`];
      }
      // orderPoll.excludeTestCodes holds for a query reply too — on an analyzer
      // with download:false (the VITROS) every download IS a query reply, and
      // until 2026-12-07 the exclusion never reached it: VITROS-2 kept being
      // programmed 991, and both were sent "612" / "Apo_*", none of them an
      // assay they run. Applied AFTER downloadCodeAliases, so an excluded
      // HMIS code can still bring in the instrument code it stands for
      // (Apo_A1 → 506).
      const skip = this.neverDownload();
      const tests = this.downloadCodes(source.testCodes).filter((c) => !skip.has(codeKey(c)));
      if (!tests.length) {
        this.log.info({ barcode, lookup, ordered: source.testCodes }, 'pending rows are all excluded from download (orderPoll.excludeTestCodes) — sending empty download');
        await this.link.sendOrders([]);
        return;
      }
      const order: OrderDownload = {
        // Reply with the barcode the analyzer sent so it matches its own sample.
        sampleId: barcode,
        testCodes: tests,
        priority: source.priority,
        patient,
        specimenType: source.specimenType,
        queryReply: true,
        specimenIdField: query.specimenIdField,
      };
      await this.link.sendOrders([order]);
      this.logHistoryQuery(barcode, lookup, patient, patientFrom);
      // A query answer is a full download, so the poller need not repeat it.
      await this.orders.markDownloaded(lookup, source.testCodes);
      this.log.info(
        { barcode, tests, from: pending.found ? 'hmis' : 'order store' },
        pending.found ? 'order download sent to analyzer' : 'HMIS lists no pending rows — order download sent from the cached rows',
      );

      // NOT acknowledged here. A downloaded order is not finished work — the
      // row is retired only once its result has been filed, in the spool
      // handler. Until then it stays pending, so re-querying the same barcode
      // simply downloads it again, which is harmless and self-healing.
    } catch (err) {
      this.log.error({ barcode, err: err instanceof Error ? err.message : String(err) }, 'host-query failed');
    }
  }

  /** Patient history: one JSON line per answered host query with the
   *  patient's two previous runs, in logs/history-<id>-<date>.log. Runs in
   *  the background — the reply has already gone. */
  private logHistoryQuery(barcode: string, lookup: string, patient: PatientDemographics | HistoryPatient | null, patientFrom: string): void {
    const history = this.history;
    const file = this.historyLog;
    if (!history || !file) return;
    (async () => {
      const runs = patient?.patientId ? await history.previousRuns(patient.patientId, lookup, 2) : [];
      file.append(
        JSON.stringify({
          at: new Date().toISOString(),
          barcode,
          uhid: patient?.patientId ?? null,
          patientFrom,
          sex: patient?.sex ?? null,
          birthDate: patient?.birthDate ?? null,
          previousRuns: runs.map((r) => ({
            sampleId: r.sampleId,
            runAt: r.runAt.toISOString(),
            source: r.source,
            values: Object.fromEntries(r.values.map((v) => [v.testCode, v.flag ? `${v.value} ${v.flag}` : v.value])),
          })),
        }),
      );
    })().catch((err) => this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'history query log failed'));
  }

  /** Load and normalise the pending rows for one barcode, under every code
   *  this machine is registered as, merged into one order — from every lane
   *  given (all of the analyzer's by default; a host query and the console's
   *  Re-send ask both systems in both mode). With more than one lane, a lane
   *  that fails is logged and the others still answer; it throws only when
   *  every lane failed. */
  private async fetchPending(
    lookup: string,
    includeTransmitted = false,
    lanes: readonly Lane[] = this.lanes,
    /** Host query: lanes after the FIRST are waited for no longer than this,
     *  so a slow GenX never makes the analyzer's reply late. The first lane
     *  (HINAI) always gets its full gateway timeout. */
    otherLaneDeadlineMs?: number,
  ): Promise<PendingOrders> {
    let failure: unknown = null;
    // One lane's rows, every equipment code of this machine.
    const askLane = async (lane: Lane): Promise<PendingOrders[]> => {
      const gw = this.gateway(lane);
      const out: PendingOrders[] = [];
      for (const eqCode of this.equipmentCodes()) {
        const body = await gw.getPending({
          sampleId: lookup,
          eqCode,
          siteId: this.cfg.siteId,
          showCulture: this.cfg.showCulture,
          // Off by default: an order raised yesterday for a tube run today would
          // otherwise not be found.
          date: this.cfg.sendDate ? formatApiDate(new Date()) : undefined,
        });
        out.push(
          normalizePending(body, {
            sampleId: lookup,
            eqCode,
            equipmentId: this.cfg.equipmentId ?? null,
            ipAddress: this.ackIpAddress,
            portNo: this.ackPortNo,
            includeTransmitted,
            source: lane,
          }),
        );
      }
      return out;
    };
    // Both lanes are asked AT THE SAME TIME (not one after the other).
    const settled = await Promise.all(
      lanes.map(async (lane, i) => {
        const work = askLane(lane);
        if (lanes.length === 1) return { lane, parts: await work };
        const deadline = i > 0 && otherLaneDeadlineMs ? otherLaneDeadlineMs : 0;
        try {
          if (!deadline) return { lane, parts: await work };
          let timer: NodeJS.Timeout | undefined;
          const late = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`no answer within ${deadline} ms — the analyzer is answered without it`)), deadline);
          });
          work.catch(() => {}); // a late failure after the deadline is not unhandled
          try {
            return { lane, parts: await Promise.race([work, late]) };
          } finally {
            clearTimeout(timer);
          }
        } catch (err) {
          failure = err;
          this.log.warn(
            { barcode: lookup, lane, err: err instanceof Error ? err.message : String(err) },
            'HMIS lookup failed in this lane — answering from the other',
          );
          return { lane, parts: null };
        }
      }),
    );
    const answeredLanes = settled.filter((s) => s.parts !== null);
    if (answeredLanes.length === 0 && failure) throw failure;
    const parts = answeredLanes.flatMap((s) => s.parts!);
    // Same door as the poll: a row for a parameter this interface does not carry
    // is not stored, not waited for and not acknowledged, whichever path fetched
    // it. Filtering in both places is what keeps a host-query answer and a poll
    // answer describing the same tube identically.
    const merged = this.interfacedOnly(mergePending(parts));
    this.parameters.learn(merged.ackItems, { excludeParameterIds: this.cfg.excludeParameterIds });
    return merged;
  }

  // ---- interfaced-parameter filter -------------------------------------------
  // HMIS raises a pending row for EVERY parameter of a service, whether or not
  // this interface can file it. On the BC-6000 that is 22 analyzer mnemonics
  // the lab has interfaced plus 16 parameters registered under a bare number
  // (290, 460, 76 …) that the connector never files — see allowTestCodes in
  // config.json. Left in, those rows sit in the order store, are "learned" by
  // the parameter catalogue, and make every CBC look permanently incomplete.
  //
  // So when an allow-list is configured, a pending row is kept only if its
  // identifier is one of the allowed analyzer codes or one of the HMIS
  // spellings testCodeAliases maps them to (RDW-CV → RDW). The rows are
  // dropped here, at the door, and nothing downstream ever sees them. They are
  // NOT acknowledged: HMIS keeps listing them until the lab clears them or
  // fixes the equipment-parameter master (the lab's decision, 2026-09-11).
  //
  // Matching is exact and case-insensitive, like the allow-list itself. An
  // empty allowTestCodes means no filter — every other analyzer is untouched.

  /** Lower-cased identifiers a pending row may carry and still be interfaced;
   *  null when no allow-list is configured. Built in the constructor — a class
   *  field initialiser would run before `cfg` is assigned under ES2022. */
  private readonly interfacedIdentifiers: Set<string> | null;

  private static interfacedIdentifiersFor(cfg: AnalyzerConfig): Set<string> | null {
    const allow = cfg.allowTestCodes ?? [];
    if (allow.length === 0) return null;
    const set = new Set(allow.map((c) => c.trim().toLowerCase()));
    for (const [code, alias] of Object.entries(cfg.testCodeAliases ?? {})) {
      if (set.has(code.trim().toLowerCase())) set.add(alias.trim().toLowerCase());
    }
    for (const [code, targets] of Object.entries(cfg.testCodeCopies ?? {})) {
      if (set.has(code.trim().toLowerCase())) for (const t of targets) set.add(t.trim().toLowerCase());
    }
    return set;
  }

  /** Drop the rows (and test codes) of parameters this interface does not carry. */
  private interfacedOnly(pending: PendingOrders): PendingOrders {
    const keep = this.interfacedIdentifiers;
    if (!keep || pending.ackItems.length === 0) return pending;
    const ok = (id: string) => keep.has(id.trim().toLowerCase());
    // A fixedParameters row (the CA-600's MNPT) has no identifier, so the
    // allow-list could never keep it — yet it must be kept to be filled. It
    // does not on its own make a tube "found" for this analyzer.
    const fixedIds = (this.cfg.fixedParameters ?? []).map((f) => f.parameterId);
    const isFixed = (r: { identifier: string; parameterId?: number | string | null }) =>
      !r.identifier && fixedIds.includes(Number(r.parameterId));
    const ackItems = pending.ackItems.filter((r) => ok(r.identifier) || isFixed(r));
    const real = ackItems.filter((r) => !isFixed(r)).length;
    if (ackItems.length === pending.ackItems.length) return real > 0 ? pending : { ...pending, found: false };

    const dropped = pending.ackItems.filter((r) => !ok(r.identifier) && !isFixed(r)).map((r) => r.identifier);
    this.log.debug(
      { barcode: pending.sampleId, dropped, kept: ackItems.map((r) => r.identifier) },
      'pending rows for parameters outside allowTestCodes ignored — not stored, not waited for, not acknowledged',
    );
    const testCodes = pending.testCodes.filter(ok);
    return { ...pending, ackItems, testCodes, found: real > 0 };
  }

  /**
   * Order rows for a barcode, for joining an incoming result to its
   * labResultId. The order store answers first — it holds every row this
   * analyzer was ever offered, including rows HMIS has since acknowledged and
   * will not return again. A live lookup is the fallback (a tube the poller
   * never saw), and `refresh` forces one even when the store has rows, for a
   * result whose test was added after the rows were cached.
   */
  private async resolveOrderRows(
    barcode: string,
    /** cachedOnly: never ask the gateway (a lane failing this pass, D4). */
    opts: { refresh?: boolean; cachedOnly?: boolean } = {},
    /** Only this lane's rows (and only its gateway asked). Default: the first
     *  lane, which in single mode is the analyzer's one lane. */
    lane: Lane = this.lanes[0]!,
  ): Promise<MirthAcknowledgeItem[]> {
    const lookup = normalizeBarcode(barcode);
    const stored = this.orders.get(lookup);
    const mine = stored ? this.rowsOfLane(stored.rows, lane) : [];
    if ((mine.length && !opts.refresh) || opts.cachedOnly) return mine;

    // includeTransmitted: a re-sent or corrected result must still find its
    // rows after a previous upload already acknowledged them.
    const pending = await this.fetchPending(lookup, true, [lane]);
    if (pending.ackItems.length) {
      return this.rowsOfLane((await this.orders.upsert(lookup, pending, 'result', { sameAssay: this.foldAssays() })).order.rows, lane);
    }
    return mine;
  }

  /** Both mode: every lane's rows for a barcode (barcode completion asks
   *  whether ANY system has the full barcode). A lane that fails is skipped. */
  private async allLaneRows(barcode: string, opts: { refresh?: boolean } = {}): Promise<MirthAcknowledgeItem[]> {
    const out: MirthAcknowledgeItem[] = [];
    for (const lane of this.lanes) {
      try {
        out.push(...(await this.resolveOrderRows(barcode, opts, lane)));
      } catch (err) {
        this.log.warn({ barcode, lane, err: err instanceof Error ? err.message : String(err) }, 'HMIS lookup failed in this lane');
      }
    }
    return out;
  }

  /** Reported in the acknowledge body; derived from a TCP transport when the
   *  analyzer config does not set it explicitly. */
  private get ackIpAddress(): string {
    if (this.cfg.ipAddress) return this.cfg.ipAddress;
    return this.cfg.transport.type === 'tcp' ? this.cfg.transport.host : '';
  }

  private get ackPortNo(): string {
    if (this.cfg.portNo) return this.cfg.portNo;
    return this.cfg.transport.type === 'tcp' ? String(this.cfg.transport.port) : '';
  }

  private recordWire(w: WireEvent): void {
    const entry: WireLogEntry = { at: new Date().toISOString(), direction: w.direction, text: w.text };
    if (w.trace) entry.trace = w.trace;
    this.wireLog.push(entry);
    if (this.wireLog.length > 200) this.wireLog.shift();
    this.wireAudit?.record(entry);
  }
}

function describeTransport(cfg: AnalyzerConfig): string {
  const t = cfg.transport;
  return t.type === 'folder'
    ? `folder://${t.path}`
    : t.type === 'tcp'
      ? `tcp://${t.host}:${t.port} (${t.mode})`
      : `serial://${t.path}@${t.baudRate}`;
}
