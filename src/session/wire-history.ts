import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import type { WireLogEntry } from './orchestrator.js';

// =============================================================================
// Wire history: the console's view of the on-disk wire log (see wire-audit.ts).
//
// The dashboard's Wire log tab shows the in-memory ring, the last couple of
// hundred frames. The full machine page and the IM channel page need more:
//
//   readWireHistory   every frame of the last N local days, newest first
//   wireChannel       which link of a two-channel machine (IM) a frame used
//   summarizeFrame    one line per frame: type, barcode, tests / ack / status
//   buildTrail        everything that happened to one barcode, start to end
//   paginate          one page of any list, with its totals
//
// Pure apart from readWireHistory, which reads files and caches each one by
// size + mtime, so the IM page's 5-second refresh does not re-parse a day file
// that has not changed.
// =============================================================================

export type WireChannel = 'orders' | 'results';

export const HISTORY_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

interface CachedFile {
  size: number;
  mtimeMs: number;
  entries: WireLogEntry[];
}
const fileCache = new Map<string, CachedFile>();

function parseFile(path: string, size: number, mtimeMs: number): WireLogEntry[] {
  const hit = fileCache.get(path);
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.entries;
  const entries: WireLogEntry[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as WireLogEntry;
      if (e && e.at && e.direction) entries.push(e);
    } catch {
      /* a torn last line, skip it */
    }
  }
  fileCache.set(path, { size, mtimeMs, entries });
  return entries;
}

/** Local calendar day as the file names carry it: "2026-12-13". */
function localDay(t: number): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Every frame of the last `days` local days (today included), newest first.
 * `base` is the configured wire log name (logs/wire-im.log); the day files sit
 * beside it as wire-im-2026-12-13.log, overflow parts as wire-im-2026-12-13.1.log.
 * A missing directory or unreadable file is an empty contribution, never a throw.
 */
export function readWireHistory(base: string, days = HISTORY_DAYS, now = Date.now()): WireLogEntry[] {
  const dir = dirname(base);
  const ext = extname(base) || '.log';
  const stem = basename(base, ext);
  const first = localDay(now - (days - 1) * DAY_MS);
  const cutoff = new Date(`${first}T00:00:00`).getTime();
  const nameRe = new RegExp(`^${escapeRe(stem)}-(\\d{4}-\\d{2}-\\d{2})(?:\\.\\d+)?${escapeRe(ext)}$`);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
  for (const f of names) {
    const m = nameRe.exec(f);
    if (!m || m[1]! < first) continue;
    try {
      const st = statSync(join(dir, f));
      files.push({ path: join(dir, f), size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      /* removed between readdir and stat */
    }
  }
  const all: WireLogEntry[] = [];
  for (const f of files) {
    try {
      for (const e of parseFile(f.path, f.size, f.mtimeMs)) {
        if (Date.parse(e.at) >= cutoff) all.push(e);
      }
    } catch {
      /* unreadable, skip */
    }
  }
  // Day files and overflow parts interleave by name; the timestamps decide.
  all.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return all;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---- HL7 helpers -------------------------------------------------------------

interface Hl7Lite {
  type: string;
  controlId: string;
  segs: string[][];
}

function hl7(text: string): Hl7Lite | null {
  const start = text.indexOf('MSH|');
  if (start < 0) return null;
  const segs = text
    .slice(start)
    .split(/\r\n|\r|\n/)
    .map((s) => s.replace(/[\x0b\x1c]/g, '').trim())
    .filter(Boolean)
    .map((s) => s.split('|'));
  const msh = segs[0]!;
  // MSH-1 is the field separator itself, so MSH-n is index n-1.
  return { type: msh[8] ?? '', controlId: msh[9] ?? '', segs };
}

const seg = (m: Hl7Lite, name: string) => m.segs.filter((s) => s[0] === name);
const comp1 = (v: string | undefined) => (v ?? '').split('^')[0] ?? '';

/**
 * Which link of a two-channel machine carried a frame. Frames written since
 * this version carry `channel`; older ones are told apart by message type:
 * orders and their acks (ACK^O01 / ACK^O21) on one side, everything else
 * (results, specimen status and the acks the connector returns) on the other.
 */
export function wireChannel(e: WireLogEntry): WireChannel {
  if (e.channel) return e.channel;
  const m = hl7(e.text);
  if (!m) return 'orders';
  const t = m.type.toUpperCase();
  if (/^(ORM|OML|QBP|QRY)/.test(t)) return 'orders';
  if (/^ACK\^O/.test(t)) return 'orders';
  return 'results';
}

/** SAC-8 container status, HL7 table 0370. */
const CONTAINER_STATUS: Record<string, string> = {
  I: 'identified',
  P: 'in position',
  O: 'in process',
  R: 'process completed',
  L: 'left equipment',
  M: 'missing',
  X: 'container unavailable',
  U: 'unknown',
};

export interface FrameSummary {
  at: string;
  direction: 'IN' | 'OUT';
  channel: WireChannel;
  /** MSH-9 ("ORM^O01"), or "frame" for a non-HL7 line. */
  type: string;
  controlId: string;
  /** The tube the frame is about, where it names one. */
  barcode: string;
  /** Short human line: tests ordered, ack code, status, values. */
  detail: string;
  /** For an ack: AA / CA / AE / AR … */
  ack?: string;
  /** For an ack: the control id it answers. */
  acks?: string;
  text: string;
}

/** The tube a message is about: ORC-2/3, OBR-2/3, SAC-3, PID-3 in that order. */
function barcodeOf(m: Hl7Lite): string {
  for (const s of seg(m, 'ORC')) if (s[2] || s[3]) return comp1(s[2] || s[3]);
  for (const s of seg(m, 'OBR')) if (s[2] || s[3]) return comp1(s[2] || s[3]);
  for (const s of seg(m, 'SAC')) if (s[3]) return comp1(s[3]);
  for (const s of seg(m, 'SPM')) if (s[2]) return comp1(s[2]);
  return '';
}

export function summarizeFrame(e: WireLogEntry): FrameSummary {
  const base = { at: e.at, direction: e.direction, channel: wireChannel(e), text: e.text };
  const m = hl7(e.text);
  if (!m) {
    const flat = e.text.replace(/[\r\n]+/g, ' ').trim();
    return { ...base, type: 'frame', controlId: '', barcode: '', detail: flat.length > 140 ? flat.slice(0, 140) + '…' : flat };
  }
  const t = m.type.toUpperCase();
  const barcode = barcodeOf(m);
  const out: FrameSummary = { ...base, type: m.type, controlId: m.controlId, barcode, detail: '' };
  const msa = seg(m, 'MSA')[0];
  if (/^ACK/.test(t) && msa) {
    out.ack = (msa[1] ?? '').toUpperCase();
    out.acks = comp1(msa[2]);
    const err = [msa[3], ...seg(m, 'ERR').map((s) => s.slice(1).filter(Boolean).join(' '))].filter(Boolean).join(' — ');
    out.detail = `MSA ${out.ack}${err ? ' — ' + err : ''}`;
  } else if (/^(ORM|OML)/.test(t)) {
    const tests = seg(m, 'OBR').map((s) => comp1(s[4])).filter(Boolean);
    out.detail = `${tests.length} test${tests.length === 1 ? '' : 's'}: ${tests.join(', ')}`;
  } else if (/^SSU/.test(t)) {
    const eq = comp1(seg(m, 'EQU')[0]?.[1]);
    const st = seg(m, 'SAC').map((s) => (s[8] ?? '').toUpperCase());
    out.detail = `${st.map((c) => CONTAINER_STATUS[c] ?? c).join(', ') || 'status'}${eq ? ' on ' + eq : ''}`;
  } else if (/^ORU/.test(t)) {
    const obx = seg(m, 'OBX').map((s) => `${comp1(s[3])}=${s[5] ?? ''}`);
    out.detail = `${obx.length} value${obx.length === 1 ? '' : 's'}: ${obx.join(', ')}`;
  } else {
    out.detail = m.segs.slice(1).map((s) => s[0]).join(' ');
  }
  return out;
}

/**
 * Summaries newest first, with every ack labelled with the tube of the
 * message it answers (an ACK carries only the control id). `newestFirst`
 * must be newest first, as readWireHistory returns it.
 */
export function summarizeFrames(newestFirst: WireLogEntry[]): FrameSummary[] {
  const rows = newestFirst.map(summarizeFrame);
  const byControl = new Map<string, string>();
  // Oldest first, so an ack meets the message it answers before itself.
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.ack !== undefined) {
      if (!r.barcode && r.acks) r.barcode = byControl.get(`${otherDir(r.direction)}|${r.acks}`) ?? '';
    } else if (r.controlId && r.barcode) {
      byControl.set(`${r.direction}|${r.controlId}`, r.barcode);
    }
  }
  return rows;
}

const otherDir = (d: 'IN' | 'OUT') => (d === 'IN' ? 'OUT' : 'IN');

// ---- one tube, start to end --------------------------------------------------

export interface TrailEvent {
  at: string;
  direction: 'IN' | 'OUT';
  channel: WireChannel;
  kind: 'order' | 'order-ack' | 'status' | 'result' | 'result-ack' | 'other';
  type: string;
  detail: string;
  text: string;
}

export interface Trail {
  barcode: string;
  /** Oldest first. */
  events: TrailEvent[];
  /** Every test sent to the machine for this tube, in order of first send. */
  ordered: string[];
  /** Times an order message for the tube went out. */
  orderSends: number;
  /** The receiver's answer to the last order message, e.g. "CA". */
  lastAck: string | null;
  /** Codes that came back in result messages. */
  resulted: string[];
  /** Ordered, but no value back yet. */
  missing: string[];
  /** Last container status seen (SSU), e.g. "identified on VITROS 5600-2". */
  lastStatus: string | null;
  /** Plain-language verdict for the operator. */
  verdict: string;
}

/**
 * Everything the wire log holds for one barcode, oldest first, and what it
 * adds up to. `entries` may be in any order.
 */
export function buildTrail(entries: WireLogEntry[], barcode: string): Trail {
  const want = barcode.trim();
  const re = new RegExp(`(^|[^A-Za-z0-9])${escapeRe(want)}([^A-Za-z0-9]|$)`);
  const sorted = [...entries].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const rows = sorted.map(summarizeFrame);
  const ourControls = new Set<string>();
  const events: TrailEvent[] = [];
  const ordered: string[] = [];
  const resulted = new Set<string>();
  let orderSends = 0;
  let lastAck: string | null = null;
  let lastStatus: string | null = null;

  for (const r of rows) {
    const mentions = want !== '' && re.test(r.text);
    if (r.ack !== undefined) {
      if (!r.acks || !ourControls.has(`${otherDir(r.direction)}|${r.acks}`)) continue;
      const isOrderAck = r.direction === 'IN';
      if (isOrderAck) lastAck = r.ack;
      events.push({ ...ev(r), kind: isOrderAck ? 'order-ack' : 'result-ack' });
      continue;
    }
    if (!mentions) continue;
    if (r.controlId) ourControls.add(`${r.direction}|${r.controlId}`);
    const t = r.type.toUpperCase();
    if (/^(ORM|OML)/.test(t)) {
      orderSends++;
      const m = hl7(r.text)!;
      for (const s of seg(m, 'OBR')) {
        const c = comp1(s[4]);
        if (c && !ordered.includes(c)) ordered.push(c);
      }
      events.push({ ...ev(r), kind: 'order' });
    } else if (/^SSU/.test(t)) {
      lastStatus = r.detail;
      events.push({ ...ev(r), kind: 'status' });
    } else if (/^ORU/.test(t)) {
      const m = hl7(r.text)!;
      for (const s of seg(m, 'OBX')) {
        const c = comp1(s[3]);
        if (c) resulted.add(c);
      }
      events.push({ ...ev(r), kind: 'result' });
    } else {
      events.push({ ...ev(r), kind: 'other' });
    }
  }

  const missing = ordered.filter((c) => !resulted.has(c));
  let verdict: string;
  if (!events.length) verdict = `Nothing for ${want} on the wire in the last ${HISTORY_DAYS} days.`;
  else if (!orderSends) verdict = resulted.size ? 'Results arrived, but no order for this tube was sent from here.' : 'Seen on the wire, but no order was sent from here.';
  else if (lastAck && !['AA', 'CA'].includes(lastAck)) verdict = `The machine refused the order (MSA ${lastAck}).`;
  else if (!lastAck) verdict = 'Order sent, but no acknowledgement was received.';
  else if (!lastStatus && !resulted.size) verdict = 'Order accepted by the middleware, but no analyzer has reported this tube yet: not loaded, or its tests are not set up on the machine.';
  else if (!resulted.size) verdict = `The analyzer has the tube (${lastStatus}); no results yet.`;
  else if (missing.length) verdict = `${resulted.size} result code${resulted.size === 1 ? '' : 's'} back; ${missing.length} ordered test${missing.length === 1 ? '' : 's'} still without a value.`;
  else verdict = 'All ordered tests have a result.';

  return { barcode: want, events, ordered, orderSends, lastAck, resulted: [...resulted], missing, lastStatus, verdict };
}

function ev(r: FrameSummary): Omit<TrailEvent, 'kind'> {
  return { at: r.at, direction: r.direction, channel: r.channel, type: r.type, detail: r.detail, text: r.text };
}

// ---- pagination ----------------------------------------------------------------

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pages: number;
  size: number;
}

export function paginate<T>(list: T[], page: number, size: number): Page<T> {
  const s = Math.min(200, Math.max(1, Math.floor(size) || 50));
  const pages = Math.max(1, Math.ceil(list.length / s));
  const p = Math.min(pages, Math.max(1, Math.floor(page) || 1));
  return { items: list.slice((p - 1) * s, p * s), total: list.length, page: p, pages, size: s };
}
