// =============================================================================
// Mindray BC-6200 (via LabXpert) — replay of the legacy interface's own wire.
//
// The frames in test/fixtures/bc6200-capture.json are taken verbatim from
// C:\lab\old\BC6200\BC6200.txt (the retired Lab Integration.exe, MachineID 524,
// Aug–Dec 2026) — only PID-3 / PID-5 are replaced. Each set is what LabXpert
// sent and what the legacy LIS answered:
//
//   diff   ORM RF → ORR (named patient, CBC+DIFF)  → ORU CBC+DIFF → ACK
//   cbc    ORM RF → ORR (Test Mode CBC)            → ORU CBC      → ACK
//   smear  ORM RF → ORR (no patient: "^Smear")     → ORU CBC+DIFF+RET, with
//          bare LFs inside an ST value (AuditMessages)                → ACK
//   ret    ORM RF → ORR                            → ORU with RET values → ACK
//   stars  ORU with "****" (withheld) LYM/MON values → ACK
//
// Pinned here, through the SAME link and join the orchestrator runs, with the
// bc6200 block of config.json (profile mindray-bc6200, equipment EC011):
//
//   1. every query is answered ORR^O02 exactly as the legacy LIS did, from
//      MSA onward (MSH differs by design: real timestamp and control id);
//   2. every ORU is ACKed MSA|AA|<its control id>, as the legacy ACK;
//   3. the parsed values file into the HMIS EC011 rows (identifiers and
//      parameterIds as the live /mirth/pending returns them for EC011): the
//      22 CBC rows minus the two text rows, RET under the OBX-3.1 codes,
//      RDW-CV into "RDWC", nothing scaled, nothing outside the allow-list,
//      the "****" placeholders never filed, the peripheral-smear rows
//      (parameterIds 2166 / 2152 / 2162) never filed into.
//   4. optional: with the capture present, the last few MB of it are replayed
//      end to end (BC6200_CORPUS_MB, default 6; 0 = skip).
//
// Run: npx tsx test/bc6200-replay.test.ts   (npm run bc6200)
// =============================================================================
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, openSync, readFileSync, readSync, fstatSync, closeSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createProtocolLink } from '../src/codec/index.js';
import { wrapMllp } from '../src/codec/hl7/mllp.js';
import { keepInterfacedResults, toLisResultRows, toResultUploads, interfacedCodeFilter } from '../src/mapping/mapper.js';
import { logger } from '../src/logger.js';
import type { MirthAcknowledgeItem, ParsedMessage } from '../src/types.js';

const root = resolve(import.meta.dirname, '..');
let failures = 0;
const check = (ok: boolean, msg: string, detail?: unknown) => {
  console.log(`${ok ? '✓' : '✗'} ${msg}${!ok && detail !== undefined ? `\n    ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
};

// ---- the analyzer block, resolved through the schema + profile --------------
// The same block as config.json (minus history), so the test does not depend
// on the local, gitignored config.
const dir = mkdtempSync(join(tmpdir(), 'bc6200-'));
const cfgPath = join(dir, 'config.json');
writeFileSync(
  cfgPath,
  JSON.stringify({
    spoolDir: join(dir, 'spool'),
    hmis: { baseUrl: 'http://127.0.0.1:9' },
    analyzers: [
      {
        id: 'bc6200',
        profile: 'mindray-bc6200',
        equipmentCode: 'EC011',
        equipmentId: 17754021,
        transport: { type: 'tcp', mode: 'server', host: '127.0.0.1', port: 13010 },
        testCodeAliases: { 'RDW-CV': 'RDWC', 'RET#': '14196-0', 'RET%': '4679', RHE: '10043', IPF: '10041' },
      },
    ],
  }),
);
const analyzer = loadConfig(cfgPath).analyzers.find((a) => a.id === 'bc6200')!;
check(analyzer.hl7.queryStyle === 'mindray-orm' && analyzer.hostQuery && analyzer.sendDemographics, 'profile: mindray-orm host query, demographics on');

// ---- fixture -----------------------------------------------------------------
interface Frame { set: string; barcode: string; at: string; dir: 'IN' | 'OUT'; type: string; msg: string }
const frames = (JSON.parse(readFileSync(resolve(root, 'test/fixtures/bc6200-capture.json'), 'utf8')) as { frames: Frame[] }).frames;
const frame = (set: string, type: string) => {
  const f = frames.find((x) => x.set === set && x.type === type);
  if (!f) throw new Error(`fixture has no ${type} for ${set}`);
  return f;
};
const segsOf = (text: string) => text.split('\r').filter(Boolean);

// ---- a link on a fake transport ------------------------------------------------
class FakeTransport extends EventEmitter {
  readonly kind = 'tcp' as const;
  readonly describe = 'fake://bc6200';
  connected = true;
  writes: Buffer[] = [];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async write(d: Buffer): Promise<void> {
    this.writes.push(d);
  }
}
const tick = () => new Promise((r) => setImmediate(r));
const unwrap = (b: Buffer) => b.toString('utf8').replace(/^\x0b/, '').replace(/\x1c\r$/, '');

async function newLink() {
  const t = new FakeTransport();
  const link = createProtocolLink(analyzer, t as never, logger) as unknown as EventEmitter & {
    start(): Promise<void>;
    sendOrders(o: unknown[]): Promise<void>;
  };
  const got: ParsedMessage[] = [];
  link.on('message', (m: ParsedMessage) => got.push(m));
  link.on('error', () => {});
  await link.start();
  return { t, link, got };
}

/** A birth date that makes the patient `age` today (the legacy Age OBX). */
function birthDateForAge(age: number): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() - age);
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

// HMIS CBC service 3141 as EC011's pending rows name it (parameterIds from
// GET /mirth/pending?eqCode=EC011, 2026-12-13: all 237 CBC samples there carry
// exactly these 22 rows; the 10 complete Reticulocyte samples the 4 RET rows).
const CBC_ROWS: Array<[identifier: string, parameterId: number]> = [
  ['WBC', 2123], ['RBC', 2124], ['HGB', 2130], ['HCT', 2131], ['MCV', 2127], ['MCH', 2129], ['MCHC', 2128],
  ['RDWC', 2122], ['PLT', 2168], ['MPV', 6193], ['NEU%', 2143], ['LYM%', 2144], ['MON%', 2146], ['EOS%', 2145],
  ['BAS%', 2147], ['NEU#', 6960], ['LYM#', 6961], ['EOS#', 6962], ['IMG%', 12524], ['NRBC%', 12525],
  ['SpecialistMessages', 7056], ['Remark', 7237],
];
const RET_ROWS: Array<[string, number]> = [['14196-0', 13932], ['4679', 5696], ['10043', 5459], ['10041', 8596]];
// The group CBC service's peripheral-smear rows — a count must never file here.
const SMEAR_ROWS: Array<[string, number]> = [['WBC', 2166], ['RBC', 2152], ['PLATELET', 2162]];

function rowsFor(barcode: string, withRet: boolean): MirthAcknowledgeItem[] {
  const mk = (labServiceId: number, labResultId: number) => ([identifier, parameterId]: [string, number]): MirthAcknowledgeItem => ({
    sampleID: barcode, equipmentId: 17754021, identifier, ipAddress: '10.11.100.101', isTransmitted: false,
    labResultId, labServiceId, portNo: '4001', parameterId, resultType: 'PARAMETER',
  });
  return [
    ...CBC_ROWS.map(mk(3141, 9000001)),
    ...SMEAR_ROWS.map(mk(3141, 9000001)),
    ...(withRet ? RET_ROWS.map(mk(290, 9000002)) : []),
  ];
}

function file(set: string, withRet: boolean) {
  const oru = frame(set, 'ORU^R01');
  return newLink().then(async ({ t, got }) => {
    t.emit('data', wrapMllp(oru.msg));
    await tick();
    const msg = got[0];
    if (!msg) throw new Error(`${set}: ORU produced no message`);
    const upload = toResultUploads(analyzer, msg).find((u) => u.barcode === oru.barcode)!;
    const kept = keepInterfacedResults(upload, interfacedCodeFilter(analyzer)).upload;
    // The exact call the orchestrator makes (Orchestrator.joinRows).
    const join = toLisResultRows(
      kept, rowsFor(oru.barcode, withRet), undefined, analyzer.testCodeAliases, analyzer.ignoreTestCodes,
      analyzer.testCodeScale, analyzer.allowTestCodes, analyzer.excludeIdentifiers, analyzer.excludeParameterIds,
      analyzer.testValueMap, analyzer.testCodeDecimals, analyzer.fixedParameters, analyzer.testCodeCopies,
    );
    return { t, msg, upload, kept, join, oru };
  });
}

const valueOf = (oru: string, code: string) =>
  segsOf(oru).find((s) => s.startsWith('OBX|') && s.split('|')[3]!.split('^')[1] === code)?.split('|')[5];

// =============================================================================
// 1) queries → ORR^O02, as the legacy LIS answered
// =============================================================================
const QUERIES: Array<{ set: string; order: unknown | null }> = [
  {
    set: 'diff',
    // A 21-character name: the legacy reply is cut at 20 ("…PATELWAL").
    order: { testCodes: CBC_ROWS.map(([id]) => id), patient: { patientId: '10000000000001', firstName: 'RAMESHKUMAR', lastName: 'PATELWALA', sex: 'M', birthDate: birthDateForAge(29) } },
  },
  {
    set: 'cbc',
    // Only the count pending → Test Mode CBC (167 such replies in the capture).
    order: { testCodes: ['WBC', 'RBC', 'HGB', 'HCT', 'MCV', 'MCH', 'MCHC', 'RDWC', 'PLT', 'MPV'], patient: { patientId: '10000000000002', firstName: 'SITA', lastName: 'DEVI', sex: 'F', birthDate: birthDateForAge(24) } },
  },
  { set: 'smear', order: null },
];
for (const q of QUERIES) {
  const orm = frame(q.set, 'ORM^O01');
  const legacy = segsOf(frame(q.set, 'ORR^O02').msg);
  const { t, link, got } = await newLink();
  t.emit('data', wrapMllp(orm.msg));
  await tick();
  check(got.length === 1 && got[0]!.queries[0]?.sampleId === orm.barcode, `${q.set}: ORM^O01 RF read as a query for ${orm.barcode}`, got.map((g) => g.queries));
  check(t.writes.length === 0, `${q.set}: nothing sent before the order lookup`);
  await link.sendOrders(q.order ? [{ sampleId: orm.barcode, queryReply: true, ...(q.order as object) }] : []);
  const ours = segsOf(unwrap(t.writes[0]!));
  const ctl = segsOf(orm.msg)[0]!.split('|')[9];
  check(
    /^MSH\|\^~\\&\|LIS\|\|LabXpert\|Mindray\|\d{14}\|\|ORR\^O02\|\d+\|P\|2\.3\.1\|\|\|\|\|\|UNICODE$/.test(ours[0]!) && ours[0]!.split('|')[9] === ctl,
    `${q.set}: MSH ORR^O02, control id ${ctl} echoed`,
    ours[0],
  );
  const diff = legacy.slice(1).map((s, i) => [s, ours[i + 1]]).filter(([a, b]) => a !== b);
  check(diff.length === 0 && ours.length === legacy.length, `${q.set}: MSA…OBX|6 identical to the legacy reply (${legacy.length - 1} segments)`, diff);
}

// =============================================================================
// 2) results → ACK^R01 + the HMIS join
// =============================================================================
// The HMIS identifiers the allow-list can reach: each allowed code, through its alias.
const ALLOW = new Set(analyzer.allowTestCodes.map((c) => (analyzer.testCodeAliases[c] ?? c).toUpperCase()));
const TEXT_ROWS = new Set(['SPECIALISTMESSAGES', 'REMARK']);
const SMEAR_IDS = new Set(SMEAR_ROWS.map(([, p]) => p));

for (const [set, withRet] of [['diff', false], ['cbc', false], ['smear', true], ['ret', true], ['stars', true]] as const) {
  const { t, msg, upload, join, oru } = await file(set, withRet);
  const ctl = segsOf(oru.msg)[0]!.split('|')[9];
  const legacyAck = segsOf(frame(set, 'ACK^R01').msg);
  const ack = segsOf(unwrap(t.writes[0]!));
  check(
    ack[0]!.split('|')[8] === 'ACK^R01' && ack[1] === legacyAck[1] && legacyAck[1] === `MSA|AA|${ctl}`,
    `${set}: ORU ${ctl} ACKed "${ack[1]}" like the legacy LIS`,
    { ours: ack, legacy: legacyAck },
  );
  check(msg.results.every((r) => r.sampleId === oru.barcode), `${set}: every value carries OBR-3 ${oru.barcode}`);
  const nm = segsOf(oru.msg).filter((s) => /^OBX\|\d+\|NM\|/.test(s) && s.split('|')[5] !== '').length;
  check(msg.results.length === nm, `${set}: all ${nm} NM values parsed (ST/IS left out)`, msg.results.length);

  const byId = new Map(join.rows.map((r) => [String(r.identifier).toUpperCase(), r]));
  const filedCodes = join.rows.map((r) => r.identifier);
  check(join.rows.every((r) => !SMEAR_IDS.has(Number(r.parameterId))), `${set}: nothing filed into the smear rows 2166/2152/2162`);
  check(join.rows.every((r) => !TEXT_ROWS.has(String(r.identifier).toUpperCase())), `${set}: SpecialistMessages / Remark not filed (ST)`);
  check(join.unmatched.length === 0, `${set}: no allowed value left unmatched`, join.unmatched);
  check(join.scaled.length === 0, `${set}: no unit scaling`);
  check(upload.results.every((r) => r.value !== '****'), `${set}: "****" withheld values dropped at intake`);

  // Every filed value is exactly what the analyzer printed, under the right row.
  const expect: Array<[row: string, code: string]> = [
    ['WBC', 'WBC'], ['RBC', 'RBC'], ['HGB', 'HGB'], ['HCT', 'HCT'], ['MCV', 'MCV'], ['MCH', 'MCH'], ['MCHC', 'MCHC'],
    ['RDWC', 'RDW-CV'], ['PLT', 'PLT'], ['MPV', 'MPV'], ['NRBC%', 'NRBC%'],
    ['NEU%', 'NEU%'], ['LYM%', 'LYM%'], ['MON%', 'MON%'], ['EOS%', 'EOS%'], ['BAS%', 'BAS%'],
    ['NEU#', 'NEU#'], ['LYM#', 'LYM#'], ['EOS#', 'EOS#'], ['IMG%', 'IMG%'],
    ...(withRet ? ([['14196-0', 'RET#'], ['4679', 'RET%'], ['10043', 'RHE'], ['10041', 'IPF']] as Array<[string, string]>) : []),
  ];
  const wrong: string[] = [];
  for (const [row, code] of expect) {
    const sent = valueOf(oru.msg, code);
    const filed = byId.get(row.toUpperCase());
    if (sent === undefined || sent === '' || sent === '****') {
      if (filed) wrong.push(`${row}: filed ${filed.resultValue} though the analyzer sent ${sent ?? 'nothing'}`);
      continue;
    }
    if (!filed) wrong.push(`${row}: not filed (analyzer ${code}=${sent})`);
    else if (filed.resultValue !== sent) wrong.push(`${row}: filed ${filed.resultValue}, analyzer sent ${sent}`);
  }
  check(wrong.length === 0, `${set}: ${join.rows.length} rows filed, each with the analyzer's own value`, wrong);
  check(
    filedCodes.every((c) => ALLOW.has(String(c).toUpperCase())),
    `${set}: only allow-listed codes filed`,
    filedCodes.filter((c) => !ALLOW.has(String(c).toUpperCase())),
  );
}

// =============================================================================
// 3) optional corpus replay from the capture itself
// =============================================================================
const CAPTURE = 'C:/lab/old/BC6200/BC6200.txt';
const corpusMb = Number(process.env.BC6200_CORPUS_MB ?? 6);
if (corpusMb > 0 && existsSync(CAPTURE)) {
  const fd = openSync(CAPTURE, 'r');
  const size = fstatSync(fd).size;
  const n = Math.min(size, Math.round(corpusMb * 1024 * 1024));
  const buf = Buffer.alloc(n);
  readSync(fd, buf, 0, n, size - n);
  closeSync(fd);
  // Wire-log lines: "<ts>:<ip> : <port>: (R|S):<payload>"; a payload line that
  // carries a bare LF continues on the next, prefix-less line.
  const re = /^\S+ \S+ [AP]M:[\d.]+ : \d+: \((R|S)\):([\s\S]*)$/;
  const acc: Record<string, string> = { R: '', S: '' };
  const inbound: string[] = [];
  let last: string | null = null;
  for (let line of buf.toString('latin1').split('\n').slice(1)) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    const m = re.exec(line);
    if (m) [last, acc[m[1]!]] = [m[1]!, acc[m[1]!] + m[2]];
    else if (last) acc[last] += '\n' + line;
    else continue;
    const d = last!;
    for (;;) {
      const a = acc[d]!.indexOf('\x0b');
      const z = acc[d]!.indexOf('\x1c', a + 1);
      if (a < 0 || z < 0) break;
      if (d === 'R') inbound.push(acc[d]!.slice(a + 1, z));
      acc[d] = acc[d]!.slice(z + 1);
    }
  }
  const { t, link, got } = await newLink();
  let queries = 0, answered = 0, orus = 0, acked = 0, valued = 0, barcodeOk = 0;
  for (const m of inbound) {
    const type = segsOf(m)[0]!.split('|')[8];
    const ctl = segsOf(m)[0]!.split('|')[9];
    const before = t.writes.length;
    const nGot = got.length;
    t.emit('data', wrapMllp(m));
    await tick();
    if (type === 'ORM^O01') {
      queries++;
      await link.sendOrders([]);
      const r = t.writes.slice(before).map(unwrap).find((x) => x.includes('ORR^O02'));
      if (r && segsOf(r)[1] === `MSA|AA|${ctl}` && /OBX\|3\|IS\|08003\^Test Mode\^99MRC\|\|CBC\+DIFF\|/.test(r)) answered++;
    } else if (type === 'ORU^R01') {
      orus++;
      const a = t.writes.slice(before).map(unwrap).find((x) => x.includes('ACK^R01'));
      if (a && segsOf(a)[1] === `MSA|AA|${ctl}`) acked++;
      const p = got.slice(nGot).find((g) => g.results.length);
      if (p) valued++;
      const obr3 = segsOf(m).find((s) => s.startsWith('OBR|'))?.split('|')[3];
      if (p && obr3 && p.results.every((r) => r.sampleId === obr3)) barcodeOk++;
    }
  }
  console.log(`  corpus: last ${corpusMb} MB of the capture — ${queries} ORM, ${orus} ORU`);
  check(queries > 0 && answered === queries, `corpus: every ORM RF answered ORR^O02 MSA AA (${answered}/${queries})`);
  check(orus > 0 && acked === orus, `corpus: every ORU ACKed MSA AA (${acked}/${orus})`);
  check(valued === orus && barcodeOk === orus, `corpus: every ORU yields values under its OBR-3 barcode (${barcodeOk}/${orus})`);
} else {
  console.log(`– corpus replay skipped (${existsSync(CAPTURE) ? 'BC6200_CORPUS_MB=0' : `${CAPTURE} not present`})`);
}

if (failures) {
  console.error(`\n${failures} CHECK(S) FAILED`);
  process.exit(1);
}
console.log('\nALL BC-6200 REPLAY TESTS PASSED');
