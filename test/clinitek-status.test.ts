import { EventEmitter } from 'node:events';
import assert from 'node:assert';
import { parseClinitekStatusLine, parseStatusDateTime } from '../src/codec/clinitek/status-parser.js';
import { ClinitekStatusLink } from '../src/codec/clinitek/status-link.js';
import type { ParsedMessage } from '../src/types.js';

// Self-test for the CLINITEK Status+ codec (one comma-separated line per strip).
// Synthetic lines with the same shape as the instrument's — no patient data.
//   Run:  npx tsx test/clinitek-status.test.ts

const GOOD =
  '6638,06-12-2026, 7:58PM,,zv2612069999,TEST,,,972,Multistix 10 SG,Yellow,Clear,' +
  'GLU,Negative,,BIL,Negative,,KET,Negative,,SG,1.020,,BLO,Trace-intact,*,pH,6.0,,' +
  'PRO,30 mg/dL,*,URO,0.2 E.U./dL,,NIT,Negative,,LEU,Negative,,,,,,,,,,,,,';
const ERROR = '6637,06-12-2026, 7:58PM,,ZV2612069998,TEST,,,972,Multistix 10 SG,Not Entered,Not Entered,E60,,,';
const NO_ID = '6639,06-12-2026, 8:01PM,,,TEST,,,972,Multistix 10 SG,Yellow,Clear,GLU,Negative,,,,';
const NO_DATE = '6640,,,,ZV2612069997,TEST,,,972,Multistix 10 SG,Yellow,Clear,GLU,Negative,,,,';
const OLD = '6000,01-12-2026,12:05AM,,ZV2612019999,TEST,,,972,Multistix 10 SG,Yellow,Clear,GLU,Negative,,,,';

// ---- 1) line parser --------------------------------------------------------
const s = parseClinitekStatusLine(GOOD)!;
assert(s, 'strip line parsed');
assert.equal(s.runNo, '6638');
assert.equal(s.sampleId, 'ZV2612069999', 'sample id upper-cased');
assert.equal(s.strip, 'Multistix 10 SG');
assert.equal(s.error, null);
assert.equal(s.results.length, 10);
const by = new Map(s.results.map((r) => [r.testCode, r]));
assert.equal(by.get('SG')!.value, '1.020');
assert.equal(by.get('BLO')!.abnormalFlag, 'A', '"*" flag → "A"');
assert.equal(by.get('GLU')!.abnormalFlag, null);
assert.equal(by.get('PRO')!.value, '30 mg/dL');
assert(s.results.every((r) => r.completedAt === '20261206195800' && r.status === 'F' && r.instrument === 'CLINITEK Status+'));
console.log(`✓ parsed ${s.results.length} values for ${s.sampleId}`);

const e = parseClinitekStatusLine(ERROR)!;
assert.equal(e.error, 'E60');
assert.equal(e.results.length, 0, 'strip-read error carries no values');
assert.equal(parseClinitekStatusLine('garbage,line'), null, 'too few fields → null');
assert.equal(parseClinitekStatusLine('x1,06-12-2026, 7:58PM,,A,B,,,1,S,C,C,GLU,Neg'), null, 'non-numeric run → null');
console.log('✓ error strip and non-strip lines handled');

assert.equal(parseStatusDateTime('06-12-2026', '12:05AM')!.getHours(), 0, '12AM → 00h');
assert.equal(parseStatusDateTime('06-12-2026', '12:05PM')!.getHours(), 12, '12PM → 12h');
assert.equal(parseStatusDateTime('6-12-2026', '7:58PM'), null, 'date must be DD-MM-YYYY');
console.log('✓ 12-hour clock conversion');

// ---- 2) link: line splitting, filtering, maxAgeHours -----------------------
class FakeSerial extends EventEmitter {
  readonly kind = 'serial' as const;
  connected = true;
  readonly describe = 'serial://FAKE@9600';
  async start() {}
  async stop() {}
  async write() {}
}

function runLink(maxAgeHours: number, wire: string) {
  const logs: string[] = [];
  const rec = (o: unknown, m?: string) => logs.push(m ?? String(o));
  const log = { warn: rec, info: rec, error: rec, debug: rec, child: () => log };
  const transport = new FakeSerial();
  const link = new ClinitekStatusLink(transport as never, {
    maxAgeHours,
    logger: log as never,
    now: () => new Date(2026, 11, 7, 10, 0),
    maxBufferBytes: 1024,
  });
  const messages: ParsedMessage[] = [];
  const errors: Error[] = [];
  link.on('message', (m: ParsedMessage) => messages.push(m));
  link.on('error', (err: Error) => errors.push(err));
  void link.start();
  const buf = Buffer.from(wire, 'latin1');
  for (let i = 0; i < buf.length; i += 11) transport.emit('data', buf.subarray(i, i + 11)); // arbitrary chunking
  return { messages, logs, errors, link };
}

const wire = [GOOD, ERROR, NO_ID, NO_DATE, OLD, 'not a strip'].join('\r\n') + '\r\n';

const off = runLink(0, wire);
assert.equal(off.messages.length, 3, 'maxAgeHours 0: GOOD, NO_DATE and OLD are filed');
assert.equal(off.messages[0]!.protocol, 'clinitek-status');
assert.equal(off.messages[0]!.sender, 'CLINITEK Status+');
assert.equal(off.messages[0]!.raw, GOOD);
assert(off.logs.includes('CLINITEK Status+ strip-read error — no values, nothing filed'));
assert(off.logs.includes('CLINITEK Status+ strip has no sample id — cannot be filed'));
assert(off.logs.includes('CLINITEK Status+ line not understood — dropped'));
console.log('✓ link files good strips, drops error / no-id / junk lines');

const on = runLink(48, wire);
assert.deepEqual(on.messages.map((m) => m.results[0]!.sampleId), ['ZV2612069999'], 'maxAgeHours 48: only the recent strip');
assert(on.logs.includes('CLINITEK Status+ strip has no readable date — not filed (maxAgeHours is set)'));
assert(on.logs.includes('CLINITEK Status+ strip read too long ago (memory resend) — not filed'));
console.log('✓ maxAgeHours drops memory resends and undated strips');

const flood = runLink(0, 'x'.repeat(2000));
assert.equal(flood.errors.length, 1, 'buffer cap raises one error');
assert.match(flood.errors[0]!.message, /no line end within 1024 bytes — buffer reset/);
await flood.link.sendOrders([{} as never]);
assert(flood.logs.includes('CLINITEK Status+ takes no orders (results-only interface) — ignoring'));
console.log('✓ buffer cap and results-only sendOrders');

console.log('\nALL CLINITEK STATUS+ CODEC TESTS PASSED');
