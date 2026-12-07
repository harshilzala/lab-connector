// Exercises the HMIS transaction log against the real gateway: a query that
// finds orders, a query that finds none, and a result upload the server does
// not match. Run with:  npx tsx test/hmis-audit.test.ts
import { HmisAudit, type HmisAuditRow } from '../src/hmis/audit.js';
import { HmisClient } from '../src/hmis/client.js';
import { openDb } from '../src/db/index.js';
import { logger } from '../src/logger.js';

const db = openDb(null, logger); // in-memory for this diagnostic
const hmislog = db.collection<HmisAuditRow>('hmislog', [{ fieldName: 'sampleId' }, { fieldName: 'ts' }]);
const audit = new HmisAudit(hmislog, 'hinai', logger);

const client = new HmisClient({
  baseUrl: 'https://hims.zhhrpl.in/live/portal',
  pendingPath: '/mirth/pending',
  acknowledgePath: '/mirth/acknowledge',
  resultsPath: '/mirth/labresult',
  timeoutMs: 15000,
  tlsRejectUnauthorized: true,
  logger,
  audit,
});

// 1) a barcode with a live order, 2) one with none
await client.getPending({ sampleId: 'LB2609020570', eqCode: 'MGAPI1000' });
await client.getPending({ sampleId: 'LB2608310636', eqCode: 'MGAPI1000' });

// 3) a result the gateway cannot match — the silent-drop case
try {
  await client.postResults([
    {
      sampleId: 'ZC2609020042',
      labServiceId: null,
      labResultId: null,
      equipmentId: 222127293,
      ipAddress: '10.11.100.101',
      portNo: '4001',
      identifier: 'TG II',
      resultValue: '4996',
      isLoaded: false,
      uniqueIdentifier: 'TG II',
      parameterId: null,
    },
  ]);
} catch (err) {
  console.log('postResults threw as expected:', err instanceof Error ? err.message : err);
}

// record() is fire-and-forget; let the inserts settle before reading them back.
await new Promise((r) => setTimeout(r, 100));
const entries = await hmislog.find({}, { sort: { ts: 1 } });
console.log('\n--- db:hmislog ---');
for (const e of entries) {
  console.log(
    [e.ts, e.kind.padEnd(11), String(e.sampleId).padEnd(14), e.outcome.padEnd(13), 'http=' + e.httpStatus, 'rows=' + e.rows, e.durationMs + 'ms'].join('  '),
  );
}
console.log('\n--- full entry for the result upload ---');
console.log(JSON.stringify(entries.find((e) => e.kind === 'result'), null, 2));
