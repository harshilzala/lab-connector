import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { renameSyncRetry } from './fs-retry.js';

/**
 * Text of small JSON state files, kept in memory and checked against the
 * file's size and modification time on every read.
 *
 * Why (19 Nov 2026, live): the filing pass re-read every staged result and
 * order file from disk several times per sample per pass. A 30 s CPU profile
 * of the running connector spent 54 % in readFileSync, 14 % in writeFileSync
 * and 9 % in rename, about 63 % of one core around the clock. Node runs all
 * of that on the one thread that also ACKs the analyzers, so the U-WAM's
 * frames waited (log lines stamped up to 19 s late), it gave up mid-message
 * and reconnected 48 times that day, dropping a result each time.
 *
 * A stat is far cheaper than an open+read (on this Windows server the read
 * is what the scanner inspects), and a changed size or mtime still sends the
 * read to disk, so a file changed behind our back is never served stale.
 * Callers always get the TEXT and parse it themselves, so each read is a
 * fresh object exactly as before.
 *
 * Even the stat cost 17 % of the CPU (several reads per sample per pass), so
 * an entry is re-checked at most every `revalidateMs`. Only this process
 * writes these folders, and every write or delete it makes goes through
 * write()/forget(); the window only bounds how long a hand edit can go unseen.
 */
export class FileTextCache {
  private readonly entries = new Map<string, { mtimeMs: number; size: number; text: string; checkedAt: number }>();

  constructor(
    private readonly revalidateMs = 10_000,
    private readonly maxEntries = 20_000,
  ) {}

  /** The file's text, or null when it does not exist / cannot be read. */
  read(path: string): string | null {
    const recent = this.entries.get(path);
    if (recent && Date.now() - recent.checkedAt < this.revalidateMs) return recent.text;
    let st;
    try {
      st = statSync(path);
    } catch {
      this.entries.delete(path);
      return null;
    }
    const hit = this.entries.get(path);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      hit.checkedAt = Date.now();
      return hit.text;
    }
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      this.entries.delete(path);
      return null;
    }
    this.remember(path, text);
    return text;
  }

  /** Write via temp file + rename (atomic on one volume) and remember it. */
  write(path: string, text: string): void {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, text, 'utf8');
    renameSyncRetry(tmp, path);
    this.remember(path, text);
  }

  forget(path: string): void {
    this.entries.delete(path);
  }

  private remember(path: string, text: string): void {
    let st;
    try {
      st = statSync(path);
    } catch {
      this.entries.delete(path);
      return;
    }
    // The size check compares BYTES: only cache when the text is what is on
    // disk byte for byte (always true for our own UTF-8 writes).
    if (Buffer.byteLength(text, 'utf8') !== st.size) {
      this.entries.delete(path);
      return;
    }
    if (!this.entries.has(path) && this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(path, { mtimeMs: st.mtimeMs, size: st.size, text, checkedAt: Date.now() });
  }
}
