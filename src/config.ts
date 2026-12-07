import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { DEFAULT_DIALECT, ASTM_DIALECT_NAMES, type AstmDialect } from './codec/astm/records.js';
import { PROFILE_LIBRARY, PROFILE_NAMES, applyProfiles } from './profiles/index.js';
import { compileCompletion } from './results/complete.js';
import { lanesFor, resolveLanes } from './hmis/lanes.js';

export { lanesFor } from './hmis/lanes.js';
export type { Lane } from './hmis/lanes.js';

// Minimal .env loader (no dependency). Reads KEY=VALUE lines and populates
// process.env without overwriting variables already set in the real environment.
// Runs before config is read so HMAC_SECRET__* / HMIS_* overrides take effect.
function loadEnvFile(path = process.env.LAB_CONNECTOR_ENV || './.env'): void {
  const abs = resolve(path);
  if (!existsSync(abs)) return;
  for (const line of readFileSync(abs, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      // Unquoted: a " #" starts a trailing comment (KEY=value   # note).
      // Quote the value to keep a literal " #" in it.
      val = val.replace(/\s+#.*$/, '').replace(/^#.*$/, '');
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

// =============================================================================
// Config schema + loader.
//
// Precedence: environment overrides > config.json. Secrets (HMIS URL, per
// analyzer HMAC secret) are best supplied via env so they stay out of the
// committed config file.
// =============================================================================

const TcpTransport = z.object({
  type: z.literal('tcp'),
  /** server = we listen and the analyzer connects to us; client = we dial the analyzer. */
  mode: z.enum(['server', 'client']).default('server'),
  host: z.string().default('0.0.0.0'),
  port: z.number().int().positive(),
});

const SerialTransport = z.object({
  type: z.literal('serial'),
  path: z.string(), // COM3 on Windows, /dev/ttyS0 on Linux
  baudRate: z.number().int().positive().default(9600),
  dataBits: z.union([z.literal(5), z.literal(6), z.literal(7), z.literal(8)]).default(8),
  stopBits: z.union([z.literal(1), z.literal(2)]).default(1),
  parity: z.enum(['none', 'even', 'odd', 'mark', 'space']).default('none'),
  // Assert the DTR/RTS modem-control lines on open. Many analyzers (e.g. Siemens
  // ADVIA 2120i / CLINITEK Advantus) hold their transmission until the host
  // raises these "ready" lines — the legacy caretech middleware set both true.
  // Default true; set false only for a device that misbehaves with them high.
  dtr: z.boolean().default(true),
  rts: z.boolean().default(true),
});

/** Result FILES on a (Windows) share — the Immucor NEO Iris writes one file per
 *  run. Polled, read once a file has stopped growing for `settleMs`, and moved
 *  to `completedPath` (default <path>\Completed) only after its results are
 *  stored. `username`/`password` sign in to the share when it needs them. */
const FolderTransport = z.object({
  type: z.literal('folder'),
  path: z.string().min(1),
  completedPath: z.string().optional(),
  pattern: z.string().default('\\.txt$').refine(validRegex, 'not a valid regular expression'),
  pollMs: z.number().int().min(1000).default(5000),
  settleMs: z.number().int().min(0).default(3000),
  retryMs: z.number().int().min(10_000).default(5 * 60_000),
  username: z.string().optional(),
  password: z.string().optional(),
});

const TransportSchema = z.discriminatedUnion('type', [TcpTransport, SerialTransport, FolderTransport]);

// Derived from the dialect library so adding a machine there is the only edit
// needed — see src/codec/astm/dialects.ts.
const ASTM_DIALECTS: [AstmDialect, ...AstmDialect[]] = ASTM_DIALECT_NAMES;

const AstmOptions = z.object({
  ackTimeoutMs: z.number().int().positive().default(15000),
  frameMaxData: z.number().int().positive().default(240),
  senderId: z.string().default('HMIS-LIS'),
  receiverId: z.string().default('ANALYZER'),
  /** Order-download shape. Inbound parsing is vendor-neutral; the download is
   *  not — an analyzer silently ignores an order it cannot parse. */
  dialect: z.enum(ASTM_DIALECTS).default(DEFAULT_DIALECT),
  /** WHICH inbound record carries the barcode HMIS keys on.
   *
   *  "order" (default, the ASTM norm): the O record's specimen id, falling back
   *  to the P record when the O record named no specimen. Correct for Atellica
   *  and the VITROS family.
   *
   *  "patient": the P record's laboratory-assigned patient id first. The
   *  Radiometer ABL9 fills the two fields the other way round — the ZC tube
   *  barcode goes on the P record and the patient's 14-digit MRN goes in the O
   *  record's specimen id. Across a month of captured ABL9 traffic 130 of 414
   *  messages carried BOTH, so reading the O one would file against an MRN that
   *  HMIS never matches. The legacy integration filed the P value for exactly
   *  those samples. Set it only on an analyzer proven to behave this way — on a
   *  normal instrument it would prefer the patient id over the tube barcode. */
  sampleIdFrom: z.enum(['order', 'patient']).default('order'),
  /** Which of a result's two values to file when the instrument sends both.
   *
   *  The Sysmex U-WAM reports every parameter twice: "8.0^RAW" — the
   *  instrument's native value, /µl for particles — and "1.4^MAINFORMAT" —
   *  the reporting format configured on the U-WAM (/HPF, /LPF, and the
   *  strip's "-" / "4+" / "normal"). "main" files what the lab sees on the
   *  U-WAM's own screen and printout, so the number in HMIS matches it;
   *  "raw" files the native value. Two things override this choice, both
   *  from the wire: a blank half is never filed (the other is), and a
   *  test-strip GRADE ("-", "+-", "1+" …) is filed over a concentration
   *  whichever half carries it — C-LEU's grade is in RAW with 25/75/500
   *  c/µL in MAINFORMAT, C-BIL the reverse, and a pad must sit on one
   *  scale. Other analyzers send one value and are not affected. */
  valueFormat: z.enum(['main', 'raw']).default('main'),
});

/** Radiometer ABL9 SOH…EOT record stream — see src/codec/abl9/link.ts. The
 *  ABL9 sends ASTM E1394 records with NO E1381 framing, so it reads
 *  sampleIdFrom and dialect from the `astm` block and only needs these two. */
const Abl9Options = z.object({
  /** Answer each completed envelope with one ACK byte, as the legacy .NET
   *  middleware did — 414 ACKs for 414 messages in Cancer_ABL9.txt. */
  ack: z.boolean().default(true),
  /** Abandon a partial envelope that grows past this without an EOT. The
   *  largest real envelope measured is 2.3 KB. */
  maxBufferBytes: z.number().int().positive().default(262144),
});

/** Kermit link tuning for the VITROS 250/350 — see src/codec/kermit/. */
const KermitOptions = z.object({
  /** Wait for a Y acknowledgement before retransmitting a packet. */
  ackTimeoutMs: z.number().int().positive().default(10000),
  maxRetries: z.number().int().positive().default(5),
  /** Pause after each acknowledged packet before sending the next one.
   *  The legacy Vitros250.exe paced every packet by 1 s (VitrosDelayTime=1000)
   *  and never drew an error packet in 48 captured transfers; sending the
   *  whole file in under a second drew "0005 INVALID PACKET USAGE" from the
   *  analyzer 125 times in one day. 0 disables the pause. */
  interPacketDelayMs: z.number().int().nonnegative().default(1000),
  /** Minimum quiet time between the end of one transfer and the send-init of
   *  the next. 151 of 160 rejections measured on 2026-09-07 came within two
   *  seconds of the previous transfer finishing. 0 disables. */
  interTransferDelayMs: z.number().int().nonnegative().default(1000),
});

/** HL7 v2 over MLLP — see src/codec/hl7/. Defaults reproduce the Erba H360
 *  exchange the legacy middleware ran in production. */
const Hl7Options = z.object({
  /** MSH-3 on the ACK we send back. */
  sendingApp: z.string().default('LIS'),
  /** MSH-4 on the ACK. Blank in the reference implementation. */
  sendingFacility: z.string().default(''),
  /** MSH-18 on the ACK; the H360 declares UNICODE. */
  charset: z.string().default('UNICODE'),
  /** Send an application ACK (MSA|AA) for every inbound message. */
  ack: z.boolean().default(true),
  /** OBX-2 value types that become filable results. ['NM'] keeps the numeric
   *  analytes and drops the IS-typed run modes, remarks and alarm flags — the
   *  exact set the legacy middleware filed. [] accepts every type. */
  valueTypes: z.array(z.string()).default(['NM']),
  encoding: z.enum(['utf8', 'latin1', 'ascii']).default('utf8'),
  /** Safety net for a peer that omits the MLLP end block: parse whatever has
   *  buffered after this idle gap. 0 disables (strict MLLP only). */
  idleFlushMs: z.number().int().nonnegative().default(0),
  /** How the analyzer asks for work: "standard" QRY/QBP → ORM^O01 (default),
   *  or "mindray-orm" — Mindray LabXpert (BC-6200) ORM^O01 "RF" → ORR^O02. */
  queryStyle: z.enum(['standard', 'mindray-orm']).default('standard'),
  /** mindray-orm only: Test Mode when HMIS has no order for the tube; null
   *  refuses the query (MSA AR) instead. */
  mindrayNoOrderTestMode: z.string().nullable().default('CBC+DIFF'),
  /** Send orders UNSOLICITED, for a receiver that listens for them instead of
   *  asking — IM, the instrument middleware. The orders come from the same
   *  HMIS poll as every other analyzer's (`orderPoll`), go out one ORM^O01
   *  per tube, and a tube counts as delivered only when the receiver answers
   *  MSA|AA. Needs `transport.mode: "client"` (the connector dials the
   *  receiver) and `orderPoll.enabled`. `sendingApp` / `sendingFacility`
   *  above fill MSH-3 / MSH-4. See src/codec/hl7/orders.ts. */
  orderPush: z
    .object({
      enabled: z.boolean().default(false),
      /** ORM^O01, or OML^O21 for a receiver set up for the v2.5 laboratory
       *  order (adds an SPM specimen segment). */
      messageType: z.enum(['ORM^O01', 'OML^O21']).default('ORM^O01'),
      /** MSH-12. */
      version: z.string().min(1).default('2.3.1'),
      /** MSH-5 / MSH-6. */
      receivingApp: z.string().default('IM'),
      receivingFacility: z.string().default(''),
      /** MSH-11: P production, T training, D debugging. */
      processingId: z.enum(['P', 'T', 'D']).default('P'),
      /** No MSA within this long = the order did not go; it is retried. */
      ackTimeoutMs: z.number().int().min(1000).default(15000),
    })
    .prefault({}),
});

/** Lifotronic GH900 Plus HbA1c analyzer — see src/codec/gh900. */
/** CLINITEK Status+ (protocol "clinitek-status") — see src/codec/clinitek/status-link.ts. */
const ClinitekStatusOptions = z.object({
  /** Drop strips read more than this many hours ago (memory resends). 0 = off. */
  maxAgeHours: z.number().min(0).default(48),
});

const Gh900Options = z.object({
  /** File a run whose test error code is E1/E2 (sampling too little / too
   *  much). Off by default: a mis-sampled run is not a result; it is logged
   *  and dropped, and the rerun files. */
  fileOnSamplingError: z.boolean().default(false),
});

/** Lifotronic H100 HbA1c analyzer — see src/codec/h100. */
const H100Options = z.object({
  /** File a run whose test error code is E1/E2 (sampling too little / too
   *  much). Off by default: logged and dropped, the rerun files. */
  fileOnSamplingError: z.boolean().default(false),
});

/** Radiometer ABL800 FLEX blood gas — see src/codec/abl800. */
const Abl800Options = z.object({
  /** ACK envelope: "mllp" as the legacy interface sent, "soh-eot" the
   *  analyzer's own, "none" for no ACK. */
  ackFraming: z.enum(['mllp', 'soh-eot', 'none']).default('mllp'),
});

/** Alifax ROLLER 20LC ESR analyzer — see src/codec/roller. */
const RollerOptions = z.object({
  /** Drop a frame whose XOR checksum does not match. */
  verifyChecksum: z.boolean().default(true),
  /** Send ACK after each result (ignored by the analyzer when its ACK option is 0). */
  ack: z.boolean().default(true),
  /** Answer a BCI query "run this tube?" with yes. */
  answerQueries: z.boolean().default(true),
  /** File an ESR flagged "*" (very low haematocrit). Off: logged, not filed. */
  fileLowHematocrit: z.boolean().default(false),
  /** Short numeric Roller id (1–6 digits) → <prefix><YYMMDD><id>, e.g. "HE".
   *  Null: file the id as sent. See src/codec/roller/link.ts. */
  shortIdPrefix: z.string().nullable().default(null),
});

/** True for null/undefined or a string that compiles as a RegExp. */
function validRegex(v: string | null | undefined): boolean {
  if (v === null || v === undefined) return true;
  try {
    new RegExp(v);
    return true;
  } catch {
    return false;
  }
}

/** `mode` / `use` — at the top of `hmis` and per analyzer. "mirth" is
 *  accepted for `use` as hinai's older name. */
const HmisMode = z.enum(['single', 'both']);
const HmisUse = z.enum(['hinai', 'genx', 'tatva', 'mirth']).transform((v) => (v === 'mirth' ? 'hinai' : v) as 'hinai' | 'genx' | 'tatva');
/** Both mode: exactly two DIFFERENT lanes out of hinai / genx / tatva. */
const HmisBoth = z
  .array(HmisUse)
  .length(2, 'hmis "both" names exactly two lanes, e.g. ["hinai", "genx"], ["hinai", "tatva"] or ["genx", "tatva"]')
  .refine((v) => v[0] !== v[1], 'hmis "both" must name two different lanes');
const HmisLaneSetting = z.object({
  mode: HmisMode.optional(),
  use: HmisUse.optional(),
  both: HmisBoth.optional(),
});

const AnalyzerSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, 'analyzer id must be kebab-case'),
  /** Instrument MODEL this block is an instance of — see src/profiles. The
   *  profile supplies every model-level default (protocol, transport type /
   *  mode / port, ACK conventions, reportable analytes, non-result channels),
   *  so a block only has to say what is specific to THIS site: id,
   *  equipmentCode, the analyzer's address, and any local override. Keys
   *  written here always win over the profile. Optional: a block without it is
   *  read exactly as before. */
  profile: z.enum(PROFILE_NAMES).optional(),
  /** Sent as the `eqCode` query parameter — this is what identifies the machine
   *  now that there is no id/secret pair. */
  equipmentCode: z.string(),
  /** Other eqCodes HMIS raises this SAME physical machine's orders under.
   *
   *  The gateway maps each test to an equipment code, and a machine that was
   *  re-registered keeps its old code on the tests nobody re-mapped: the Shela
   *  VITROS ECiQ receives PSA under ZYCAPIFC01 and TSH/FT3/FT4 under the
   *  retired middleware's ZHFC01. Orders and result-time lookups are made
   *  against every code listed here as well as `equipmentCode`, and the rows
   *  are merged, so one tube's tests are found whichever code they sit under.
   *  Uniqueness still holds: a code may belong to exactly one analyzer. */
  extraEquipmentCodes: z.array(z.string()).default([]),
  /** Allow this analyzer's equipment code to be claimed by other analyzers
   *  that also set this flag. Both blocks must opt in, and neither may
   *  download orders (orderPoll.download) — every tube on the code would be
   *  pushed to every machine. Results-only / host-query machines only. */
  sharedEquipmentCode: z.boolean().default(false),
  /** Numeric HMIS equipment id. Optional: used as a fallback in the acknowledge
   *  body and the results upload when a pending row does not carry one. */
  equipmentId: z.union([z.string(), z.number()]).optional(),
  // Legacy caretech middleware machine number (App.config MachineId, e.g. 901 =
  // ADVIA 2120i, 902 = CLINITEK Advantus). Optional metadata carried for
  // traceability against the old system; not required by the HMIS interface.
  machineId: z.number().int().positive().optional(),
  /** Optional pass-through query parameters for the pending call. */
  siteId: z.string().optional(),
  /** EVERY HMIS site this analyzer takes tubes from. The pending call is made
   *  once per site (× each equipment code) and the rows are merged, so a lab
   *  that runs its neighbours' samples sees all of their orders. Equipment
   *  codes are shared group-wide (EC010 is mapped at Shela, Ahmedabad, Cancer
   *  and Anand alike), so a single siteId filter hides the other sites' rows
   *  and no filter at all returns every site's. Overrides `siteId` and the
   *  site-wide `hmis.siteIds` when non-empty. */
  siteIds: z.array(z.union([z.string(), z.number()]).transform(String)).default([]),
  showCulture: z.union([z.string(), z.boolean()]).optional(),
  /** Send today's date (dd-MM-yyyy) as the `date` parameter. Off by default —
   *  an order raised yesterday for a tube run today would otherwise be missed. */
  sendDate: z.boolean().default(false),
  /** Reported in the acknowledge body; derived from a TCP transport when unset. */
  ipAddress: z.string().optional(),
  portNo: z.string().optional(),
  protocol: z.enum(['astm', 'abl9', 'hl7', 'kermit', 'advia2120i', 'clinitek-advantus', 'clinitek-status', 'gh900', 'h100', 'alifax-roller', 'abl800', 'neo-iris']).default('astm'),
  transport: TransportSchema,
  /** A SECOND link for the same machine, results only.
   *
   *  IM is reached over two channels: `transport` is the ORDER channel, on
   *  which the connector dials IM and sends it work, and this is the RESULT
   *  channel, on which the connector listens and IM dials in to deliver the
   *  same tubes back with their values. Both belong to one analyzer block —
   *  one equipment code, one order store — so a result that arrives here is
   *  joined to the order that went out there.
   *
   *  The link speaks the block's `protocol` and never sends an order or
   *  answers a query. Leave it out for a machine that does everything on one
   *  connection, which is every other machine here. */
  resultTransport: TransportSchema.optional(),
  sendDemographics: z.boolean().default(false),
  hostQuery: z.boolean().default(true),
  /** Patient history (BC-6000): a local MySQL copy of each sample's patient
   *  and the analyzer's values. With sendDemographics, a host query HMIS has
   *  no order for is answered with the patient from here; every query also
   *  writes a line with the patient's previous runs to
   *  logs/history-<id>-<date>.log. `legacy` copies the retired middleware's
   *  rows (every syncIntervalMs; 0 = once at start). Needs the optional
   *  mysql2 package; without it (or the database) the query answers as before. */
  history: z
    .object({
      enabled: z.boolean().default(false),
      host: z.string().default('localhost'),
      port: z.number().int().positive().default(3306),
      user: z.string().default('lab_connector'),
      password: z.string().default(''),
      database: z.string().default('bc6000_history'),
      queryTimeoutMs: z.number().int().positive().default(2000),
      legacy: z
        .object({
          database: z.string().default('lab_integration_prod'),
          equipmentId: z.number().int().default(524),
          equipmentCode: z.string().default('EC011'),
          syncIntervalMs: z.number().int().nonnegative().default(0),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Proactive order download — what makes the interface real-time.
   *
   *  Without it an order only reaches the analyzer when the analyzer asks
   *  (host query), and only analyzers that ask get one. With it the connector
   *  polls the pending endpoint for this machine's codes, remembers every row
   *  in the order store, and pushes each sample's tests to the instrument as
   *  soon as they appear in HMIS — the way the retired middleware's Orders
   *  service did, minus the acknowledge-at-download that hid orders from
   *  everything else.
   *
   *  Rows are NEVER acknowledged here; that still happens after the result is
   *  filed. Re-polling therefore sees the same rows again, and the order store
   *  is what stops them being downloaded twice. */
  orderPoll: z
    .object({
      enabled: z.boolean().default(false),
      /** Poll period. The gateway is cheap to ask; 30–60s is real-time enough. */
      intervalMs: z.number().int().min(5000).default(60000),
      /** Days before today to ask about as well — an order raised late
       *  yesterday for a tube run this morning. 0 = today only. */
      lookbackDays: z.number().int().min(0).max(7).default(1),
      /** Push new tests to the analyzer. Off for a results-only link (HL7
       *  H360): the rows are still stored so results can be filed. */
      download: z.boolean().default(true),
      /** Only barcodes starting with one of these are programmed onto the
       *  analyzer. Rows for other barcodes are still cached in the order
       *  store (so a result can be joined if one ever arrives) but are never
       *  sent. Empty = download everything the gateway returns.
       *
       *  This is the order-side twin of qc.patientPrefixes: the legacy
       *  Vitros250.exe applied SamplePrefix=ZC to both directions, and the
       *  VITROS 250 has only ever returned results for ZC barcodes. */
      downloadPrefixes: z.array(z.string().min(1)).default([]),
      /** Assay codes never programmed onto the analyzer, whatever HMIS lists.
       *  Their rows are still cached (a result for them would still be
       *  joined); they are simply left out of every download and never count
       *  as waiting. For an instrument that DROPS a whole sample program when
       *  it names an assay it does not have — the VITROS 250 given the HMIS
       *  LFT panel's derived values 107/108/109 beside 36/37/89: every such
       *  tube on 16–17 Sep 2026 had to be keyed in by hand, and the legacy
       *  capture shows the same tubes running from the download the moment
       *  they were re-sent without those codes (2026-06-19) — this is what
       *  keeps the rest of the panel downloadable. Exact after trim/upper-case. */
      excludeTestCodes: z.array(z.string().min(1)).default([]),
    })
    .prefault({}),
  /** Recognising a control/QC run so it is not filed as a patient result.
   *  Two independent tests, either of which marks the sample as QC:
   *    - sampleIdPrefixes / sampleIdRegex: a DENY list — the id looks like a
   *      control ("QC...", "CTRL...").
   *    - patientPrefixes: an ALLOW list — when non-empty, any id that does NOT
   *      start with one of these is treated as non-patient. This is how the
   *      legacy VITROS 250 app worked (SamplePrefix=ZC in Vitros250.exe.config;
   *      Result_Flow.log shows "Skipped result sample=89772 (prefix filter: ZC)"),
   *      and it is the only thing that catches a bare-numeric control id.
   *  Leave patientPrefixes empty on an analyzer whose patient barcodes are not
   *  reliably prefixed — an over-tight allow list silently drops real results. */
  qc: z
    .object({
      sampleIdPrefixes: z.array(z.string()).default([]),
      sampleIdRegex: z.string().nullable().default(null),
      patientPrefixes: z.array(z.string()).default([]),
      /** Send QC results to HMIS anyway. Off: a control is a lab-internal run
       *  with no order row, so filing it only produces retry churn. */
      upload: z.boolean().default(false),
    })
    .prefault({}),
  /** Analyzer assay code → HMIS `eqIdntifier`, for analytes the two systems
   *  NAME differently (H360 "HGB" vs ZHFC03 "HAEMOGLOBIN"). Only consulted when
   *  the analyzer's own code matches no pending row, so it can never shadow a
   *  code that already works. Prefer correcting the Identifier column in HMIS —
   *  this is the escape hatch when the parameter is named after the report
   *  line rather than the instrument. */
  testCodeAliases: z.record(z.string(), z.string()).default({}),
  /** Analyzer assay code → further HMIS `eqIdntifier`s its value is ALSO
   *  filed into, when the sample has a pending row for them. Unlike an alias
   *  it never replaces the code's own row: both are filled. For a service that
   *  re-uses another assay's value under its own identifier — the VITROS Apo
   *  B/A1 ratio (lsid 1844) lists "Apo_A1" / "Apo_B1" for the values the
   *  analyzer reports as 506 / 507, which also file into their own services
   *  (lsid 1845 / 1846); the legacy middleware filled all of them. */
  testCodeCopies: z.record(z.string(), z.array(z.string())).default({}),
  /** HMIS `eqIdntifier` → the code the INSTRUMENT wants to see in an order
   *  download, for analyzers whose order vocabulary differs from their result
   *  vocabulary. The aliased code is sent IN ADDITION to the HMIS one, so a
   *  wrong guess costs nothing (an unknown code is ignored) and results still
   *  come back under the HMIS spelling. The Sysmex U-WAM is the case: it
   *  reports strip items as "C-GLU" but recognises only "GLU" in an order,
   *  and with an order it recognises it sends ONLY the recognised items —
   *  so an order of "C-GLU" silently drops the whole strip half (every tube
   *  from 2026-09-18 15:27 to 2026-09-19, U-WAM host log). Case-insensitive
   *  on the HMIS side. A list sends every spelling in it — for an item whose
   *  order code is not yet known, so the candidates can be tried on one tube. */
  downloadCodeAliases: z.record(z.string(), z.union([z.string(), z.array(z.string())])).default({}),
  /** HMIS `eqIdntifier` values this analyzer must NEVER file into, even when
   *  the instrument's own code is spelled exactly the same. For an HMIS
   *  service that carries both "WBC COUNT" and a smear-review row named "WBC"
   *  (ZHPN001, parameterIds 2123 and 2166): list "WBC" here and alias the
   *  instrument's WBC to "WBC COUNT", otherwise the count files into the
   *  morphology row — which happened on PL2609120001, 2026-09-12. Exact,
   *  case-insensitive. */
  excludeIdentifiers: z.array(z.string()).default([]),
  /** HMIS parameterIds this analyzer must never file into — the stable form
   *  of excludeIdentifiers, for when the lab renames rows in the HMIS master
   *  and a name comes to cover two parameters (ZHPN001: "WBC" on the count
   *  2123 AND the smear row 2166 after the 2026-09-12 edit). A parameterId
   *  does not change when its name does. Prefer this over names. */
  excludeParameterIds: z.array(z.number().int().positive()).default([]),
  /** Parameters filed with a fixed value whenever `withCode` is filed on the
   *  same labResultId (the CA-600's MNPT with every PT) — see toLisResultRows. */
  fixedParameters: z
    .array(z.object({ parameterId: z.number().int().positive(), value: z.string().min(1), withCode: z.string().min(1) }))
    .default([]),
  /** Complete a short sample id keyed on the instrument into the full HMIS
   *  barcode, as the retired middleware did for the Shela H360: the operators
   *  type "SF" + the last four digits ("sf0054") and HMIS calls the sample
   *  SF2608290054. `short` is a case-insensitive regex the instrument's id
   *  must match whole, with ONE capture group — the sequence. `full` is the
   *  HMIS barcode built from it: {yyyy} {yy} {mm} {dd} from the day the result
   *  was received, {seq:N} the sequence zero-padded to N digits. The built
   *  barcode is used ONLY when HMIS has an order under exactly that barcode
   *  (cache first, then one live lookup at the recheck cadence); otherwise the
   *  sample waits under the short id for the operator to re-key it on the
   *  console. There is deliberately no suffix search across cached orders:
   *  "0002" exists on every day's list, and a wrong completion is a result on
   *  the wrong patient. Staged filing only. See src/results/complete.ts. */
  barcodeCompletion: z
    .object({
      short: z.string().min(1),
      full: z.string().min(1),
    })
    .optional()
    .superRefine((rule, ctx) => {
      if (!rule) return;
      try {
        compileCompletion(rule);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: err instanceof Error ? err.message : String(err) });
      }
    }),
  /** Assay codes this analyzer emits that are not reportable results and will
   *  never have a pending row — research-only channels and flag scores. They
   *  are dropped at delivery time instead of being re-queued as an unfilable
   *  remainder that burns its retry budget once per sample. An entry may lead
   *  with "*" to match by suffix ("*-IM"), trail with "*" to match by prefix
   *  ("InR*"), or both to match anywhere ("*Histogram*"); matching is
   *  case-insensitive. List ONLY codes that are not
   *  results — a genuine analyte still missing its HMIS row belongs in
   *  testCodeAliases or in the HMIS master, so that it keeps being retried. */
  ignoreTestCodes: z.array(z.string()).default([]),
  /** The ONLY assay codes this analyzer files — an allow-list, checked before
   *  ignoreTestCodes. Empty (the default) means "no allow-list: file whatever
   *  matches a pending row". When set, every other code the instrument emits
   *  is dropped at delivery time as `ignored`: not filed, not re-queued, not
   *  counted as unmatched. For an interface the lab has scoped to a fixed
   *  parameter set (the BC-6000 files exactly the 22 CBC analytes HMIS
   *  registers under the instrument mnemonic) this stops the connector from
   *  trying to push the analyzer's remaining channels into HMIS, and from
   *  burning a retry budget on each of them once per sample. Matching is
   *  case-insensitive and exact — no wildcards, because an allow-list is the
   *  statement of what reaches a patient record and must be read literally. */
  allowTestCodes: z.array(z.string()).default([]),
  /** Analyzer assay code → factor its value is multiplied by before the row is
   *  posted, for the analytes the instrument and HMIS report in DIFFERENT
   *  UNITS. The BC-6000 sends WBC and PLT in 10^9/L (WBC 8.89, PLT 226) where
   *  HMIS holds them per microlitre (8890, 226000), so both carry a factor of
   *  1000. Applied at delivery time, like testCodeAliases, so correcting a
   *  factor also repairs results already sitting in the spool.
   *
   *  Only strictly numeric values are scaled; anything else (a flag string, a
   *  "<0.1") is filed unchanged. Matching is case-insensitive and exact — no
   *  "*" wildcards, because a wrong factor silently files a wrong number on a
   *  patient's report, and a wildcard makes it easy to hit an analyte that was
   *  already in the right unit. */
  testCodeScale: z.record(z.string(), z.number().finite().positive()).default({}),
  /** Instrument value → the value HMIS is sent, per assay code, for the
   *  qualitative results a lab reports as WORDS. The Sysmex U-WAM's strip
   *  pads arrive as "-", "+-", "1+" … while the report says "Absent",
   *  "trace", "Negative" / "Positive" (nitrite) and "Normal"
   *  (urobilinogen) — the lab's table of 2026-09-18, carried by the
   *  sysmex-uwam profile. The code matches case-insensitively; the value
   *  matches case-insensitively and EXACTLY — no wildcards, because a wrong
   *  word on a patient's report must not come from a pattern. A value not
   *  listed passes through unchanged ("1+" stays "1+"). Applied at delivery
   *  time, like testCodeAliases, so a corrected map also repairs results
   *  already waiting in the spool. */
  testValueMap: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  /** Decimal places a numeric value is ROUNDED to before filing, per assay
   *  code, for the parameters the lab reports as whole numbers. The Sysmex
   *  UF-4000 sends the epithelial cell counts in /HPF with one decimal
   *  ("0.9", "1.0") and the urine report shows them without one — asked for
   *  on 2026-09-19 for EC, Squa.EC, Non SEC and RTEC only. Half rounds up
   *  (0.5 → 1). Only a strictly numeric value is touched; a flag or a "<0.1"
   *  files unchanged. Applied after unit scaling and before the word map, at
   *  delivery time like the others. Exact, case-insensitive code match. */
  testCodeDecimals: z.record(z.string(), z.number().int().min(0).max(6)).default({}),
  /** Rebuild the order rows HMIS has stopped offering, so a result can still be
   *  filed against the parameter it belongs to.
   *
   *  OFF by default: with this false the connector files only against rows HMIS
   *  is currently offering, which is the conservative behaviour and the one
   *  every analyzer had before.
   *
   *  Turn it on for an analyzer whose panel HMIS withdraws mid-sample. Measured
   *  on the Cancer BC-6000, 2026-09-08: the CBC pending list for CH2609080017
   *  held all 38 rows at 05:01:25 and only 20 of them 29 seconds later, with
   *  nothing filed in between. CH2609080028 was first seen after its own
   *  collapse, so 18 of its 22 interfaced analytes — WBC, RBC, HGB, HCT, PLT,
   *  the indices, the whole differential — never had a row to be filed against.
   *  Four values filed, HMIS flipped the sample to "result interfaced", and the
   *  report printed blank.
   *
   *  With this on, the connector remembers each service's parameterIds (they
   *  are a property of the SERVICE, identical on every sample: 164 pairs
   *  observed across 9,338 polls, zero conflicts) and rebuilds a missing row by
   *  taking the parameterId from that memory and the per-sample labResultId
   *  from a sibling row of the SAME service on the SAME sample. Restricted to
   *  PARAMETER services, where one labResultId genuinely covers the panel; a
   *  Numeric service is one row per test, so there is no sibling to borrow from
   *  and nothing is ever rebuilt. See src/orders/parameters.ts for the guards.
   *
   *  It cannot invent an analyte HMIS has never named. The BC-6000's 16 CBC
   *  parameters registered under a bare number (42, 300, 460 …) instead of the
   *  instrument mnemonic stay unfilable until that column is fixed in the HMIS
   *  equipment-parameter master — the connector must not guess which number is
   *  which analyte, because a wrong guess files a value against the wrong
   *  analyte on a patient's CBC. */
  fillMissingOrderRows: z.boolean().default(false),
  /** This analyzer's own HMIS lanes, overriding the top-level `hmis.mode` /
   *  `hmis.use`. Absent = the top-level setting. See src/hmis/lanes.ts. */
  hmis: HmisLaneSetting.optional(),
  /** Tatva v1 credentials for THIS machine (hmis.tatva.auth "equipment"):
   *  issued on Analyser Interface → rotate key, shown once. Env
   *  TATVA_EQUIPMENT_ID_<ID> / TATVA_EQUIPMENT_SECRET_<ID> win, where <ID> is
   *  the analyzer id upper-cased with "-" as "_" (maglumi → MAGLUMI). */
  tatva: z
    .object({
      equipmentId: z.union([z.string(), z.number()]).transform(String).default(''),
      equipmentSecret: z.string().default(''),
    })
    .optional(),
  /** Certify this analyzer's GenX result lines through GenX's autocertify
   *  endpoint once every value of a line is filed in GenX. Only acts when
   *  GenX is one of the analyzer's lanes. Set by `im.autoCertify.genx`. */
  genxAutoCertify: z.boolean().default(false),
  /** What to do with a result whose sample id carries an operator's rerun
   *  mark — "PL2609240011/R", "PL2609260017-R2".
   *
   *  "report" (default) — log it as a rerun of the base barcode and do NOT
   *            file it: HMIS has no such sample, and overwriting an accepted
   *            value is the lab's call.
   *  "strip"   — the lab has made that call: file the values under the base
   *            barcode, like any other result for it. A value identical to the
   *            one already filed changes nothing; a different value replaces it
   *            (while HMIS still accepts updates). Every strip is logged. */
  rerunSuffix: z.enum(['report', 'strip']).default('report'),
  /** This analyzer's own HMIS barcode format, overriding the site-wide
   *  `sampleIdFormat`; null switches trimming off for this machine. See the
   *  top-level setting. */
  sampleIdFormat: z.string().nullable().optional().refine(validRegex, 'not a valid regular expression'),
  /** How this analyzer's results reach HMIS.
   *
   *  "queue"  — one spool item per message, delivered in order, retried up to
   *             50 times and then parked. The first item that cannot be filed
   *             (no order row yet) holds up every item behind it.
   *
   *  "staged" — the way the retired middleware worked, rebuilt on files: every
   *             value is written into a per-sample store the moment it arrives
   *             (spool/<id>/results/<barcode>.json, no database), and a filing
   *             pass joins each sample to whatever order rows exist NOW, files
   *             what matches, and leaves the rest waiting. Samples are
   *             independent, nothing is parked, a sample run before its order
   *             was raised simply files later, a rerun replaces the value, and
   *             a mistyped barcode can be re-keyed from the console. Waiting
   *             values expire after retention.days. */
  filing: z
    .object({
      mode: z.enum(['queue', 'staged']).default('queue'),
      /** Staged: how often the filing pass runs on its own. It also runs after
       *  every order poll and the moment a result arrives. */
      passIntervalMs: z.number().int().min(5_000).default(15_000),
      /** Staged: a sample still without order rows is asked about at HMIS
       *  directly (a per-sample pending query) no more often than this — the
       *  order poll covers the normal case, this is the safety net. */
      recheckMs: z.number().int().min(30_000).default(5 * 60_000),
      /** Staged: a value an HMIS REFUSED (GenX / Tatva answered it
       *  unmatched, out of range or "filed 0") is sent again no sooner than
       *  this after the last refusal — instead of on every pass. Null = the
       *  same as recheckMs, the cadence HINAI's waiting samples are re-asked. */
      refusedRetryMs: z.number().int().min(30_000).nullable().default(null),
      /** Staged: once this long has passed since a value was FIRST refused, it
       *  is no longer retried automatically: the sample is held with a message
       *  for staff, and "File now" sends it again. 0 = keep retrying until
       *  retention.days removes it. */
      refusedGiveUpMs: z.number().int().min(0).default(24 * 60 * 60_000),
      /** Staged: a fully filed sample stays visible on the console for this
       *  many days, then its file is dropped. */
      keepFiledDays: z.number().int().min(0).max(30).default(2),
      /** Staged, PAIRED ANALYZERS ONLY — in this deployment that means the
       *  Sysmex U-WAM and nothing else.
       *
       *  The U-WAM is a work-area manager with TWO analyzers behind it, a
       *  UC-3500 reading the strip and a UF-4000 counting the particles, and
       *  one urine tube is run on both. HMIS holds the two halves as one
       *  panel. The U-WAM frequently sends them as SEPARATE ASTM messages —
       *  60 of 239 samples on 2026-09-17/18/19 — so filing the first half on
       *  arrival flips the sample to "result interfaced" and the report
       *  prints with the other instrument's rows blank. That is the partial
       *  transfer the lab sees.
       *
       *  `devices` lists the instrument names, exactly as the machine writes
       *  them in ASTM R field 14 ("UC-3500", "UF-4000"); matching is
       *  case-insensitive. While any of them has not reported a value for a
       *  sample, that sample is HELD: no HMIS lookup, no post, nothing
       *  acknowledged. It files in one pass the moment the last one arrives.
       *
       *  `maxWaitMs` is the backstop — a tube may be run on one instrument
       *  only, and one of the pair can be out of service for a day
       *  (2026-09-19: 69 of 81 samples had no strip half). After this long
       *  the sample files with whatever it has and the log names the
       *  instrument that never reported. `null` switches the backstop off:
       *  the sample is held until every instrument has reported, however
       *  long that takes, and only the console's "file now" releases it.
       *  A site chooses null when HMIS must never show the panel as
       *  interfaced with one instrument's rows blank.
       *
       *  Empty `devices` (the default) = no hold, which is every other
       *  analyzer here. The console's "file now" always overrides the hold.
       *  See src/results/pairing.ts. */
      pairing: z
        .object({
          devices: z.array(z.string().min(1)).default([]),
          maxWaitMs: z
            .number()
            .int()
            .min(30_000)
            .max(6 * 60 * 60_000)
            .nullable()
            .default(10 * 60_000),
        })
        .prefault({}),
    })
    .prefault({}),
  astm: AstmOptions.prefault({}),
  abl9: Abl9Options.prefault({}),
  kermit: KermitOptions.prefault({}),
  hl7: Hl7Options.prefault({}),
  gh900: Gh900Options.prefault({}),
  clinitekStatus: ClinitekStatusOptions.prefault({}),
  h100: H100Options.prefault({}),
  roller: RollerOptions.prefault({}),
  abl800: Abl800Options.prefault({}),
});

// Oracle ids are NUMBER columns. Only digits are accepted, because every one of
// these is bound into the candidate query.
const OracleId = z
  .union([z.string(), z.number()])
  .transform(String)
  .refine((s) => /^\d+$/.test(s.trim()), 'must be a numeric id')
  .transform((s) => s.trim());

/**
 * Auto Certify: the port of the old Certify_Results Windows service
 * (Auto_Certify.exe). On every tick it reads the HIS Oracle database for
 * machine-interfaced results that are waiting for sign-off, then certifies each
 * one through the HIS portal's autocertify endpoint. The portal does the
 * certification; this job never writes to Oracle.
 */
const AutoCertifySchema = z
  .object({
    /** Off by default: this certifies patient results with nobody reviewing them. */
    enabled: z.boolean().default(false),
    /** Time between runs (the old service: a 30 s timer). A run is never
     *  overlapped by the next: the next one is timed from the end of this one. */
    intervalSeconds: z.number().int().min(10).default(30),
    /** HIS portal root, e.g. http://98.70.1.180:8050 (old: BaseURL). */
    baseUrl: z.string().url().optional(),
    /** GET <baseUrl><certifyPath>?labresultid=… | ?labparameterresultid=… */
    certifyPath: z.string().default('/live/portal/labresult/autocertify'),
    timeoutMs: z.number().int().positive().default(15000),
    /** LR.siteid (old: SiteId). */
    siteId: OracleId.optional(),
    /** ES.equipmentid — the HIS equipment whose results are certified (old: EquipmentIds). */
    equipmentIds: z.array(OracleId).default([]),
    /** LR.result_status values that mean "ready to certify" (old: ResultStatus). */
    resultStatus: z.array(OracleId).default([]),
    /** LRP.parameterresultstatus values that HOLD a result back (old:
     *  ParameterResultStatus). While any of the equipment's parameters of a
     *  result is still in one of these, the result waits. Once none is, every
     *  parameter row of the result is certified. */
    parameterResultStatus: z.array(OracleId).default([]),
    /** accepted_date window: today plus this many previous calendar days (old: fixed at 2). */
    lookbackDays: z.number().int().nonnegative().default(2),
    /** Only certify for departments that have an HOD (old: always on). */
    requireHod: z.boolean().default(true),
    /** HIS Oracle database (old: OracleConnection). connectString is
     *  host:port/service. The password can come from AUTOCERTIFY_ORACLE_PASSWORD
     *  in .env instead, which keeps it out of config.json. */
    oracle: z
      .object({
        user: z.string().default(''),
        password: z.string().default(''),
        connectString: z.string().default(''),
      })
      .default({ user: '', password: '', connectString: '' }),
    /** One JSON line per certify call, one file per day (old: LogFolder). */
    logFile: z.string().nullable().default('./logs/autocertify.log'),
    /** How many recent certify attempts the console keeps in memory. */
    historySize: z.number().int().positive().default(300),
    /** Results certified at the same time. 1 (default) = one after another,
     *  exactly the old service's order. Raise it only if volume outgrows a
     *  single run: measured 2026-10 the busiest run was 62 results / 115
     *  calls in 29 s, about 7% of what one-at-a-time can do. More parallel
     *  calls also make HIS's "optimistic locking failed" clash likelier. A
     *  result's own parameters are always certified one after another. */
    concurrency: z.number().int().min(1).max(8).default(1),
    /** A result or parameter the portal confirmed certified is not called
     *  again for this many hours, even if the database still lists it as
     *  ready. The old service re-certified such rows every 30 s, sometimes
     *  for hours: 2,794 extra calls for 30 results in 3-12 Oct 2026. Logged
     *  once per row. 0 = call again every run, as the old service did. */
    skipRecertifyHours: z.number().min(0).max(168).default(24),
  })
  .prefault({})
  .superRefine((c, ctx) => {
    if (!c.enabled) return;
    const need = (ok: unknown, path: string, message: string) => {
      if (!ok) ctx.addIssue({ code: z.ZodIssueCode.custom, path: path.split('.'), message });
    };
    need(c.baseUrl, 'baseUrl', 'required when autoCertify is enabled');
    need(c.siteId, 'siteId', 'required when autoCertify is enabled');
    need(c.equipmentIds.length, 'equipmentIds', 'list at least one equipment id');
    need(c.resultStatus.length, 'resultStatus', 'list at least one result status');
    need(c.parameterResultStatus.length, 'parameterResultStatus', 'list at least one parameter result status');
    need(c.oracle.user, 'oracle.user', 'required when autoCertify is enabled');
    need(c.oracle.password, 'oracle.password', 'required (or set AUTOCERTIFY_ORACLE_PASSWORD)');
    need(c.oracle.connectString, 'oracle.connectString', 'required when autoCertify is enabled');
  });

const ConfigSchema = z.object({
  logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  /** The shape of an HMIS barcode, as a regular expression (no anchors) —
   *  e.g. "[A-Z]{2}[0-9]{10}" for PL2609280007. When set, a sample id an
   *  analyzer reports that STARTS with a barcode of this shape but carries
   *  something extra after it ("PL2609280007R", "PL2609240011/R") is filed
   *  under the barcode alone, and the trim is logged. An id that does not
   *  start with this shape (a QC material "8001", a typed name) is left
   *  exactly as it came. null = no trimming. Applies to every analyzer; an
   *  analyzer's own `sampleIdFormat` overrides it. */
  sampleIdFormat: z.string().nullable().default(null).refine(validRegex, 'not a valid regular expression'),
  spoolDir: z.string().default('./spool'),
  hmis: z.object({
    /** The HMIS lab gateway the analyzers file into. Required when any
     *  analyzer is configured. An Auto-Certify-only install leaves the whole
     *  hmis block out: Auto Certify talks to the HIS portal (autoCertify.baseUrl). */
    baseUrl: z.union([z.string().url(), z.literal('')]).default(''),
    /** HMIS site this installation serves. Sent as `siteId` on every pending
     *  call so the gateway returns only this site's orders — on a multi-site
     *  HMIS the eqCode alone does not pick the right order. Leave it unset
     *  where one connector serves several sites (see the CANCER config).
     *  An analyzer's own `siteId` still overrides it. */
    siteId: z.union([z.string(), z.number()]).transform(String).optional(),
    /** The sites this installation serves when there is more than one — the
     *  Ahmedabad lab runs the Cancer hospital's tubes as well (2 and
     *  3562087 on the group gateway). Each pending call is repeated per site
     *  and merged. Takes precedence over `siteId`; an analyzer's own
     *  `siteIds` / `siteId` still override both. */
    siteIds: z.array(z.union([z.string(), z.number()]).transform(String)).default([]),
    /** GET — load orders. Query: sampleId, eqCode, siteId, showCulture, date. */
    pendingPath: z.string().default('/mirth/pending'),
    /** POST — acknowledge the rows handed to the analyzer. */
    acknowledgePath: z.string().default('/mirth/acknowledge'),
    /** POST — results upload. */
    resultsPath: z.string().default('/mirth/results'),
    /** What each posted result row carries as `uniqueIdentifier`. "identifier"
     *  (default): the HMIS identifier. "labResultId_parameterId": the
     *  "<labResultId>_<parameterId>" key the legacy Results service posted
     *  (Zydus Vadodara) — used whenever the row has both ids. */
    uniqueIdentifier: z.enum(['identifier', 'labResultId_parameterId']).default('identifier'),
    timeoutMs: z.number().int().positive().default(15000),
    tlsRejectUnauthorized: z.boolean().default(true),
    /** Host name -> IPv4 address, resolved by the connector itself — a hosts
     *  file entry for this process only (no admin rights needed). The URL keeps
     *  the NAME, so TLS is still verified against the certificate:
     *  { "genxuat.zhhrpl.in": "43.205.50.17" }. Empty = normal DNS for all. */
    hosts: z.record(z.string(), z.string().regex(/^\d{1,3}(\.\d{1,3}){3}$/, 'an IPv4 address')).default({}),
    /** Line-delimited JSON record of every gateway call: the query for a
     *  sample and whether orders came back, and each result upload with the
     *  request payload and the response it got. This is the BASE name: entries
     *  are written to one file per day beside it (logs/hmis-YYYY-MM-DD.log)
     *  and kept for retention.logDays. Set to null to switch the file off. */
    auditLog: z.string().nullable().default('./logs/hmis.log'),
    /** A day's file that grows past this continues in a numbered part
     *  (hmis-YYYY-MM-DD.1.log). Nothing is discarded by size. */
    auditMaxBytes: z.number().int().positive().default(10 * 1024 * 1024),
    /** Which HMIS API the analyzers file into. "mirth" = the /mirth/* gateway
     *  above (baseUrl + the three paths); "genx" = GenX LIMS Lab Equipment API
     *  (the `genx` block). Flip this one word to move between them — both
     *  blocks can stay configured side by side. */
    // "hinai" is the name the config file uses for the Zydus /mirth/* gateway
    // (its settings live in the `hinai` block, lifted up by liftHmisBlocks);
    // "mirth" is the same gateway under its older name. Only "genx" differs.
    api: z.enum(['mirth', 'hinai', 'genx']).default('mirth'),
    /** "single" — every analyzer files into one gateway (`use`); "both" —
     *  into HINAI and GenX side by side. Absent = derived from `api` (single
     *  mode on api's gateway), so a config written before this key reads as it
     *  always did. Wins over `api` when both are given; an analyzer's own
     *  `hmis` block overrides it. New code reads lanes through lanesFor(). */
    mode: HmisMode.optional(),
    /** Single mode only: "hinai" | "genx" | "tatva". Ignored in both mode. */
    use: HmisUse.optional(),
    /** Both mode only: WHICH two lanes, e.g. ["hinai", "tatva"]. Absent =
     *  ["hinai", "genx"] (the pair both mode always meant). */
    both: HmisBoth.optional(),
    /** Both mode: hold a sample whose patient id differs between its two
     *  lanes (addendum C2). Switch off only after checking real rows — HINAI
     *  may give an MRN where GenX gives a UHID numbered differently, which
     *  would hold every sample. */
    patientCheck: z.boolean().default(true),
    /** GenX LIMS Lab Equipment External API — used by every analyzer whose
     *  lanes include genx. See src/hmis/genx.ts. */
    genx: z
      .object({
        /** Gateway host, e.g. https://uat.genx.example — no trailing path. */
        baseUrl: z.union([z.string().url(), z.literal('')]).default(''),
        tokenPath: z.string().default('/auth-service/api/oauth/token'),
        revokePath: z.string().default('/auth-service/api/oauth/revoke'),
        worklistPath: z.string().default('/integration-service/external/v1/lab/equipment/worklist'),
        acknowledgePath: z.string().default('/integration-service/external/v1/lab/equipment/acknowledge'),
        resultsPath: z.string().default('/integration-service/external/v1/lab/equipment/results'),
        /** OAuth2 client credentials. Env GENX_CLIENT_ID / GENX_CLIENT_SECRET win. */
        clientId: z.string().default(''),
        clientSecret: z.string().default(''),
        scope: z.string().default('lab.equipment.worklist.read lab.equipment.acknowledge lab.equipment.result.publish'),
        clientAuth: z.enum(['basic', 'body']).default('basic'),
        /** PROD only. Env GENX_API_KEY wins. */
        apiKey: z.string().default(''),
        apiKeyHeader: z.string().default('X-API-Key'),
        /** The worklist field printed on the tube as its barcode. */
        barcodeField: z.enum(['sampleNumber', 'accessionNumber']).default('sampleNumber'),
        /** GenX serviceCode → the analyzer assay codes reported under it. */
        serviceTests: z.record(z.string(), z.array(z.string())).default({}),
        /** equipmentCode → the serviceCodes that machine runs (unlisted = all). */
        equipmentServices: z.record(z.string(), z.array(z.string())).default({}),
        pendingLineStatuses: z.array(z.string()).default(['PENDING']),
        batchDays: z.number().int().nonnegative().default(1),
        batchPageSize: z.number().int().positive().max(500).default(200),
        /** barcode → accessionNumber memory, so results after a restart still
         *  find their tube. Relative to the working directory. */
        accessionCacheFile: z.string().default('./spool/genx-accessions.json'),
        /** GenX's own transaction log while HINAI is ALSO in use in this
         *  process, so the two gateways' evidence trails stay apart. When GenX
         *  is the only lane it keeps writing to `hmis.auditLog`, as before.
         *  Same daily naming (hmis-genx-YYYY-MM-DD.log); null = off. */
        auditLog: z.string().nullable().default('./logs/hmis-genx.log'),
        /** Certify one GenX result line (analyzer `genxAutoCertify`). */
        autoCertifyPath: z.string().default('/integration-service/external/v1/lab/equipment/autocertify'),
        /** GET sends `<autoCertifyParam>=<lineId>` as a query string; POST sends
         *  it as a JSON body `{ <autoCertifyParam>: <lineId> }`. */
        autoCertifyMethod: z.enum(['GET', 'POST']).default('GET'),
        autoCertifyParam: z.string().min(1).default('labresultid'),
        /** Which GenX contract to speak:
         *    "integration-v1" — the integration-service gateway
         *       (/integration-service/external/v1/lab/equipment/*, OAuth), the
         *       settings above (src/hmis/genx.ts);
         *    "lims-node" — lims-node's own connector routes
         *       ({lims.apiPrefix}/connector/orders|acknowledge|results), login
         *       token + module-code header (src/hmis/genx-lims.ts). Uses
         *       baseUrl, apiKey, serviceTests, pendingLineStatuses, batchDays
         *       from above and the `lims` block below. */
        profile: z.enum(['integration-v1', 'lims-node']).default('integration-v1'),
        lims: z
          .object({
            /** auth-node host for the login; empty = baseUrl. */
            authBaseUrl: z.union([z.string().url(), z.literal('')]).default(''),
            /** "login" = POST {loginPath} userName/password (the collection's
             *  way); "oauth" = client_credentials on tokenPath with clientId. */
            auth: z.enum(['login', 'oauth']).default('login'),
            loginPath: z.string().default('/api/auth/login'),
            /** Env GENX_USERNAME / GENX_PASSWORD win. */
            username: z.string().default(''),
            password: z.string().default(''),
            moduleCode: z.string().default('DS'),
            apiPrefix: z.string().default('/api/v1/lab'),
            /** Empty = {apiPrefix}/connector/orders | acknowledge | results,
             *  {apiPrefix}/lines/auto-certify. */
            ordersPath: z.string().default(''),
            acknowledgePath: z.string().default(''),
            resultsPath: z.string().default(''),
            autoCertifyPath: z.string().default(''),
            /** The tube field the analyzer reads as its barcode. */
            barcodeField: z.enum(['barcode', 'sampleNumber', 'accessionNumber']).default('barcode'),
            /** Sent as reliabilityPct on results when set. */
            reliabilityPct: z.number().min(0).max(100).nullable().default(null),
          })
          .prefault({}),
      })
      .prefault({}),
    /** Tatva v1 — the ZyHos HMIS partner Lab Middleware API (contract v3.1),
     *  its own lane: used by every analyzer whose lanes include "tatva"
     *  (`use: "tatva"`, or "tatva" in `both`). Never used by default. Built on
     *  the GenX library — see src/hmis/tatva.ts. */
    tatva: z
      .object({
        /** REMOVED — Tatva is a lane now. Kept only so an old config that
         *  still says `enabled: true` is refused with a pointer to `use` /
         *  `both` instead of silently changing where results go. */
        enabled: z.boolean().optional(),
        /** API profile. Only "tatva-v1" exists today. */
        profile: z.literal('tatva-v1').default('tatva-v1'),
        /** "oauth" = partner API, one client_id/secret for the connector;
         *  "equipment" = Mirth-compatibility API, each analyzer's own
         *  X-Equipment-ID / X-Equipment-Secret (analyzers[].tatva). Never
         *  both on one instrument. */
        auth: z.enum(['oauth', 'equipment']).default('oauth'),
        /** Where the Tatva lane's ORDERS come from:
         *    "hinai" — HINAI's /mirth/pending (the two share a synced database),
         *              results posted to Tatva. Needs the hinai block. Works
         *              with either auth.
         *    "tatva" — Tatva's own worklist ({apiPrefix}/lab/equipment/worklist),
         *              mapped like GenX with serviceTests / equipmentServices.
         *              Needs auth "oauth". */
        orders: z.enum(['hinai', 'tatva']).default('hinai'),
        /** API origin — NOT the /app staff portal. No default: set it. */
        baseUrl: z.union([z.string().url(), z.literal('')]).default(''),
        /** "/external/v1" or the alternate "/integration-service/external/v1". */
        apiPrefix: z.string().default('/external/v1'),
        tokenPath: z.string().default('/oauth/token'),
        revokePath: z.string().default('/oauth/revoke'),
        /** Empty = {apiPrefix}/lab/equipment/<worklist|acknowledge|results>. */
        worklistPath: z.string().default(''),
        acknowledgePath: z.string().default(''),
        resultsPath: z.string().default(''),
        /** auth "equipment": the Mirth-compatibility endpoints. */
        equipmentResultsPath: z.string().default('/diagnostic-service/mirth/labresult'),
        equipmentAcknowledgePath: z.string().default('/diagnostic-service/mirth/acknowledge'),
        /** Partner OAuth client. Env TATVA_CLIENT_ID / TATVA_CLIENT_SECRET win. */
        clientId: z.string().default(''),
        clientSecret: z.string().default(''),
        scope: z.string().default('lab.equipment.worklist.read lab.equipment.acknowledge lab.equipment.result.publish'),
        /** The collection sends client_id / client_secret as form fields. */
        clientAuth: z.enum(['basic', 'body']).default('body'),
        /** PROD, when issued. Env TATVA_API_KEY wins. */
        apiKey: z.string().default(''),
        apiKeyHeader: z.string().default('X-Api-Key'),
        /** Optional headers X-Facility-ID / X-Organization-ID; empty = not sent.
         *  Env TATVA_FACILITY_ID / TATVA_ORGANIZATION_ID win. */
        facilityId: z.union([z.string(), z.number()]).transform(String).default(''),
        organizationId: z.union([z.string(), z.number()]).transform(String).default(''),
        /** Send each value's unit and abnormal flag (partner `unit`/`flag`,
         *  Mirth `unit`/`abnormalFlag`). A unit-converted value has no unit. */
        sendUnitAndFlag: z.boolean().default(true),
        /** Client certificate (mTLS) — the contract says acknowledge and results
         *  "may require mTLS". Empty certFile/keyFile = no certificate. */
        tls: z
          .object({
            certFile: z.string().default(''),
            keyFile: z.string().default(''),
            caFile: z.string().default(''),
            passphrase: z.string().default(''),
          })
          .prefault({}),
        /** What the tube barcode is in the new system. "sampleNumber" = look
         *  the accessionNumber up once on the worklist (?barcode=, needs
         *  lab.equipment.worklist.read); "accessionNumber" = send the barcode
         *  as the accessionNumber, no lookup. */
        barcodeField: z.enum(['sampleNumber', 'accessionNumber']).default('sampleNumber'),
        accessionCacheFile: z.string().nullable().default('./spool/tatva-accessions.json'),
        /** orders "tatva" only — the same order mapping as hmis.genx:
         *  serviceCode → analyzer assay codes, equipmentCode → serviceCodes
         *  (unlisted = all), the line statuses that count as pending, and the
         *  order-poll batch window. */
        serviceTests: z.record(z.string(), z.array(z.string())).default({}),
        equipmentServices: z.record(z.string(), z.array(z.string())).default({}),
        pendingLineStatuses: z.array(z.string()).default(['PENDING']),
        batchDays: z.number().int().nonnegative().default(1),
        batchPageSize: z.number().int().positive().max(500).default(100),
        /** orders "hinai": after a post, acknowledge in HINAI ("orders"), in
         *  Tatva v1 ("tatva"), or not at all. In both mode with HINAI as the
         *  other lane, "orders" is skipped — the HINAI lane acknowledges.
         *  orders "tatva": the acknowledge always goes to Tatva ("off" = none). */
        acknowledge: z.enum(['orders', 'tatva', 'off']).default('orders'),
        /** Tatva v1's own transaction log (hmis-tatva-YYYY-MM-DD.log); null = off. */
        auditLog: z.string().nullable().default('./logs/hmis-tatva.log'),
      })
      .prefault({}),
  }).prefault({}),
  /** The local embedded document database (V2). All logs, the order/result
   *  stores and the store-and-forward spool live here as collections instead
   *  of flat files — serverless, bundled into the deployment, one datafile per
   *  collection under `dir`. See src/db/index.ts. */
  database: z
    .object({
      /** Directory holding the collection datafiles (wirelog.db, spool.db …). */
      dir: z.string().default('./data'),
      /** How often each collection rewrites its datafile to shed tombstones. */
      autocompactMinutes: z.number().positive().default(10),
    })
    .default({ dir: './data', autocompactMinutes: 10 }),
  /** Housekeeping: how long each collection is kept before the sweeper purges
   *  it. The evidence trail (HMIS + per-lane filing) is kept far longer than
   *  the disposable streams (wire frames, order activity) and the spool. */
  retention: z
    .object({
      /** Per-collection keep-window in days; 0 keeps that collection forever.
       *  The HMIS + per-lane transaction trail (`hmislog`, each row tagged with
       *  its lane) is the 30-day evidence trail; wire frames, order activity,
       *  the order/result stores and the spool are 7d. A collection with no
       *  entry here falls back to `days` (spool/orders/results) or `logDays`
       *  (the *log collections). */
      policies: z
        .object({
          hmislog: z.number().int().nonnegative().default(30),
          wirelog: z.number().int().nonnegative().default(7),
          orderlog: z.number().int().nonnegative().default(7),
          orders: z.number().int().nonnegative().default(7),
          results: z.number().int().nonnegative().default(7),
          spool: z.number().int().nonnegative().default(7),
        })
        .prefault({}),
      /** Deprecated fallback for any collection missing from `policies`:
       *  the spool/order/result keep-window. 0 disables the whole sweep. */
      days: z.number().int().nonnegative().default(7),
      /** Deprecated fallback for the *log collections missing from `policies`. */
      logDays: z.number().int().nonnegative().default(30),
      /** Swept at startup and then on this interval. */
      sweepIntervalHours: z.number().positive().default(6),
      /** Where the pre-V2 flat logs lived; still swept so an upgraded site's
       *  old logs\*.log files age out after the data has moved into the DB. */
      logDir: z.string().default('./logs'),
      /** Purge the spool's pending state too (not only failed). Both hold
       *  results that never reached HMIS, so either way a purge loses one —
       *  set false to keep undelivered work indefinitely. */
      includeSpoolPending: z.boolean().default(true),
    })
    .prefault({}),
  admin: z
    .object({
      host: z.string().default('127.0.0.1'),
      port: z.number().int().positive().default(7070),
      /** Where the dashboard credential + recovery key hash live. Seeded on
       *  first start; see src/admin/auth.ts. Keep it out of version control. */
      authFile: z.string().default('./admin-auth.json'),
    })
    .default({ host: '127.0.0.1', port: 7070, authFile: './admin-auth.json' }),
  /** The console's "Force" button: push a staged sample's values straight to
   *  the HMIS results endpoint WITHOUT asking HMIS for its pending rows —
   *  every value is mapped from the order rows already cached for the sample
   *  and the parameter catalogue, and re-sent, filed or not. It exists for the
   *  day HMIS withdraws a sample's rows before the interface has filed them
   *  (seen on PL2609120001, 2026-09-12). Guarded by a password because it
   *  writes patient results while bypassing the check that normally proves
   *  HMIS asked for them. Empty password = the button is not offered. */
  Force_Hmis: z
    .object({
      password: z.string().default(''),
    })
    .default({ password: '' }),
  autoCertify: AutoCertifySchema,
  /** May be empty (or left out) only when autoCertify is enabled: the
   *  connector then runs as an Auto Certify service with no analyzer links. */
  analyzers: z.array(AnalyzerSchema).default([]),
}).superRefine((c, ctx) => {
  if (!c.analyzers.length && !c.autoCertify.enabled) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['analyzers'],
      message: 'configure at least one analyzer, or enable autoCertify to run in Auto-Certify-only mode',
    });
  }
  if (!c.analyzers.length) return;
  // Each lane in use by ANY analyzer needs its gateway — per analyzer, since
  // one block (IM) may file into both while the rest stay on one.
  const lanes = c.analyzers.map((a) => lanesFor(a, c));
  const anyGenx = lanes.some((l) => l.includes('genx'));
  const anyTatva = lanes.some((l) => l.includes('tatva'));
  // HINAI's gateway is needed for the HINAI lane, and for a Tatva lane that
  // takes its orders from HINAI.
  const anyHinai = lanes.some((l) => l.includes('hinai')) || (anyTatva && c.hmis.tatva.orders === 'hinai');
  if (c.hmis.tatva.enabled !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['hmis', 'tatva', 'enabled'],
      message:
        'hmis.tatva.enabled was removed — Tatva is its own HMIS lane now. Delete "enabled" and pick it with ' +
        'hmis "use": "tatva" (single) or "both": ["hinai", "tatva"] (both mode); "tatva.orders": "hinai" keeps the orders coming from HINAI',
    });
  }
  if (anyGenx) {
    if (!c.hmis.genx.baseUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['hmis', 'genx', 'baseUrl'],
        message: 'required when hmis.api is "genx" or an analyzer\'s HMIS lanes include genx',
      });
    }
    // An analyzer that PUSHES orders (IM) must be told which GenX services
    // are its own. The Mirth gateway filtered the worklist by equipment code
    // on the server; GenX does not, and an equipment code with no
    // equipmentServices entry is given every service on every tube
    // (src/hmis/genx.ts toRows). For a machine that only answers host queries
    // that costs nothing, but a push would send IM an order for every tube in
    // the lab — under codes IM does not know, refused and retried for ever.
    // Judged per analyzer: only one whose own lanes include genx.
    const listed = new Set(Object.keys(c.hmis.genx.equipmentServices).map((k) => k.trim().toUpperCase()));
    c.analyzers.forEach((a, i) => {
      if (!lanes[i]!.includes('genx')) return;
      // lims-node filters connector/orders by equipmentCode on the server.
      if (c.hmis.genx.profile === 'lims-node') return;
      const pushes = a.protocol === 'hl7' && a.hl7.orderPush.enabled && a.orderPoll.enabled && a.orderPoll.download;
      if (!pushes) return;
      const codes = [a.equipmentCode, ...a.extraEquipmentCodes];
      if (codes.some((code) => listed.has(code.trim().toUpperCase()))) return;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['analyzers', i, 'equipmentCode'],
        message:
          `analyzer "${a.id}" pushes orders (hl7.orderPush) but hmis.genx.equipmentServices has no entry for ` +
          `${codes.join(' / ')} — GenX would hand it every service on every tube. List the serviceCodes this machine runs there.`,
      });
    });
  }
  if (anyTatva) {
    const t = c.hmis.tatva;
    if (!t.baseUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['hmis', 'tatva', 'baseUrl'],
        message: 'required when hmis "use" is "tatva" or an analyzer\'s HMIS lanes include tatva',
      });
    }
    if (t.orders === 'tatva' && t.auth !== 'oauth') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['hmis', 'tatva', 'orders'],
        message: 'tatva.orders "tatva" reads the Tatva worklist, which needs auth "oauth" — use orders "hinai" with auth "equipment"',
      });
    }
    if (!!t.tls.certFile !== !!t.tls.keyFile) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['hmis', 'tatva', 'tls'], message: 'mTLS needs both certFile and keyFile' });
    }
    // orders "tatva" reads a GenX-style worklist: the same rule as GenX for a
    // machine that PUSHES orders (see the genx block above).
    if (t.orders === 'tatva') {
      const listed = new Set(Object.keys(t.equipmentServices).map((k) => k.trim().toUpperCase()));
      c.analyzers.forEach((a, i) => {
        if (!lanes[i]!.includes('tatva')) return;
        const pushes = a.protocol === 'hl7' && a.hl7.orderPush.enabled && a.orderPoll.enabled && a.orderPoll.download;
        if (!pushes) return;
        const codes = [a.equipmentCode, ...a.extraEquipmentCodes];
        if (codes.some((code) => listed.has(code.trim().toUpperCase()))) return;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['analyzers', i, 'equipmentCode'],
          message:
            `analyzer "${a.id}" pushes orders (hl7.orderPush) but hmis.tatva.equipmentServices has no entry for ` +
            `${codes.join(' / ')} — Tatva would hand it every service on every tube. List the serviceCodes this machine runs there.`,
        });
      });
    }
    // Equipment auth: every machine whose results go to Tatva v1 needs its
    // own credential — without one its results would have nowhere to go.
    if (t.auth === 'equipment') {
      c.analyzers.forEach((a, i) => {
        if (!lanes[i]!.includes('tatva')) return;
        if (a.tatva?.equipmentId && a.tatva.equipmentSecret) return;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['analyzers', i, 'tatva'],
          message: `analyzer "${a.id}": hmis.tatva.auth is "equipment" — set tatva.equipmentId and tatva.equipmentSecret (Analyser Interface → rotate key)`,
        });
      });
    }
  }
  if (anyHinai && !c.hmis.baseUrl) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['hmis', 'baseUrl'], message: 'required when analyzers are configured' });
  }
});

export type AppConfig = z.infer<typeof ConfigSchema> & {
  /** Config points worth a warning that are not errors — logged at start. */
  startupWarnings?: string[];
};
export type AnalyzerConfig = z.infer<typeof AnalyzerSchema>;
export type TransportConfig = z.infer<typeof TransportSchema>;
export type AutoCertifyConfig = z.infer<typeof AutoCertifySchema>;

// -----------------------------------------------------------------------------
// config.json is read as JSONC — JSON plus `//` and `/* */` comments and
// trailing commas.
//
// This exists so the file can carry a COMMENTED-OUT ALTERNATIVE next to the live
// one: every analyzer here can be reached either over its COM port or through a
// Moxa serial-device server on TCP, and which one is in use changes with the
// cabling. Keeping the other form parked in a comment beside it is how an
// engineer at the bench sees the known-good settings instead of reconstructing
// baud rate and parity from memory.
//
// Both scanners are string-aware: `"https://host/path"` must not lose its tail,
// and a `//` or a comma inside a quoted value is data, not syntax. Newlines
// inside comments are preserved so a JSON syntax error still reports the line
// number the editor shows.
// -----------------------------------------------------------------------------
function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];

    if (inLineComment) {
      if (c === '\n' || c === '\r') {
        inLineComment = false;
        out += c;
      }
      continue;
    }
    if (inBlockComment) {
      if (c === '*' && next === '/') {
        inBlockComment = false;
        i++;
      } else if (c === '\n' || c === '\r') {
        out += c; // keep line numbers honest
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === '\\' && next !== undefined) {
        out += next; // an escaped char can never close the string
        i++;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (c === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

/** Drop a comma that only has whitespace before its closing `}` / `]` — what
 *  commenting out the LAST entry of an object or array leaves behind. */
function stripTrailingCommas(text: string): string {
  let out = '';
  let inString = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === '\\' && text[i + 1] !== undefined) {
        out += text[i + 1];
        i++;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === '}' || text[j] === ']') continue; // drop it
    }
    out += c;
  }
  return out;
}

export function parseJsonc(text: string): unknown {
  // Comments are blanked (not removed) so a character position in the stripped
  // text still lines up with the original. JSON.parse reports a position; some
  // Node/V8 builds add "(line L column C)" and some do not, so translate the
  // position into a line ourselves and name it — an operator edits a file by
  // line, not by character offset.
  const stripped = stripTrailingCommas(stripJsonComments(text));
  try {
    return JSON.parse(stripped);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    const m = /position (\d+)/.exec(err.message);
    if (m && !/line \d+/.test(err.message)) {
      const pos = Number(m[1]);
      const line = stripped.slice(0, pos).split('\n').length;
      err.message = `${err.message} (line ${line})`;
    }
    throw err;
  }
}

function applyEnvOverrides(raw: any): any {
  const cfg = structuredClone(raw);
  if (process.env.LOG_LEVEL) cfg.logLevel = process.env.LOG_LEVEL;
  if (process.env.HMIS_BASE_URL) cfg.hmis = { ...cfg.hmis, baseUrl: process.env.HMIS_BASE_URL };
  if (process.env.GENX_CLIENT_ID || process.env.GENX_CLIENT_SECRET || process.env.GENX_API_KEY) {
    const h = cfg.hmis ?? {};
    const g = { ...(h.genx ?? {}) };
    if (process.env.GENX_CLIENT_ID) g.clientId = process.env.GENX_CLIENT_ID;
    if (process.env.GENX_CLIENT_SECRET) g.clientSecret = process.env.GENX_CLIENT_SECRET;
    if (process.env.GENX_API_KEY) g.apiKey = process.env.GENX_API_KEY;
    cfg.hmis = { ...h, genx: g };
  }
  // lims-node login (hmis.genx.lims): keep the user/password out of config.json.
  if (process.env.GENX_USERNAME || process.env.GENX_PASSWORD) {
    const h = cfg.hmis ?? {};
    const g = { ...(h.genx ?? {}) };
    const l = { ...(g.lims ?? {}) };
    if (process.env.GENX_USERNAME) l.username = process.env.GENX_USERNAME;
    if (process.env.GENX_PASSWORD) l.password = process.env.GENX_PASSWORD;
    cfg.hmis = { ...h, genx: { ...g, lims: l } };
  }
  applyTatvaEnv(cfg);
  if (process.env.ADMIN_AUTH_FILE) cfg.admin = { ...cfg.admin, authFile: process.env.ADMIN_AUTH_FILE };
  if (process.env.AUTOCERTIFY_ORACLE_PASSWORD) {
    const ac = cfg.autoCertify ?? {};
    cfg.autoCertify = { ...ac, oracle: { ...(ac.oracle ?? {}), password: process.env.AUTOCERTIFY_ORACLE_PASSWORD } };
  }
  return cfg;
}

/** TATVA_* environment variables → hmis.tatva and analyzers[].tatva. */
const TATVA_ENV: Record<string, string> = {
  // TATVA_ENABLED is gone with hmis.tatva.enabled: the lane is chosen with
  // hmis "use" / "both" in config.json, never from the environment.
  TATVA_AUTH: 'auth',
  TATVA_ORDERS: 'orders',
  TATVA_BASE_URL: 'baseUrl',
  TATVA_API_PREFIX: 'apiPrefix',
  TATVA_CLIENT_ID: 'clientId',
  TATVA_CLIENT_SECRET: 'clientSecret',
  TATVA_SCOPE: 'scope',
  TATVA_API_KEY: 'apiKey',
  TATVA_FACILITY_ID: 'facilityId',
  TATVA_ORGANIZATION_ID: 'organizationId',
};

function applyTatvaEnv(cfg: any): void {
  const env = process.env;
  const t: Record<string, unknown> = { ...(cfg.hmis?.tatva ?? {}) };
  let touched = false;
  for (const [name, field] of Object.entries(TATVA_ENV)) {
    const v = env[name];
    if (v === undefined || v === '') continue;
    t[field] = v;
    touched = true;
  }
  const tls: Record<string, unknown> = { ...((t.tls as object) ?? {}) };
  for (const [name, field] of [['TATVA_TLS_CERT_FILE', 'certFile'], ['TATVA_TLS_KEY_FILE', 'keyFile'], ['TATVA_TLS_CA_FILE', 'caFile'], ['TATVA_TLS_PASSPHRASE', 'passphrase']] as const) {
    if (env[name]) {
      tls[field] = env[name];
      touched = true;
    }
  }
  if (touched) cfg.hmis = { ...(cfg.hmis ?? {}), tatva: { ...t, tls } };

  // Per machine: TATVA_EQUIPMENT_ID_<ID> / TATVA_EQUIPMENT_SECRET_<ID>.
  const machines: any[] = [...(Array.isArray(cfg.analyzers) ? cfg.analyzers : []), ...(isObj(cfg.im) ? [cfg.im] : [])];
  for (const a of machines) {
    if (!isObj(a)) continue;
    const id = String(a.id ?? (a === cfg.im ? 'im' : '')).toUpperCase().replace(/-/g, '_');
    if (!id) continue;
    const eid = env[`TATVA_EQUIPMENT_ID_${id}`];
    const secret = env[`TATVA_EQUIPMENT_SECRET_${id}`];
    if (!eid && !secret) continue;
    const own = isObj(a.tatva) ? { ...a.tatva } : {};
    if (eid) own.equipmentId = eid;
    if (secret) own.equipmentSecret = secret;
    a.tatva = own;
  }
}

/**
 * `hmis` holds each gateway in its own named block — `hinai` (Zydus HIMS, the
 * /mirth/* gateway) and `genx` (GenX LIMS) — and `api` names the one that
 * receives results. The rest of the connector reads the HIMS settings from the
 * top of `hmis` (baseUrl, siteIds, the three paths), so the `hinai` block's keys
 * are lifted there; a key inside `hinai` wins over the same key at the top. A
 * config written before the blocks existed has no `hinai` key and is read
 * exactly as before.
 */
function liftHmisBlocks(raw: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObj(raw) || !isObj(raw.hmis) || !isObj(raw.hmis.hinai)) return raw;
  const { hinai, ...rest } = raw.hmis;
  return { ...raw, hmis: { ...rest, ...hinai } };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Objects merge at every depth, arrays and scalars replace — `b` wins. */
function deepMerge(a: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    const base = out[k];
    out[k] = isObj(base) && isObj(v) ? deepMerge(base, v) : v;
  }
  return out;
}

/**
 * The top-level `im` block → an ordinary analyzer block, appended to
 * `analyzers` BEFORE profiles are applied, so IM keeps running on the same
 * machinery as a hand-written `"profile": "im"` block (order push, refusal
 * retry, result channel, channel cards).
 *
 * The block says only what differs per site: the two addresses, the equipment
 * code / id, HINAI's sites, the HMIS lanes and auto-certify. `analyzer` is the
 * escape hatch for any other analyzer key, merged last and deeply — so
 * `analyzer.hl7.orderPush.version` changes the version without switching the
 * push off (the profile merge alone is one level deep).
 *
 * `autoCertify.hinai` puts IM's equipmentId into the existing Oracle certify
 * job (autoCertify.equipmentIds); that job has no other notion of IM.
 */
function translateImBlock(raw: unknown, warnings: string[]): unknown {
  if (!isObj(raw) || !isObj(raw.im)) return raw;
  const { im: imRaw, ...rest } = raw;
  const im = imRaw as Record<string, unknown>;
  if (im.enabled === false) return rest;

  const fail = (msg: string): never => {
    throw new Error(`Invalid config:\n  • im: ${msg}`);
  };
  if (typeof im.equipmentCode !== 'string' || !im.equipmentCode.trim()) fail('equipmentCode is required');
  const orders = isObj(im.orders) ? im.orders : {};
  const results = isObj(im.results) ? im.results : {};
  if (typeof orders.host !== 'string' || !orders.host.trim()) fail('orders.host is required — the address the connector dials to send IM its orders');
  const certify = isObj(im.autoCertify) ? im.autoCertify : {};

  const block: Record<string, unknown> = {
    id: typeof im.id === 'string' && im.id ? im.id : 'im',
    profile: 'im',
    equipmentCode: im.equipmentCode,
    equipmentId: im.equipmentId,
    siteIds: im.siteIds,
    hmis: isObj(im.hmis) ? im.hmis : undefined,
    transport: { type: 'tcp', mode: 'client', host: orders.host, port: orders.port },
    resultTransport: { type: 'tcp', mode: 'server', host: results.host ?? '0.0.0.0', port: results.port },
    genxAutoCertify: certify.genx === true,
  };
  // Profile defaults first (deep), so the escape hatch can reach nested keys;
  // applyProfiles then re-applies "im" over a block that already says it all.
  const merged = deepMerge(
    deepMerge(PROFILE_LIBRARY.im.defaults as Record<string, unknown>, block),
    isObj(im.analyzer) ? im.analyzer : {},
  );
  const analyzers = Array.isArray(rest.analyzers) ? [...rest.analyzers, merged] : [merged];
  let out: Record<string, unknown> = { ...rest, analyzers };

  if (certify.hinai === true) {
    const hmis = isObj(rest.hmis) ? rest.hmis : {};
    const lanes = resolveLanes(
      isObj(merged.hmis) ? (merged.hmis as { mode?: 'single' | 'both'; use?: string }) : undefined,
      hmis as { mode?: 'single' | 'both'; use?: string; api?: string },
    );
    if (!lanes.includes('hinai')) {
      warnings.push('im.autoCertify.hinai ignored: IM does not use the HINAI lane');
    } else {
      const ac = isObj(rest.autoCertify) ? rest.autoCertify : {};
      if (ac.enabled !== true) {
        fail('autoCertify.hinai is true but autoCertify.enabled is not — the HINAI certify job must be enabled (autoCertify.enabled: true) for IM to be certified, or set im.autoCertify.hinai to false');
      }
      if (im.equipmentId === undefined || im.equipmentId === null || String(im.equipmentId).trim() === '') {
        fail('equipmentId is required when im.autoCertify.hinai is true — it is what the certify job selects IM\'s results by');
      }
      const id = String(im.equipmentId).trim();
      const have = Array.isArray(ac.equipmentIds) ? ac.equipmentIds.map((x) => String(x).trim()) : [];
      out = { ...out, autoCertify: { ...ac, equipmentIds: have.includes(id) ? have : [...have, id] } };
    }
  }
  return out;
}

/**
 * Settings a site config may use that THIS build has no implementation for.
 * They come from the Zydus Vadodara deployment build (D:\lab\deploy, built
 * 2026-11-25 from a source line that is not in this repository). An analyzer
 * that needs one is PARKED — left out of the running set with a startup
 * warning — instead of failing the whole config or, worse, being run with the
 * wrong protocol / order shape. Remove an entry once the feature is ported.
 */
const UNPORTED = {
  protocol: {} as Record<string, string>,
  profile: {} as Record<string, string>,
  transport: {} as Record<string, string>,
  dialect: {} as Record<string, string>,
} as const;

/** Why `block` cannot run on this build, or [] when it can. Reads the block
 *  after profiles are applied, so profile-supplied values count too. */
function unportedFeatures(block: Record<string, unknown>): string[] {
  const why: string[] = [];
  const pick = (table: Readonly<Record<string, string>>, v: unknown) => {
    const label = typeof v === 'string' && Object.prototype.hasOwnProperty.call(table, v) ? table[v] : undefined;
    if (label) why.push(label);
  };
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  pick(UNPORTED.protocol, block.protocol);
  pick(UNPORTED.profile, block.profile);
  pick(UNPORTED.transport, obj(block.transport).type);
  pick(UNPORTED.transport, obj(block.resultTransport).type);
  pick(UNPORTED.dialect, obj(block.astm).dialect);
  return why;
}

/** Drop the analyzers this build cannot run. */
function parkUnported(rawConfig: unknown, warnings: string[]): unknown {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) return rawConfig;
  const cfg = rawConfig as Record<string, unknown>;
  if (!Array.isArray(cfg.analyzers)) return rawConfig;
  const keep: unknown[] = [];
  for (const block of cfg.analyzers) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      keep.push(block);
      continue;
    }
    const b = block as Record<string, unknown>;
    const id = typeof b.id === 'string' ? b.id : '(no id)';
    const why = unportedFeatures(b);
    if (why.length) {
      warnings.push(`analyzer "${id}" PARKED — not started: this build has no ${why.join(', ')}. Its results will not be received until that is ported (the D:\\lab\\deploy build has it).`);
      continue;
    }
    keep.push(block);
  }
  return { ...cfg, analyzers: keep };
}

export function loadConfig(path = process.env.LAB_CONNECTOR_CONFIG || './config.json'): AppConfig {
  loadEnvFile(); // populate process.env from .env before applying overrides
  const abs = resolve(path);
  let raw: unknown;
  try {
    // JSONC: comments and trailing commas are allowed, so a parked
    // serial/TCP alternative can live beside the active transport.
    raw = parseJsonc(readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to read config at ${abs}: ${(err as Error).message}`);
  }
  // Model-level defaults from the analyzer's profile go under the block first,
  // so the schema validates the RESULT — a profile cannot bypass validation.
  // The `im` block becomes an ordinary analyzer block before that.
  const warnings: string[] = [];
  const withEnv = applyEnvOverrides(parkUnported(applyProfiles(translateImBlock(liftHmisBlocks(raw), warnings)), warnings));
  const parsed = ConfigSchema.safeParse(withEnv);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  • ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid config:\n${issues}`);
  }
  // Two analyzers sharing an equipmentCode would acknowledge each other's rows.
  // Extra codes count too: an extra on one analyzer that is another's primary
  // (or extra) would have both machines downloading the same order.
  // Judged per BLOCK, not per id: the `im` block and an analyzer entry may both
  // be called "im", and that is still two machines claiming one code.
  // `sharedEquipmentCode: true` on BOTH blocks relaxes this for machines that
  // never download orders (they would each receive every tube on the code).
  const seen = new Map<string, { id: string; index: number; shared: boolean }>();
  const downloads = (a: AnalyzerConfig) => a.orderPoll.enabled && a.orderPoll.download;
  parsed.data.analyzers.forEach((a, index) => {
    const own = new Set<string>();
    for (const raw of [a.equipmentCode, ...a.extraEquipmentCodes]) {
      const code = raw.trim().toUpperCase();
      if (own.has(code)) throw new Error(`Analyzer "${a.id}" lists equipment code "${raw}" twice.`);
      own.add(code);
      const owner = seen.get(code);
      if (owner) {
        if (!owner.shared || !a.sharedEquipmentCode) {
          throw new Error(`Analyzers "${owner.id}" and "${a.id}" both claim equipment code "${raw}" — a code must identify exactly one machine (set "sharedEquipmentCode": true on both to allow it).`);
        }
        const ownerBlock = parsed.data.analyzers[owner.index];
        for (const b of ownerBlock ? [ownerBlock, a] : [a]) {
          if (downloads(b)) {
            throw new Error(`Analyzer "${b.id}" shares equipment code "${raw}" but downloads orders (orderPoll.download) — every tube would be sent to every machine on the code. Set "orderPoll": { "download": false } and rely on host query.`);
          }
        }
        continue;
      }
      seen.set(code, { id: a.id, index, shared: a.sharedEquipmentCode });
    }
  });
  // Two blocks with one id would share a spool directory and a console card.
  const ids = new Set<string>();
  for (const a of parsed.data.analyzers) {
    if (ids.has(a.id)) throw new Error(`Two analyzers are both called "${a.id}" — each needs its own id (the im block is "im" unless im.id says otherwise).`);
    ids.add(a.id);
  }
  // Site-wide barcode format → every analyzer that does not name its own.
  for (const a of parsed.data.analyzers) {
    if (a.sampleIdFormat === undefined) a.sampleIdFormat = parsed.data.sampleIdFormat;
  }
  // Said once at start by the connector (there is no logger here yet).
  if (warnings.length) (parsed.data as AppConfig).startupWarnings = warnings;
  return parsed.data;
}
