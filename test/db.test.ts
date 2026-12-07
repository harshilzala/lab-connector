import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, eq } from '../src/db/index.js';

// Pins the embedded-DB layer that every V2 store sits on:
//   • insert / find / sort / limit / update / remove / count
//   • purgeOlderThan deletes only ISO timestamps older than the cutoff
//   • eq() refuses an object, closing NeDB operator-injection via a barcode
//   • a persistent collection writes a datafile and reads it back on reopen
//   Run:  npx tsx test/db.test.ts   (or: npm run db)

const quiet = { child: () => quiet, info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} } as any;

async function inMemory(): Promise<void> {
  const db = openDb(null, quiet);
  const wire = db.collection('wirelog', [{ fieldName: 'at' }]);

  await wire.insert({ analyzerId: 'bc6000', at: '2026-01-01T00:00:00.000Z', direction: 'rx' });
  await wire.insert({ analyzerId: 'bc6000', at: '2026-01-03T00:00:00.000Z', direction: 'tx' });
  await wire.insert({ analyzerId: 'abl9', at: '2026-01-02T00:00:00.000Z', direction: 'rx' });

  assert.equal(await wire.count(), 3, 'three frames inserted');
  assert.equal(await wire.count({ analyzerId: 'bc6000' }), 2, 'count honours a filter');

  const newestFirst = await wire.find({}, { sort: { at: -1 }, limit: 2 });
  assert.deepEqual(
    newestFirst.map((d) => d.at),
    ['2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z'],
    'sort + limit returns the two newest',
  );

  const one = await wire.findOne({ analyzerId: 'abl9' });
  assert.equal(one?.direction, 'rx', 'findOne returns the matching doc');

  const affected = await wire.update({ analyzerId: 'abl9' }, { $set: { direction: 'tx' } }, { multi: true });
  assert.equal(affected, 1, 'update reports one row changed');
  assert.equal((await wire.findOne({ analyzerId: 'abl9' }))?.direction, 'tx', 'the change stuck');

  const removed = await wire.remove({ analyzerId: 'bc6000' }, { multi: true });
  assert.equal(removed, 2, 'remove reports two rows gone');
  assert.equal(await wire.count(), 1, 'one frame left');
}

async function retentionPurge(): Promise<void> {
  const db = openDb(null, quiet);
  const log = db.collection('hmislog', [{ fieldName: 'ts' }]);
  const DAY = 24 * 60 * 60 * 1000;
  const now = Date.now();
  await log.insert({ ts: new Date(now - 40 * DAY).toISOString(), sampleId: 'OLD' });
  await log.insert({ ts: new Date(now - 10 * DAY).toISOString(), sampleId: 'MID' });
  await log.insert({ ts: new Date(now - 1 * DAY).toISOString(), sampleId: 'NEW' });

  const cutoff = new Date(now - 30 * DAY).toISOString();
  const purged = await log.purgeOlderThan('ts', cutoff);
  assert.equal(purged, 1, 'only the 40-day-old row is purged at a 30-day cutoff');

  const left = (await log.find({}, { sort: { ts: 1 } })).map((d) => d.sampleId);
  assert.deepEqual(left, ['MID', 'NEW'], 'the within-window rows survive');
}

function injectionGuard(): void {
  assert.equal(eq('LB2609020570'), 'LB2609020570', 'a string barcode passes through');
  assert.equal(eq(177335561), 177335561, 'a number passes through');
  assert.throws(() => eq({ $gt: '' }), /unsafe query value/, 'an operator object is rejected');
  assert.throws(() => eq(['a']), /unsafe query value/, 'an array is rejected');
  assert.throws(() => eq(null), /unsafe query value/, 'null is rejected');
}

async function persistence(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'lab-db-'));
  try {
    const db1 = openDb(root, quiet);
    const spool1 = db1.collection('spool', [{ fieldName: 'id', unique: true }]);
    await spool1.insert({ id: 'abc', state: 'pending', createdAt: new Date().toISOString(), payload: { barcode: 'X1' } });
    await db1.close();
    assert.ok(existsSync(join(root, 'spool.db')), 'a datafile was written to disk');

    // Reopen: the row must still be there, keyed the same way.
    const db2 = openDb(root, quiet);
    const spool2 = db2.collection('spool', [{ fieldName: 'id', unique: true }]);
    const back = await spool2.findOne({ id: eq('abc') });
    assert.equal(back?.state, 'pending', 'the row survives a reopen');
    await db2.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await inMemory();
  await retentionPurge();
  injectionGuard();
  await persistence();
  console.log('db: all checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
