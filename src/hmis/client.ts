import type { Logger } from '../logger.js';
import type { MirthAcknowledgeItem, LisInboundResultRow, HmisResultUploadResponse, MirthPendingRow } from '../types.js';
import type { HmisAudit, HmisAuditKind, HmisAuditOutcome } from './audit.js';
import { unwrapRows } from './pending.js';

// =============================================================================
// HMIS REST client — the three `/mirth/*` endpoints.
//
// These are UNAUTHENTICATED: no equipment id header, no shared secret, no HMAC
// signature. The analyzer identifies itself with the `eqCode` query parameter
// (its configured `equipmentCode`). Keep the connector bound to the lab VLAN
// and the HMIS gateway reachable only from it — the transport is the only thing
// guarding these calls.
//
//   GET  {pendingPath}      load orders   → one row per pending test
//   POST {acknowledgePath}  the rows just handed to the analyzer
//   POST {resultsPath}      analyzer results, idempotent on messageId
// =============================================================================

/**
 * The gateway could not be reached or could not answer: timeout, HTTP 5xx,
 * DNS/connect/reset. Nothing about the request itself is wrong, so the spool
 * holds every queued item until the next pass (`holdQueue`) instead of trying
 * them one after another against a gateway that is down. Any other error is a
 * verdict on one item and stops only that item.
 */
export class HmisUnavailableError extends Error {
  readonly holdQueue = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'HmisUnavailableError';
  }
}

/**
 * The gateway answered, and filed NONE of the values sent (GenX "filed 0",
 * every code unmatched / out of range, Tatva v1 "filed 0"). A verdict on
 * those values — an unmapped parameter, a value outside the reportable range
 * — not an outage. `refused` names the identifiers (upper-cased) it refused;
 * the staged filer then retries them only at the recheck cadence and gives
 * up after filing.refusedGiveUpMs instead of re-posting on every pass.
 */
export class HmisRefusedError extends Error {
  constructor(message: string, readonly refused: string[]) {
    super(message);
    this.name = 'HmisRefusedError';
  }
}

export interface HmisClientOptions {
  baseUrl: string;
  pendingPath: string;
  acknowledgePath: string;
  resultsPath: string;
  /** `uniqueIdentifier` on each posted result row — see hmis.uniqueIdentifier
   *  in src/config.ts. Default "identifier". */
  uniqueIdentifier?: 'identifier' | 'labResultId_parameterId';
  timeoutMs: number;
  tlsRejectUnauthorized: boolean;
  /** Site-wide `siteId` for the pending call (config `hmis.siteId`), used
   *  whenever the query itself does not name one. */
  siteId?: string;
  /** Site-wide list of sites (config `hmis.siteIds`); wins over `siteId`. */
  siteIds?: string[];
  logger: Logger;
  /** Records every call to the gateway — request, response and verdict. */
  audit?: HmisAudit;
}

/** Query parameters for GET {pendingPath}. The server treats every one as
 *  optional, so only what the analyzer config supplies is sent. */
export interface PendingQuery {
  /** Uppercased tube barcode. */
  sampleId: string;
  /** The analyzer's `equipmentCode`. */
  eqCode: string;
  siteId?: string;
  showCulture?: string | boolean;
  /** dd-MM-yyyy, only when the analyzer sets `sendDate`. */
  date?: string;
}

/**
 * What the rest of the connector needs from an HMIS gateway. Two
 * implementations, picked by `hmis.api` in config.json: `HmisClient` (the
 * /mirth/* gateway, below) and `GenxHmisClient` (GenX LIMS, src/hmis/genx.ts).
 * Both speak the mirth row shape to the connector.
 */
export interface HmisGateway {
  readonly siteId: string | null;
  readonly defaultSiteIds: (string | undefined)[];
  getPending(q: PendingQuery): Promise<unknown>;
  acknowledge(items: MirthAcknowledgeItem[], eqCode?: string): Promise<void>;
  postResults(rows: LisInboundResultRow[], eqCode?: string): Promise<HmisResultUploadResponse>;
  /** True when the bulk poll answer does not depend on the site or the date
   *  (GenX: one worklist call covers every site and the whole batch window).
   *  The order poll then asks it once per equipment code per tick instead of
   *  once per code x site x day — before 2026-10 GenX was fetched
   *  lookbackDays+1 times every tick for the same answer. */
  readonly ignoresPollFilters?: boolean;
  /** "genx" when the order rows come from a GenX-style worklist (GenX, or
   *  Tatva reading its own worklist): one row per result line, placed by
   *  machineTestCode, never rebuilt from the HINAI parameter catalogue.
   *  Absent = HINAI-style /mirth rows. Decides the filing rules, so a lane
   *  is handled by what its gateway IS, not by its name. */
  readonly rowStyle?: 'genx' | 'hinai';
  /** GenX only: certify one result line (analyzer genxAutoCertify). */
  autoCertify?(lineId: number, eqCode?: string, barcode?: string): Promise<void>;
}

export class HmisClient implements HmisGateway {
  /** The site-wide siteId every pending call carries unless the analyzer
   *  block names its own. Read by the status page so the console can show
   *  what each machine's orders are keyed on. */
  get siteId(): string | null {
    return this.opts.siteId ?? null;
  }

  /** The sites a pending call is repeated over when the analyzer names none
   *  of its own: `hmis.siteIds`, else `hmis.siteId` alone, else one call
   *  with no site filter (`[undefined]`). */
  get defaultSiteIds(): (string | undefined)[] {
    if (this.opts.siteIds?.length) return this.opts.siteIds;
    return [this.opts.siteId];
  }

  constructor(private readonly opts: HmisClientOptions) {
    if (!opts.tlsRejectUnauthorized) {
      // Blunt but effective for a self-signed cert on a hospital LAN. Scope it
      // narrowly in production (pin the CA instead) — this disables TLS
      // verification process-wide.
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      opts.logger.warn('TLS certificate verification is DISABLED (tlsRejectUnauthorized=false)');
    }
  }

  /**
   * Load pending orders for one barcode. Returns the RAW body — column naming
   * varies per deployment, so normalising is `src/hmis/pending.ts`'s job and
   * the caller passes the body straight to `normalizePending`.
   */
  async getPending(q: PendingQuery): Promise<unknown> {
    const params = new URLSearchParams();
    if (q.sampleId) params.set('sampleId', q.sampleId);
    if (q.eqCode) params.set('eqCode', q.eqCode);
    // Fall back to the site-wide id when the caller did not name one. An
    // explicit q.siteId still wins, so the orchestrator's per-analyzer site is
    // unaffected — this only stops a caller that omits it from polling HMIS
    // UNSCOPED, which is how CANCER "ZC" tubes once reached the VITROS 250.
    const siteId = q.siteId ?? this.opts.siteId;
    if (siteId) params.set('siteId', siteId);
    if (q.showCulture !== undefined) params.set('showCulture', String(q.showCulture));
    if (q.date) params.set('date', q.date);

    const path = `${this.opts.pendingPath}?${params.toString()}`;
    const startedAt = Date.now();
    try {
      const { status, text } = await this.send('GET', path);
      const body = this.parse(text, path);
      // The question this log exists to answer: did the sample get work back?
      const rowList = unwrapRows(body);
      const rows = rowList.length;
      this.record({
        kind: 'query',
        sampleId: q.sampleId ?? null,
        eqCode: q.eqCode ?? null,
        method: 'GET',
        path,
        startedAt,
        httpStatus: status,
        // A per-sample lookup is logged verbatim: it is what the lab reads to
        // see what HMIS said about a tube. A BULK poll (no sampleId) is the
        // whole equipment worklist — ~500 rows / 300 KB for ZHPN001 — and it
        // repeats every 30 s per day in the window; logged whole it filled
        // 450 MB a day (2026-09-15, 45 parts). It is logged as a digest: how
        // many rows, and per barcode which identifiers were offered — enough
        // to trace whether an order was ever visible, without the columns
        // that never change between polls.
        response: q.sampleId ? body : digestBulkPoll(rowList, body),
        outcome: rows > 0 ? 'orders-found' : 'no-orders',
        rows,
      });
      return body;
    } catch (err) {
      this.record({
        kind: 'query',
        sampleId: q.sampleId ?? null,
        eqCode: q.eqCode ?? null,
        method: 'GET',
        path,
        startedAt,
        httpStatus: null,
        outcome: 'error',
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * Acknowledge the rows just downloaded so they are not offered again.
   * Call this ONLY after the download to the analyzer succeeded — a failed
   * download must leave the rows pending.
   *
   * Validated like `postResults`, and for the same reason: HTTP 200 from this
   * gateway means "request received", never "rows retired". An acknowledge
   * that quietly matched nothing leaves the order in the pending queue, and
   * without this check the connector would log a clean success for it.
   *
   * The checks are deliberately conditional on what the gateway actually
   * sent. Not every deployment answers this endpoint with a document, so an
   * empty or shapeless body is still accepted — only a status it declares, or
   * a successData it returns, is judged.
   */
  async acknowledge(items: MirthAcknowledgeItem[], _eqCode?: string): Promise<void> {
    if (items.length === 0) return;
    const path = this.opts.acknowledgePath;
    const startedAt = Date.now();
    const sampleId = [...new Set(items.map((i) => i.sampleID))];
    // Project to the gateway's own nine columns. MirthAcknowledgeItem also
    // carries connector-side bookkeeping (resultType, synthesized) that this
    // endpoint has never been sent and has no column for; posting the object
    // verbatim would put unknown properties in front of a gateway that answers
    // HTTP 200 to everything and reports failure only in the body. Listing the
    // fields keeps the request byte-identical to what it has always been,
    // whatever else the connector later hangs off the row.
    const body = items.map(toAcknowledgeWire);
    let httpStatus: number | null = null;
    let response: unknown = null;
    try {
      const sent = await this.send('POST', path, JSON.stringify(body));
      httpStatus = sent.status;
      const parsed = this.parse(sent.text, path) as Partial<HmisResultUploadResponse> | null;
      response = parsed ?? sent.text;

      const status = parsed?.status === undefined ? null : String(parsed.status).toLowerCase();
      const message = String(parsed?.message ?? '');
      const retired = Array.isArray(parsed?.successData) ? parsed.successData : null;

      if (status !== null && status !== 'success') {
        throw new Error(`HMIS ${path} rejected the acknowledge: ${message || 'status=' + status}`);
      }
      if (retired !== null && retired.length === 0) {
        throw new Error(
          `HMIS ${path} retired 0 of ${items.length} row(s) — the orders stay pending and will be offered again. ${message}`,
        );
      }

      this.record({
        kind: 'acknowledge',
        sampleId,
        method: 'POST',
        path,
        startedAt,
        request: body,
        httpStatus,
        response,
        outcome: 'sent',
        rows: retired?.length ?? items.length,
      });
    } catch (err) {
      this.record({
        kind: 'acknowledge',
        sampleId,
        method: 'POST',
        path,
        startedAt,
        request: body,
        httpStatus,
        response,
        outcome: httpStatus === 200 ? 'none-matched' : 'error',
        rows: 0,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /**
   * Upload analyzer results as the BARE ARRAY the gateway expects.
   *
   * The gateway answers HTTP 200 for everything — a Gson bind failure, an
   * unmatched row and a real save all come back 200 — so the HTTP status alone
   * says nothing. Throw unless `status` is "success", and treat an empty
   * `successData` for a non-empty request as a failure too: that is what a
   * silently-ignored (mis-keyed or unmatched) row looks like, and swallowing it
   * would drop a patient result on the floor while reporting it as filed.
   */
  async postResults(rows: LisInboundResultRow[], eqCode?: string): Promise<HmisResultUploadResponse> {
    if (rows.length === 0) return { status: 'success', message: 'nothing to send', successData: [], filed: 0 };
    if (this.opts.uniqueIdentifier === 'labResultId_parameterId') {
      rows = rows.map((r) =>
        r.labResultId != null && r.parameterId != null ? { ...r, uniqueIdentifier: `${r.labResultId}_${r.parameterId}` } : r,
      );
    }

    const path = this.opts.resultsPath;
    const startedAt = Date.now();
    const sampleId = [...new Set(rows.map((r) => r.sampleId))];
    // One flat line per value, so a transfer can be traced by grepping any of
    // the four things an operator actually has to hand — the barcode, the
    // analyzer's assay identifier, the value, or the labResultId. The same data
    // is in `request`, but only as nested JSON: this is the readable index into
    // it, and it is what makes "which value went to which row" answerable
    // without a parser.
    const filed = rows.map((r) => `${r.sampleId} ${r.identifier} = ${r.resultValue} -> labResultId ${r.labResultId}`);
    let httpStatus: number | null = null;
    let response: unknown = null;
    try {
      const sent = await this.send('POST', path, JSON.stringify(rows.map(toResultWire)));
      httpStatus = sent.status;
      const parsed = this.parse(sent.text, path) as Partial<HmisResultUploadResponse> | null;
      response = parsed ?? sent.text;

      const status = String(parsed?.status ?? '').toLowerCase();
      const message = String(parsed?.message ?? '');
      const successData = Array.isArray(parsed?.successData) ? parsed.successData : [];

      if (status !== 'success') {
        throw new Error(`HMIS ${path} rejected the upload: ${message || 'status=' + status}`);
      }
      if (successData.length === 0) {
        throw new Error(
          `HMIS ${path} accepted 0 of ${rows.length} row(s) — the server matched nothing. ${message}`,
        );
      }

      this.record({
        kind: 'result',
        sampleId,
        method: 'POST',
        path,
        startedAt,
        request: rows,
        httpStatus,
        response,
        outcome: 'filed',
        rows: successData.length,
        eqCode,
        filed,
      });
      return { status: 'success', message, successData, filed: successData.length };
    } catch (err) {
      // The zero-match upload lands here too. It is a 200 the gateway called a
      // success, so `none-matched` is the honest verdict rather than `error` —
      // and it is the case worth grepping this file for.
      const message = err instanceof Error ? err.message : String(err);
      this.record({
        kind: 'result',
        sampleId,
        method: 'POST',
        path,
        startedAt,
        request: rows,
        httpStatus,
        response,
        outcome: httpStatus === 200 ? 'none-matched' : 'error',
        rows: 0,
        error: message,
        eqCode,
        // Logged on the failure path too: a none-matched upload is exactly when
        // you need to see which identifier the gateway refused to place.
        filed,
      });
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  /** One line in the HMIS transaction log; a no-op when auditing is off. */
  private record(e: {
    kind: HmisAuditKind;
    sampleId: string | string[] | null;
    eqCode?: string | null;
    filed?: string[];
    method: 'GET' | 'POST';
    path: string;
    startedAt: number;
    request?: unknown;
    httpStatus: number | null;
    response?: unknown;
    outcome: HmisAuditOutcome;
    rows?: number;
    error?: string;
  }): void {
    this.opts.audit?.record({
      ts: new Date().toISOString(),
      kind: e.kind,
      sampleId: e.sampleId,
      eqCode: e.eqCode,
      method: e.method,
      url: this.opts.baseUrl.replace(/\/$/, '') + e.path,
      request: e.request,
      httpStatus: e.httpStatus,
      response: e.response,
      durationMs: Date.now() - e.startedAt,
      outcome: e.outcome,
      rows: e.rows,
      error: e.error,
    });
  }

  /** Performs the call and reads the body. Throws on timeout or a non-2xx. */
  private async send(
    method: 'GET' | 'POST',
    path: string,
    body?: string,
  ): Promise<{ status: number; text: string }> {
    const url = this.opts.baseUrl.replace(/\/$/, '') + path;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
        body,
        signal: controller.signal,
      });
      // Read the body BEFORE the status check: the error text is the only clue
      // a gateway gives on a 4xx/5xx, and it belongs in the audit entry too.
      const text = await res.text();
      if (!res.ok) {
        const message = `HMIS ${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`;
        // 5xx is the gateway itself (502 Bad Gateway from its proxy, 18–19 Sep
        // 2026); 4xx is a verdict on this one request.
        throw res.status >= 500 ? new HmisUnavailableError(message) : new Error(message);
      }
      return { status: res.status, text };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new HmisUnavailableError(`HMIS ${method} ${path} -> timed out after ${this.opts.timeoutMs}ms`);
      }
      // fetch reports DNS / connect / reset failures as a TypeError — nothing
      // reached the gateway, so every item in the queue would fail the same way.
      if (err instanceof TypeError) {
        throw new HmisUnavailableError(`HMIS ${method} ${path} -> ${(err.cause as Error | undefined)?.message ?? err.message}`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Tolerates an empty or non-JSON body rather than throwing on it. */
  private parse(text: string, path: string): unknown {
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      this.opts.logger.warn({ path, body: text.slice(0, 200) }, 'HMIS returned a non-JSON body');
      return null;
    }
  }
}

/**
 * The HINAI results row: everything but the Tatva-only `unit` / `abnormalFlag`,
 * so the /mirth/* body stays exactly what it has always been.
 */
function toResultWire(row: LisInboundResultRow): Omit<LisInboundResultRow, 'unit' | 'abnormalFlag'> {
  const { unit: _unit, abnormalFlag: _flag, ...wire } = row;
  return wire;
}

/**
 * The exact acknowledge body the gateway accepts — nine columns, no more.
 *
 * An explicit projection rather than a spread, so that adding a field to
 * MirthAcknowledgeItem can never silently change what is posted to HMIS.
 */
function toAcknowledgeWire(item: MirthAcknowledgeItem): Record<string, unknown> {
  return {
    sampleID: item.sampleID,
    equipmentId: item.equipmentId,
    identifier: item.identifier,
    ipAddress: item.ipAddress,
    isTransmitted: item.isTransmitted,
    labResultId: item.labResultId,
    labServiceId: item.labServiceId,
    portNo: item.portNo,
    parameterId: item.parameterId,
  };
}

/**
 * The bulk-poll response as the audit log keeps it: row count, and for every
 * barcode the identifiers HMIS offered (with their parameterIds), grouped by
 * service. Anything that is not a recognisable row list is kept as-is,
 * truncated, so an unexpected reply shape is still visible.
 */
export function digestBulkPoll(rows: MirthPendingRow[], body: unknown): unknown {
  if (rows.length === 0) {
    const text = JSON.stringify(body);
    return text.length > 2000 ? { truncated: text.slice(0, 2000) } : body;
  }
  const samples: Record<string, Record<string, string[]>> = {};
  for (const r of rows) {
    const sid = String(r.SampleID ?? r.sampleID ?? r.sampleId ?? '?');
    const svc = String(r.serviceCode ?? r.labServiceId ?? '?');
    const id = `${r.eqIdntifier ?? r.identifier ?? '?'}${r.parameterId != null ? '#' + r.parameterId : ''}`;
    ((samples[sid] ??= {})[svc] ??= []).push(id);
  }
  return { digest: true, rows: rows.length, samples: Object.keys(samples).length, bySample: samples };
}
