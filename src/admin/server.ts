import http from 'node:http';
import os from 'node:os';
import type { Logger } from '../logger.js';
import type { AnalyzerStatus, ForceReport, WireLogEntry } from '../session/orchestrator.js';
import type { SpoolEnvelope } from '../queue/spool.js';
import type { HmisResultUpload } from '../types.js';
import { renderDashboard } from './dashboard.js';
import { renderConnectorTool } from './connector-tool.js';
import { renderAutoCertify } from './auto-certify.js';
import type { AutoCertifyService } from '../autocertify/service.js';
import { HISTORY_DAYS, buildTrail, paginate, summarizeFrames, wireChannel } from '../session/wire-history.js';
import { ProbeSession, type ProbeTransportConfig } from '../probe/session.js';
import { FAMILY_LABELS, identify, knownProtocols, parsePayload } from '../probe/identify.js';
import { listSerialPorts, scanTcp, sweepBaudRates } from '../probe/discover.js';
import { renderLoginPage, type LoginView } from './login.js';
import { ZYDUS_LOGO_SVG } from './logo.js';
import {
  AuthStore,
  LoginThrottle,
  SESSION_COOKIE,
  SessionStore,
  checkPasswordStrength,
  readCookie,
} from './auth.js';

export interface AdminBackend {
  statuses(): AnalyzerStatus[];
  wire(id: string): WireLogEntry[] | null;
  spool(id: string): { pending: SpoolEnvelope<HmisResultUpload>[]; failed: SpoolEnvelope<HmisResultUpload>[] } | null;
  retry(id: string, msgId: string): boolean;
  clearWire(id: string): boolean;
  remove(id: string, msgId: string): boolean;
  /** filing.mode "staged" analyzers — null for a queued one. */
  staged(id: string): StagedSummary[] | null;
  /** The order store, each HMIS row marked sync / no-sync. */
  ordersView(id: string): OrderView[] | null;
  /** Push one barcode's order to the analyzer again (whole order, rows read
   *  from HMIS afresh). Null for an unknown barcode; throws with the reason
   *  when the push cannot be made. */
  resendOrder(id: string, barcode: string): Promise<ResendReport | null>;
  fileNow(id: string, barcode: string): Promise<boolean>;
  /** Returns the barcode the sample now sits under, or null. */
  rekey(id: string, from: string, to: string): string | null;
  removeStaged(id: string, barcode: string): boolean;
  /** The console's "Force" push (config Force_Hmis) — offered only when a
   *  password is set, and only run when it matches. */
  forceEnabled(): boolean;
  forcePasswordOk(given: string): boolean;
  force(id: string, barcode: string): Promise<ForceReport | null>;
  /** The Auto Certify job behind the /auto-certify page. */
  autoCertify(): AutoCertifyService;
  /** True when a two-channel machine (IM) is configured, read from config —
   *  cheaper than statuses(), which reads every staged result file. Optional:
   *  a backend without it is asked through statuses() instead. */
  hasChannels?(): boolean;
  /** The on-disk wire log of the last days, newest first. Optional: without
   *  it the machine page and the IM page fall back to the in-memory ring. */
  wireHistory?(id: string, days?: number): WireLogEntry[] | null;
  /** True for a two-channel machine (IM). */
  hasResultChannel?(id: string): boolean;
  /** Every stored order touched since `sinceMs`, newest first. */
  ordersSince?(id: string, sinceMs: number): OrderView[] | null;
  /** The whole upload queue. */
  spoolAll?(id: string): { pending: SpoolEnvelope<HmisResultUpload>[]; failed: SpoolEnvelope<HmisResultUpload>[] } | null;
}

/** ?limit=20 (the dashboard's short view) or ?page=&size=&q= (the machine page). */
interface ListQuery {
  limit: number | null;
  page: number | null;
  size: number;
  q: string;
}

function listQuery(url: URL): ListQuery {
  const num = (k: string): number | null => {
    const v = url.searchParams.get(k);
    if (v === null || v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  };
  return {
    limit: num('limit'),
    page: num('page'),
    size: num('size') ?? 50,
    q: (url.searchParams.get('q') ?? '').trim().toLowerCase(),
  };
}

/** Start of the machine page's window: local midnight HISTORY_DAYS-1 days ago. */
function historyCutoff(now = Date.now()): number {
  const d = new Date(now - (HISTORY_DAYS - 1) * 24 * 60 * 60 * 1000);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
import type { StagedSummary } from '../results/store.js';
import type { OrderView, ResendReport } from '../session/orchestrator.js';

/** Plenty for a login form; anything larger is not a request we serve. */
const MAX_BODY_BYTES = 16 * 1024;

// Local-only admin + monitoring UI. Bind to 127.0.0.1 so it isn't exposed on
// the hospital LAN. Shows analyzer connection state, live wire log, and the
// store-and-forward backlog with a manual retry for parked items.
//
// Everything except the sign-in pages and the logo sits behind a session
// cookie: the PC is on the lab floor, often unattended, and the wire log
// carries patient barcodes and results.
export class AdminServer {
  private server: http.Server | null = null;
  private readonly sessions = new SessionStore();
  private readonly throttle = new LoginThrottle();
  private sweeper: NodeJS.Timeout | null = null;
  // The Connector Tool's probe. One per console: it is a commissioning
  // instrument, not a service, and two probes racing for the same port would
  // only produce a capture nobody can read.
  private probe: ProbeSession | null = null;

  constructor(
    private readonly backend: AdminBackend,
    private readonly host: string,
    private readonly port: number,
    private readonly logger: Logger,
    private readonly auth: AuthStore,
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handle(req, res);
      });
      this.server = server;

      // Without this, a bind failure surfaces as an unhandled 'error' event and
      // takes the whole process down with a stack dump — after the analyzer
      // links are already up. Turn it into a fatal the caller can report.
      server.once('error', (err: NodeJS.ErrnoException) => {
        reject(
          err.code === 'EADDRINUSE'
            ? new Error(
                `admin dashboard cannot bind ${this.host}:${this.port} — another lab-connector is probably already running (change admin.port to use a different one)`,
              )
            : err,
        );
      });

      server.listen(this.port, this.host, () => {
        // Same guard as TcpTransport.listen: the OS may hand back a different
        // port than asked for (seen 2026-09-16, a host-level bind rewrite).
        // Report it instead of logging a URL nobody can open.
        const addr = server.address();
        const bound = typeof addr === 'object' && addr ? addr.port : this.port;
        if (this.port !== 0 && bound !== this.port) {
          server.close();
          reject(
            new Error(
              `admin dashboard asked for ${this.host}:${this.port} but the OS bound port ${bound} — something on this PC ` +
                'is rewriting socket binds (a security agent / network sandbox); fix that at the OS level.',
            ),
          );
          return;
        }
        this.sweeper = setInterval(() => this.sessions.sweep(), 15 * 60 * 1000);
        this.sweeper.unref();
        this.logger.info({ url: `http://${this.host}:${this.port}`, boundPort: bound }, 'admin dashboard listening');
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.probe) await this.probe.stop().catch(() => {});
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  // ---------------------------------------------------------------------------
  // Routing
  // ---------------------------------------------------------------------------
  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.port}`);
    const p = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // ---- public ----
      if (method === 'GET' && p === '/assets/zydus-logo.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' });
        return void res.end(ZYDUS_LOGO_SVG);
      }
      if (method === 'GET' && (p === '/login' || p === '/reset')) return this.getLogin(req, res, url, p);
      if (method === 'POST' && p === '/login') return await this.postLogin(req, res);
      if (method === 'POST' && p === '/reset') return await this.postReset(req, res);

      // ---- everything below needs a session ----
      const sid = readCookie(req.headers.cookie, SESSION_COOKIE);
      const session = this.sessions.get(sid);

      if (method === 'POST' && p === '/logout') {
        this.sessions.destroy(sid);
        return this.redirect(res, '/login', this.clearCookie());
      }

      if (!session) {
        if (p.startsWith('/api/')) return this.json(res, { error: 'unauthenticated' }, 401);
        return this.redirect(res, '/login');
      }

      if (method === 'GET' && p === '/') {
        return this.html(
          res,
          renderDashboard({
            username: session.username,
            usingDefaultPassword: this.auth.usingDefaultPassword,
            autoCertify: this.autoCertifyPage(),
          }),
        );
      }

      if (method === 'GET' && p === '/api/status') {
        return this.json(res, { analyzers: this.backend.statuses() });
      }

      if (method === 'POST' && p === '/api/password') {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        return await this.postChangePassword(req, res, session.username, sid);
      }

      // One machine, full page: the same card as the dashboard, with every
      // wire frame, result and order of the last HISTORY_DAYS days, paged.
      const machinePage = p.match(/^\/machine\/([a-z0-9-]+)$/);
      if (method === 'GET' && machinePage) {
        const id = machinePage[1]!;
        if (!this.backend.wire(id)) return this.redirect(res, '/');
        return this.html(
          res,
          renderDashboard({
            username: session.username,
            usingDefaultPassword: this.auth.usingDefaultPassword,
            autoCertify: this.autoCertifyPage(),
            machine: id,
          }),
        );
      }

      const wireMatch = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/wire$/);
      if (method === 'GET' && wireMatch) {
        const w = this.backend.wire(wireMatch[1]!);
        if (!w) return this.json(res, { error: 'unknown analyzer' }, 404);
        const { limit } = listQuery(url);
        return this.json(res, limit ? { wire: w.slice(-limit), total: w.length } : { wire: w });
      }

      // The wire log on disk, newest first, one page at a time. A two-channel
      // machine (IM) can be narrowed to one link with ?channel=orders|results.
      const wireHistory = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/wire\/history$/);
      if (method === 'GET' && wireHistory) {
        const id = wireHistory[1]!;
        const all = this.wireOf(id);
        if (!all) return this.json(res, { error: 'unknown analyzer' }, 404);
        const q = listQuery(url);
        const channel = url.searchParams.get('channel');
        const twoChannel = this.backend.hasResultChannel?.(id) ?? false;
        let list = all.map((e) => (twoChannel ? { ...e, channel: wireChannel(e) } : e));
        if (twoChannel && (channel === 'orders' || channel === 'results')) list = list.filter((e) => e.channel === channel);
        if (q.q) list = list.filter((e) => e.text.toLowerCase().includes(q.q));
        return this.json(res, { ...paginate(list, q.page ?? 1, q.size), days: HISTORY_DAYS, twoChannel });
      }

      // A two-channel machine's links, one short summary list each: the IM
      // page's "recent messages" under the order and result cards.
      const messagesMatch = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/messages$/);
      if (method === 'GET' && messagesMatch) {
        const all = this.wireOf(messagesMatch[1]!);
        if (!all) return this.json(res, { error: 'unknown analyzer' }, 404);
        const limit = Math.min(200, listQuery(url).limit ?? 20);
        // Only the newest frames are summarized; a little headroom so an
        // ack's order is usually inside the window that labels it.
        const rows = summarizeFrames(all.slice(0, limit * 8)).map(({ text, ...r }) => ({ ...r, text: text.length > 4000 ? text.slice(0, 4000) + '…' : text }));
        return this.json(res, {
          orders: rows.filter((r) => r.channel === 'orders').slice(0, limit),
          results: rows.filter((r) => r.channel === 'results').slice(0, limit),
          days: HISTORY_DAYS,
        });
      }

      // Everything the wire log, the order store and the result store hold
      // for one tube: the IM page's "Track a tube".
      const trailMatch = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/trail\/([^/]+)$/);
      if (method === 'GET' && trailMatch) {
        const id = trailMatch[1]!;
        const barcode = decodeURIComponent(trailMatch[2]!).trim();
        if (!barcode) return this.json(res, { error: 'a barcode is required' }, 400);
        const all = this.wireOf(id);
        if (!all) return this.json(res, { error: 'unknown analyzer' }, 404);
        const key = barcode.toUpperCase();
        const order = (this.backend.ordersSince?.(id, 0) ?? this.backend.ordersView(id) ?? []).find(
          (o) => o.barcode.toUpperCase() === key || o.sampleId.toUpperCase() === key,
        );
        const result = (this.backend.staged(id) ?? []).find((s) => s.barcode.toUpperCase() === key) ?? null;
        return this.json(res, { ...buildTrail(all, barcode), order: order ?? null, result, days: HISTORY_DAYS });
      }

      const spoolMatch = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/spool$/);
      if (method === 'GET' && spoolMatch) {
        const id = spoolMatch[1]!;
        const q = listQuery(url);
        if (!q.limit && !q.page) {
          const s = this.backend.spool(id);
          return s ? this.json(res, s) : this.json(res, { error: 'unknown analyzer' }, 404);
        }
        const s = this.backend.spoolAll?.(id) ?? this.backend.spool(id);
        if (!s) return this.json(res, { error: 'unknown analyzer' }, 404);
        // Failed first (they need a person), then pending; each kept apart so
        // the page can still tell them apart.
        let list = [...s.failed.map((e) => ({ ...e, failed: true })), ...s.pending.map((e) => ({ ...e, failed: false }))];
        if (q.q) list = list.filter((e) => String(e.payload?.barcode ?? '').toLowerCase().includes(q.q));
        const pg = q.page ? paginate(list, q.page, q.size) : paginate(list, 1, q.limit!);
        return this.json(res, {
          ...pg,
          failed: pg.items.filter((e) => e.failed),
          pending: pg.items.filter((e) => !e.failed),
          failedTotal: s.failed.length,
          pendingTotal: s.pending.length,
        });
      }

      const clearWireMatch = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/wire$/);
      if (method === 'DELETE' && clearWireMatch) {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        const ok = this.backend.clearWire(clearWireMatch[1]!);
        return this.json(res, ok ? { ok } : { error: 'unknown analyzer' }, ok ? 200 : 404);
      }

      const retryMatch = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/retry\/(.+)$/);
      if (method === 'POST' && retryMatch) {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        const ok = this.backend.retry(retryMatch[1]!, decodeURIComponent(retryMatch[2]!));
        return this.json(res, { ok }, ok ? 200 : 404);
      }

      // Discards a sample so it is never filed. Guarded by same-origin like the
      // other mutating routes; the log records who dropped what.
      const removeMatch = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/queue\/(.+)$/);
      if (method === 'DELETE' && removeMatch) {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        const msgId = decodeURIComponent(removeMatch[2]!);
        const ok = this.backend.remove(removeMatch[1]!, msgId);
        if (ok) this.logger.warn({ analyzer: removeMatch[1], msgId }, 'queued sample removed from the admin console');
        return this.json(res, ok ? { ok } : { error: 'unknown queue item' }, ok ? 200 : 404);
      }

      // ---- order store, annotated for the console ----
      const ordersList = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/orders$/);
      if (method === 'GET' && ordersList) {
        const id = ordersList[1]!;
        const q = listQuery(url);
        if (q.page) {
          // Machine page: every order of the window, searchable, paged.
          let list = this.backend.ordersSince?.(id, historyCutoff()) ?? this.backend.ordersView(id);
          if (!list) return this.json(res, { error: 'unknown analyzer' }, 404);
          if (q.q) list = list.filter((o) => o.barcode.toLowerCase().includes(q.q) || o.sampleId.toLowerCase().includes(q.q));
          const pg = paginate(list, q.page, q.size);
          return this.json(res, { ...pg, orders: pg.items, days: HISTORY_DAYS });
        }
        const o = this.backend.ordersView(id);
        if (!o) return this.json(res, { error: 'unknown analyzer' }, 404);
        if (q.limit) {
          const total = (this.backend.ordersSince?.(id, 0) ?? o).length;
          return this.json(res, { orders: o.slice(0, q.limit), total });
        }
        return this.json(res, { orders: o });
      }

      // "Re-send": hand a barcode's order to the analyzer again, whole. The
      // poller never offers an order twice, so this is the operator's way to
      // recover one the instrument lost. Logged on every attempt: it programs
      // work on the machine.
      const ordersResend = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/orders\/([^/]+)\/resend$/);
      if (method === 'POST' && ordersResend) {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        const id = ordersResend[1]!;
        const barcode = decodeURIComponent(ordersResend[2]!);
        this.logger.warn({ analyzer: id, barcode }, 'order re-send requested from the admin console');
        try {
          const report = await this.backend.resendOrder(id, barcode);
          return report ? this.json(res, report) : this.json(res, { error: 'unknown barcode' }, 404);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error({ analyzer: id, barcode, err: message }, 'order re-send failed');
          return this.json(res, { error: message }, 502);
        }
      }

      // ---- staged result store (filing.mode "staged") ----
      const stagedList = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/staged$/);
      if (method === 'GET' && stagedList) {
        const s = this.backend.staged(stagedList[1]!);
        if (!s) return this.json(res, { error: 'not a staged analyzer' }, 404);
        const q = listQuery(url);
        const force = this.backend.forceEnabled();
        if (!q.limit && !q.page) return this.json(res, { samples: s, force });
        // Newest first. The machine page keeps the window, plus anything still
        // waiting however old it is: a sample that has not reached HMIS must
        // not drop out of sight.
        let list = [...s].sort((a, b) => (a.firstReceivedAt < b.firstReceivedAt ? 1 : a.firstReceivedAt > b.firstReceivedAt ? -1 : 0));
        if (q.page) {
          const cutoff = historyCutoff();
          list = list.filter((x) => !x.complete || Date.parse(x.firstReceivedAt) >= cutoff);
        }
        if (q.q) list = list.filter((x) => x.barcode.toLowerCase().includes(q.q));
        const pg = q.page ? paginate(list, q.page, q.size) : paginate(list, 1, q.limit!);
        return this.json(res, { ...pg, samples: pg.items, force, days: HISTORY_DAYS });
      }

      // "Force": push a sample straight to the HMIS results endpoint, pending
      // rows unchecked. Password-gated (config Force_Hmis) and logged on every
      // attempt, because it writes patient results past the normal proof that
      // HMIS asked for them.
      const stagedForce = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/staged\/([^/]+)\/force$/);
      if (method === 'POST' && stagedForce) {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        const id = stagedForce[1]!;
        const barcode = decodeURIComponent(stagedForce[2]!);
        if (!this.backend.forceEnabled()) {
          return this.json(res, { error: 'Force is not enabled — set Force_Hmis.password in config.json' }, 404);
        }
        let password = '';
        try {
          const body = JSON.parse((await readBody(req)) || '{}') as { password?: unknown };
          password = String(body.password ?? '');
        } catch {
          /* not JSON — treated as no password */
        }
        if (!this.backend.forcePasswordOk(password)) {
          this.logger.warn({ analyzer: id, barcode }, 'FORCE push refused — wrong password');
          return this.json(res, { error: 'wrong password' }, 403);
        }
        this.logger.warn({ analyzer: id, barcode }, 'FORCE push requested from the admin console');
        try {
          const report = await this.backend.force(id, barcode);
          return report ? this.json(res, report) : this.json(res, { error: 'unknown sample' }, 404);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error({ analyzer: id, barcode, err: message }, 'FORCE push failed');
          return this.json(res, { error: message }, 502);
        }
      }

      const stagedAction = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/staged\/([^/]+)\/(file|rekey)$/);
      if (method === 'POST' && stagedAction) {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        const id = stagedAction[1]!;
        const barcode = decodeURIComponent(stagedAction[2]!);
        if (stagedAction[3] === 'file') {
          let ok: boolean;
          try {
            ok = await this.backend.fileNow(id, barcode);
          } catch (err) {
            // A refusal the operator must see — HINAI and GenX naming different
            // patients for the barcode (both HMIS mode) is not overridable.
            const message = err instanceof Error ? err.message : String(err);
            this.logger.warn({ analyzer: id, barcode, err: message }, 'file now refused');
            return this.json(res, { error: message }, 409);
          }
          return this.json(res, ok ? { ok } : { error: 'unknown sample' }, ok ? 200 : 404);
        }
        let to = '';
        try {
          const body = JSON.parse((await readBody(req)) || '{}') as { to?: unknown };
          to = String(body.to ?? '').trim();
        } catch {
          /* not JSON — treated as no barcode given */
        }
        if (!to) return this.json(res, { error: 'the new barcode is required' }, 400);
        const moved = this.backend.rekey(id, barcode, to);
        if (moved) this.logger.warn({ analyzer: id, from: barcode, to: moved }, 'staged sample re-keyed from the admin console');
        return this.json(res, moved ? { ok: true, barcode: moved } : { error: 'unknown sample' }, moved ? 200 : 404);
      }

      const stagedRemove = p.match(/^\/api\/analyzers\/([a-z0-9-]+)\/staged\/([^/]+)$/);
      if (method === 'DELETE' && stagedRemove) {
        if (!this.sameOrigin(req)) return this.json(res, { error: 'cross-origin request rejected' }, 403);
        const barcode = decodeURIComponent(stagedRemove[2]!);
        const ok = this.backend.removeStaged(stagedRemove[1]!, barcode);
        if (ok) this.logger.warn({ analyzer: stagedRemove[1], barcode }, 'staged sample removed from the admin console');
        return this.json(res, ok ? { ok } : { error: 'unknown sample' }, ok ? 200 : 404);
      }

      // ---- Auto Certify ----
      // Nothing for the page to show (autoCertify.enabled = false AND no
      // two-channel machine such as IM): the page and its API do not exist for
      // this install — the sidebar hides the link, and a typed or bookmarked
      // URL lands back on the dashboard. See autoCertifyPage().
      if ((p === '/auto-certify' || p.startsWith('/api/auto-certify')) && !this.autoCertifyPage()) {
        if (p.startsWith('/api/')) return this.json(res, { error: 'Auto Certify is disabled in config.json' }, 404);
        return this.redirect(res, '/');
      }
      if (method === 'GET' && p === '/auto-certify') {
        return this.html(res, renderAutoCertify({ username: session.username }));
      }
      if (p.startsWith('/api/auto-certify')) {
        if (method !== 'GET' && !this.sameOrigin(req)) {
          return this.json(res, { error: 'cross-origin request rejected' }, 403);
        }
        return await this.autoCertify(req, res, p, method);
      }

      // ---- Connector Tool: the universal device monitor ----
      if (method === 'GET' && p === '/connector') {
        return this.html(res, renderConnectorTool({ username: session.username, autoCertify: this.autoCertifyPage() }));
      }
      if (p.startsWith('/api/connector')) {
        // Everything under here either opens sockets or drives a live link, so
        // the same-origin guard the other mutating routes use applies to every
        // verb except the read-only GETs.
        if (method !== 'GET' && !this.sameOrigin(req)) {
          return this.json(res, { error: 'cross-origin request rejected' }, 403);
        }
        return await this.connectorTool(req, res, p, method);
      }

      this.json(res, { error: 'not found' }, 404);
    } catch (err) {
      this.logger.error({ err }, 'admin request failed');
      if (!res.headersSent) this.json(res, { error: 'internal error' }, 500);
    }
  }

  // ---------------------------------------------------------------------------
  // Connector Tool
  //
  // A commissioning instrument, not part of the interface: it opens raw links
  // to unknown devices, records what arrives and fingerprints it. It never
  // files a result, touches the spool or calls HMIS. The probe is bound to this
  // console's lifetime and is stopped when the server stops.
  // ---------------------------------------------------------------------------
  private async connectorTool(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    p: string,
    method: string,
  ): Promise<void> {
    const body = async (): Promise<Record<string, unknown>> => {
      const raw = await readBody(req);
      if (raw === null) throw new Error('request body too large');
      if (!raw) return {};
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        throw new Error('request body is not valid JSON');
      }
    };

    try {
      // ---- discovery ----
      if (method === 'GET' && p === '/api/connector/protocols') {
        return this.json(res, { protocols: knownProtocols(), families: FAMILY_LABELS });
      }

      if (method === 'POST' && p === '/api/connector/scan') {
        const b = await body();
        const host = String(b.host ?? '').trim();
        if (!host) return this.json(res, { error: 'a host, range or CIDR is required' }, 400);
        const ports = Array.isArray(b.ports) ? b.ports.map(Number).filter((n) => n > 0 && n < 65536) : undefined;
        const result = await scanTcp(
          {
            host,
            ...(ports?.length ? { ports } : {}),
            ...(b.connectTimeoutMs
              ? { connectTimeoutMs: Math.min(5000, Math.max(100, Number(b.connectTimeoutMs))) }
              : {}),
          },
          this.logger,
        );
        return this.json(res, result);
      }

      if (method === 'GET' && p === '/api/connector/serial') {
        return this.json(res, await listSerialPorts());
      }

      if (method === 'POST' && p === '/api/connector/serial/sweep') {
        const b = await body();
        const path = String(b.path ?? '').trim();
        if (!path) return this.json(res, { error: 'a serial port path is required' }, 400);
        const listenMsPerRate = b.listenMsPerRate
          ? Math.min(15000, Math.max(500, Number(b.listenMsPerRate)))
          : undefined;
        return this.json(res, await sweepBaudRates(path, listenMsPerRate ? { listenMsPerRate } : {}));
      }

      // ---- probe ----
      if (method === 'GET' && p === '/api/connector/probe') {
        return this.json(
          res,
          this.probe
            ? { state: this.probe.snapshot(), log: this.probe.log() }
            : { state: IDLE_PROBE_STATE, log: [] },
        );
      }

      if (method === 'POST' && p === '/api/connector/probe/start') {
        const b = await body();
        const transport = parseProbeTransport(b.transport);
        // The probe runs inside the connector, so it competes with the live
        // analyzer sessions for the same endpoints. A serial device server
        // (Moxa NPort) takes one TCP client and refuses the rest, and a port
        // the connector listens on cannot be bound twice — either way the
        // probe would just redial for ever. Say so up front.
        const held = this.heldBy(transport);
        if (held) {
          return this.json(
            res,
            {
              error:
                `${held.endpoint} is already held by the running "${held.id}" analyzer session, and the device ` +
                `accepts one connection at a time. Stop the connector (or remove that analyzer from config.json) ` +
                `before probing it, or probe from a PC that is not running the connector.`,
            },
            409,
          );
        }
        // One probe at a time — a second start replaces the first rather than
        // leaving an orphan holding the port.
        if (this.probe) await this.probe.stop();
        this.probe = new ProbeSession(
          {
            transport,
            autoAck: b.autoAck !== false,
            maxCaptureBytes: 4 * 1024 * 1024,
            maxEvents: 2000,
          },
          this.logger.child({ mod: 'connector-tool' }),
          'captures',
        );
        await this.probe.start();
        return this.json(res, { ok: true, state: this.probe.snapshot() });
      }

      if (method === 'POST' && p === '/api/connector/probe/stop') {
        if (!this.probe) return this.json(res, { error: 'no probe is running' }, 400);
        await this.probe.stop();
        return this.json(res, { ok: true, state: this.probe.snapshot() });
      }

      if (method === 'POST' && p === '/api/connector/probe/clear') {
        if (!this.probe) return this.json(res, { error: 'no probe has been started' }, 400);
        this.probe.clear();
        return this.json(res, { ok: true });
      }

      if (method === 'POST' && p === '/api/connector/probe/save') {
        if (!this.probe) return this.json(res, { error: 'no probe has been started' }, 400);
        return this.json(res, this.probe.save());
      }

      if (method === 'POST' && p === '/api/connector/probe/send') {
        if (!this.probe) return this.json(res, { error: 'no probe is running' }, 400);
        const b = await body();
        const mode = b.mode === 'hex' ? 'hex' : 'text';
        const data = parsePayload(String(b.data ?? ''), mode);
        if (!data.length) return this.json(res, { error: 'nothing to send' }, 400);
        await this.probe.send(data);
        return this.json(res, { ok: true, bytes: data.length });
      }

      // ---- identify ----
      if (p === '/api/connector/identify') {
        if (method === 'GET') {
          if (!this.probe) return this.json(res, { error: 'no capture yet — start a probe or paste data' }, 400);
          return this.json(res, this.probe.analyze());
        }
        if (method === 'POST') {
          const b = await body();
          const mode = b.mode === 'hex' ? 'hex' : 'text';
          return this.json(res, identify(parsePayload(String(b.data ?? ''), mode)));
        }
      }

      return this.json(res, { error: 'not found' }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn({ err: message, path: p }, 'connector-tool request failed');
      return this.json(res, { error: message }, 400);
    }
  }

  /**
   * Is the Auto Certify page offered at all? It carries two things: the
   * certify job, and the IM order / result channel cards. So it exists while
   * EITHER is configured — a site that runs IM with the certify job switched
   * off still needs the page for its channels. With neither, the rail hides
   * the link and the URL redirects (see handle()).
   */
  /** The wire log of the last HISTORY_DAYS days, newest first; the in-memory
   *  ring when the backend cannot read the disk log. Null for an unknown id. */
  private wireOf(id: string): WireLogEntry[] | null {
    if (this.backend.wireHistory) return this.backend.wireHistory(id, HISTORY_DAYS);
    const w = this.backend.wire(id);
    return w ? [...w].reverse() : null;
  }

  private autoCertifyPage(): boolean {
    if (this.backend.autoCertify().enabled) return true;
    return this.backend.hasChannels ? this.backend.hasChannels() : this.backend.statuses().some((a) => a.channels !== null);
  }

  // ---------------------------------------------------------------------------
  // Auto Certify
  //
  // "Run now" certifies patient results in HIS, so it is logged with the rest
  // of the console's write actions. Preview only reads Oracle.
  // ---------------------------------------------------------------------------
  private async autoCertify(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    p: string,
    method: string,
  ): Promise<void> {
    const svc = this.backend.autoCertify();
    try {
      if (method === 'GET' && p === '/api/auto-certify') {
        // The page does not show WHERE the job connects — the portal URL and
        // the HIS database — so neither is sent to the browser at all. Both
        // stay in config.json and in the start-up log.
        const snap = svc.snapshot();
        const { certifyUrl: _url, oracle: _db, ...config } = snap.config;
        return this.json(res, {
          status: { ...snap, config },
          history: svc.history(),
          // The IM order and result channels, shown on the same page.
          channels: this.backend
            .statuses()
            .filter((a) => a.channels)
            .map((a) => ({ id: a.id, equipmentCode: a.equipmentCode, ...a.channels })),
        });
      }
      if (method === 'POST' && p === '/api/auto-certify/run') {
        this.logger.warn('auto certify run requested from the admin console');
        return this.json(res, await svc.runNow());
      }
      if (method === 'POST' && p === '/api/auto-certify/pause') {
        if (!svc.enabled) return this.json(res, { error: 'Auto Certify is disabled in config.json' }, 409);
        let paused = true;
        try {
          const body = JSON.parse((await readBody(req)) || '{}') as { paused?: unknown };
          paused = body.paused !== false;
        } catch {
          /* not JSON — treated as pause */
        }
        svc.setPaused(paused);
        return this.json(res, { ok: true, paused });
      }
      if (method === 'POST' && p === '/api/auto-certify/preview') {
        return this.json(res, await svc.preview());
      }
      return this.json(res, { error: 'not found' }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn({ err: message, path: p }, 'auto certify request failed');
      return this.json(res, { error: message }, 409);
    }
  }

  /**
   * The live analyzer session, if any, whose transport is the same TCP
   * host:port the probe wants. Direction is ignored on purpose: the status
   * endpoint is `tcp://host:port (mode)`, and the clash is the endpoint.
   */
  private heldBy(t: ProbeTransportConfig): { id: string; endpoint: string } | null {
    if (t.type !== 'tcp') return null;
    const want = `tcp://${t.host}:${t.port} (`;
    const hit = this.backend.statuses().find((s) => s.endpoint.startsWith(want));
    return hit ? { id: hit.id, endpoint: hit.endpoint } : null;
  }

  // ---------------------------------------------------------------------------
  // Sign in / reset
  // ---------------------------------------------------------------------------
  private getLogin(req: http.IncomingMessage, res: http.ServerResponse, url: URL, path: string): void {
    // Already signed in? Straight to the dashboard.
    if (this.sessions.get(readCookie(req.headers.cookie, SESSION_COOKIE))) return this.redirect(res, '/');
    const view: LoginView = path === '/reset' || url.searchParams.get('view') === 'reset' ? 'reset' : 'login';
    const notice = url.searchParams.get('changed') === '1' ? 'Password updated. Sign in with the new one.' : null;
    this.html(res, renderLoginPage({ view, notice }));
  }

  private async postLogin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.sameOrigin(req)) return this.html(res, renderLoginPage({ view: 'login', error: 'Request rejected.' }), 403);

    const form = await readBody(req);
    if (!form) return this.html(res, renderLoginPage({ view: 'login', error: 'Request too large.' }), 413);

    const params = new URLSearchParams(form);
    const username = (params.get('username') ?? '').trim();
    const password = params.get('password') ?? '';
    const peer = this.peer(req);

    const waitMs = this.throttle.retryAfterMs(peer);
    if (waitMs > 0) {
      const secs = Math.ceil(waitMs / 1000);
      return this.html(
        res,
        renderLoginPage({ view: 'login', username, error: `Too many attempts. Try again in ${secs}s.` }),
        429,
      );
    }

    if (!username || !password || !this.auth.verifyPassword(username, password)) {
      this.throttle.fail(peer);
      this.logger.warn({ peer, username }, 'admin sign-in rejected');
      return this.html(
        res,
        renderLoginPage({ view: 'login', username, error: 'Incorrect username or password.' }),
        401,
      );
    }

    this.throttle.succeed(peer);
    const sid = this.sessions.create(this.auth.username);
    this.logger.info({ peer, username: this.auth.username }, 'admin signed in');
    this.redirect(res, '/', this.setCookie(sid));
  }

  private async postReset(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!this.sameOrigin(req)) return this.html(res, renderLoginPage({ view: 'reset', error: 'Request rejected.' }), 403);

    const form = await readBody(req);
    if (!form) return this.html(res, renderLoginPage({ view: 'reset', error: 'Request too large.' }), 413);

    const params = new URLSearchParams(form);
    const username = (params.get('username') ?? '').trim();
    const proof = params.get('proof') ?? '';
    const password = params.get('password') ?? '';
    const confirm = params.get('confirm') ?? '';
    const peer = this.peer(req);

    const fail = (error: string, status = 400) =>
      this.html(res, renderLoginPage({ view: 'reset', username, error }), status);

    const waitMs = this.throttle.retryAfterMs(peer);
    if (waitMs > 0) return fail(`Too many attempts. Try again in ${Math.ceil(waitMs / 1000)}s.`, 429);

    if (password !== confirm) return fail('The two new passwords do not match.');
    const strength = checkPasswordStrength(password);
    if (!strength.ok) return fail(strength.reason!);

    // Either proof is accepted; the recovery key exists for the locked-out case.
    const proven = this.auth.verifyPassword(username, proof) || this.auth.verifyRecoveryKey(username, proof);
    if (!proven) {
      this.throttle.fail(peer);
      this.logger.warn({ peer, username }, 'admin password reset rejected');
      return fail('That username with that password or recovery key was not recognised.', 401);
    }

    this.throttle.succeed(peer);
    this.auth.setPassword(password);
    this.sessions.destroyAll();
    this.logger.warn({ peer, username: this.auth.username }, 'admin password reset');
    this.redirect(res, '/login?changed=1', this.clearCookie());
  }

  private async postChangePassword(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    username: string,
    sid: string | null,
  ): Promise<void> {
    const raw = await readBody(req);
    if (!raw) return this.json(res, { error: 'Request too large.' }, 413);

    let body: { current?: string; password?: string; confirm?: string };
    try {
      body = JSON.parse(raw);
    } catch {
      return this.json(res, { error: 'Malformed request.' }, 400);
    }

    const current = body.current ?? '';
    const password = body.password ?? '';
    if (password !== (body.confirm ?? '')) return this.json(res, { error: 'The two new passwords do not match.' }, 400);

    const strength = checkPasswordStrength(password);
    if (!strength.ok) return this.json(res, { error: strength.reason }, 400);

    if (!this.auth.verifyPassword(username, current)) {
      this.logger.warn({ peer: this.peer(req), username }, 'admin password change rejected');
      return this.json(res, { error: 'Current password is incorrect.' }, 401);
    }

    this.auth.setPassword(password);
    this.sessions.destroyAll(); // includes this one — the page redirects to /login
    void sid;
    this.logger.warn({ username }, 'admin password changed');
    this.json(res, { ok: true });
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  private peer(req: http.IncomingMessage): string {
    return req.socket.remoteAddress ?? 'unknown';
  }

  /** The session cookie is SameSite=Strict; this is the belt to that's braces.
   *
   *  Compared on a canonical form, not literally: "localhost", "127.0.0.1" and
   *  "::1" are the same machine reached by different names, and the operator may
   *  type either. A literal `===` rejects a sign-in typed as localhost when the
   *  page was loaded as 127.0.0.1 — the console's own login looking cross-site
   *  to itself. The server binds loopback, so collapsing those spellings gives
   *  up nothing: a request from off-box cannot arrive here in the first place. */
  private sameOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true; // classic form posts from some clients omit it

    // An opaque origin — literally the string "null" — is what a sandboxed
    // renderer sends: VS Code's Simple Browser and similar embedded previews
    // host the page in a sandboxed iframe, so the console's own sign-in arrives
    // with no usable origin and is otherwise rejected as cross-site. Accept it
    // on the same reasoning as an absent Origin above: the listener is bound to
    // loopback, and the session cookie is SameSite=Strict, so a real cross-site
    // page cannot carry a session into the authenticated routes regardless.
    if (origin === 'null') return true;

    const canonical = (value: string): string | null => {
      try {
        const u = new URL(value.includes('://') ? value : `http://${value}`);
        const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        const loopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
        const port = u.port || (u.protocol === 'https:' ? '443' : '80');
        return `${loopback ? 'loopback' : host}:${port}`;
      } catch {
        return null; // "null" origin (sandboxed frame, file://) lands here
      }
    };

    const from = canonical(origin);
    const here = canonical(req.headers.host ?? '');
    if (from === null || here === null || from !== here) {
      this.logger.warn({ origin, host: req.headers.host }, 'admin request rejected — Origin does not match Host');
      return false;
    }
    return true;
  }

  private setCookie(sid: string): string {
    // No Secure flag: this is plain HTTP on 127.0.0.1, where Secure would stop
    // the cookie being stored at all.
    return `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Strict`;
  }

  private clearCookie(): string {
    return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }

  private redirect(res: http.ServerResponse, location: string, cookie?: string): void {
    const headers: http.OutgoingHttpHeaders = { location, 'cache-control': 'no-store' };
    if (cookie) headers['set-cookie'] = cookie;
    res.writeHead(302, headers);
    res.end();
  }

  private json(res: http.ServerResponse, body: unknown, status = 200): void {
    const s = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(s),
      'cache-control': 'no-store',
    });
    res.end(s);
  }

  private html(res: http.ServerResponse, body: string, status = 200): void {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    res.end(body);
  }
}

/** Collects a request body, or null once it goes past the cap. */
function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

/** The shape the Connector Tool page expects before any probe has been started. */
const IDLE_PROBE_STATE = {
  running: false,
  endpoint: '',
  autoAck: true,
  connected: false,
  startedAt: null,
  connectedAt: null,
  bytesIn: 0,
  bytesOut: 0,
  lastActivityAt: null,
  error: null,
};

/**
 * Validate the transport the operator described in the browser. The probe opens
 * real sockets and real COM ports, so every field is checked here rather than
 * trusted — a typo should be a 400, not an exception out of the transport.
 */
function parseProbeTransport(raw: unknown): ProbeTransportConfig {
  const t = (raw ?? {}) as Record<string, unknown>;
  if (t.type === 'serial') {
    const path = String(t.path ?? '').trim();
    if (!path) throw new Error('a serial port path is required');
    const baudRate = Number(t.baudRate ?? 9600);
    if (!Number.isFinite(baudRate) || baudRate <= 0) throw new Error('baud rate must be a positive number');
    const dataBits = Number(t.dataBits ?? 8);
    if (![5, 6, 7, 8].includes(dataBits)) throw new Error('data bits must be 5, 6, 7 or 8');
    const stopBits = Number(t.stopBits ?? 1);
    if (![1, 2].includes(stopBits)) throw new Error('stop bits must be 1 or 2');
    const parity = String(t.parity ?? 'none');
    if (!['none', 'even', 'odd', 'mark', 'space'].includes(parity)) throw new Error(`unknown parity "${parity}"`);
    return {
      type: 'serial',
      path,
      baudRate,
      dataBits: dataBits as 5 | 6 | 7 | 8,
      stopBits: stopBits as 1 | 2,
      parity: parity as 'none' | 'even' | 'odd' | 'mark' | 'space',
      dtr: t.dtr !== false,
      rts: t.rts !== false,
    };
  }

  const mode = String(t.mode ?? 'server');
  if (mode !== 'server' && mode !== 'client') throw new Error('mode must be "server" or "client"');
  const port = Number(t.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port must be between 1 and 65535');
  const host = String(t.host ?? (mode === 'server' ? '0.0.0.0' : '')).trim();
  if (!host) throw new Error('a host is required to dial a device');
  // The classic slip: the device's address typed into a "Listen" probe. That
  // binds a socket on an IP this PC does not have and dies with EADDRNOTAVAIL,
  // which reads like the tool is broken rather than pointed the wrong way.
  if (mode === 'server' && !isLocalAddress(host)) {
    throw new Error(
      `${host} is not an address on this PC, so the probe cannot listen on it. ` +
        `Listen binds a local interface (0.0.0.0 for all); to reach a device at ${host} choose "Connect — we dial the device".`,
    );
  }
  return { type: 'tcp', mode, host, port };
}

function isLocalAddress(host: string): boolean {
  if (['0.0.0.0', '::', 'localhost', '127.0.0.1', '::1'].includes(host)) return true;
  return Object.values(os.networkInterfaces()).some((addrs) => addrs?.some((a) => a.address === host));
}
