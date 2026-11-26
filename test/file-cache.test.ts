import assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTextCache } from '../src/queue/file-cache.js';
import { ResultStore } from '../src/results/store.js';

// 19 Nov 2026: the filing pass spent ~77 % of the CPU re-reading and
// re-writing its own state files, which starved the analyzer ACKs. The cache
// must never serve stale text, and recordAttempt must still behave.
//   Run:  npx tsx test/file-cache.test.ts

const dir = mkdtempSync(join(tmpdir(), 'fcache-'));
const noop = () => {};
const log = { warn: noop, info: noop, error: noop, debug: noop, child: () => log } as never;

try {
  // 1. Own writes are served from memory; a change behind our back is seen.
  {
    const c = new FileTextCache(0); // re-check on every read
    const p = join(dir, 'a.json');
    c.write(p, '{"v":1}');
    assert.strictEqual(c.read(p), '{"v":1}');
    writeFileSync(p, '{"v":22}'); // other writer, different size
    assert.strictEqual(c.read(p), '{"v":22}');
    writeFileSync(p, '{"v":33}'); // same size: mtime decides
    utimesSync(p, new Date(), new Date(Date.now() + 5000));
    assert.strictEqual(c.read(p), '{"v":33}');
    unlinkSync(p);
    assert.strictEqual(c.read(p), null, 'a deleted file is gone');
    assert.strictEqual(c.read(join(dir, 'missing.json')), null);
  }

  // 1b. Default: a fresh entry is trusted for the window, then re-checked.
  {
    const c = new FileTextCache(150);
    const p = join(dir, 'w.json');
    c.write(p, '{"v":1}');
    writeFileSync(p, '{"v":22}');
    assert.strictEqual(c.read(p), '{"v":1}', 'inside the window: served from memory');
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(c.read(p), '{"v":22}', 'after the window: the hand edit is seen');
    c.forget(p);
    unlinkSync(p);
    assert.strictEqual(c.read(p), null);
  }

  // 2. Multi-byte text (µ in U-WAM units) round-trips and is cached by bytes.
  {
    const c = new FileTextCache();
    const p = join(dir, 'u.json');
    c.write(p, '{"unit":"c/µL"}');
    assert.strictEqual(c.read(p), '{"unit":"c/µL"}');
    assert.strictEqual(readFileSync(p, 'utf8'), '{"unit":"c/µL"}');
  }

  // 3. ResultStore: fresh objects per get, attempts counted, decisions persisted.
  {
    const sdir = join(dir, 'results');
    const store = new ResultStore(sdir, log);
    store.upsert({ barcode: 'LB2611190691', eqCode: 'EC022', results: [{ testCode: 'C-GLU', value: '4+' }] } as never);
    const a = store.get('LB2611190691')!;
    a.values['C-GLU']!.value = 'mutated';
    assert.strictEqual(store.get('LB2611190691')!.values['C-GLU']!.value, '4+', 'callers cannot mutate the cache');

    const file = join(sdir, 'LB2611190691.json');
    store.recordAttempt('LB2611190691', { error: 'no order row yet' });
    assert.strictEqual(JSON.parse(readFileSync(file, 'utf8')).lastError, 'no order row yet', 'a new error is written');
    const before = readFileSync(file, 'utf8');
    store.recordAttempt('LB2611190691', { error: 'no order row yet' });
    store.recordAttempt('LB2611190691', { error: 'no order row yet' });
    assert.strictEqual(readFileSync(file, 'utf8'), before, 'an unchanged outcome does not rewrite the file');
    assert.strictEqual(store.get('LB2611190691')!.attempts, 3, 'but the count is still kept');
    store.recordAttempt('LB2611190691', { error: 'no order row yet', checkedHmis: true });
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(disk.lastCheckedAt, 'an HMIS check is always written (it drives the re-check interval)');
    assert.strictEqual(disk.attempts, 4, 'the unsaved count is written with it');

    assert.ok(store.remove('LB2611190691'));
    assert.strictEqual(store.get('LB2611190691'), null);
  }
  console.log('file-cache: OK');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
