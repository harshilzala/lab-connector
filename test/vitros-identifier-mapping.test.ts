import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type AnalyzerConfig } from '../src/config.js';
import { toLisResultRows } from '../src/mapping/mapper.js';
import { assayKey } from '../src/codec/astm/dialects.js';
import { AnalyzerRuntime } from '../src/session/orchestrator.js';
import type { HmisClient } from '../src/hmis/client.js';
import type { HmisResultUpload, MirthAcknowledgeItem, OrderDownload } from '../src/types.js';

// =============================================================================
// VITROS (ECV006) identifier mapping, checked 2026-12-07 against the legacy
// middleware's equipment_parameter_mapping (VITROS code → labServiceId) and
// the HMIS pending rows 2026-11-25..12-07. Four gaps, pinned here:
//
//   1. Albumin 303 on TWO investigations (Total Protein panel parameter 1293
//      and Albumin-Serum) was held as "ambiguous" — 9 samples never got
//      albumin. Different labResultIds = the analyte ordered twice: fill both.
//      The SAME labResultId twice stays ambiguous (the ZHPN001 WBC case).
//   2. iPTH: HMIS "070", VITROS assay 085 — never filed (10 orders).
//   3. Apo B/A1 ratio (lsid 1844): its "Apo_A1"/"Apo_B1" rows are filled from
//      506/507 (testCodeCopies) besides their own services.
//   4. The host-query reply ignored orderPoll.excludeTestCodes, so VITROS-2
//      was programmed 991 and both got "612"/"Apo_*".
//
//   npx tsx test/vitros-identifier-mapping.test.ts [config.json]
// =============================================================================

const G = '\x1b[32m✓\x1b[0m';
const quiet = { child: () => quiet, info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} } as never;
const CONFIG = process.argv[2] ?? 'config.json';
const loaded = (await loadConfig(CONFIG)) as unknown as { config?: { analyzers: AnalyzerConfig[] }; analyzers?: AnalyzerConfig[] };
const analyzers = (loaded.config ?? loaded).analyzers!;
const v1 = analyzers.find((a) => a.id === 'vitros-5600');
const v2 = analyzers.find((a) => a.id === 'vitros-4600');
// Site replay: it needs this site's two VITROS analyzers in the local
// config.json. Those are lab-floor artefacts (patient barcodes) kept out of the
// repo, so skip rather than fail when running anywhere but the site PC — the
// same convention as the bc6000 replay.
if (!v1 || !v2) {
  console.log(`SKIP: vitros-5600 / vitros-4600 are not in ${CONFIG} — site replay test`);
  process.exit(0);
}

const BARCODE = 'ZV2612030073';
const row = (identifier: string, labResultId: number, labServiceId: number, parameterId: number | null): MirthAcknowledgeItem =>
  ({ sampleID: BARCODE, identifier, labResultId, labServiceId, parameterId, equipmentId: 57516098, ipAddress: '10.14.16.53', portNo: '4001', isTransmitted: false }) as MirthAcknowledgeItem;
const upload = (results: Array<[string, string]>): HmisResultUpload =>
  ({
    barcode: BARCODE, eqCode: 'ECV006', equipmentId: 57516098, isQc: false,
    results: results.map(([testCode, value]) => ({ sampleId: BARCODE, testCode, value, unit: null, referenceRange: null, abnormalFlag: null, status: 'F', completedAt: null, instrument: null })),
  }) as unknown as HmisResultUpload;
const join_ = (a: AnalyzerConfig, u: HmisResultUpload, rows: MirthAcknowledgeItem[]) =>
  toLisResultRows(u, rows, assayKey(a.astm.dialect), a.testCodeAliases, a.ignoreTestCodes, a.testCodeScale, a.allowTestCodes,
    a.excludeIdentifiers, a.excludeParameterIds, a.testValueMap, a.testCodeDecimals, a.fixedParameters, a.testCodeCopies);
const filed = (j: ReturnType<typeof join_>) => j.rows.map((r) => `${r.identifier}@${r.labResultId}=${r.resultValue}`).sort();

console.log('\n[1] Albumin 303 on two investigations fills both');
{
  // ZV2612030073, 2026-12-03: Total Protein panel (96564097, param 1293) + Albumin-Serum (96564102).
  const rows = [row('303', 96564097, 117, 1293), row('301', 96564097, 117, 1292), row('303', 96564102, 14, null)];
  for (const a of [v1, v2]) {
    const j = join_(a, upload([['303', '3.9'], ['301', '7.1']]), rows);
    assert.deepEqual(j.ambiguous, [], `${a.id}: nothing ambiguous`);
    assert.deepEqual(filed(j), ['301@96564097=7.1', '303@96564097=3.9', '303@96564102=3.9'], `${a.id}: ${filed(j)}`);
    assert.equal(j.matched.length, 3, 'all three rows acknowledged');
  }
  console.log(`  ${G} 303 → panel 96564097 (param 1293) AND Albumin-Serum 96564102, on both VITROS`);

  const same = [row('303', 96564097, 117, 1293), row('303', 96564097, 117, 1424)];
  const j = join_(v1, upload([['303', '3.9']]), same);
  assert.deepEqual(j.ambiguous, ['303'], 'two parameters of ONE investigation stay ambiguous');
  assert.equal(j.rows.length, 0);
  console.log(`  ${G} 303 on two parameters of the same labResultId is still held (ambiguous)`);
}

console.log('\n[2] iPTH: VITROS 085 files into HMIS 070');
for (const a of [v1, v2]) {
  const j = join_(a, upload([['085', '42.8']]), [row('070', 96557507, 4725, null)]);
  assert.deepEqual(filed(j), ['070@96557507=42.8'], `${a.id}: ${filed(j)}`);
}
console.log(`  ${G} 085 → 070 (lsid 4725) on both VITROS`);

console.log('\n[3] Apo A1 / B: own services AND the B/A1 ratio rows');
for (const a of [v1, v2]) {
  const rows = [row('506', 900001, 1845, null), row('507', 900002, 1846, null), row('Apo_A1', 900003, 1844, 6793), row('Apo_B1', 900003, 1844, 6794), row('Apo_AB', 900003, 1844, 6795)];
  const j = join_(a, upload([['506', '1.06'], ['507', '0.89']]), rows);
  assert.deepEqual(filed(j), ['506@900001=1.06', '507@900002=0.89', 'Apo_A1@900003=1.06', 'Apo_B1@900003=0.89'], `${a.id}: ${filed(j)}`);
  // A tube ordered for the ratio only.
  const only = join_(a, upload([['506', '1.06'], ['507', '0.89']]), rows.slice(2));
  assert.deepEqual(filed(only), ['Apo_A1@900003=1.06', 'Apo_B1@900003=0.89'], `${a.id} ratio only: ${filed(only)}`);
  assert.deepEqual(only.unmatched, []);
}
console.log(`  ${G} 506 → 506 + Apo_A1, 507 → 507 + Apo_B1; a ratio-only tube still fills Apo_A1/Apo_B1`);

console.log('\n[4] Host-query reply honours orderPoll.excludeTestCodes');
async function reply(a: AnalyzerConfig, ids: string[]): Promise<string[] | null> {
  const dir = mkdtempSync(join(tmpdir(), 'lab-vitros-map-'));
  const data = ids.map((eqIdntifier, i) => ({ SampleID: BARCODE, eqIdntifier, equipmentCode: 'ECV006', equipmentId: 57516098, labResultId: 96000000 + i, labServiceId: 1, parameterId: null, ipAddress: '10.14.16.53', portNo: '4001' }));
  const hmis = {
    async getPending() { return { status: 'success', data }; },
    async acknowledge() {},
    async postResults() { return { status: 'success', message: 'ok', successData: [], filed: 0 }; },
  } as unknown as HmisClient;
  const rt = new AnalyzerRuntime({ ...a, history: { ...a.history, enabled: false } } as AnalyzerConfig, hmis, dir, quiet);
  const inner = rt as unknown as { answerQuery(q: { sampleId: string }): Promise<void>; link: { sendOrders(o: OrderDownload[]): Promise<void> } };
  let sent: string[] | null = null;
  inner.link.sendOrders = async (orders) => { sent = orders.length ? orders.flatMap((o) => o.testCodes) : []; };
  await inner.answerQuery({ sampleId: BARCODE });
  rmSync(dir, { recursive: true, force: true });
  return sent;
}
{
  const s2 = await reply(v2, ['981', '612', '991', '506', '507', 'Apo_A1', 'Apo_B1', 'Apo_AB', '070']);
  assert.ok(s2, 'VITROS-2 got a reply');
  for (const bad of ['612', '991', 'Apo_A1', 'Apo_B1', 'Apo_AB']) assert.ok(!s2!.includes(bad), `VITROS-2 must not be sent ${bad}: ${s2}`);
  for (const good of ['981', '506', '507', '070', '085']) assert.ok(s2!.includes(good), `VITROS-2 must be sent ${good}: ${s2}`);
  console.log(`  ${G} VITROS-2 is sent ${s2!.join(',')}`);

  const s1 = await reply(v1, ['991', '612', 'Apo_AB', '070']);
  assert.deepEqual([...s1!].sort(), ['070', '085', '543', '991'].sort(), `VITROS-1: ${s1}`);
  console.log(`  ${G} VITROS-1 is sent ${s1!.join(',')} (hsCRP 991→543 and iPTH 070→085 kept)`);

  const none = await reply(v1, ['612', 'Apo_AB']);
  assert.deepEqual(none, [], `only excluded codes → empty download, got ${none}`);
  console.log(`  ${G} a tube with only excluded codes gets the empty "no work" download`);
}

console.log('\nvitros-identifier-mapping: all checks passed\n');
