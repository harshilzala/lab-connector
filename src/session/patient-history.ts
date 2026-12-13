import type { Pool, PoolOptions, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { Logger } from '../logger.js';
import type { AnalyzerConfig } from '../config.js';
import type { InstrumentResult, PatientDemographics } from '../types.js';

// =============================================================================
// Patient history (BC-6000) — a local MySQL copy of who each sample belonged
// to and what the analyzer measured on it.
//
// Two uses:
//   - a host query HMIS has no order for can still be answered with the
//     patient's demographics (sendDemographics), from an earlier poll/query
//     or from the retired middleware's tables;
//   - each query writes one JSON line to logs/history-<id>-<date>.log with
//     the patient's previous runs, for the lab to compare against.
//
// Everything here is best effort: a database that is down, slow or missing
// never delays or breaks the reply to the analyzer (see timed()).
//
// Ported from the production bundle; SQL text and log messages are kept
// byte-identical to it.
// =============================================================================

export type HistoryConfig = AnalyzerConfig['history'];

/** A run is one sample's values that arrived within this gap of each other. */
const RUN_GAP_MS = 120_000;
/** How long to wait before trying an unavailable database again. */
const RETRY_MS = 60_000;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS patient_sample (
     sample_id   VARCHAR(40) NOT NULL PRIMARY KEY,
     uhid        VARCHAR(40) NULL,
     first_name  VARCHAR(80) NULL,
     middle_name VARCHAR(80) NULL,
     last_name   VARCHAR(80) NULL,
     sex         CHAR(1)     NULL,
     birth_date  CHAR(8)     NULL,
     source      VARCHAR(10) NOT NULL,
     ordered_at  DATETIME    NULL,
     updated_at  DATETIME    NOT NULL,
     KEY ix_uhid (uhid)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8`,
  `CREATE TABLE IF NOT EXISTS cbc_result (
     id         BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
     sample_id  VARCHAR(40)  NOT NULL,
     test_code  VARCHAR(40)  NOT NULL,
     value      VARCHAR(60)  NULL,
     raw_value  VARCHAR(200) NULL,
     unit       VARCHAR(30)  NULL,
     flag       VARCHAR(20)  NULL,
     run_at     DATETIME     NOT NULL,
     source     VARCHAR(10)  NOT NULL,
     UNIQUE KEY ux_run (sample_id, test_code, run_at),
     KEY ix_sample_run (sample_id, run_at)
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8`,
  `CREATE TABLE IF NOT EXISTS sync_state (
     name  VARCHAR(60) NOT NULL PRIMARY KEY,
     value VARCHAR(40) NOT NULL
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8`,
];

// Retention: no patient keeps more than N CBC results (one result = one
// sample's cbc_result rows; a patient = patient_sample.uhid). Older samples'
// cbc_result rows go; their patient_sample rows stay, because a re-run of an
// old barcode is still answered from them. Samples without a uhid are never
// touched. The oldest are picked once into a numbered temp table, then
// deleted RETENTION_BATCH samples (~60 rows each) per statement, joined
// through ix_sample_run, so each statement is short and locks only the rows
// it deletes.
//
// It runs READ COMMITTED (the caller's level is put back at the end): under
// the default REPEATABLE READ the ranking read share-locked every
// patient_sample row it read, and on 2026-12-13 05:04 and 05:09 the live
// connector's patient writes timed out behind it. The first version deleted
// with `WHERE sample_id IN (SELECT … tmp) LIMIT 10000`, which MySQL ran as a
// full scan of cbc_result per batch: ~20 s a batch over 6.7M rows.
//
// The same SQL is in scripts/cbc-retention.sql for applying by hand — keep the
// two identical (test/cbc-retention.test.ts compares them).
export const RETENTION_PROC = 'cbc_retention_keep4';
export const RETENTION_EVENT = 'ev_cbc_retention';
/** Samples (tubes) per DELETE statement. */
export const RETENTION_BATCH = 200;

export const RETENTION_PROCEDURE_SQL = `CREATE PROCEDURE ${RETENTION_PROC}(IN keep_n INT)
main: BEGIN
  DECLARE lo INT DEFAULT 1;
  DECLARE hi INT DEFAULT 0;
  DECLARE old_iso VARCHAR(40);
  IF keep_n IS NULL OR keep_n < 1 THEN LEAVE main; END IF;
  SET old_iso = @@SESSION.transaction_isolation;
  SET SESSION transaction_isolation = 'READ-COMMITTED';
  DROP TEMPORARY TABLE IF EXISTS tmp_cbc_old;
  CREATE TEMPORARY TABLE tmp_cbc_old (seq INT NOT NULL AUTO_INCREMENT PRIMARY KEY, sample_id VARCHAR(40) NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8
    SELECT sample_id FROM (
      SELECT r.sample_id,
             ROW_NUMBER() OVER (PARTITION BY p.uhid ORDER BY MAX(r.run_at) DESC, r.sample_id DESC) AS rn
        FROM cbc_result r JOIN patient_sample p ON p.sample_id = r.sample_id
       WHERE p.uhid IS NOT NULL AND p.uhid <> ''
       GROUP BY p.uhid, r.sample_id
    ) ranked WHERE rn > keep_n;
  SELECT IFNULL(MAX(seq), 0) INTO hi FROM tmp_cbc_old;
  WHILE lo <= hi DO
    DELETE r FROM cbc_result r JOIN tmp_cbc_old t ON t.sample_id = r.sample_id
     WHERE t.seq BETWEEN lo AND lo + ${RETENTION_BATCH - 1};
    SET lo = lo + ${RETENTION_BATCH};
  END WHILE;
  DROP TEMPORARY TABLE IF EXISTS tmp_cbc_old;
  SET SESSION transaction_isolation = old_iso;
END`;

export const retentionEventSql = (keep: number) =>
  `CREATE EVENT IF NOT EXISTS ${RETENTION_EVENT} ON SCHEDULE EVERY 1 DAY STARTS (TIMESTAMP(CURRENT_DATE, '02:30:00') + INTERVAL 1 DAY) DO CALL ${RETENTION_PROC}(${Math.trunc(keep)})`;

/** Legacy counts (WBC, PLT, the absolute "#" counts) were stored x1000. */
const LEGACY_SCALED = "(test_ID IN ('WBC','PLT') OR test_ID LIKE '%#')";
const LEGACY_NUMERIC = "results REGEXP '^-?[0-9]+(\\\\.[0-9]+)?$'";

export interface HistoryPatient {
  patientId: string | null;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  sex: 'M' | 'F' | null;
  birthDate: string | null;
  /** 'hmis' or 'legacy' — which side wrote the row. */
  source: string;
}

export interface PreviousRun {
  sampleId: string;
  runAt: Date;
  source: string;
  values: { testCode: string; value: string | null; unit: string | null; flag: string | null }[];
}

type MysqlPromise = typeof import('mysql2/promise');
type CreatePool = (opts: PoolOptions) => Pool;

// mysql2 is an optional dependency (loaded the way autocertify loads
// oracledb), so a site without it still starts — history just stays off.
let mysqlModule: MysqlPromise | null = null;
async function loadMysql(): Promise<MysqlPromise> {
  if (mysqlModule) return mysqlModule;
  try {
    const mod = (await import('mysql2/promise')) as unknown as { default?: MysqlPromise } & MysqlPromise;
    mysqlModule = mod.default ?? mod;
  } catch {
    throw new Error('Patient history needs the "mysql2" package, which is not installed. Run: npm install mysql2');
  }
  return mysqlModule;
}

export class PatientHistory {
  private pool: Pool | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private ready: Promise<boolean> | null = null;
  private syncing = false;
  private stopped = false;
  private failures = 0;

  constructor(
    private readonly opts: HistoryConfig,
    private readonly log: Logger,
    /** Tests: a stand-in for mysql2's createPool. */
    private readonly createPoolFn?: CreatePool,
    /** Tests: a shorter retry than RETRY_MS. */
    private readonly retryMs: number = RETRY_MS,
  ) {}

  start(): void {
    this.stopped = false;
    this.tryStart();
  }

  /** Open the database, retrying every RETRY_MS until it answers. The first
   *  attempt runs while the connector is still starting every analyzer, and
   *  on 2026-12-07 (17:37 and 19:15) its 5-second connect timed out under that
   *  load although MySQL answered in 50 ms — with no retry, history then
   *  stayed off until the next restart. */
  private tryStart(): void {
    this.ready = this.ensureSchema();
    void this.ready.then((ok) => {
      if (this.stopped) return;
      if (!ok) {
        this.retryTimer = setTimeout(() => this.tryStart(), this.retryMs);
        return;
      }
      if (!this.opts.legacy.database) return;
      void this.syncLegacy();
      if (this.opts.legacy.syncIntervalMs > 0) {
        this.syncTimer = setInterval(() => {
          void this.syncLegacy();
        }, this.opts.legacy.syncIntervalMs);
      }
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.syncTimer) clearInterval(this.syncTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.syncTimer = null;
    this.retryTimer = null;
    await this.pool?.end().catch(() => {});
  }

  private async openPool(): Promise<Pool> {
    if (this.pool) return this.pool;
    const create = this.createPoolFn ?? (await loadMysql()).createPool;
    this.pool = create({
      host: this.opts.host,
      port: this.opts.port,
      user: this.opts.user,
      password: this.opts.password,
      database: this.opts.database,
      connectionLimit: 4,
      connectTimeout: 5000,
      dateStrings: false,
      timezone: 'local',
    });
    return this.pool;
  }

  /** The pool, once start() has created it. Only called after isReady(). */
  private get db(): Pool {
    if (!this.pool) throw new Error('patient history pool is not open');
    return this.pool;
  }

  private async ensureSchema(): Promise<boolean> {
    try {
      const pool = await this.openPool();
      for (const sql of SCHEMA) await pool.query(sql);
      await this.ensureRetention(pool);
      this.log.info({ database: this.opts.database, attempts: this.failures + 1 }, 'patient history ready');
      this.failures = 0;
      return true;
    } catch (err) {
      this.failures++;
      // Loud once, then quietly every retry — a database that is down stays
      // visible without filling the log every minute.
      const level = this.failures === 1 || this.failures % 30 === 0 ? 'error' : 'debug';
      this.log[level](
        { err: errText(err), database: this.opts.database, attempts: this.failures, retryInMs: this.retryMs },
        'patient history unavailable — the sample query answers without it; retrying',
      );
      return false;
    }
  }

  /** The daily keep-N-results job. Best effort like everything here: no
   *  routine/EVENT privilege or event_scheduler OFF is a warning, never a
   *  reason for history not to start. retentionKeep 0 = off (drops the event). */
  private async ensureRetention(pool: Pool): Promise<void> {
    const keep = this.opts.retentionKeep ?? 4;
    try {
      if (keep <= 0) {
        await pool.query(`DROP EVENT IF EXISTS ${RETENTION_EVENT}`);
        return;
      }
      await pool.query(`DROP PROCEDURE IF EXISTS ${RETENTION_PROC}`);
      await pool.query(RETENTION_PROCEDURE_SQL);
      await pool.query(retentionEventSql(keep));
      // IF NOT EXISTS keeps an old event as it is — carry a changed keep
      // count into it without moving its schedule.
      await pool.query(`ALTER EVENT ${RETENTION_EVENT} DO CALL ${RETENTION_PROC}(${Math.trunc(keep)})`);
    } catch (err) {
      this.log.warn(
        { err: errText(err), keep },
        'patient history: could not set up the daily CBC retention job (needs CREATE ROUTINE + EVENT privileges and event_scheduler=ON) — old results are not trimmed',
      );
    }
  }

  private async isReady(): Promise<boolean> {
    return this.ready ? this.ready : false;
  }

  /** Copy new rows from the retired middleware's tables (watermarked). */
  async syncLegacy(): Promise<void> {
    if (this.syncing || !(await this.isReady())) return;
    this.syncing = true;
    const db = '`' + this.opts.legacy.database.replace(/`/g, '') + '`';
    const t0 = Date.now();
    const rows: Record<string, number> = {};
    try {
      for (const table of ['order_data_old', 'order_data']) rows[table] = await this.importPatients(db, table);
      for (const table of ['equipment_data_old', 'equipment_data']) rows[table] = await this.importResults(db, table);
      this.log.info({ rows, ms: Date.now() - t0 }, 'patient history: legacy rows copied');
    } catch (err) {
      this.log.error({ err: errText(err), rows }, 'patient history: legacy copy failed — will retry on the next sync');
    } finally {
      this.syncing = false;
    }
  }

  private async importPatients(db: string, table: string): Promise<number> {
    const since = await this.watermark(`legacy.${table}`);
    const [tops] = await this.db.query<RowDataPacket[]>(
      `SELECT MAX(DateInserted) AS top FROM ${db}.${table} WHERE equipmentCode = ? AND DateInserted > ?`,
      [this.opts.legacy.equipmentCode, since],
    );
    const top = tops[0]?.top as Date | null | undefined;
    if (!top) return 0;
    const [res] = await this.db.query<ResultSetHeader>(
      `INSERT INTO patient_sample (sample_id, uhid, first_name, middle_name, last_name, sex, birth_date, source, ordered_at, updated_at)
       SELECT UPPER(TRIM(SampleID)), NULLIF(TRIM(mrn), ''), NULLIF(TRIM(FName), ''), NULLIF(TRIM(MName), ''), NULLIF(TRIM(LName), ''),
              CASE UPPER(TRIM(Gender)) WHEN '1' THEN 'M' WHEN '2' THEN 'F' WHEN 'M' THEN 'M' WHEN 'F' THEN 'F'
                   WHEN 'MALE' THEN 'M' WHEN 'FEMALE' THEN 'F' ELSE NULL END,
              NULLIF(TRIM(DOB), ''), 'legacy', ordereddate, DateInserted
         FROM ${db}.${table}
        WHERE equipmentCode = ? AND DateInserted > ? AND DateInserted <= ? AND TRIM(SampleID) <> ''
        ORDER BY DateInserted
       ON DUPLICATE KEY UPDATE
         uhid        = IF(patient_sample.source = 'legacy', VALUES(uhid), patient_sample.uhid),
         first_name  = IF(patient_sample.source = 'legacy', VALUES(first_name), patient_sample.first_name),
         middle_name = IF(patient_sample.source = 'legacy', VALUES(middle_name), patient_sample.middle_name),
         last_name   = IF(patient_sample.source = 'legacy', VALUES(last_name), patient_sample.last_name),
         sex         = IF(patient_sample.source = 'legacy', VALUES(sex), patient_sample.sex),
         birth_date  = IF(patient_sample.source = 'legacy', VALUES(birth_date), patient_sample.birth_date),
         ordered_at  = IF(patient_sample.source = 'legacy', VALUES(ordered_at), patient_sample.ordered_at),
         updated_at  = IF(patient_sample.source = 'legacy', VALUES(updated_at), patient_sample.updated_at)`,
      [this.opts.legacy.equipmentCode, since, top],
    );
    await this.setWatermark(`legacy.${table}`, top);
    return affected(res);
  }

  private async importResults(db: string, table: string): Promise<number> {
    const since = await this.watermark(`legacy.${table}`);
    const [tops] = await this.db.query<RowDataPacket[]>(
      `SELECT MAX(dateinserted) AS top FROM ${db}.${table} WHERE equipment_id = ? AND dateinserted > ?`,
      [this.opts.legacy.equipmentId, since],
    );
    const top = tops[0]?.top as Date | null | undefined;
    if (!top) return 0;
    const unscaled = "TRIM(TRAILING '.' FROM TRIM(TRAILING '0' FROM CAST(CAST(results AS DECIMAL(24,6)) / 1000 AS CHAR)))";
    const [res] = await this.db.query<ResultSetHeader>(
      `INSERT IGNORE INTO cbc_result (sample_id, test_code, value, raw_value, unit, flag, run_at, source)
       SELECT UPPER(TRIM(sample_ID)), TRIM(test_ID),
              IF(${LEGACY_SCALED} AND ${LEGACY_NUMERIC}, ${unscaled}, results),
              results, NULL, NULLIF(NULLIF(TRIM(alaram), '.'), ''), dateinserted, 'legacy'
         FROM ${db}.${table}
        WHERE equipment_id = ? AND dateinserted > ? AND dateinserted <= ?
          AND TRIM(sample_ID) <> '' AND TRIM(test_ID) <> ''`,
      [this.opts.legacy.equipmentId, since, top],
    );
    await this.setWatermark(`legacy.${table}`, top);
    return affected(res);
  }

  private async watermark(name: string): Promise<Date> {
    const [rows] = await this.db.query<RowDataPacket[]>('SELECT value FROM sync_state WHERE name = ?', [name]);
    const v = rows[0]?.value as string | undefined;
    return v ? new Date(v) : new Date(0);
  }

  private async setWatermark(name: string, at: Date): Promise<void> {
    await this.db.query('INSERT INTO sync_state (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)', [name, at.toISOString()]);
  }

  /** Remember who a sample belongs to (from an HMIS poll or query). Never throws. */
  async recordPatient(sampleId: string, patient: PatientDemographics | null | undefined): Promise<void> {
    if (!patient || !(await this.isReady())) return;
    if (!patient.patientId && !patient.firstName && !patient.lastName) return;
    try {
      await this.db.query(
        `INSERT INTO patient_sample (sample_id, uhid, first_name, middle_name, last_name, sex, birth_date, source, ordered_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'hmis', NULL, NOW())
         ON DUPLICATE KEY UPDATE uhid = VALUES(uhid), first_name = VALUES(first_name), middle_name = VALUES(middle_name),
           last_name = VALUES(last_name), sex = VALUES(sex), birth_date = VALUES(birth_date), source = 'hmis', updated_at = NOW()`,
        [
          sampleKey(sampleId),
          patient.patientId || null,
          patient.firstName || null,
          patient.middleName || null,
          patient.lastName || null,
          patient.sex === 'M' || patient.sex === 'F' ? patient.sex : null,
          patient.birthDate || null,
        ],
      );
    } catch (err) {
      this.log.warn({ err: errText(err), sampleId }, 'patient history: could not record the patient');
    }
  }

  /** Keep the analyzer's values. Never throws. */
  async recordResults(results: InstrumentResult[], at: Date = new Date()): Promise<void> {
    const keep = results.filter((r) => r.sampleId && r.testCode);
    if (!keep.length || !(await this.isReady())) return;
    try {
      await this.db.query('INSERT IGNORE INTO cbc_result (sample_id, test_code, value, raw_value, unit, flag, run_at, source) VALUES ?', [
        keep.map((r) => [
          sampleKey(r.sampleId),
          r.testCode.slice(0, 40),
          (r.value ?? '').slice(0, 60) || null,
          (r.value ?? '').slice(0, 200) || null,
          r.unit ? r.unit.slice(0, 30) : null,
          r.abnormalFlag ? r.abnormalFlag.slice(0, 20) : null,
          parseRunAt(r.completedAt) ?? at,
          'machine',
        ]),
      ]);
    } catch (err) {
      this.log.warn({ err: errText(err), sampleId: keep[0]!.sampleId }, 'patient history: could not record the results');
    }
  }

  /** Who the sample belongs to, or null (unknown, not ready, slow, failed). */
  async findPatient(sampleId: string): Promise<HistoryPatient | null> {
    if (!(await this.isReady())) return null;
    const rows = await this.timed(
      this.db.query<RowDataPacket[]>('SELECT * FROM patient_sample WHERE sample_id = ?', [sampleKey(sampleId)]).then(([r]) => r),
      'findPatient',
    );
    const row = rows?.[0];
    if (!row) return null;
    return {
      patientId: row.uhid ?? null,
      firstName: row.first_name ?? null,
      middleName: row.middle_name ?? null,
      lastName: row.last_name ?? null,
      sex: row.sex === 'M' || row.sex === 'F' ? row.sex : null,
      birthDate: row.birth_date ?? null,
      source: String(row.source),
    };
  }

  /** The patient's most recent runs on OTHER samples, newest first. */
  async previousRuns(uhid: string, excludeSampleId: string, max = 2): Promise<PreviousRun[]> {
    if (!uhid || !(await this.isReady())) return [];
    const rows = await this.timed(
      this.db
        .query<RowDataPacket[]>(
          `SELECT r.sample_id, r.test_code, r.value, r.unit, r.flag, r.run_at, r.source
             FROM cbc_result r JOIN patient_sample p ON p.sample_id = r.sample_id
            WHERE p.uhid = ? AND r.sample_id <> ?
            ORDER BY r.run_at DESC
            LIMIT 600`,
          [uhid, sampleKey(excludeSampleId)],
        )
        .then(([r]) => r),
      'previousRuns',
    );
    return groupRuns(rows ?? [], max);
  }

  /** Race a lookup against queryTimeoutMs: the analyzer is waiting. */
  private async timed<T>(work: Promise<T>, what: string): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<null>((res) => {
      timer = setTimeout(() => res(null), this.opts.queryTimeoutMs);
    });
    try {
      const out = await Promise.race([work, timeout]);
      if (out === null) this.log.warn({ what, ms: this.opts.queryTimeoutMs }, 'patient history lookup timed out — answering without it');
      return out;
    } catch (err) {
      this.log.warn({ err: errText(err), what }, 'patient history lookup failed — answering without it');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Rows newest first → runs: a new run starts at a new sample or a gap > 2 min. */
function groupRuns(rows: RowDataPacket[], max: number): PreviousRun[] {
  const runs: PreviousRun[] = [];
  let cur: PreviousRun | null = null;
  let last = 0;
  for (const row of rows) {
    const at = row.run_at instanceof Date ? row.run_at : new Date(String(row.run_at));
    const sampleId = String(row.sample_id);
    if (!cur || cur.sampleId !== sampleId || last - at.getTime() > RUN_GAP_MS) {
      if (runs.length === max) break;
      cur = { sampleId, runAt: at, source: String(row.source), values: [] };
      runs.push(cur);
    }
    last = at.getTime();
    const testCode = String(row.test_code);
    if (!cur.values.some((v) => v.testCode === testCode)) {
      cur.values.push({ testCode, value: row.value ?? null, unit: row.unit ?? null, flag: row.flag ?? null });
    }
  }
  return runs;
}

/** completedAt as received: YYYYMMDDHHMM[SS] (local) or anything Date parses. */
function parseRunAt(s: string | null | undefined): Date | null {
  if (!s) return null;
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/.exec(s);
  const d = m ? new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0)) : new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

const sampleKey = (s: string) => s.trim().toUpperCase().slice(0, 40);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const affected = (r: ResultSetHeader) => Number(r.affectedRows ?? 0);
