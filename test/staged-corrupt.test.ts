import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/index.js';
import { ResultStore, type StagedDoc } from '../src/results/store.js';
import type { HmisResultUpload } from '../src/types.js';

// =============================================================================
// A torn datafile line must not cost healthy samples (V2).
//
// Before V2 each sample was its own JSON file, and an unclean shutdown that
// left one 8 KB of NUL bytes (as on the Prahlad Nagar BC-5150, 23 Sep 2026)
// was quarantined so the OTHER samples still loaded. Now every sample is a row
// in one `results` datafile, which NeDB appends to. The same unclean shutdown
// can tear the LAST appended line — so the store must drop that one line and
// still load every sample that parses, never refuse the whole file.
//
// Pinned here: two healthy samples are written, a garbage line is appended to
// the datafile (the torn-write signature), and on reopen both healthy samples
// load and the store is usable.
//
//   npx tsx test/staged-corrupt.test.ts
// =============================================================================

const quiet = { child: () => quiet, info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} } as any;

function upload(barcode: string): HmisResultUpload {
  return { equipmentId: 1, eqCode: 'EC', barcode, isQc: false, results: [{ testCode: 'WBC', value: '5.1' }], messageId: `${barcode}-m` };
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'staged-corrupt-'));
  try {
    // 1) write two healthy samples and flush to disk
    const db1 = openDb(dir, quiet);
    const store1 = new ResultStore(db1.collection<StagedDoc>('results'), 'zhp-bc5150', quiet);
    await store1.init();
    await store1.upsert(upload('PL2609230023'));
    await store1.upsert(upload('PL2609230024'));
    await db1.close();

    // 2) simulate an unclean shutdown tearing the last appended line
    appendFileSync(join(dir, 'results.db'), '{"_id":"zhp-bc5150:PL2609230099","barcode":"PL\x00\x00\x00 torn', 'utf8');

    // 3) reopen: both healthy samples load, the torn line is dropped, no throw
    const db2 = openDb(dir, quiet);
    const store2 = new ResultStore(db2.collection<StagedDoc>('results'), 'zhp-bc5150', quiet);
    await store2.init();

    assert.ok(store2.get('PL2609230023'), 'first healthy sample survived the torn line');
    assert.ok(store2.get('PL2609230024'), 'second healthy sample survived the torn line');
    assert.equal(store2.list().length, 2, 'exactly the two healthy samples loaded; the torn line was dropped');
    // the store is still usable after the corruption
    await store2.upsert(upload('PL2609230025'));
    assert.equal(store2.list().length, 3, 'a new sample can still be written after a torn-line recovery');
    await db2.close();

    console.log('staged-corrupt: a torn datafile line is dropped and healthy samples survive — OK');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
