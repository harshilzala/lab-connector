import assert from 'node:assert/strict';
import { openDb, type Collection } from '../src/db/index.js';
import { WireAudit, type WireLogRow } from '../src/session/wire-audit.js';

// Checks the DB-backed wire log: frames are stored per analyzer, read back
// oldest-first, and an oversized frame is clipped. Run:  npx tsx test/wire-audit-check.ts
const quiet = { child: () => quiet, info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} } as any;

async function main(): Promise<void> {
  const db = openDb(null, quiet); // in-memory
  const col = db.collection<WireLogRow>('wirelog', [{ fieldName: 'analyzerId' }, { fieldName: 'at' }]) as Collection<WireLogRow>;
  const w = new WireAudit(col, 'bc6000', quiet);

  w.record({ at: '2026-09-07T01:00:00.000Z', direction: 'IN', text: 'MSH|^~\\&|BC-6000|...' });
  w.record({ at: '2026-09-07T01:00:01.000Z', direction: 'OUT', text: 'ACK' });
  w.record({ at: '2026-09-07T01:00:02.000Z', direction: 'IN', text: 'X'.repeat(9000) });

  // record() is fire-and-forget; let the inserts settle, then read back.
  await new Promise((r) => setTimeout(r, 50));
  const rows = await w.recent(10);

  console.log('frames stored :', rows.length);
  console.log('directions    :', rows.map((r) => r.direction).join(', '));
  console.log('frame 1 text  :', rows[0]!.text);
  const clipped = rows[2]!.text;
  console.log('oversized clip:', clipped.length, 'chars,', clipped.endsWith('more chars]') ? 'truncated marker present' : 'NOT TRUNCATED');

  assert.equal(rows.length, 3, 'three frames stored');
  assert.deepEqual(rows.map((r) => r.direction), ['IN', 'OUT', 'IN'], 'oldest-first order');
  assert.ok(clipped.length < 9000 && clipped.endsWith('more chars]'), 'oversized frame is clipped');
  console.log('\nOK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
