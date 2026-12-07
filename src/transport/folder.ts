import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../logger.js';
import type { Transport } from './types.js';

export interface FolderOptions {
  /** The folder the analyzer writes result files into — a local path or a
   *  UNC share (\\host\share\dir). */
  path: string;
  /** Where a file is moved once its results are durably stored. The factory
   *  defaults it to <path>\Completed. */
  completedPath: string;
  /** Regular expression (case-insensitive) a file name must match. */
  pattern: string;
  pollMs: number;
  /** A file is read only once its size and mtime have not changed for this
   *  long — the analyzer may still be writing it. 0 = read on first sight. */
  settleMs: number;
  /** A file handed to the link but never archived (its results did not
   *  store) is handed again after this long. */
  retryMs: number;
  /** Windows share credentials. When set, the connector runs
   *  `net use \\host\share <password> /user:<username>` before scanning and
   *  again whenever the folder becomes unreachable (at most once a minute). */
  username?: string;
  password?: string;
  logger: Logger;
}

/** One result file, as handed to the protocol link on the 'file' event. */
export interface FolderFile {
  /** File name only, no directory. */
  name: string;
  data: Buffer;
  /** Move the file to completedPath. Call it only once the file's results are
   *  durably stored — a file left in place is handed again after retryMs.
   *  Never rejects: a failed move is logged and retried on a later hand-off. */
  archive: () => Promise<void>;
}

interface Seen {
  size: number;
  mtimeMs: number;
  /** When size/mtime were last seen to change. */
  stableSince: number;
}

// =============================================================================
// FolderTransport — result FILES dropped on a folder / Windows share by the
// analyzer (Immucor NEO Iris). Receive-only: there is no byte stream, so it
// emits 'file' (FolderFile) instead of 'data'.
//
//   • poll: list the folder every pollMs, keep the names matching `pattern`;
//   • settle: a file is read only after its size and mtime stayed the same
//     for settleMs, so a half-written file is never parsed;
//   • hand-off: the file is emitted once, and again after retryMs if nobody
//     archived it — the link archives only after the results are stored, so
//     a crash or an HMIS outage between read and store loses nothing;
//   • archive: move to completedPath; a name already there gets a timestamp.
//
// 'connect' fires when the folder becomes readable, 'close' when it stops
// being readable (share down, credentials expired). Events:
//   'file'    (f: FolderFile)
//   'connect' ()
//   'close'   ()
// =============================================================================
export class FolderTransport extends EventEmitter implements Transport {
  readonly kind = 'folder' as const;
  private timer: NodeJS.Timeout | null = null;
  private scanning = false;
  private ok = false;
  private everScanned = false;
  private lastLoginAt = 0;
  /** Size/mtime per name, for the settle check. */
  private readonly seen = new Map<string, Seen>();
  /** Name → when it was last handed to the link and not yet archived. */
  private readonly handed = new Map<string, number>();
  private readonly re: RegExp;

  constructor(private readonly opts: FolderOptions) {
    super();
    this.re = new RegExp(opts.pattern, 'i');
  }

  get connected(): boolean {
    return this.ok;
  }

  get describe(): string {
    return `folder://${this.opts.path}`;
  }

  async start(): Promise<void> {
    await this.login();
    this.opts.logger.info(
      { folder: this.opts.path, completed: this.opts.completedPath, pattern: this.opts.pattern, pollMs: this.opts.pollMs },
      'watching result folder',
    );
    await this.poll();
    this.timer = setInterval(() => {
      void this.poll();
    }, this.opts.pollMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async write(): Promise<void> {
    throw new Error('Folder transport is receive-only');
  }

  private async poll(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      let names: string[];
      try {
        names = (await readdir(this.opts.path, { withFileTypes: true }))
          .filter((d) => d.isFile() && this.re.test(d.name))
          .map((d) => d.name)
          .sort();
      } catch (err) {
        this.down(err as Error);
        return;
      }
      this.up();

      const now = Date.now();
      // Forget files that are gone (archived, or removed by someone else).
      const present = new Set(names);
      for (const name of [...this.seen.keys()]) if (!present.has(name)) this.seen.delete(name);
      for (const name of [...this.handed.keys()]) if (!present.has(name)) this.handed.delete(name);

      for (const name of names) {
        const handedAt = this.handed.get(name);
        if (handedAt !== undefined && now - handedAt < this.opts.retryMs) continue;

        const full = join(this.opts.path, name);
        let st;
        try {
          st = await stat(full);
        } catch {
          continue; // vanished between readdir and stat
        }

        const prev = this.seen.get(name);
        if (!prev || prev.size !== st.size || prev.mtimeMs !== st.mtimeMs) {
          this.seen.set(name, { size: st.size, mtimeMs: st.mtimeMs, stableSince: now });
          if (this.opts.settleMs > 0) continue;
        } else if (now - prev.stableSince < this.opts.settleMs) {
          continue;
        }

        let data: Buffer;
        try {
          data = await readFile(full);
        } catch (err) {
          this.opts.logger.warn({ file: name, err: (err as Error).message }, 'result file could not be read — will retry');
          continue;
        }
        this.handed.set(name, now);
        const file: FolderFile = { name, data, archive: () => this.archive(name) };
        this.emit('file', file);
      }
    } finally {
      this.scanning = false;
    }
  }

  private async archive(name: string): Promise<void> {
    const from = join(this.opts.path, name);
    try {
      await mkdir(this.opts.completedPath, { recursive: true });
      let to = join(this.opts.completedPath, name);
      if (await exists(to)) {
        // Never overwrite an archived file: the same name may arrive again.
        const dot = name.lastIndexOf('.');
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
        const unique = dot > 0 ? `${name.slice(0, dot)}.${stamp}${name.slice(dot)}` : `${name}.${stamp}`;
        to = join(this.opts.completedPath, unique);
      }
      await rename(from, to);
      this.handed.delete(name);
      this.seen.delete(name);
      this.opts.logger.info({ file: name, to }, 'result file archived');
    } catch (err) {
      this.opts.logger.warn({ file: name, err: (err as Error).message }, 'result file could not be archived — will retry');
    }
  }

  private up(): void {
    if (this.ok) return;
    this.ok = true;
    if (this.everScanned) this.opts.logger.info({ folder: this.opts.path }, 'result folder reachable again');
    this.everScanned = true;
    this.emit('connect');
  }

  private down(err: Error): void {
    // Logged once per outage (and on a first scan that fails), not every poll.
    if (this.ok || !this.everScanned) {
      this.opts.logger.warn({ folder: this.opts.path, err: err.message }, 'result folder not reachable');
      if (this.ok) this.emit('close');
    }
    this.ok = false;
    this.everScanned = true;
    void this.login();
  }

  /**
   * Authenticate to the share with `net use` (Windows only, only when a
   * username is configured, at most once a minute). System error 1219 —
   * "multiple connections to a server by the same user" — means a session
   * already exists, which is what we wanted, so it is not reported.
   * The password is passed as an argument and never logged.
   */
  private async login(): Promise<void> {
    const { username, password } = this.opts;
    if (!username || process.platform !== 'win32' || Date.now() - this.lastLoginAt < 60_000) return;
    this.lastLoginAt = Date.now();
    const share = shareRoot(this.opts.path);
    if (!share) return;
    await new Promise<void>((resolve) => {
      execFile(
        'net',
        ['use', share, password ?? '', `/user:${username}`],
        { windowsHide: true, timeout: 30_000 },
        (err, _stdout, stderr) => {
          if (err && !/1219/.test(String(stderr))) {
            this.opts.logger.warn({ share, err: String(stderr || err.message).trim() }, 'share login failed');
          } else if (!err) {
            this.opts.logger.info({ share, user: username }, 'share login ok');
          }
          resolve();
        },
      );
    });
  }
}

/** "\\host\share\sub\dir" (or with forward slashes) → "\\host\share"; null for a local path. */
export function shareRoot(path: string): string | null {
  const m = /^(\\\\[^\\/]+[\\/][^\\/]+)/.exec(path.replace(/\//g, '\\'));
  return m ? m[1]! : null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
