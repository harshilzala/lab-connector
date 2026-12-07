import type { Collection } from '../db/index.js';
import type { Logger } from '../logger.js';
import type { WireLogEntry } from './orchestrator.js';

// =============================================================================
// Analyzer wire log — one row per frame that crossed the serial/TCP link.
//
// The dashboard's wire panel is a 200-frame ring buffer held in memory, which
// makes it useless as evidence: it is wiped by every restart and, on a busy
// analyzer, overwrites itself within minutes. When a lab asks "the machine says
// it sent that sample, where did it go?", the answer has to come from something
// durable — otherwise the only honest reply is that we no longer know.
//
// V2: every frame is appended to the `wirelog` collection in the embedded DB
// (src/db), tagged with its analyzer, instead of to logs\wire-<id>-*.log. The
// retention sweeper purges rows older than `retention.policies.wirelog` days.
// A sample can still be traced the whole way — the wire log says what the
// instrument sent, the HMIS log (`hmislog`) says what we then did with it.
//
// Writes are FIRE-AND-FORGET: a logging fault must never break the link it is
// observing, exactly as the old appendFileSync path swallowed its errors.
// =============================================================================

/** A single frame is bounded; a runaway one must not bloat the datafile. */
const MAX_FIELD_CHARS = 8000;

/** A stored frame: the wire entry plus the analyzer it belongs to. */
export interface WireLogRow extends WireLogEntry {
  analyzerId: string;
}

export class WireAudit {
  constructor(
    private readonly col: Collection<WireLogRow>,
    private readonly analyzerId: string,
    private readonly logger: Logger,
  ) {}

  /** A label for the console/start-up line, in place of the old file path. */
  label(): string {
    return `db:wirelog/${this.analyzerId}`;
  }

  /**
   * The last `limit` frames for this analyzer, oldest first — so the console's
   * Wire log tab is not empty after a restart. Unreadable store = empty list.
   */
  async recent(limit: number): Promise<WireLogEntry[]> {
    try {
      const rows = await this.col.find(
        { analyzerId: this.analyzerId },
        { sort: { at: -1 }, limit, projection: { _id: 0, analyzerId: 0 } },
      );
      return rows.reverse();
    } catch {
      return [];
    }
  }

  record(entry: WireLogEntry): void {
    // Truncate overlong strings with the same rule the file log used, then
    // store a plain object. Fire-and-forget; a write fault is logged, not thrown.
    const row = JSON.parse(JSON.stringify({ ...entry, analyzerId: this.analyzerId }, truncate)) as WireLogRow;
    void this.col.insert(row).catch((err: unknown) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'could not write a wire-log row',
      );
    });
  }
}

function truncate(_key: string, value: unknown): unknown {
  if (typeof value === 'string' && value.length > MAX_FIELD_CHARS) {
    return `${value.slice(0, MAX_FIELD_CHARS)}…[${value.length - MAX_FIELD_CHARS} more chars]`;
  }
  return value;
}
