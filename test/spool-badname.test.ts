// Regression: a Maglumi QC record arrived with sample id `KN TG 2 <0.02`, and
// the `<` made the filesystem write fail with ENOENT on Windows — the result
// was dropped. Enqueue must fold the id and still round-trip it (V2: DB-backed).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpoolQueue } from '../src/queue/spool.js';
import { openDb } from '../src/db/index.js';

const dir = mkdtempSync(join(tmpdir(), 'spool-test-'));
const quiet = { info() {}, warn() {}, error() {}, debug() {} } as never;

async function main(): Promise<void> {
  const q = new SpoolQueue<{ barcode: string }>(openDb(null, quiet).collection('spool'), 'test', dir, quiet);

  const badId = 'KN TG 2 <0.02-6b0e8081e5cb6c63f871907d';
  const id = await q.enqueue({ barcode: 'KN TG 2 <0.02' }, badId);
  console.log('enqueued as:', id);

  const pending = q.listPending();
  console.log('pending count:', pending.length);
  console.log('round-trips:', pending[0]?.id === id);
  console.log('payload intact:', pending[0]?.payload.barcode === 'KN TG 2 <0.02');
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.payload.barcode, 'KN TG 2 <0.02');

  const clean = await q.enqueue({ barcode: 'LB2609020570' }, 'LB2609020570-abc123def456');
  console.log('clean id untouched:', clean === 'LB2609020570-abc123def456');
  assert.equal(clean, 'LB2609020570-abc123def456');
  console.log('total pending:', q.counts().pending);
  assert.equal(q.counts().pending, 2);
  console.log('\nOK');
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => rmSync(dir, { recursive: true, force: true }));
