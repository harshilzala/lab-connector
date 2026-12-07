import { renameSync } from 'node:fs';

/**
 * renameSync that rides out a TRANSIENT Windows lock on either path.
 *
 * Why (Zydus Vadodara, 2026-12-07): on Windows a rename fails with EPERM /
 * EACCES / EBUSY while anything still holds the source or the target open —
 * and on this server CrowdStrike and Trend Micro both open every file just
 * after it is written. Once FileTextCache made the staged stores fast enough
 * to write the same JSON twice within milliseconds, the second
 * "<x>.json.tmp" → "<x>.json" rename met the scanner still reading the first
 * and threw (test/lanes-im.test.ts failed 4/4; the pre-cache zhvh build never
 * did). The lock clears within milliseconds, so a short retry is enough.
 *
 * Retries only those three codes, for at most ~1 s in total, then throws the
 * last error unchanged — any other failure (ENOENT, a real permission
 * problem) is thrown at once, exactly as plain renameSync would.
 */
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']);
const DELAYS_MS = [5, 10, 20, 40, 80, 120, 200, 250, 300];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function renameSyncRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const wait = DELAYS_MS[attempt];
      if (!code || !TRANSIENT.has(code) || wait === undefined) throw err;
      // A synchronous pause: the callers are synchronous store writes.
      Atomics.wait(sleeper, 0, 0, wait);
    }
  }
}
