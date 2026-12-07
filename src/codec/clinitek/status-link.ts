import { EventEmitter } from 'node:events';
import type { Transport } from '../../transport/types.js';
import type { Logger } from '../../logger.js';
import type { OrderDownload, ParsedMessage } from '../../types.js';
import type { ProtocolLink } from '../types.js';
import { parseClinitekStatusLine } from './status-parser.js';

export interface ClinitekStatusLinkOptions {
  /**
   * Drop strips whose read date is more than this many hours before now. The
   * Status+ resends its whole memory on request, so without this a resend
   * would re-file old strips. 0 disables the check.
   */
  maxAgeHours: number;
  logger: Logger;
  /** Cap on a line with no CR/LF yet; the buffer is reset past it. Default 64 KiB. */
  maxBufferBytes?: number;
  /** Clock override for tests. */
  now?: () => Date;
}

// =============================================================================
// ClinitekStatusLink — protocol link for the Siemens CLINITEK Status+ urine
// analyzer.
//
// The Status+ is a one-way talker: it prints one comma-separated line per strip
// on its serial port and expects nothing back — no ENQ/ACK handshake, no
// framing, no checksum. We split the stream on CR or LF, parse each non-blank
// line (status-parser.ts) and emit one 'message' per strip that can be filed.
//
// Not filed (logged, no message):
//   - a line that is not a strip record;
//   - a strip-read error (E69, E60, E58, ...) — the instrument read no values;
//   - a strip with no sample id, or with no values;
//   - with maxAgeHours > 0: a strip with no readable date, or one read longer
//     ago than that (a memory resend).
//
// Transcribed from the Zydus Vadodara deployment build (D:\lab\deploy). The log
// message texts are kept identical to that build — operators grep for them.
//
// sendOrders is a no-op: the Status+ interface is results-only (keep
// hostQuery:false in config).
// =============================================================================
export class ClinitekStatusLink extends EventEmitter implements ProtocolLink {
  readonly name = 'clinitek-status' as const;

  private rx = ''; // latin1 text since the last line end
  private readonly maxBuffer: number;

  private readonly onDataBound = (c: Buffer) => this.onData(c);

  constructor(private readonly transport: Transport, private readonly opts: ClinitekStatusLinkOptions) {
    super();
    this.maxBuffer = opts.maxBufferBytes ?? 64 * 1024;
  }

  async start(): Promise<void> {
    this.transport.on('data', this.onDataBound);
    this.transport.on('error', (e: Error) => this.emit('error', e));
    await this.transport.start();
  }

  async stop(): Promise<void> {
    this.transport.off('data', this.onDataBound);
    await this.transport.stop();
  }

  // Unidirectional results interface: the Status+ does not take downloads.
  async sendOrders(orders: OrderDownload[]): Promise<void> {
    if (orders.length > 0) {
      this.opts.logger.warn(
        { count: orders.length },
        'CLINITEK Status+ takes no orders (results-only interface) — ignoring',
      );
    }
  }

  // ---- inbound line splitting -----------------------------------------------
  private onData(chunk: Buffer): void {
    this.rx += chunk.toString('latin1');
    // CR, LF or CRLF all end a line; the empty line between CR and LF is skipped.
    for (let i = this.rx.search(/[\r\n]/); i !== -1; i = this.rx.search(/[\r\n]/)) {
      const line = this.rx.slice(0, i);
      this.rx = this.rx.slice(i + 1);
      if (line.trim()) this.handleLine(line);
    }
    // Noise with no line end must not grow the buffer without bound.
    if (this.rx.length > this.maxBuffer) {
      this.rx = '';
      this.emit('error', new Error(`CLINITEK Status+: no line end within ${this.maxBuffer} bytes — buffer reset`));
    }
  }

  // ---- one strip ------------------------------------------------------------
  private handleLine(line: string): void {
    // The wire event is per LINE (not per chunk) so the audit log holds one
    // strip per entry.
    this.emit('wire', { direction: 'IN', text: line });
    const log = this.opts.logger;

    const strip = parseClinitekStatusLine(line);
    if (!strip) {
      log.warn({ line: line.slice(0, 120) }, 'CLINITEK Status+ line not understood — dropped');
      return;
    }

    const ctx = { run: strip.runNo, sample: strip.sampleId, readAt: strip.readAt?.toISOString() ?? null };
    if (strip.error) {
      log.warn({ ...ctx, error: strip.error }, 'CLINITEK Status+ strip-read error — no values, nothing filed');
      return;
    }
    if (!strip.sampleId) {
      log.warn(ctx, 'CLINITEK Status+ strip has no sample id — cannot be filed');
      return;
    }
    if (strip.results.length === 0) {
      log.warn(ctx, 'CLINITEK Status+ line carried no values');
      return;
    }

    // Memory resends: drop strips read longer ago than maxAgeHours.
    if (this.opts.maxAgeHours > 0) {
      const now = this.opts.now?.() ?? new Date();
      if (!strip.readAt) {
        log.warn(ctx, 'CLINITEK Status+ strip has no readable date — not filed (maxAgeHours is set)');
        return;
      }
      const ageHours = (now.getTime() - strip.readAt.getTime()) / 3_600_000;
      if (ageHours > this.opts.maxAgeHours) {
        log.info({ ...ctx, ageHours: Math.round(ageHours) }, 'CLINITEK Status+ strip read too long ago (memory resend) — not filed');
        return;
      }
    }

    const msg: ParsedMessage = {
      protocol: 'clinitek-status',
      sender: 'CLINITEK Status+',
      patient: null,
      queries: [],
      results: strip.results,
      raw: line,
    };
    this.emit('message', msg);
  }
}
