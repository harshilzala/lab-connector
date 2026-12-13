import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTrail, paginate, readWireHistory, summarizeFrames, wireChannel } from '../src/session/wire-history.js';
import type { WireLogEntry } from '../src/session/orchestrator.js';

// =============================================================================
// The console's wire history: the machine page's 7-day paged wire log, the IM
// page's per-link message lists and its "Track a tube".
//
// Pinned:
//   1. readWireHistory reads the day files of the window (overflow parts too),
//      newest first, and leaves older days out
//   2. a frame's link: its own tag, else told from the message type
//   3. an ack is labelled with the tube of the message it answers
//   4. the trail of a tube IM accepted but no analyzer ever reported, of one
//      that came back with tests missing, and of one with every result
//   5. paginate clamps page and size
// Run: npx tsx test/wire-history.test.ts
// =============================================================================

const orm = (ctl: string, bc: string, tests: string[]) =>
  [`MSH|^~\\&|HMIS-LIS||IM||20261213045831||ORM^O01|${ctl}|P|2.3.1`, 'PID|1||MRN1||DOE^JANE||19900101|F',
    ...tests.flatMap((t, i) => [`ORC|NW|${bc}|${bc}||||^^^^^R||20261213045831`, `OBR|${i + 1}|${bc}|${bc}|${t}|R||||||||||Serum`])].join('\n');
const ack = (ctl: string, code = 'CA', type = 'ACK^O01') => `MSH|^~\\&|IM||LIS||20261213045832||${type}|0|P|2.4\nMSA|${code}|${ctl}`;
const ssu = (ctl: string, bc: string, st = 'I') => `MSH|^~\\&|IM||LIS||20261213051000||SSU^U03|${ctl}|P|2.4\nEQU|VITROS 5600-2|20261213051000\nSAC|||${bc}||||20261213051000|${st}`;
const oru = (ctl: string, bc: string, obx: Array<[string, string]>) =>
  [`MSH|^~\\&|IM||LIS||20261213054230||ORU^R01|${ctl}|P|2.4`, `ORC|RE|${bc}`, `OBR|1|${bc}`, ...obx.map(([c, v], i) => `OBX|${i + 1}|NM|${c}||${v}|`)].join('\n');

const e = (at: string, direction: 'IN' | 'OUT', text: string, channel?: 'orders' | 'results'): WireLogEntry =>
  channel ? { at, direction, text, channel } : { at, direction, text };

// ---- 1. the 7-day window, read from day files --------------------------------
const dir = mkdtempSync(join(tmpdir(), 'wire-history-'));
try {
  const now = new Date(2026, 11, 14, 12, 0, 0).getTime(); // 14 Dec, local noon
  const line = (at: Date, text: string) => JSON.stringify({ at: at.toISOString(), direction: 'IN', text }) + '\n';
  writeFileSync(join(dir, 'wire-im-2026-12-14.log'), line(new Date(2026, 11, 14, 9), 'today') + '{"torn');
  writeFileSync(join(dir, 'wire-im-2026-12-13.1.log'), line(new Date(2026, 11, 13, 1), 'yesterday early'));
  writeFileSync(join(dir, 'wire-im-2026-12-13.log'), line(new Date(2026, 11, 13, 20), 'yesterday late'));
  writeFileSync(join(dir, 'wire-im-2026-12-08.log'), line(new Date(2026, 11, 8, 10), 'first day of the window'));
  writeFileSync(join(dir, 'wire-im-2026-12-07.log'), line(new Date(2026, 11, 7, 10), 'too old'));
  writeFileSync(join(dir, 'wire-imx-2026-12-14.log'), line(new Date(2026, 11, 14, 10), 'another machine'));
  const got = readWireHistory(join(dir, 'wire-im.log'), 7, now).map((x) => x.text);
  assert.deepStrictEqual(got, ['today', 'yesterday late', 'yesterday early', 'first day of the window']);
  assert.deepStrictEqual(readWireHistory(join(dir, 'missing', 'wire-im.log'), 7, now), []);
  console.log('ok 1 — 7-day window, overflow parts, newest first, torn line skipped');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ---- 2. which link ----------------------------------------------------------
assert.strictEqual(wireChannel(e('t', 'OUT', orm('1', 'B', ['NA']))), 'orders');
assert.strictEqual(wireChannel(e('t', 'IN', ack('1'))), 'orders');
assert.strictEqual(wireChannel(e('t', 'IN', ssu('9', 'B'))), 'results');
assert.strictEqual(wireChannel(e('t', 'OUT', ack('9', 'AA', 'ACK^U03'))), 'results');
assert.strictEqual(wireChannel(e('t', 'IN', oru('8', 'B', [['NA', '140']]))), 'results');
assert.strictEqual(wireChannel(e('t', 'IN', ack('1'), 'results')), 'results', 'the recorded tag wins');
console.log('ok 2 — link from the tag, else from the message type');

// ---- a day of IM traffic, three tubes ---------------------------------------
const day: WireLogEntry[] = [
  // TUBE-A: accepted twice, never reported by an analyzer (a test IM cannot run).
  e('2026-12-13T04:58:31.000Z', 'OUT', orm('C1', 'TUBE-A', ['UDA15']), 'orders'),
  e('2026-12-13T04:58:31.100Z', 'IN', ack('C1'), 'orders'),
  // TUBE-B: identified, 2 of 3 tests back.
  e('2026-12-13T04:58:32.000Z', 'OUT', orm('C2', 'TUBE-B', ['NA', 'K', 'TBIL']), 'orders'),
  e('2026-12-13T04:58:32.100Z', 'IN', ack('C2'), 'orders'),
  e('2026-12-13T05:10:00.000Z', 'IN', ssu('S1', 'TUBE-B'), 'results'),
  e('2026-12-13T05:10:00.100Z', 'OUT', ack('S1', 'AA', 'ACK^U03'), 'results'),
  e('2026-12-13T05:17:07.000Z', 'OUT', orm('C3', 'TUBE-A', ['UDA15']), 'orders'),
  e('2026-12-13T05:17:07.100Z', 'IN', ack('C3'), 'orders'),
  e('2026-12-13T05:42:38.000Z', 'IN', oru('R1', 'TUBE-B', [['NA', '135'], ['K', '3.6']]), 'results'),
  e('2026-12-13T05:42:38.100Z', 'OUT', ack('R1', 'AA', 'ACK^R01'), 'results'),
  // TUBE-C: everything back. TUBE-CC must not be mistaken for it.
  e('2026-12-13T05:43:00.000Z', 'OUT', orm('C4', 'TUBE-C', ['GLU']), 'orders'),
  e('2026-12-13T05:43:00.100Z', 'IN', ack('C4', 'AA'), 'orders'),
  e('2026-12-13T05:44:00.000Z', 'IN', oru('R2', 'TUBE-C', [['GLU', '98']]), 'results'),
  e('2026-12-13T05:44:00.100Z', 'OUT', ack('R2', 'AA', 'ACK^R01'), 'results'),
  e('2026-12-13T05:45:00.000Z', 'OUT', orm('C5', 'TUBE-CC', ['ALB']), 'orders'),
  e('2026-12-13T05:45:00.100Z', 'IN', ack('C5', 'AR'), 'orders'),
];
const newestFirst = [...day].reverse();

// ---- 3. message summaries ----------------------------------------------------
const rows = summarizeFrames(newestFirst);
const ackOfC2 = rows.find((r) => r.ack && r.acks === 'C2')!;
assert.strictEqual(ackOfC2.barcode, 'TUBE-B', 'the ack names the tube of the order it answers');
assert.strictEqual(ackOfC2.detail, 'MSA CA');
assert.strictEqual(rows.find((r) => r.ack && r.acks === 'R1')!.barcode, 'TUBE-B');
assert.strictEqual(rows.find((r) => r.type === 'SSU^U03')!.detail, 'identified on VITROS 5600-2');
assert.strictEqual(rows.find((r) => r.controlId === 'C2')!.detail, '3 tests: NA, K, TBIL');
assert.strictEqual(rows.find((r) => r.controlId === 'R1')!.detail, '2 values: NA=135, K=3.6');
console.log('ok 3 — one line per message; acks carry their tube');

// ---- 4. trails ---------------------------------------------------------------
const a = buildTrail(newestFirst, 'TUBE-A');
assert.strictEqual(a.orderSends, 2);
assert.strictEqual(a.lastAck, 'CA');
assert.strictEqual(a.lastStatus, null);
assert.deepStrictEqual(a.missing, ['UDA15']);
assert.match(a.verdict, /no analyzer has reported this tube/);
assert.deepStrictEqual(a.events.map((x) => x.kind), ['order', 'order-ack', 'order', 'order-ack']);

const b = buildTrail(newestFirst, 'TUBE-B');
assert.deepStrictEqual(b.ordered, ['NA', 'K', 'TBIL']);
assert.deepStrictEqual(b.resulted, ['NA', 'K']);
assert.deepStrictEqual(b.missing, ['TBIL']);
assert.strictEqual(b.lastStatus, 'identified on VITROS 5600-2');
assert.match(b.verdict, /2 result codes back; 1 ordered test still without a value/);
assert.deepStrictEqual(b.events.map((x) => x.kind), ['order', 'order-ack', 'status', 'result-ack', 'result', 'result-ack']);

const c = buildTrail(newestFirst, 'TUBE-C');
assert.strictEqual(c.verdict, 'All ordered tests have a result.');
assert.ok(!c.events.some((x) => x.text.includes('TUBE-CC')), 'a longer barcode is not the same tube');

const cc = buildTrail(newestFirst, 'TUBE-CC');
assert.match(cc.verdict, /refused the order \(MSA AR\)/);

assert.match(buildTrail(newestFirst, 'NOPE').verdict, /Nothing for NOPE/);
console.log('ok 4 — trails: never reported, partly resulted, complete, refused, unknown');

// ---- 5. pages -----------------------------------------------------------------
const list = Array.from({ length: 45 }, (_, i) => i);
assert.deepStrictEqual(paginate(list, 1, 20).items, list.slice(0, 20));
const last = paginate(list, 99, 20);
assert.deepStrictEqual([last.page, last.pages, last.items.length, last.total], [3, 3, 5, 45]);
assert.strictEqual(paginate(list, 1, 5000).size, 200, 'size is capped');
assert.strictEqual(paginate([], 4, 20).pages, 1);
console.log('ok 5 — pagination');

console.log('\nwire-history: all passed');
