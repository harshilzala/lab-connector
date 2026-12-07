import assert from 'node:assert';
import { PatientHistory } from '../src/session/patient-history.js';

// =============================================================================
// Patient history must come back on its own when MySQL is not reachable at
// startup. 2026-12-07 17:37 and 19:15: the connector's first connect timed out
// ("connect ETIMEDOUT") while it was still starting eight analyzers, MySQL
// itself answered in 50 ms, and with a single attempt the BC-6000 history
// stayed off until the next restart.
//
//   npx tsx test/patient-history-retry.test.ts
// =============================================================================

const G = '\x1b[32m✓\x1b[0m';
const logged: string[] = [];
const log = {
  child: () => log,
  info: (_o: unknown, m: string) => logged.push(`info ${m}`),
  warn: (_o: unknown, m: string) => logged.push(`warn ${m}`),
  error: (_o: unknown, m: string) => logged.push(`error ${m}`),
  debug: (_o: unknown, m: string) => logged.push(`debug ${m}`),
} as never;

const opts = {
  enabled: true, host: 'localhost', port: 3306, user: 'u', password: 'p', database: 'bc6000_history', queryTimeoutMs: 2000,
  legacy: { database: '', equipmentId: 524, equipmentCode: 'EC011', syncIntervalMs: 0 },
} as never;

let calls = 0;
let failUntil = 3; // the first three schema attempts time out
const pool = {
  async query(sql: string) {
    if (/CREATE TABLE/.test(sql)) {
      calls++;
      if (calls <= failUntil) throw new Error('connect ETIMEDOUT');
      return [[], []];
    }
    if (/FROM patient_sample WHERE sample_id/.test(sql)) return [[{ uhid: 'U1', first_name: 'A', middle_name: null, last_name: 'B', sex: 'M', birth_date: '19700101', source: 'hmis' }], []];
    return [[], []];
  },
  async end() {},
};

const h = new PatientHistory(opts, log, () => pool as never, 20);
h.start();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log('\n[1] Unavailable at start: answers without history, then recovers by itself');
await wait(5);
assert.equal(await h.findPatient('ZV1'), null, 'not ready yet → no patient, no throw');
await wait(150);
const p = await h.findPatient('zv1');
assert.equal(p?.patientId, 'U1', `history must come back after the retries, got ${JSON.stringify(p)}`);
console.log(`  ${G} ready on the 4th attempt (the first 3 timed out); findPatient answers`);

const errors = logged.filter((l) => l.startsWith('error'));
assert.equal(errors.length, 1, `one loud error, then quiet retries: ${JSON.stringify(logged)}`);
assert.ok(logged.some((l) => l === 'info patient history ready'));
console.log(`  ${G} logged once as an error, retries quiet, then "patient history ready"`);

console.log('\n[2] stop() cancels a pending retry');
calls = 0;
failUntil = 1e9;
const h2 = new PatientHistory(opts, log, () => pool as never, 20);
h2.start();
await wait(30);
await h2.stop();
const after = calls;
await wait(100);
assert.equal(calls, after, 'no attempts after stop()');
console.log(`  ${G} no further attempts after stop()`);

await h.stop();
console.log('\npatient-history-retry: all checks passed\n');
