import type { Collection } from '../db/index.js';
import type { Lane } from './lanes.js';
import type { Logger } from '../logger.js';

// =============================================================================
// HMIS transaction log — one row per call to the gateway.
//
// The main application log says what the connector DECIDED ("order download
// sent", "results filed"). This one says what actually crossed the wire: the
// URL, the request body, the HTTP status and the gateway's own response, for
// every query, acknowledge and result upload.
//
// It exists because this gateway answers HTTP 200 with status:"success" even
// when it matched nothing at all — so "did HMIS take it?" cannot be answered
// from a status code, and a plain success log line is not evidence. Each entry
// therefore carries an `outcome` verdict derived from the response body, not
// from the transport.
//
// V2: entries go to the `hmislog` collection in the embedded DB (src/db),
// tagged with the `lane` that wrote them (hinai/genx/tatva) so the three
// per-lane trails stay apart while sharing one store. This is the 30-day
// evidence trail (retention.policies.hmislog). A barcode's whole history —
// across lanes — is one query on `sampleId`, the DB equivalent of the old
//   findstr LB2609020570 logs\hmis-*.log
// =============================================================================

/** Which endpoint the entry describes (certify: GenX auto-certify only). */
export type HmisAuditKind = 'query' | 'acknowledge' | 'result' | 'certify';

/**
 * The verdict, judged on the response BODY:
 *   orders-found  the query returned at least one pending row
 *   no-orders     the query succeeded but the sample has no work
 *   filed         the gateway accepted at least one result row
 *   none-matched  HTTP 200 + status success, but zero rows accepted — the
 *                 silent-drop case this log exists to make visible
 *   error         transport failure, timeout, or a non-2xx status
 */
export type HmisAuditOutcome = 'orders-found' | 'no-orders' | 'filed' | 'none-matched' | 'sent' | 'error';

export interface HmisAuditEntry {
  ts: string;
  kind: HmisAuditKind;
  /** Barcode(s) the call concerns — the grep key. */
  sampleId: string | string[] | null;
  eqCode?: string | null;
  /**
   * Result uploads only: one flat line per value —
   *   "SF2609050017 1.000000+032+1 = 395 -> labResultId 92768304"
   * The same facts are inside `request`, but only as nested JSON. This is the
   * readable index into it, so a transfer can be traced by grepping whichever
   * handle the operator has: barcode, assay identifier, value, or labResultId.
   */
  filed?: string[];
  method: 'GET' | 'POST';
  url: string;
  /** Request body, parsed. Absent on GET. */
  request?: unknown;
  httpStatus: number | null;
  /** The gateway's response, parsed when it was JSON, else the raw text. */
  response?: unknown;
  durationMs: number;
  outcome: HmisAuditOutcome;
  /** Rows returned (query) or rows accepted (result). */
  rows?: number;
  error?: string;
}

/** Bodies are normally tiny, but a stack trace or an HTML error page is not —
 *  cap what one entry can add so a failing gateway cannot bloat the datafile. */
const MAX_FIELD_CHARS = 8000;

/** A stored transaction: the entry plus the lane that wrote it. */
export interface HmisAuditRow extends HmisAuditEntry {
  lane: Lane;
}

export class HmisAudit {
  constructor(
    private readonly col: Collection<HmisAuditRow>,
    private readonly lane: Lane,
    private readonly logger: Logger,
  ) {}

  /** A label for the start-up line, in place of the old file path. */
  label(): string {
    return `db:hmislog/${this.lane}`;
  }

  record(entry: HmisAuditEntry): void {
    // Never let an audit-write problem break a call that otherwise succeeded:
    // the result upload matters more than its own log line. Fire-and-forget,
    // with any write fault reported on the application log — never thrown.
    const row = JSON.parse(JSON.stringify({ ...entry, lane: this.lane }, truncate)) as HmisAuditRow;
    void this.col.insert(row).catch((err: unknown) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'could not write an HMIS-log row',
      );
    });
  }
}

/** JSON.stringify replacer: clip any oversized string to keep entries bounded. */
function truncate(_key: string, value: unknown): unknown {
  if (typeof value === 'string' && value.length > MAX_FIELD_CHARS) {
    return `${value.slice(0, MAX_FIELD_CHARS)}…[${value.length - MAX_FIELD_CHARS} more chars]`;
  }
  return value;
}
