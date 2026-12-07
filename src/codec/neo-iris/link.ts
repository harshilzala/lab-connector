import { EventEmitter } from 'node:events';
import type { Transport } from '../../transport/types.js';
import type { FolderFile } from '../../transport/folder.js';
import type { Logger } from '../../logger.js';
import type { OrderDownload, ParsedMessage } from '../../types.js';
import type { ProtocolLink } from '../types.js';
import { parseNeoIrisFile } from './parser.js';

export interface NeoIrisLinkOptions {
  logger: Logger;
}

// =============================================================================
// NeoIrisLink — Immucor NEO Iris blood-bank analyzer, results-only.
//
// Bound to a FolderTransport (transport.type 'folder'): the analyzer writes
// one result file per transmission onto a Windows share. Each 'file' event is
// parsed (./parser.ts) into one 'message'. The message carries onStored, and
// the orchestrator calls it only after the results are durably stored — then
// the file is moved to the completed folder. A file whose results did not
// store stays where it is and is handed again after the transport's retryMs.
//
//   • a file with no R record at all is left in the folder (not a result file
//     we understand; someone should look at it);
//   • a file whose R records were all skipped is archived straight away —
//     every skip is logged with its reason;
//   • sendOrders is a no-op: the interface is results-only.
// =============================================================================
export class NeoIrisLink extends EventEmitter implements ProtocolLink {
  readonly name = 'neo-iris' as const;

  private readonly onFileBound = (f: FolderFile) => this.onFile(f);

  constructor(private readonly transport: Transport, private readonly opts: NeoIrisLinkOptions) {
    super();
  }

  async start(): Promise<void> {
    this.transport.on('file', this.onFileBound);
    this.transport.on('error', (e: Error) => this.emit('error', e));
    await this.transport.start();
  }

  async stop(): Promise<void> {
    this.transport.off('file', this.onFileBound);
    await this.transport.stop();
  }

  async sendOrders(orders: OrderDownload[]): Promise<void> {
    if (orders.length > 0) {
      this.opts.logger.warn({ count: orders.length }, 'NEO Iris order-download not supported (results-only interface) — ignoring');
    }
  }

  // ---- inbound --------------------------------------------------------------
  private onFile(file: FolderFile): void {
    const text = file.data.toString('latin1');
    this.emit('wire', { direction: 'IN', text: `[${file.name}]\n${text}` });

    const parsed = parseNeoIrisFile(text);
    if (parsed.records === 0) {
      this.opts.logger.warn({ file: file.name, bytes: file.data.length }, 'NEO Iris file has no result records — left in the folder');
      return;
    }
    for (const s of parsed.skipped) {
      this.opts.logger.warn(
        { file: file.name, sample: s.sampleId, assay: s.assay, interpretation: s.interpretation },
        `NEO Iris: ${s.reason}`,
      );
    }
    this.opts.logger.info(
      { file: file.name, records: parsed.records, values: parsed.results.length, skipped: parsed.skipped.length },
      'NEO Iris result file read',
    );
    if (parsed.results.length === 0) {
      void file.archive();
      return;
    }

    const msg: ParsedMessage = {
      protocol: 'neo-iris',
      sender: parsed.sender,
      patient: null,
      queries: [],
      results: parsed.results,
      raw: text,
      onStored: () => {
        void file.archive();
      },
    };
    this.emit('message', msg);
  }
}
