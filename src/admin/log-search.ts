import { eq, type Db, type Query } from '../db/index.js';
import type { LogSearchQuery, LogSearchResult } from './server.js';

// =============================================================================
// DB-backed audit search behind the Logs console page.
//
// Before V2 the evidence trail was flat log files and tracing a barcode meant
// grepping them on the lab PC. Every transaction is a database row now, so this
// searches it directly: one collection, newest first, optionally narrowed by
// barcode (and, for hmislog, by lane).
//
// The field each collection sorts and ages on is the SAME one the retention
// sweep uses (src/maintenance/retention.ts) — kept here deliberately as one
// table so search and purge never drift apart.
// =============================================================================

/** Per-collection: the timestamp field (sort + the retention age field) and,
 *  where it has one, the barcode field. wirelog carries raw frames, no barcode. */
const FIELDS: Record<string, { time: string; barcode?: string; lane?: string }> = {
  hmislog: { time: 'ts', barcode: 'sampleId', lane: 'lane' },
  wirelog: { time: 'at' },
  orders: { time: 'updatedAt', barcode: 'barcode' },
  results: { time: 'receivedAt', barcode: 'barcode' },
  spool: { time: 'createdAt', barcode: 'payload.barcode' },
};

export async function runLogSearch(db: Db, q: LogSearchQuery): Promise<LogSearchResult> {
  const cfg = FIELDS[q.collection];
  if (!cfg) return { collection: q.collection, rows: [], truncated: false };

  const query: Query = {};
  // Both come from the admin HTTP query as plain strings; eq() keeps them
  // primitives so a crafted value can never smuggle in a Mongo operator.
  if (q.barcode && cfg.barcode) query[cfg.barcode] = eq(q.barcode);
  if (q.lane && cfg.lane) query[cfg.lane] = eq(q.lane);

  const limit = Math.min(Math.max(q.limit, 1), 500);
  // One extra row distinguishes "exactly limit" from "there were more".
  const rows = await db.collection(q.collection).find(query, { sort: { [cfg.time]: -1 }, limit: limit + 1 });
  return {
    collection: q.collection,
    rows: rows.slice(0, limit) as Record<string, unknown>[],
    truncated: rows.length > limit,
  };
}
