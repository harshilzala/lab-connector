import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { AstmLink } from '../src/codec/astm/link.js';
import { ACK, ENQ, EOT, ETX, NAK } from '../src/codec/astm/control.js';
import { frame } from '../src/codec/astm/checksum.js';
import type { ParsedMessage } from '../src/types.js';

// Seen live on EC022 (Sysmex U-WAM), 18 Nov 2026: the analyzer's socket dropped
// after frame 2 of a result message and it reconnected. The link kept
// `receiving` with expectedFrameNo=3, so every frame 1 of the new session was
// NAKed ("frame number out of sequence", 700+ in 10 minutes) and order
// downloads waited behind the stuck receive. A reconnect, or a fresh ENQ, must
// start a clean session.
//   Run:  npx tsx test/astm-link-reconnect.test.ts

class FakeTransport extends EventEmitter {
  readonly kind = 'tcp' as const;
  connected = true;
  readonly describe = 'fake';
  written: number[] = [];
  async start() {}
  async stop() {}
  async write(b: Buffer) { this.written.push(...b); }
}

const noop = () => {};
const logger = { warn: noop, info: noop, error: noop, debug: noop, child: () => logger } as never;

function setup() {
  const t = new FakeTransport();
  const link = new AstmLink(t as never, { senderId: 'LIS', receiverId: 'UWAM', ackTimeoutMs: 1000, frameMaxData: 240, dialect: 'sysmex' as never, logger });
  const msgs: ParsedMessage[] = [];
  link.on('message', (m: ParsedMessage) => msgs.push(m));
  link.on('error', noop);
  return { t, link, msgs };
}

const H = 'H|\\^&|||UWAM';
const P = 'P|1';
const O = 'O|1|LB2611180503||^^^C-GLU';
const R = 'R|1|^^^C-GLU|NEGATIVE';
const L = 'L|1|N';
const send = (t: FakeTransport, b: Buffer | number) => t.emit('data', typeof b === 'number' ? Buffer.from([b]) : b);
const fullSession = (t: FakeTransport) => {
  send(t, ENQ);
  [H, P, O, R, L].forEach((rec, i) => send(t, frame(i + 1, rec + '\r', ETX)));
  send(t, EOT);
};

// 1. Socket drops after frame 2, analyzer reconnects and starts over.
{
  const { t, link, msgs } = setup();
  await link.start();
  send(t, ENQ);
  send(t, frame(1, H + '\r', ETX));
  send(t, frame(2, P + '\r', ETX));
  t.emit('close');
  t.emit('connect');
  t.written = [];
  fullSession(t);
  assert.ok(!t.written.includes(NAK), 'no NAK after the reconnect');
  assert.strictEqual(msgs.length, 1, 'the new session is received');
  assert.strictEqual(msgs[0]!.results[0]?.sampleId, 'LB2611180503');
}

// 2. Same, but the TCP server adopted the new socket without a close (stale peer
//    replaced) — only `connect` fires.
{
  const { t, link, msgs } = setup();
  await link.start();
  send(t, ENQ);
  send(t, frame(1, H + '\r', ETX));
  send(t, frame(2, P + '\r', ETX));
  t.emit('connect');
  t.written = [];
  fullSession(t);
  assert.ok(!t.written.includes(NAK));
  assert.strictEqual(msgs.length, 1);
}

// 3. No connection event at all: a fresh ENQ mid-transfer restarts the session.
{
  const { t, link, msgs } = setup();
  await link.start();
  send(t, ENQ);
  send(t, frame(1, H + '\r', ETX));
  send(t, frame(2, P + '\r', ETX));
  t.written = [];
  fullSession(t);
  assert.ok(!t.written.includes(NAK));
  assert.strictEqual(t.written[0], ACK, 'the ENQ is ACKed');
  assert.strictEqual(msgs.length, 1);
  assert.strictEqual(msgs[0]!.results.length, 1, 'records of the abandoned session are not mixed in');
}

// 4. Normal duplicate-retransmit and genuine out-of-sequence handling unchanged.
{
  const { t, link, msgs } = setup();
  await link.start();
  send(t, ENQ);
  send(t, frame(1, H + '\r', ETX));
  t.written = [];
  send(t, frame(1, H + '\r', ETX));
  assert.deepStrictEqual(t.written, [ACK], 'duplicate frame ACKed and ignored');
  t.written = [];
  send(t, frame(5, P + '\r', ETX));
  assert.deepStrictEqual(t.written, [NAK], 'skipped frame NAKed');
  [P, O, R, L].forEach((rec, i) => send(t, frame(i + 2, rec + '\r', ETX)));
  send(t, EOT);
  assert.strictEqual(msgs.length, 1);
}

console.log('astm-link-reconnect: OK');
