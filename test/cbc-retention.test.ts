import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import {
  PatientHistory,
  RETENTION_EVENT,
  RETENTION_PROC,
  RETENTION_PROCEDURE_SQL,
} from '../src/session/patient-history.js';

// =============================================================================
// The daily CBC retention job: a patient keeps their newest 4 CBC results
// (samples); the older samples' cbc_result rows are deleted in batches.
//   [1] unit: ensureSchema issues DROP PROCEDURE + CREATE PROCEDURE + CREATE
//       EVENT; a failing event never stops history; retentionKeep 0 drops the
//       event; scripts/cbc-retention.sql carries the same procedure text.
//   [2] integration, when MySQL answers on 127.0.0.1:3306 with the credentials
//       in C:\lab\mysql-credentials.txt: a throwaway database cbc_retention_test.
//
//   npm run cbc:retention
// =============================================================================

const G = '\x1b[32m✓\x1b[0m';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logged: string[] = [];
const log = {
  child: () => log,
  info: (_o: unknown, m: string) => logged.push(`info ${m}`),
  warn: (_o: unknown, m: string) => logged.push(`warn ${m}`),
  error: (_o: unknown, m: string) => logged.push(`error ${m}`),
  debug: (_o: unknown, m: string) => logged.push(`debug ${m}`),
} as never;

const mkOpts = (over: Record<string, unknown> = {}) =>
  ({
    enabled: true, host: 'localhost', port: 3306, user: 'u', password: 'p', database: 'bc6000_history', queryTimeoutMs: 2000,
    retentionKeep: 4,
    legacy: { database: '', equipmentId: 524, equipmentCode: 'EC011', syncIntervalMs: 0 },
    ...over,
  }) as never;

async function startWith(over: Record<string, unknown>, failOn?: RegExp): Promise<string[]> {
  const sqls: string[] = [];
  const pool = {
    async query(sql: string) {
      sqls.push(sql);
      if (failOn?.test(sql)) throw new Error('Access denied; you need the EVENT privilege');
      return [[], []];
    },
    async end() {},
  };
  const h = new PatientHistory(mkOpts(over), log, () => pool as never, 20);
  h.start();
  await wait(30);
  await h.stop();
  return sqls;
}

console.log('\n[1] Statements issued by ensureSchema');
let sqls = await startWith({});
const iDrop = sqls.findIndex((s) => new RegExp(`^DROP PROCEDURE IF EXISTS ${RETENTION_PROC}$`).test(s));
const iProc = sqls.findIndex((s) => s === RETENTION_PROCEDURE_SQL);
const iEvent = sqls.findIndex((s) => /^CREATE EVENT IF NOT EXISTS ev_cbc_retention ON SCHEDULE EVERY 1 DAY STARTS .*02:30:00.* DO CALL cbc_retention_keep4\(4\)$/.test(s));
assert.ok(iDrop >= 0 && iProc > iDrop && iEvent > iProc, `DROP, CREATE PROCEDURE, CREATE EVENT in order: ${iDrop} ${iProc} ${iEvent}`);
assert.ok(sqls.some((s) => /^ALTER EVENT ev_cbc_retention DO CALL cbc_retention_keep4\(4\)$/.test(s)), 'event keep count refreshed');
assert.ok(/ROW_NUMBER\(\) OVER/.test(RETENTION_PROCEDURE_SQL) && /READ-COMMITTED/.test(RETENTION_PROCEDURE_SQL) && /BETWEEN lo AND lo \+ 199/.test(RETENTION_PROCEDURE_SQL));
console.log(`  ${G} DROP PROCEDURE, CREATE PROCEDURE (window ranking, 200-sample chunks, READ COMMITTED), CREATE EVENT, ALTER EVENT`);

sqls = await startWith({ retentionKeep: 2 });
assert.ok(sqls.some((s) => /DO CALL cbc_retention_keep4\(2\)$/.test(s)), 'configured keep count is baked into the event');
console.log(`  ${G} retentionKeep 2 reaches the event's CALL`);

logged.length = 0;
await startWith({}, /CREATE EVENT/);
assert.ok(logged.includes('info patient history ready'), `history still starts: ${JSON.stringify(logged)}`);
assert.ok(logged.some((l) => l.startsWith('warn patient history: could not set up the daily CBC retention job')));
assert.ok(!logged.some((l) => l.startsWith('error')));
console.log(`  ${G} a failing CREATE EVENT logs a warning and history is still ready`);

sqls = await startWith({ retentionKeep: 0 });
assert.ok(sqls.includes(`DROP EVENT IF EXISTS ${RETENTION_EVENT}`));
assert.ok(!sqls.some((s) => /CREATE (EVENT|PROCEDURE)/.test(s)));
console.log(`  ${G} retentionKeep 0 drops the event and creates nothing`);

const script = readFileSync(new URL('../scripts/cbc-retention.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const m = /DELIMITER \$\$\n([\s\S]*?)\$\$\nDELIMITER ;/.exec(script);
assert.equal(m?.[1], RETENTION_PROCEDURE_SQL, 'scripts/cbc-retention.sql carries the same procedure');
console.log(`  ${G} scripts/cbc-retention.sql has the identical procedure`);

// ---------------------------------------------------------------------------
console.log('\n[2] Integration against a real MySQL');
const CRED = 'C:\\lab\\mysql-credentials.txt';
function creds(): { host: string; port: number; user: string; password: string } | null {
  if (!existsSync(CRED)) return null;
  let text: string;
  try {
    text = readFileSync(CRED, 'utf8');
  } catch {
    return null; // present but not readable by this account
  }
  const kv: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const mm = /^\s*([A-Za-z_ ]+?)\s*[:=]\s*(.*?)\s*$/.exec(line);
    if (mm) kv[mm[1]!.toLowerCase().replace(/\s+/g, '_')] = mm[2]!;
  }
  const user = kv.user ?? kv.username ?? kv.mysql_user;
  const password = kv.password ?? kv.pass ?? kv.mysql_password;
  if (!user || password === undefined) return null;
  return { host: '127.0.0.1', port: Number(kv.port ?? 3306), user, password };
}

const c = creds();
let skip = c ? '' : `no readable ${CRED} (missing, or not readable by this account)`;
if (c && !skip) {
  const mysql = (await import('mysql2/promise')).default;
  const admin = mysql.createPool({ ...c, connectionLimit: 2, connectTimeout: 3000 });
  const DB = 'cbc_retention_test';
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB} DEFAULT CHARSET utf8`);
  } catch (err) {
    skip = `MySQL not reachable (${(err as Error).message})`;
  }
  if (!skip) {
    let h: PatientHistory | null = null;
    try {
      logged.length = 0;
      h = new PatientHistory(mkOpts({ ...c, database: DB }), log, undefined, 100);
      h.start();
      for (let i = 0; i < 100 && !logged.includes('info patient history ready'); i++) await wait(100);
      assert.ok(logged.includes('info patient history ready'), `history ready: ${JSON.stringify(logged)}`);
      const warned = logged.filter((l) => l.startsWith('warn'));
      assert.deepEqual(warned, [], 'no warnings creating the procedure and event');

      const day = (n: number) => `2026-01-${String(n).padStart(2, '0')} 10:00:00`;
      const addSample = async (sid: string, uhid: string | null, d: number) => {
        await admin.query(`INSERT INTO ${DB}.patient_sample (sample_id, uhid, source, updated_at) VALUES (?, ?, 'hmis', NOW())`, [sid, uhid]);
        for (const t of ['WBC', 'HGB', 'PLT']) {
          await admin.query(`INSERT INTO ${DB}.cbc_result (sample_id, test_code, value, run_at, source) VALUES (?, ?, '1', ?, 'machine')`, [sid, t, day(d)]);
        }
      };
      // P1: six samples, S1 oldest .. S6 newest (inserted out of order)
      for (const d of [3, 1, 6, 2, 5, 4]) await addSample(`P1S${d}`, 'P1', d);
      for (const d of [1, 2, 3]) await addSample(`P2S${d}`, 'P2', d);
      for (const d of [1, 2, 3, 4, 5]) await addSample(`NOU${d}`, null, d);
      for (const d of [1, 2, 3, 4, 5]) await addSample(`EMP${d}`, '', d);

      await admin.query(`CALL ${DB}.${RETENTION_PROC}(4)`);
      const left = async (uhidCond: string) => {
        const [rows] = (await admin.query(
          `SELECT r.sample_id, COUNT(*) AS n FROM ${DB}.cbc_result r JOIN ${DB}.patient_sample p USING (sample_id) WHERE ${uhidCond} GROUP BY r.sample_id ORDER BY r.sample_id`,
        )) as [{ sample_id: string; n: number }[], unknown];
        return rows;
      };
      const p1 = await left(`p.uhid = 'P1'`);
      assert.deepEqual(p1.map((r) => r.sample_id), ['P1S3', 'P1S4', 'P1S5', 'P1S6'], 'newest 4 of 6 kept');
      assert.ok(p1.every((r) => Number(r.n) === 3), 'kept samples keep all their test rows');
      assert.equal((await left(`p.uhid = 'P2'`)).length, 3, 'patient with 3 keeps 3');
      assert.equal((await left(`p.uhid IS NULL`)).length, 5, 'no uhid untouched');
      assert.equal((await left(`p.uhid = ''`)).length, 5, 'empty uhid untouched');
      const [ps] = (await admin.query(`SELECT COUNT(*) AS n FROM ${DB}.patient_sample`)) as [{ n: number }[], unknown];
      assert.equal(Number(ps[0]!.n), 19, 'patient_sample rows all kept');
      console.log(`  ${G} P1 6 -> 4 samples (newest kept), P2 3 -> 3, no/empty uhid untouched, patient_sample intact`);

      await admin.query(`CALL ${DB}.${RETENTION_PROC}(4)`);
      assert.equal((await left(`p.uhid = 'P1'`)).length, 4, 'idempotent');
      console.log(`  ${G} second call changes nothing`);

      const [ev] = (await admin.query(
        `SELECT STATUS, INTERVAL_VALUE, INTERVAL_FIELD, EVENT_DEFINITION, STARTS FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? AND EVENT_NAME = ?`,
        [DB, RETENTION_EVENT],
      )) as [Record<string, unknown>[], unknown];
      assert.equal(ev.length, 1, 'event exists in information_schema.EVENTS');
      assert.match(String(ev[0]!.EVENT_DEFINITION), /cbc_retention_keep4\(4\)/);
      assert.equal(String(ev[0]!.INTERVAL_FIELD), 'DAY');
      console.log(`  ${G} event ${RETENTION_EVENT} present (status ${String(ev[0]!.STATUS)}, every ${String(ev[0]!.INTERVAL_VALUE)} DAY, starts ${String(ev[0]!.STARTS)})`);
    } finally {
      await h?.stop();
      await admin.query(`DROP DATABASE IF EXISTS ${DB}`).catch(() => {});
      await admin.end().catch(() => {});
    }
  } else {
    await admin.end().catch(() => {});
  }
}
if (skip) console.log(`  SKIPPED integration: ${skip}`);

console.log('\ncbc-retention: all checks passed\n');
