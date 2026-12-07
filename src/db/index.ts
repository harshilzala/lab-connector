import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Logger } from '../logger.js';
import * as nedbModule from '@seald-io/nedb';

// @seald-io/nedb is CommonJS: `module.exports` IS the Datastore class. A
// namespace import resolves to the class in BOTH worlds — under tsx/ESM the
// interop puts it on `.default`, and in the esbuild CJS bundle __toESM does the
// same. (A `createRequire(import.meta.url)` here would break the bundle: esbuild
// rewrites import.meta to `{}` in CJS output, so createRequire(undefined) throws
// at startup — see the 2026-12 note.) The cast restores the generic constructor.
const Datastore = ((nedbModule as { default?: unknown }).default ?? nedbModule) as typeof import('@seald-io/nedb').default;

// =============================================================================
// Embedded document store — the connector's local database (V2).
//
// Until V2 every piece of durable state was a flat file: the HMIS transaction
// log and the per-analyzer wire logs as daily logs\*.log files, and the order
// store, result store and store-and-forward spool as thousands of tiny
// per-barcode JSON files under spool\<id>\…. That is a lot of inodes, it is not
// queryable, and retention meant walking directories and stat-ing every file.
//
// This replaces all of that with one small embedded database — @seald-io/nedb,
// the maintained NeDB fork. It is chosen deliberately:
//
//   * serverless — there is NO second process to install, start or watch; a lab
//     PC that must come up unattended at 3am gains no new point of failure;
//   * pure JavaScript — it bundles straight into dist\index.cjs, so a sealed
//     deployment still ships with no node_modules (unlike a native addon such
//     as better-sqlite3, which could not be bundled — see make-dist.mjs);
//   * Mongo-style documents and queries — a clean path to a real MongoDB later;
//   * one datafile per collection, append-only with background compaction.
//
// Known limit: NeDB holds a whole collection in memory, so the highest-volume
// stream (wire frames) is kept on a SHORT retention window and compacted. If
// wire volume ever outgrows memory, SQLite is a drop-in swap behind this same
// interface — nothing outside this file knows what the engine is.
//
// A null root opens every collection in memory only, which is what the tests
// use: no datafile touches the disk.
// =============================================================================

/** A stored document. `_id` is assigned by the engine unless the caller sets it. */
export type Doc = Record<string, unknown>;

/** A query is Mongo-shaped. Build it with `eq()` for any UNTRUSTED value. */
export type Query = Record<string, unknown>;

export interface FindOptions {
  /** Mongo sort spec, e.g. { at: -1 }. */
  sort?: Record<string, 1 | -1>;
  limit?: number;
  skip?: number;
  /** Mongo projection, e.g. { payload: 0 }. */
  projection?: Record<string, 0 | 1>;
}

export interface IndexSpec {
  fieldName: string | string[];
  unique?: boolean;
}

export interface Collection<T = Doc> {
  /** Append one document durably; resolves once it is on disk. */
  insert(doc: T): Promise<T>;
  find(query?: Query, opts?: FindOptions): Promise<T[]>;
  findOne(query: Query): Promise<T | null>;
  /** Replace or modify matching documents. `update` is a whole replacement
   *  document or a Mongo modifier ({ $set: … }). Returns documents affected. */
  update(query: Query, update: object, opts?: { upsert?: boolean; multi?: boolean }): Promise<number>;
  /** Returns the number of documents removed. */
  remove(query: Query, opts?: { multi?: boolean }): Promise<number>;
  count(query?: Query): Promise<number>;
  /**
   * Delete every document whose `field` (an ISO-8601 timestamp string) is older
   * than `cutoffIso`. ISO-8601 sorts lexically, so a string `$lt` is correct.
   * Returns how many were purged. This is the retention sweep's one primitive.
   */
  purgeOlderThan(field: string, cutoffIso: string): Promise<number>;
  /** Rewrite the datafile to drop tombstones. No-op in memory. */
  compact(): Promise<void>;
}

export interface Db {
  /** Open (or reuse) a named collection, ensuring its indexes once. */
  collection<T = Doc>(name: string, indexes?: IndexSpec[]): Collection<T>;
  /** Flush and stop autocompaction on every open collection. */
  close(): Promise<void>;
}

/**
 * A query value that came from UNTRUSTED input — a barcode, any text the
 * analyzer sent — must be a primitive, never an object, or `{ barcode: value }`
 * could smuggle a Mongo operator (`{ $gt: "" }`) and match documents the caller
 * never meant. This throws on anything that is not a string, number or boolean,
 * so a store that keys on a barcode builds its query through here.
 */
export function eq(value: unknown): string | number | boolean {
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') {
    return value as string | number | boolean;
  }
  throw new TypeError(`unsafe query value: expected a primitive, got ${t}`);
}

/** How often a persistent collection rewrites its datafile to shed tombstones. */
const DEFAULT_AUTOCOMPACT_MS = 10 * 60 * 1000;

export function openDb(
  rootDir: string | null,
  logger: Logger,
  opts: { autocompactMs?: number } = {},
): Db {
  if (rootDir) mkdirSync(rootDir, { recursive: true });
  const autocompactMs = opts.autocompactMs ?? DEFAULT_AUTOCOMPACT_MS;
  const open = new Map<string, Collection>();
  // The underlying stores, so close() can stop their autocompaction timers —
  // an un-stopped interval holds the event loop open forever (a hang on exit).
  const stores: Array<{ stopAutocompaction(): void }> = [];

  function collection<T = Doc>(name: string, indexes: IndexSpec[] = []): Collection<T> {
    const existing = open.get(name);
    if (existing) return existing as Collection<T>;

    // corruptAlertThreshold: 1 — never refuse to load over corruption. An
    // unclean shutdown can leave the last appended line torn; with the default
    // 0.1, one torn line in a small datafile would make NeDB refuse the whole
    // file and the connector would start with that collection EMPTY — losing
    // healthy patient rows. At 1 the torn line is dropped and every row that
    // parses is kept, which for the spool and result store is the safe choice.
    const store = new Datastore<T>(
      rootDir
        ? { filename: join(rootDir, `${name}.db`), autoload: false, corruptAlertThreshold: 1 }
        : { inMemoryOnly: true, autoload: false },
    );
    stores.push(store);

    // Load once, lazily, and have every operation await it. A corrupt datafile
    // must not crash the connector: NeDB drops unreadable lines and we log it,
    // rather than letting a torn write take the whole process down.
    const ready = store
      .loadDatabaseAsync()
      .then(async () => {
        for (const ix of indexes) await store.ensureIndexAsync(ix);
        if (rootDir) store.setAutocompactionInterval(autocompactMs);
      })
      .catch((err: unknown) => {
        logger.error(
          { collection: name, err: err instanceof Error ? err.message : String(err) },
          'could not load a database collection — starting it empty',
        );
      });

    const col: Collection<T> = {
      async insert(doc) {
        await ready;
        return store.insertAsync(doc);
      },
      async find(query = {}, o = {}) {
        await ready;
        let cur = store.findAsync(query, o.projection ?? {});
        if (o.sort) cur = cur.sort(o.sort);
        if (o.skip) cur = cur.skip(o.skip);
        if (o.limit) cur = cur.limit(o.limit);
        return (await cur) as unknown as T[];
      },
      async findOne(query) {
        const rows = await col.find(query, { limit: 1 });
        return rows[0] ?? null;
      },
      async update(query, update, o = {}) {
        await ready;
        const { numAffected } = await store.updateAsync(query, update as T, {
          upsert: o.upsert ?? false,
          multi: o.multi ?? false,
        });
        return numAffected;
      },
      async remove(query, o = {}) {
        await ready;
        return store.removeAsync(query, { multi: o.multi ?? false });
      },
      async count(query = {}) {
        await ready;
        return (await store.countAsync(query)) as unknown as number;
      },
      async purgeOlderThan(field, cutoffIso) {
        return col.remove({ [field]: { $lt: cutoffIso } }, { multi: true });
      },
      async compact() {
        await ready;
        if (rootDir) await store.compactDatafileAsync();
      },
    };

    open.set(name, col as Collection);
    return col;
  }

  return {
    collection,
    async close() {
      for (const col of open.values()) {
        try {
          await col.compact();
        } catch {
          /* best effort on shutdown */
        }
      }
      // Stop the autocompaction timers so the process can exit cleanly.
      for (const s of stores) s.stopAutocompaction();
      stores.length = 0;
      open.clear();
    },
  };
}
