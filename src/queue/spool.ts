import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Collection } from '../db/index.js';
import type { Logger } from '../logger.js';

// =============================================================================
// SpoolQueue — durable, DB-backed store-and-forward with a file failsafe.
//
// Every outbound result upload is written to the `spool` collection BEFORE we
// try to deliver it, so a server/network outage (or a crash) never loses a
// result. A worker drains the pending rows in timestamp order; on repeated
// failure a row is parked as `state: "failed"` for manual attention (surfaced
// in the admin UI).
//
// V2 moves the spool from spool\<id>\{pending,failed}\*.json files into the
// embedded DB. These rows are patient results that exist NOWHERE ELSE, so the
// durability the file version got from a synchronous writeFileSync is kept two
// ways:
//   * every write is AWAITED — enqueue resolves only once the row is in the DB,
//     exactly as the caller used to wait on the file write;
//   * a FAILSAFE — if a DB write ever throws, the envelope is written to
//     spool\<id>\failsafe\<id>.json and logged loudly, and recovered into the
//     DB on the next start. A result is never dropped because the DB hiccuped.
// An in-memory mirror answers the dashboard's counts/lists synchronously.
//
// ONE ITEM'S FAILURE IS NOT THE QUEUE'S. A delivery that fails because of the
// item — no order row in HMIS for that barcode, a control run under a made-up
// id — moves on to the next item in the same pass. Only a failure that says
// the gateway itself is unreachable (an error carrying `holdQueue: true`, see
// HmisUnavailableError) ends the pass, because then every item would fail the
// same way.
// =============================================================================

/** An error whose `holdQueue` is true stops the drain pass; anything else fails only its item. */
const holdsQueue = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { holdQueue?: unknown }).holdQueue === true;

export interface SpoolEnvelope<T> {
  id: string;
  createdAt: string;
  attempts: number;
  lastError?: string | null;
  payload: T;
}

/** A stored envelope: its state and the analyzer it belongs to. */
export interface SpoolDoc<T> extends SpoolEnvelope<T> {
  _id: string;
  analyzerId: string;
  state: 'pending' | 'failed';
}

export type Handler<T> = (payload: T, env: SpoolEnvelope<T>) => Promise<void>;

const MAX_ATTEMPTS = 50;

/**
 * Fold an id into something a filesystem will accept (the failsafe file, and
 * historically the spool filename). Applied at enqueue so the id the mirror
 * and DB use is the same one the failsafe file would be named after.
 *
 * Result ids are `<barcode>-<hash>`, and the barcode comes straight off the
 * analyzer, so it is fully untrusted text: a Maglumi QC record arrived as
 * `KN TG 2 <0.02` and Windows rejects `<` with ENOENT. Windows also bans
 * > : " / \ | ? * and control characters, strips trailing dots and spaces, and
 * reserves the old DOS device names.
 *
 * The 24-hex-char hash that makes a result id unique sits at the END, so an
 * over-long id is trimmed from the front — trimming the tail would collide
 * every message for one sample onto a single id.
 */
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function safeSpoolId(id: string): string {
  let s = id.replace(/[<>:"\/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
  if (s.length > 120) s = s.slice(-120);
  if (!s || RESERVED_DEVICE_NAME.test(s)) s = `id_${s}`;
  return s;
}

export class SpoolQueue<T> {
  /** In-memory authoritative mirror of the DB rows for this analyzer. */
  private readonly pending = new Map<string, SpoolEnvelope<T>>();
  private readonly failed = new Map<string, SpoolEnvelope<T>>();
  private readonly failsafeDir: string;
  private timer: NodeJS.Timeout | null = null;
  private draining = false;
  private loaded = false;
  /** Ids discarded mid-delivery; drain must not write them back out. */
  private readonly discarded = new Set<string>();
  private handler: Handler<T> | null = null;

  constructor(
    private readonly col: Collection<SpoolDoc<T>>,
    private readonly analyzerId: string,
    /** Base dir for the failsafe files and for the pre-V2 pending/failed dirs. */
    private readonly baseDir: string,
    private readonly logger: Logger,
  ) {
    this.failsafeDir = join(baseDir, 'failsafe');
  }

  /** Load this analyzer's rows into the mirror, recover failsafe files, and
   *  ingest any pre-V2 file spool (pending/, failed/) so an upgrade keeps its
   *  undelivered results. */
  async init(): Promise<void> {
    if (this.loaded) return;
    await this.recoverFailsafe();
    await this.recoverLegacyFiles();
    const docs = await this.col.find({ analyzerId: this.analyzerId });
    for (const d of docs) {
      const env: SpoolEnvelope<T> = { id: d.id, createdAt: d.createdAt, attempts: d.attempts, lastError: d.lastError, payload: d.payload };
      (d.state === 'failed' ? this.failed : this.pending).set(env.id, env);
    }
    this.loaded = true;
  }

  /** Persist a payload durably, then kick the worker. Returns the assigned id. */
  async enqueue(payload: T, id = `${Date.now()}-${randomUUID()}`): Promise<string> {
    const safeId = safeSpoolId(id);
    if (safeId !== id) {
      this.logger.warn({ id, safeId }, 'spool id contained characters the filesystem rejects — stored under a folded id');
    }
    const env: SpoolEnvelope<T> = { id: safeId, createdAt: new Date().toISOString(), attempts: 0, payload };
    this.pending.set(safeId, env);
    await this.persist(env, 'pending');
    queueMicrotask(() => void this.drain());
    return safeId;
  }

  start(handler: Handler<T>, intervalMs = 15_000): void {
    this.handler = handler;
    this.timer = setInterval(() => void this.drain(), intervalMs);
    void this.drain();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  counts(): { pending: number; failed: number } {
    return { pending: this.pending.size, failed: this.failed.size };
  }

  listPending(limit = 100): SpoolEnvelope<T>[] {
    return this.ordered(this.pending).slice(0, limit);
  }

  listFailed(limit = 100): SpoolEnvelope<T>[] {
    return this.ordered(this.failed).slice(0, limit);
  }

  /** Move a failed item back to pending (admin "retry" action). */
  async requeueFailed(id: string): Promise<boolean> {
    const env = this.failed.get(id);
    if (!env) return false;
    this.failed.delete(id);
    env.attempts = 0;
    this.pending.set(id, env);
    await this.persist(env, 'pending');
    queueMicrotask(() => void this.drain());
    return true;
  }

  /** Drop an item from the queue entirely (admin "remove" action).
   *
   *  Deleting is not enough on its own: the drain worker may already be
   *  awaiting delivery of this very item, and a failure there would write the
   *  envelope back out and resurrect what the operator just discarded. Record
   *  the id so drain knows to let it go. */
  async discard(id: string): Promise<boolean> {
    const existed = this.pending.delete(id) || this.failed.delete(id);
    if (existed) {
      if (this.draining) this.discarded.add(id);
      await this.removeDoc(id);
    }
    return existed;
  }

  // ---------------------------------------------------------------------------
  private async drain(): Promise<void> {
    if (this.draining || !this.handler) return;
    this.draining = true;
    try {
      for (const id of [...this.pending.keys()].sort()) {
        const env = this.pending.get(id);
        if (!env) continue;
        try {
          await this.handler(env.payload, env);
          this.discarded.delete(id);
          this.pending.delete(id);
          await this.removeDoc(id);
        } catch (err) {
          // Discarded by the operator while this attempt was in flight — let it go.
          if (this.discarded.delete(id)) {
            this.pending.delete(id);
            await this.removeDoc(id);
            continue;
          }
          env.attempts += 1;
          env.lastError = err instanceof Error ? err.message : String(err);
          if (env.attempts >= MAX_ATTEMPTS) {
            this.pending.delete(id);
            this.failed.set(id, env);
            await this.persist(env, 'failed');
            this.logger.error({ id, attempts: env.attempts, err: env.lastError }, 'spool item parked as failed');
          } else {
            await this.persist(env, 'pending');
            this.logger.warn({ id, attempts: env.attempts, err: env.lastError }, 'spool delivery failed, will retry');
            // The gateway is down: back off the whole pass. Anything else is
            // this item's problem — carry on with the next one.
            if (holdsQueue(err)) break;
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /** Mirror rows oldest-first; ids are Date.now()-prefixed → lexical ≈ chronological. */
  private ordered(m: Map<string, SpoolEnvelope<T>>): SpoolEnvelope<T>[] {
    return [...m.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  private docId(id: string): string {
    return `${this.analyzerId}:${id}`;
  }

  /** Write one envelope through to the DB; a failure routes it to the failsafe. */
  private async persist(env: SpoolEnvelope<T>, state: 'pending' | 'failed'): Promise<void> {
    const _id = this.docId(env.id);
    try {
      await this.col.update({ _id }, { _id, analyzerId: this.analyzerId, state, ...env }, { upsert: true });
    } catch (err) {
      this.failsafe(env, state, err);
    }
  }

  private async removeDoc(id: string): Promise<void> {
    try {
      await this.col.remove({ _id: this.docId(id) }, {});
    } catch (err) {
      this.logger.warn({ id, err: err instanceof Error ? err.message : String(err) }, 'could not remove a drained spool row (will be ignored on reload)');
    }
  }

  /** A DB write failed: never lose the result — put it on disk, loudly. */
  private failsafe(env: SpoolEnvelope<T>, state: 'pending' | 'failed', err: unknown): void {
    try {
      mkdirSync(this.failsafeDir, { recursive: true });
      writeFileSync(join(this.failsafeDir, `${env.id}.json`), JSON.stringify({ state, env }), 'utf8');
      this.logger.error(
        { id: env.id, barcode: (env.payload as { barcode?: string })?.barcode, err: err instanceof Error ? err.message : String(err) },
        'SPOOL DB WRITE FAILED — result written to the failsafe file so it is not lost; it will be recovered on next start',
      );
    } catch (e) {
      this.logger.error(
        { id: env.id, err: e instanceof Error ? e.message : String(e) },
        'SPOOL DB AND FAILSAFE WRITE BOTH FAILED — a result may be at risk',
      );
    }
  }

  /** Re-ingest any failsafe files written during a past DB outage. */
  private async recoverFailsafe(): Promise<void> {
    let files: string[];
    try {
      files = readdirSync(this.failsafeDir);
    } catch {
      return; // no failsafe dir — nothing to recover
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const path = join(this.failsafeDir, f);
      try {
        const { state, env } = JSON.parse(readFileSync(path, 'utf8')) as { state: 'pending' | 'failed'; env: SpoolEnvelope<T> };
        const _id = this.docId(env.id);
        await this.col.update({ _id }, { _id, analyzerId: this.analyzerId, state: state ?? 'pending', ...env }, { upsert: true });
        unlinkSync(path);
        this.logger.warn({ id: env.id }, 'recovered a spool item from the failsafe file into the DB');
      } catch (e) {
        this.logger.error({ file: f, err: e instanceof Error ? e.message : String(e) }, 'could not recover a failsafe spool item');
      }
    }
  }

  /**
   * Pre-V2 upgrade: ingest the old file spool (spool\<id>\pending\*.json and
   * \failed\*.json) into the DB once, so a site that upgrades does not lose the
   * patient results that were queued when it did. Each file is moved into the
   * DB and deleted; the empty dirs are removed so this runs only once.
   */
  private async recoverLegacyFiles(): Promise<void> {
    for (const state of ['pending', 'failed'] as const) {
      const dir = join(this.baseDir, state);
      let files: string[];
      try {
        files = readdirSync(dir);
      } catch {
        continue; // no legacy dir — nothing to ingest
      }
      let moved = 0;
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const path = join(dir, f);
        try {
          const env = JSON.parse(readFileSync(path, 'utf8')) as SpoolEnvelope<T>;
          if (!env?.id) continue;
          const _id = this.docId(env.id);
          await this.col.update({ _id }, { _id, analyzerId: this.analyzerId, state, ...env }, { upsert: true });
          (state === 'failed' ? this.failed : this.pending).set(env.id, env);
          unlinkSync(path);
          moved++;
        } catch (e) {
          this.logger.error({ file: f, err: e instanceof Error ? e.message : String(e) }, 'could not ingest a legacy spool file');
        }
      }
      try {
        rmdirSync(dir); // only succeeds once empty — leaves it if anything remains
      } catch {
        /* not empty or in use — fine */
      }
      if (moved) this.logger.warn({ state, moved, from: dir }, 'ingested the pre-V2 file spool into the DB');
    }
  }
}
