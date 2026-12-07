import { createHash, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { lanesFor, type AppConfig } from './config.js';
import type { Logger } from './logger.js';
import { HmisClient, type HmisGateway } from './hmis/client.js';
import { GenxHmisClient } from './hmis/genx.js';
import { GenxLimsClient } from './hmis/genx-lims.js';
import { ResultRoutedGateway, TATVA_LABEL, makeTatvaClient, tatvaClientOptions, tatvaEquipmentOptions, tatvaTls, type ResultSink } from './hmis/tatva.js';
import { TatvaEquipmentClient } from './hmis/tatva-equipment.js';
import { HmisAudit, type HmisAuditRow } from './hmis/audit.js';
import { openDb, type Db } from './db/index.js';
import { runLogSearch } from './admin/log-search.js';
import type { LogSearchQuery, LogSearchResult } from './admin/server.js';
import { RetentionSweeper } from './maintenance/retention.js';
import { AnalyzerRuntime, type LaneGateways } from './session/orchestrator.js';
import { LANES, describeLanes, type Lane } from './hmis/lanes.js';
import { AdminServer, type AdminBackend } from './admin/server.js';
import { AuthStore } from './admin/auth.js';
import { AutoCertifyService } from './autocertify/service.js';

// Top-level app: one HMIS client per lane in use (HINAI and/or GenX), one
// AnalyzerRuntime per configured analyzer,
// and the local admin server. Implements AdminBackend so the dashboard can read
// live state.
export class Connector implements AdminBackend {
  private readonly runtimes = new Map<string, AnalyzerRuntime>();
  /** The embedded database: every log, store and the spool live here. */
  private readonly db: Db;
  private readonly admin: AdminServer;
  private readonly auth: AuthStore;
  /** Absent when retention.days is 0 — the sweep is then switched off. */
  private readonly retention?: RetentionSweeper;
  private readonly autoCertifyService: AutoCertifyService;

  /** Every lane any configured analyzer uses, HINAI first. */
  private readonly lanesInUse: Lane[];

  /** The gateway URLs actually in use — one per lane. */
  private get hmisUrls(): string[] {
    return this.lanesInUse.map((l) => (l === 'genx' ? this.cfg.hmis.genx.baseUrl : l === 'tatva' ? this.cfg.hmis.tatva.baseUrl : this.cfg.hmis.baseUrl));
  }

  constructor(private readonly cfg: AppConfig, private readonly logger: Logger) {
    // Which HMIS lanes this process needs: decided by what the configured
    // analyzers use, not by which hmis blocks happen to be filled in.
    const perAnalyzer = new Map(cfg.analyzers.map((a) => [a.id, lanesFor(a, cfg)]));
    this.lanesInUse = LANES.filter((l) => [...perAnalyzer.values()].some((ls) => ls.includes(l)));
    const usesHinai = this.lanesInUse.includes('hinai');
    const usesGenx = this.lanesInUse.includes('genx');
    const usesTatva = this.lanesInUse.includes('tatva');
    // HINAI's client serves the HINAI lane, and the order side of a Tatva lane
    // whose orders come from HINAI (tatva.orders "hinai").
    const tatvaOrdersFromHinai = usesTatva && cfg.hmis.tatva.orders === 'hinai';

    // Separate from the application log on purpose: this one is the evidence
    // trail for "did HMIS actually take it?", and stays greppable by barcode.
    // Not opened in Auto-Certify-only mode (no analyzers): nothing would ever
    // be written to it. HINAI always writes hmis.auditLog; GenX writes there
    // too while it is the only lane in the process (as before), and its own
    // hmis.genx.auditLog once HINAI is in use as well, so the two trails stay
    // apart.
    // The embedded DB: one handle, shared by every store, every log and the
    // spool. Opened here so the audit collection exists before any client does.
    this.db = openDb(resolve(cfg.database.dir), logger.child({ mod: 'db' }), {
      autocompactMs: Math.round(cfg.database.autocompactMinutes * 60 * 1000),
    });
    const hmislog = this.db.collection<HmisAuditRow>('hmislog', [{ fieldName: 'sampleId' }, { fieldName: 'ts' }, { fieldName: 'lane' }]);
    // A lane keeps a transaction trail when its auditLog is configured (null =
    // off, unchanged) and there is at least one analyzer to write it. Every
    // lane's entries share `hmislog`, told apart by their `lane` tag.
    const openAudit = (enabled: string | null, lane: Lane, mod: string): HmisAudit | undefined =>
      enabled && cfg.analyzers.length ? new HmisAudit(hmislog, lane, logger.child({ mod })) : undefined;
    const g = cfg.hmis.genx;
    const genxLog = usesHinai ? (g.auditLog ?? null) : cfg.hmis.auditLog;

    // One client per lane, built once and shared by every analyzer on it.
    const gateways: LaneGateways = {};
    let hinaiClient: HmisClient | undefined;
    if (usesHinai || tatvaOrdersFromHinai) {
      hinaiClient = new HmisClient({
        baseUrl: cfg.hmis.baseUrl,
        siteId: cfg.hmis.siteId,
        siteIds: cfg.hmis.siteIds,
        pendingPath: cfg.hmis.pendingPath,
        acknowledgePath: cfg.hmis.acknowledgePath,
        resultsPath: cfg.hmis.resultsPath,
        uniqueIdentifier: cfg.hmis.uniqueIdentifier,
        timeoutMs: cfg.hmis.timeoutMs,
        tlsRejectUnauthorized: cfg.hmis.tlsRejectUnauthorized,
        logger: logger.child({ mod: 'hmis' }),
        audit: openAudit(cfg.hmis.auditLog, 'hinai', 'hmis-audit'),
      });
      if (usesHinai) gateways.hinai = hinaiClient;
    }
    if (usesGenx && g.profile === 'lims-node') {
      // GenX lims-node connector routes (Lab-API.postman_collection.json).
      const l = g.lims;
      const p = l.apiPrefix.replace(/\/$/, '');
      gateways.genx = new GenxLimsClient({
        baseUrl: g.baseUrl,
        authBaseUrl: l.authBaseUrl,
        auth: l.auth,
        loginPath: l.loginPath,
        username: l.username,
        password: l.password,
        tokenPath: g.tokenPath,
        clientId: g.clientId,
        clientSecret: g.clientSecret,
        scope: g.scope,
        clientAuth: g.clientAuth,
        apiKey: g.apiKey || undefined,
        apiKeyHeader: g.apiKeyHeader,
        moduleCode: l.moduleCode,
        ordersPath: l.ordersPath || `${p}/connector/orders`,
        acknowledgePath: l.acknowledgePath || `${p}/connector/acknowledge`,
        resultsPath: l.resultsPath || `${p}/connector/results`,
        autoCertifyPath: l.autoCertifyPath || `${p}/lines/auto-certify`,
        barcodeField: l.barcodeField,
        serviceTests: g.serviceTests,
        pendingLineStatuses: g.pendingLineStatuses,
        batchDays: g.batchDays,
        reliabilityPct: l.reliabilityPct,
        timeoutMs: cfg.hmis.timeoutMs,
        tlsRejectUnauthorized: cfg.hmis.tlsRejectUnauthorized,
        logger: logger.child({ mod: 'hmis-genx' }),
        audit: openAudit(genxLog, 'genx', usesHinai ? 'hmis-genx-audit' : 'hmis-audit'),
      });
    } else if (usesGenx) {
      gateways.genx = new GenxHmisClient({
        baseUrl: g.baseUrl,
        tokenPath: g.tokenPath,
        revokePath: g.revokePath,
        worklistPath: g.worklistPath,
        acknowledgePath: g.acknowledgePath,
        resultsPath: g.resultsPath,
        clientId: g.clientId,
        clientSecret: g.clientSecret,
        scope: g.scope,
        clientAuth: g.clientAuth,
        apiKey: g.apiKey || undefined,
        apiKeyHeader: g.apiKeyHeader,
        barcodeField: g.barcodeField,
        serviceTests: g.serviceTests,
        equipmentServices: g.equipmentServices,
        pendingLineStatuses: g.pendingLineStatuses,
        batchDays: g.batchDays,
        batchPageSize: g.batchPageSize,
        accessionCacheFile: g.accessionCacheFile ? resolve(g.accessionCacheFile) : undefined,
        timeoutMs: cfg.hmis.timeoutMs,
        tlsRejectUnauthorized: cfg.hmis.tlsRejectUnauthorized,
        logger: logger.child({ mod: 'hmis-genx' }),
        audit: openAudit(genxLog, 'genx', usesHinai ? 'hmis-genx-audit' : 'hmis-audit'),
        autoCertifyPath: g.autoCertifyPath,
        autoCertifyMethod: g.autoCertifyMethod,
        autoCertifyParam: g.autoCertifyParam,
      });
    }

    // Tatva v1 lane. Orders from Tatva's own worklist: one shared client.
    // Orders from HINAI: per machine, HINAI's pending rows + a Tatva results
    // sink ("oauth": one shared client; "equipment": that machine's own).
    const tatvaFor = usesTatva ? this.buildTatva(cfg, logger, openAudit) : null;

    const spoolRoot = resolve(cfg.spoolDir);
    const historyLogDir = resolve(cfg.retention.logDir);
    for (const a of cfg.analyzers) {
      // Wire frames go to the `wirelog` collection, tagged with this analyzer,
      // so "the instrument says it sent that sample" stays answerable after a
      // restart — kept for retention.policies.wirelog days.
      // Each runtime gets the gateways of ITS lanes only.
      const own: LaneGateways = {};
      const mine = perAnalyzer.get(a.id) ?? [];
      for (const l of mine) {
        if (l === 'tatva') own.tatva = tatvaFor!(a, mine, hinaiClient);
        else own[l] = gateways[l];
      }
      this.runtimes.set(
        a.id,
        new AnalyzerRuntime(a, own, spoolRoot, logger, this.db, cfg.retention.days || 7, cfg.hmis.patientCheck !== false, historyLogDir),
      );
    }

    // The sweep is off only when every window is 0. `days` 0 keeps the legacy
    // meaning (whole sweep off); otherwise per-collection policies govern.
    if (cfg.retention.days > 0) {
      this.retention = new RetentionSweeper({
        db: this.db,
        policies: cfg.retention.policies,
        fallbackDays: cfg.retention.days,
        fallbackLogDays: cfg.retention.logDays,
        logDir: historyLogDir,
        spoolRoot,
        intervalMs: Math.round(cfg.retention.sweepIntervalHours * 60 * 60 * 1000),
        includeSpoolPending: cfg.retention.includeSpoolPending,
        logger: logger.child({ mod: 'retention' }),
      });
    }

    this.autoCertifyService = new AutoCertifyService(cfg.autoCertify, logger.child({ mod: 'auto-certify' }));

    this.auth = new AuthStore(cfg.admin.authFile);
    this.admin = new AdminServer(
      this,
      cfg.admin.host,
      cfg.admin.port,
      logger.child({ mod: 'admin' }),
      this.auth,
    );
  }

  async start(): Promise<void> {
    for (const rt of this.runtimes.values()) await rt.start();
    await this.admin.start();
    // After the runtimes, so a sweep never races the spool dirs being created.
    this.retention?.start();
    this.autoCertifyService.start();

    // A loopback/placeholder HMIS URL starts cleanly but files nothing —
    // results just accumulate in the spool. Say so loudly rather than let a
    // placeholder reach go-live unnoticed.
    for (const url of this.runtimes.size ? this.hmisUrls : []) {
      if (!/^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/i.test(url)) continue;
      this.logger.warn(
        { baseUrl: url },
        'HMIS base URL points at this machine — results will queue in the spool until it is set to the real gateway',
      );
    }
    for (const w of this.cfg.startupWarnings ?? []) this.logger.warn(w);
    if (this.cfg.hmis.patientCheck === false && this.runtimes.size) {
      this.logger.warn('hmis.patientCheck is off — in both HMIS mode a sample is filed even when its two lanes name different patients for its barcode');
    }

    // Printed exactly once, on the start that seeds the auth file. File it with
    // the lab runbook: it is the only way back in if the password is lost.
    if (this.auth.seededRecoveryKey) {
      this.logger.warn(
        { username: this.auth.username, recoveryKey: this.auth.seededRecoveryKey, authFile: this.cfg.admin.authFile },
        'admin credential seeded — record the recovery key now, it is not shown again',
      );
    }

    if (!this.runtimes.size) {
      this.logger.info(
        { autoCertify: this.autoCertifyService.snapshot().config.certifyUrl, dashboard: `http://${this.cfg.admin.host}:${this.cfg.admin.port}/auto-certify` },
        'lab-connector started in Auto-Certify-only mode (no analyzers configured)',
      );
      return;
    }

    this.logger.info(
      {
        analyzers: [...this.runtimes.keys()],
        autoCertify: this.autoCertifyService.enabled ? 'enabled' : 'disabled',
        hmisApi: this.cfg.hmis.api,
        hmis: this.hmisUrls.length === 1 ? this.hmisUrls[0] : this.hmisUrls,
        // Single HINAI: the line it always was. GenX only: its log is
        // hmis.auditLog. Both lanes: each its own.
        ...(this.lanesInUse.length > 1 ? { hmisLanes: describeLanes(this.lanesInUse) } : {}),
        // All transaction trails now share the `hmislog` collection, each row
        // tagged with its lane; the wire frames are in `wirelog`.
        database: this.cfg.database.dir,
        hmisLog: 'db:hmislog',
        ...(this.lanesInUse.includes('tatva')
          ? { hmisTatva: this.cfg.hmis.tatva.baseUrl, tatvaOrdersFrom: this.cfg.hmis.tatva.orders }
          : {}),
        wireLog: 'db:wirelog',
        retentionDays: this.cfg.retention.days ? this.cfg.retention.policies : 'disabled',
      },
      'lab-connector started',
    );
  }

  async stop(): Promise<void> {
    this.retention?.stop();
    this.autoCertifyService.stop();
    await this.admin.stop();
    for (const rt of this.runtimes.values()) await rt.stop();
    // Flush and stop the DB last, after every writer has stopped.
    await this.db.close();
    this.logger.info('lab-connector stopped');
  }

  // ---- AdminBackend ---------------------------------------------------------
  autoCertify(): AutoCertifyService {
    return this.autoCertifyService;
  }

  /** DB-backed audit search for the Logs console page — see runLogSearch. */
  searchLogs(q: LogSearchQuery): Promise<LogSearchResult> {
    return runLogSearch(this.db, q);
  }

  /** A machine reached over two channels — the IM order push and/or a
   *  separate result listener. Decided from config, exactly as
   *  AnalyzerRuntime.channelStatus() decides it, without touching disk. */
  hasChannels(): boolean {
    return this.cfg.analyzers.some(
      (a) => !!a.resultTransport || (a.protocol === 'hl7' && !!a.hl7.orderPush?.enabled),
    );
  }

  statuses() {
    return [...this.runtimes.values()].map((r) => r.status());
  }

  wire(id: string) {
    return this.runtimes.get(id)?.recentWire() ?? null;
  }

  spool(id: string) {
    const rt = this.runtimes.get(id);
    if (!rt) return null;
    return { pending: rt.spoolPending(), failed: rt.spoolFailed() };
  }

  async retry(id: string, msgId: string): Promise<boolean> {
    return (await this.runtimes.get(id)?.retryFailed(msgId)) ?? false;
  }

  clearWire(id: string) {
    const rt = this.runtimes.get(id);
    if (!rt) return false;
    rt.clearWire();
    return true;
  }

  async remove(id: string, msgId: string): Promise<boolean> {
    return (await this.runtimes.get(id)?.discardSpooled(msgId)) ?? false;
  }

  staged(id: string) {
    return this.runtimes.get(id)?.stagedSummaries() ?? null;
  }

  /** The Tatva v1 lane: returns, per analyzer, its Tatva gateway. */
  private buildTatva(
    cfg: AppConfig,
    logger: Logger,
    openAudit: (enabled: string | null, lane: Lane, mod: string) => HmisAudit | undefined,
  ): (a: AppConfig['analyzers'][number], lanes: readonly Lane[], hinai: HmisClient | undefined) => HmisGateway {
    const t = cfg.hmis.tatva;
    const settings = { ...t, accessionCacheFile: t.accessionCacheFile ? resolve(t.accessionCacheFile) : null };
    const log = logger.child({ mod: 'hmis-tatva' });
    const audit = openAudit(t.auditLog, 'tatva', 'hmis-tatva-audit');
    const common = { timeoutMs: cfg.hmis.timeoutMs, tlsRejectUnauthorized: cfg.hmis.tlsRejectUnauthorized, logger: log, audit };

    logger.info(
      { baseUrl: t.baseUrl, auth: t.auth, orders: t.orders, acknowledge: t.acknowledge, mTLS: !!tatvaTls(settings) },
      t.orders === 'tatva'
        ? `${TATVA_LABEL} lane: orders from the Tatva worklist, results to Tatva`
        : `${TATVA_LABEL} lane: orders from HINAI, results to Tatva`,
    );

    // Orders and results both Tatva: one shared GenX-style client is the lane.
    if (t.orders === 'tatva') {
      const client = makeTatvaClient(tatvaClientOptions(settings, common));
      // acknowledge "off": orders and results as usual, no acknowledge call.
      const lane: HmisGateway = t.acknowledge === 'off' ? new ResultRoutedGateway(client, client, 'off') : client;
      return () => lane;
    }

    // Orders from HINAI, results to Tatva.
    const sharedSink = t.auth === 'equipment' ? null : makeTatvaClient(tatvaClientOptions(settings, common));
    return (a, lanes, hinai) => {
      if (!hinai) throw new Error('Tatva lane with tatva.orders "hinai" needs the HINAI gateway (hmis.hinai.baseUrl)');
      const sink: ResultSink =
        sharedSink ??
        new TatvaEquipmentClient(
          tatvaEquipmentOptions(
            settings,
            { equipmentId: a.tatva?.equipmentId ?? '', equipmentSecret: a.tatva?.equipmentSecret ?? '' },
            { timeoutMs: cfg.hmis.timeoutMs, logger: log.child({ analyzer: a.id }), audit },
          ),
        );
      // Both mode with HINAI as the other lane: HINAI's own lane already
      // acknowledges its rows, so the Tatva lane does not do it twice.
      const ack = t.acknowledge === 'orders' && lanes.includes('hinai') ? 'off' : t.acknowledge;
      return new ResultRoutedGateway(hinai, sink, ack);
    };
  }

  ordersView(id: string) {
    return this.runtimes.get(id)?.ordersView() ?? null;
  }

  resendOrder(id: string, barcode: string) {
    return this.runtimes.get(id)?.resendOrder(barcode) ?? Promise.resolve(null);
  }

  fileNow(id: string, barcode: string) {
    return this.runtimes.get(id)?.stagedFileNow(barcode) ?? Promise.resolve(false);
  }

  async rekey(id: string, from: string, to: string): Promise<string | null> {
    return (await this.runtimes.get(id)?.stagedRekey(from, to)) ?? null;
  }

  async removeStaged(id: string, barcode: string): Promise<boolean> {
    return (await this.runtimes.get(id)?.stagedRemove(barcode)) ?? false;
  }

  forceEnabled() {
    return this.cfg.Force_Hmis.password.length > 0;
  }

  /** Constant-time check of the console's Force password (config Force_Hmis). */
  forcePasswordOk(given: string) {
    const want = this.cfg.Force_Hmis.password;
    if (!want) return false;
    const a = createHash('sha256').update(given).digest();
    const b = createHash('sha256').update(want).digest();
    return timingSafeEqual(a, b);
  }

  force(id: string, barcode: string) {
    return this.runtimes.get(id)?.stagedForce(barcode) ?? Promise.resolve(null);
  }
}
