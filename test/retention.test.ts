import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.js';
import { RetentionSweeper } from '../src/maintenance/retention.js';

// Pins the per-collection retention sweep (V2's core requirement):
//   • hmislog kept 30d, wirelog kept 7d — each purged by its own window
//   • a spool row past its window is purged AND its barcode is logged first
//   • includeSpoolPending:false spares pending rows, clears failed ones
//   Run:  npx tsx test/retention.test.ts   (npm run retention)

const DAY = 24 * 60 * 60 * 1000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();

function recorder() {
  const warns: any[] = [];
  const log: any = { child: () => log, info() {}, warn: (o: any) => warns.push(o), error() {}, debug() {}, trace() {}, fatal() {} };
  return { log, warns };
}

async function main(): Promise<void> {
  const { log, warns } = recorder();
  const db = openDb(null, log);
  const hmislog = db.collection('hmislog');
  const wirelog = db.collection('wirelog');
  const spool = db.collection('spool');

  // hmislog: one 40d old (purge at 30), one 10d old (keep)
  await hmislog.insert({ ts: ago(40), sampleId: 'HMIS-OLD', lane: 'hinai' });
  await hmislog.insert({ ts: ago(10), sampleId: 'HMIS-NEW', lane: 'genx' });
  // wirelog: one 10d old (purge at 7), one 2d old (keep)
  await wirelog.insert({ at: ago(10), analyzerId: 'bc6000', direction: 'IN', text: 'old' });
  await wirelog.insert({ at: ago(2), analyzerId: 'bc6000', direction: 'IN', text: 'new' });
  // spool: a failed row 10d old, a pending row 10d old (both past 7)
  await spool.insert({ id: 's-failed', state: 'failed', createdAt: ago(10), payload: { barcode: 'SPOOL-FAILED', results: [1, 2] } });
  await spool.insert({ id: 's-pending', state: 'pending', createdAt: ago(10), payload: { barcode: 'SPOOL-PENDING', results: [1] } });

  const tmp = mkdtempSync(join(tmpdir(), 'ret-'));
  try {
    const sweeper = new RetentionSweeper({
      db,
      policies: { hmislog: 30, wirelog: 7, orderlog: 7, orders: 7, results: 7, spool: 7 },
      fallbackDays: 7,
      fallbackLogDays: 30,
      logDir: join(tmp, 'logs'),
      spoolRoot: join(tmp, 'spool'),
      intervalMs: 60_000,
      includeSpoolPending: true,
      logger: log,
    });

    const report = await sweeper.sweep();

    assert.equal(await hmislog.count(), 1, 'hmislog: the 40d row is purged, the 10d row kept');
    assert.equal((await hmislog.find({}))[0]!.sampleId, 'HMIS-NEW', 'the right hmis row survives');
    assert.equal(await wirelog.count(), 1, 'wirelog: the 10d row is purged at 7d, the 2d row kept');
    assert.equal((await wirelog.find({}))[0]!.text, 'new', 'the right wire row survives');
    assert.equal(await spool.count(), 0, 'both spool rows purged (includeSpoolPending:true)');

    // Every spool purge named its barcode before the row went.
    const barcodes = warns.map((w) => w.barcode).filter(Boolean);
    assert.ok(barcodes.includes('SPOOL-FAILED') && barcodes.includes('SPOOL-PENDING'), 'both discarded barcodes were logged at warn');
    assert.ok(report.dbRowsPurged >= 4, 'report counts the purged rows');

    // includeSpoolPending:false spares the pending row.
    const { log: log2 } = recorder();
    const db2 = openDb(null, log2);
    const sp2 = db2.collection('spool');
    await sp2.insert({ id: 'p', state: 'pending', createdAt: ago(10), payload: { barcode: 'KEEP' } });
    await sp2.insert({ id: 'f', state: 'failed', createdAt: ago(10), payload: { barcode: 'GO' } });
    const sweeper2 = new RetentionSweeper({
      db: db2,
      policies: { spool: 7 },
      fallbackDays: 7,
      fallbackLogDays: 30,
      logDir: join(tmp, 'logs'),
      spoolRoot: join(tmp, 'spool'),
      intervalMs: 60_000,
      includeSpoolPending: false,
      logger: log2,
    });
    await sweeper2.sweep();
    assert.equal(await sp2.count(), 1, 'only the failed row is purged when pending is spared');
    assert.equal((await sp2.find({}))[0]!.state, 'pending', 'the pending row survives');

    console.log('retention: all checks passed');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
