import type { Logger } from '../logger.js';
import type { TransportConfig } from '../config.js';
import type { Transport } from './types.js';
import { TcpTransport } from './tcp.js';
import { SerialTransport } from './serial.js';
import { FolderTransport } from './folder.js';
import { join } from 'node:path';

export function createTransport(cfg: TransportConfig, logger: Logger): Transport {
  if (cfg.type === 'tcp') {
    return new TcpTransport({ mode: cfg.mode, host: cfg.host, port: cfg.port, logger: logger.child({ transport: 'tcp' }) });
  }
  if (cfg.type === 'folder') {
    return new FolderTransport({
      path: cfg.path,
      completedPath: cfg.completedPath ?? join(cfg.path, 'Completed'),
      pattern: cfg.pattern,
      pollMs: cfg.pollMs,
      settleMs: cfg.settleMs,
      retryMs: cfg.retryMs,
      username: cfg.username,
      password: cfg.password,
      logger: logger.child({ transport: 'folder' }),
    });
  }
  return new SerialTransport({
    path: cfg.path,
    baudRate: cfg.baudRate,
    dataBits: cfg.dataBits,
    stopBits: cfg.stopBits,
    parity: cfg.parity,
    dtr: cfg.dtr,
    rts: cfg.rts,
    logger: logger.child({ transport: 'serial' }),
  });
}

export type { Transport } from './types.js';
