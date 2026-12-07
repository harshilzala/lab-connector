import assert from 'node:assert';
import { openDb } from '../src/db/index.js';
import { runLogSearch } from '../src/admin/log-search.js';
import { renderLogs } from '../src/admin/dashboard.js';
import { LOG_COLLECTIONS } from '../src/admin/server.js';

// =============================================================================
// Logs console: the DB-backed audit search (runLogSearch) and its page.
//   npx tsx test/admin-logs.test.ts
// =============================================================================
const quiet = { child: () => quiet, info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} } as never;
const db = openDb(null, quiet);

// Seed each collection with rows out of time order, so sort has something to do.
const hmis = db.collection('hmislog');
await hmis.insert({ ts: '2026-12-01T10:00:00.000Z', sampleId: 'B1', lane: 'hinai', kind: 'result' });
await hmis.insert({ ts: '2026-12-03T10:00:00.000Z', sampleId: 'B1', lane: 'genx', kind: 'result' });
await hmis.insert({ ts: '2026-12-02T10:00:00.000Z', sampleId: 'B2', lane: 'hinai', kind: 'pending' });
await hmis.insert({ ts: '2026-12-04T10:00:00.000Z', sampleId: ['B3', 'B4'], lane: 'tatva', kind: 'ack' });

const spool = db.collection('spool');
await spool.insert({ createdAt: '2026-12-01T00:00:00.000Z', state: 'failed', payload: { barcode: 'B9' } });
await spool.insert({ createdAt: '2026-12-05T00:00:00.000Z', state: 'pending', payload: { barcode: 'B1' } });

console.log('[1] newest first, all rows');
{
  const r = await runLogSearch(db, { collection: 'hmislog', limit: 100 });
  assert.equal(r.rows.length, 4);
  assert.equal((r.rows[0] as { ts: string }).ts, '2026-12-04T10:00:00.000Z', 'sorted newest first');
  assert.equal(r.truncated, false);
  console.log('  ok — 4 rows, newest first');
}

console.log('[2] barcode filter');
{
  const r = await runLogSearch(db, { collection: 'hmislog', barcode: 'B1', limit: 100 });
  assert.equal(r.rows.length, 2, 'only B1 rows');
  assert.ok(r.rows.every((x) => (x as { sampleId: string }).sampleId === 'B1'));
  console.log('  ok — 2 B1 rows');
}

console.log('[3] array sampleId matches by membership');
{
  const r = await runLogSearch(db, { collection: 'hmislog', barcode: 'B3', limit: 100 });
  assert.equal(r.rows.length, 1, 'B3 is inside a sampleId array row');
  console.log('  ok — array membership matched');
}

console.log('[4] lane filter (hmislog only)');
{
  const r = await runLogSearch(db, { collection: 'hmislog', lane: 'genx', limit: 100 });
  assert.equal(r.rows.length, 1);
  assert.equal((r.rows[0] as { lane: string }).lane, 'genx');
  console.log('  ok — one genx row');
}

console.log('[5] limit + truncation flag');
{
  const r = await runLogSearch(db, { collection: 'hmislog', limit: 2 });
  assert.equal(r.rows.length, 2, 'capped at the limit');
  assert.equal(r.truncated, true, 'more matched than returned');
  console.log('  ok — capped and flagged truncated');
}

console.log('[6] spool barcode lives under payload.barcode');
{
  const r = await runLogSearch(db, { collection: 'spool', barcode: 'B1', limit: 100 });
  assert.equal(r.rows.length, 1, 'the one pending B1 envelope');
  assert.equal((r.rows[0] as { state: string }).state, 'pending');
  console.log('  ok — nested payload.barcode matched');
}

console.log('[7] injection guard: a crafted operator object is rejected, never run');
{
  await assert.rejects(
    // A real HTTP query can only ever pass a string; this is the belt-and-braces.
    () => runLogSearch(db, { collection: 'hmislog', barcode: { $ne: null } as unknown as string, limit: 10 }),
    /unsafe query value/,
    'eq() must throw on a non-primitive',
  );
  console.log('  ok — operator object rejected');
}

console.log('[8] unknown collection is empty, not a throw');
{
  const r = await runLogSearch(db, { collection: 'nope' as never, limit: 10 });
  assert.deepEqual(r, { collection: 'nope', rows: [], truncated: false });
  console.log('  ok — unknown collection returns empty');
}

console.log('[9] the page renders with the form and every collection option');
{
  const html = renderLogs({ username: 'Adminx', autoCertify: false, collections: LOG_COLLECTIONS });
  assert.ok(html.includes("fetch('/api/logs?"), 'page queries the api');
  assert.ok(html.includes('id="collection"'), 'has the collection selector');
  for (const c of LOG_COLLECTIONS) assert.ok(html.includes(`>${c}</option>`), `option for ${c}`);
  assert.ok(html.includes('nav-item active') && html.includes('href="/logs"'), 'Logs nav is active');
  console.log('  ok — page has the form and all options');
}

await db.close();
console.log('\nadmin-logs: all checks passed');
