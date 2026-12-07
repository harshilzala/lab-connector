import { createHash } from 'node:crypto';
import type { AnalyzerConfig } from '../config.js';
import type { HmisResultUpload, LisInboundResultRow, MirthAcknowledgeItem, ParsedMessage } from '../types.js';

// =============================================================================
// Mapper — connector-side shaping only.
//
// The authoritative instrument-code → HMIS-parameter mapping lives on the
// SERVER (LabInstrumentCodeMap), so there is one source of truth and the lab
// can re-map without redeploying the connector. Here we only:
//   • detect QC/control samples (so patient results and QC are routed apart),
//   • group a parsed message's results by sample, and
//   • assign a deterministic messageId so a re-transmit is idempotent while a
//     correction (new value/status) is treated as a distinct message.
// =============================================================================

/** HMIS registers barcodes in canonical uppercase (e.g. LAB-2026-0000016) and
 *  matches them case-SENSITIVELY on both /orders and /results. An analyzer may
 *  emit a manually-typed lowercase barcode, so normalise before every
 *  server-facing lookup/upload. The reply to the analyzer keeps its original
 *  case so the instrument still matches its own pending sample. */
export function normalizeBarcode(sampleId: string): string {
  return (sampleId || '').trim().toUpperCase();
}

/**
 * The barcode a rerun repeats, when the operator marked the repeat on the id
 * itself — "PL2609240011/R", "PL2609190003R", "PL2609260017-R2".
 *
 * HMIS never registers those, so the values behind them cannot file. Naming the
 * base barcode is what lets the connector SAY so (see reportRerun); the suffix
 * is deliberately not stripped for filing, because a rerun repeats an assay the
 * original has usually already filed.
 *
 * Conservative on purpose. A trailing R with an optional separator and an
 * optional repeat number is the only shape read as a rerun mark, and only when
 * the remainder is a barcode this analyzer actually holds an order for — so a
 * genuine barcode that happens to end in R is left exactly as it came.
 */
export function rerunBaseBarcode(sampleId: string, known: (barcode: string) => boolean): string | null {
  const id = normalizeBarcode(sampleId);
  const m = /^(.+?)[/\\\-_ ]?R\d*$/.exec(id);
  if (!m) return null;
  const base = m[1];
  return base && base !== id && known(base) ? base : null;
}

/**
 * The HMIS barcode inside an analyzer's sample id, for `sampleIdFormat`.
 *
 * Returns the leading run of `pattern` when the id starts with one AND has
 * something more after it — "PL2609280007R" → "PL2609280007",
 * "PL2609240011/R" → "PL2609240011", " PL2609280007 " → "PL2609280007".
 * Stray separators or spaces before the barcode are skipped. Returns null when
 * the id is already exactly a barcode, or does not start with one (QC "8001",
 * a typed name): those are left alone.
 */
export function trimToBarcodeFormat(sampleId: string, pattern: string): string | null {
  const id = normalizeBarcode(sampleId);
  const body = id.replace(/^[^A-Z0-9]+/, '');
  const m = new RegExp(`^(?:${pattern})`).exec(body);
  if (!m || !m[0]) return null;
  return m[0] === id ? null : m[0];
}

/**
 * The base barcode to FILE a rerun under, for an analyzer set to
 * `rerunSuffix: "strip"` — the lab's decision (2026-09-29) for the VITROS 250
 * and ECiQ, where operators key repeats as "PL2609240011/R".
 *
 * A suffix written with a separator ("/R", "-R2", "_R", " R") is stripped
 * whether or not the base is a known order: nothing else is spelled that way.
 * A bare trailing R ("PL2609190003R") is stripped only when the base is a
 * barcode this analyzer holds an order for, as in rerunBaseBarcode, so a real
 * barcode that ends in R is never cut short. Null = leave the id alone.
 */
export function strippedRerunBarcode(sampleId: string, known: (barcode: string) => boolean): string | null {
  const id = normalizeBarcode(sampleId);
  const separated = /^(.{4,}?)[/\\\-_ ]R\d*$/.exec(id);
  if (separated?.[1]) return separated[1];
  return rerunBaseBarcode(id, known);
}

export function isQcSample(sampleId: string, cfg: AnalyzerConfig['qc']): boolean {
  const id = (sampleId || '').trim();
  if (!id) return false;
  const upper = id.toUpperCase();
  // Allow list first: on an analyzer whose patient barcodes carry a known
  // prefix, anything without it is a control. This is what catches bare-numeric
  // control ids such as 89772, which no deny list can name in advance.
  if (cfg.patientPrefixes.length > 0 && !cfg.patientPrefixes.some((p) => upper.startsWith(p.toUpperCase())))
    return true;
  if (cfg.sampleIdPrefixes.some((p) => upper.startsWith(p.toUpperCase()))) return true;
  if (cfg.sampleIdRegex) {
    try {
      if (new RegExp(cfg.sampleIdRegex).test(id)) return true;
    } catch {
      /* invalid regex — ignore */
    }
  }
  return false;
}

/** Group a parsed message's results into one upload per sample barcode. */
/**
 * The placeholder an analyzer reports when an assay produced no reportable
 * value is not a result. Filing it would put text where a number belongs, and
 * worse, acknowledge the order row, so the rerun that follows would have
 * nothing to be filed against. It is dropped at intake; the rerun files.
 * Callers log the drop.
 *
 * Four forms, all seen on this site's instruments:
 *
 *   ""                  nothing at all
 *   "No Result"         VITROS ECi/ECiQ; "NO RESULT" on the VITROS 250
 *   "....."             Radiometer ABL9 — the value could not be calculated.
 *                       It always comes with a C record saying why ("1009:
 *                       Unable to calculate - missing Temperature"). Measured
 *                       in a month of ABL9 traffic: 5335 occurrences, 22 of
 *                       them on analytes HMIS actually registers (tCO2(B),
 *                       tHb, Anion gap, ABE, HCO3-, sO2, tCO2(P)).
 *   "****"              Mindray BC-6000 — the channel was measured but the
 *                       instrument withholds the number, which is what it does
 *                       to the LYM/MON differential when a morphology flag
 *                       (blast, abnormal lymph) fires. It is the ONLY
 *                       non-numeric text the BC-6000 ever puts in an NM field:
 *                       590 occurrences across the wire logs; every other NM
 *                       value is a plain number.
 *
 *                       This one used to be filed. On CH2609080028 the
 *                       connector posted resultValue "****" for MON#, HMIS
 *                       accepted it, the sample flipped to "result interfaced"
 *                       and the report showed a blank — worse than leaving it
 *                       pending, because a pending sample is visibly incomplete
 *                       and gets chased whereas an interfaced one does not.
 *
 * A leading "?" is the ABL9's QUESTIONABLE-result marker — "?7.43", "?....."
 * — meaning the instrument does not stand behind the number. It lands on the
 * core measured analytes (pH, pCO2, pO2, Hct, K+, Na+, Ca++, Cl-, Lac), all of
 * which HMIS registers as Numeric, so filing "?7.43" would push a non-numeric
 * string into a numeric field AND retire the order row. Treated as void so the
 * row stays open and the repeat run files a clean value.
 */
export function isVoidResult(value: string | null | undefined): boolean {
  const raw = (value ?? '').trim();
  const v = raw.toUpperCase();
  if (v === '' || v === 'NO RESULT' || v === 'NORESULT') return true;
  // ABL9: a run of dots ("....."), optionally behind the "?" marker.
  if (/^\.+$/.test(raw)) return true;
  // Mindray: a run of asterisks ("****") - the instrument withheld the value.
  // Sysmex CS-2500: the same placeholder in the result's number format,
  // "****.*" (PT sec) / "***.**" (INR) — no clot detected. 27 of these were
  // filed to HINAI 16–17 Nov 2026 before this rule; HE2611170329 is one.
  if (/^\*[*.]*$/.test(raw)) return true;
  // ABL9: any questionable value, numeric or not.
  if (raw.startsWith('?')) return true;
  return false;
}

export function toResultUploads(analyzer: AnalyzerConfig, msg: ParsedMessage): HmisResultUpload[] {
  const bySample = new Map<string, ParsedMessage['results']>();
  for (const r of msg.results) {
    if (!r.sampleId) continue;
    if (isVoidResult(r.value)) continue;
    const arr = bySample.get(r.sampleId) ?? [];
    arr.push(r);
    bySample.set(r.sampleId, arr);
  }

  const uploads: HmisResultUpload[] = [];
  for (const [sampleId, results] of bySample) {
    const payload = results.map((r) => ({
      testCode: r.testCode,
      value: r.value,
      unit: r.unit ?? null,
      abnormalFlag: r.abnormalFlag ?? null,
      status: r.status ?? 'F',
      completedAt: r.completedAt ?? null,
    }));
    const barcode = normalizeBarcode(sampleId);
    uploads.push({
      equipmentId: analyzer.equipmentId ?? null,
      eqCode: analyzer.equipmentCode,
      barcode,
      // Either the protocol said so (HL7 MSH-11 = Q) or the barcode shape does.
      isQc: msg.isQc === true || isQcSample(sampleId, analyzer.qc),
      // Which instrument produced each value rides along with it. Only the
      // U-WAM link reads it (it fronts two analyzers), but carrying it costs
      // nothing and it is deliberately NOT part of the message id below: the
      // id must stay identical to the one a previous build computed, or a
      // queued item re-sent after an upgrade would file twice.
      results: payload.map((p, i) => ({ ...p, instrument: results[i]?.instrument ?? null })),
      raw: msg.raw,
      messageId: deterministicMessageId(analyzer.equipmentCode, barcode, payload),
    });
  }
  return uploads;
}

/** Keyed on equipmentCode, not equipmentId — equipmentId is optional now. */
function deterministicMessageId(equipmentCode: string, sampleId: string, results: unknown): string {
  const h = createHash('sha256')
    .update(`${equipmentCode}|${sampleId}|${JSON.stringify(results)}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `${sampleId}-${h}`;
}

// -----------------------------------------------------------------------------
// Which of an analyzer's codes are interfaced to HMIS at all.
//
// One decision, made in one place, used twice: at INTAKE, so the staged store
// and the upload queue only ever hold the parameters the lab has scoped the
// interface to (a BC-5150 sends 60 numeric channels of which 22 are
// interfaced — the other 38 must not sit in the store, count on the console
// or be waited for), and again at FILING, where it also guards results that
// were stored before this filter existed.
// -----------------------------------------------------------------------------
export interface InterfacedCodeFilter {
  /** Inside allowTestCodes (or no allow-list configured). */
  isAllowed(code: string): boolean;
  /** Matches an ignoreTestCodes entry (exact, "*suffix", "prefix*", "*contains*"). */
  isIgnored(code: string): boolean;
  /** Allowed and not ignored — what may reach the store and HMIS. */
  isInterfaced(code: string): boolean;
}

export function interfacedCodeFilter(opts: {
  allowTestCodes: readonly string[];
  ignoreTestCodes: readonly string[];
  canonicalCode?: (identifier: string) => string;
}): InterfacedCodeFilter {
  const canonical = opts.canonicalCode ?? ((id) => id);
  const key = (id: string) => canonical((id || '').trim()).trim().toUpperCase();

  const ignoreExact = new Set<string>();
  const ignoreSuffix: string[] = [];
  const ignorePrefix: string[] = [];
  const ignoreContains: string[] = [];
  for (const pattern of opts.ignoreTestCodes) {
    const raw = (pattern || '').trim();
    if (!raw || raw === '*' || raw === '**') continue; // would silence the whole analyzer
    if (raw.startsWith('*') && raw.endsWith('*')) ignoreContains.push(key(raw.slice(1, -1)));
    else if (raw.startsWith('*')) ignoreSuffix.push(key(raw.slice(1)));
    else if (raw.endsWith('*')) ignorePrefix.push(key(raw.slice(0, -1)));
    else ignoreExact.add(key(raw));
  }
  const isIgnored = (code: string): boolean => {
    const k = key(code);
    if (!k) return false;
    if (ignoreExact.has(k)) return true;
    return (
      ignoreSuffix.some((s) => s && k.endsWith(s)) ||
      ignorePrefix.some((p) => p && k.startsWith(p)) ||
      ignoreContains.some((c) => c && k.includes(c))
    );
  };

  const allow = new Set<string>();
  for (const code of opts.allowTestCodes) {
    const k = key(code);
    if (k) allow.add(k);
  }
  const isAllowed = (code: string): boolean => allow.size === 0 || allow.has(key(code));

  return { isAllowed, isIgnored, isInterfaced: (code) => isAllowed(code) && !isIgnored(code) };
}

/**
 * For an HMIS pending row, will this analyzer ever file into it? True when the
 * row's identifier is an interfaced instrument code (directly) or the alias
 * target of one, and is not excluded. With no allow-list configured every
 * non-excluded row counts as "will sync" — the connector cannot know better
 * until a result arrives. Used by the console to mark each order row.
 */
export function willSyncIdentifier(
  identifier: string,
  cfg: {
    allowTestCodes: readonly string[];
    ignoreTestCodes: readonly string[];
    testCodeAliases: Readonly<Record<string, string>>;
    /** testCodeCopies: a copy target is filled like an alias target. */
    testCodeCopies?: Readonly<Record<string, readonly string[]>>;
    excludeIdentifiers: readonly string[];
    excludeParameterIds?: readonly number[];
    canonicalCode?: (identifier: string) => string;
  },
  parameterId?: number | string | null,
): boolean {
  const canonical = cfg.canonicalCode ?? ((id) => id);
  const key = (id: string) => canonical((id || '').trim()).trim().toUpperCase();
  const k = key(identifier);
  if (!k) return false;
  if (cfg.excludeIdentifiers.some((x) => key(x) === k)) return false;
  if (parameterId != null && (cfg.excludeParameterIds ?? []).includes(Number(parameterId))) return false;
  const filter = interfacedCodeFilter(cfg);
  if (cfg.allowTestCodes.length === 0) return !filter.isIgnored(identifier);
  // Directly: an interfaced instrument code spelled like the row.
  if (cfg.allowTestCodes.some((code) => key(code) === k && filter.isInterfaced(code))) return true;
  // Through an alias: an interfaced instrument code mapped to this row.
  if (Object.entries(cfg.testCodeAliases).some(([code, target]) => key(target) === k && filter.isInterfaced(code))) return true;
  // Through a copy: an interfaced instrument code also filed into this row.
  return Object.entries(cfg.testCodeCopies ?? {}).some(([code, targets]) => targets.some((t) => key(t) === k) && filter.isInterfaced(code));
}

/**
 * Keep only the interfaced results of an upload. Returns the upload unchanged
 * when nothing is filtered, otherwise a copy with the reduced result list and
 * the codes that were left out. The raw wire text is kept as-is.
 */
export function keepInterfacedResults(
  upload: HmisResultUpload,
  filter: InterfacedCodeFilter,
): { upload: HmisResultUpload; dropped: string[] } {
  const dropped = upload.results.filter((r) => !filter.isInterfaced(r.testCode)).map((r) => r.testCode);
  if (dropped.length === 0) return { upload, dropped };
  const results = upload.results.filter((r) => filter.isInterfaced(r.testCode));
  return { upload: { ...upload, results }, dropped };
}

// -----------------------------------------------------------------------------
// Result upload → wire rows.
//
// The results endpoint files against `labResultId`, which only the PENDING ROW
// carries — the analyzer knows nothing about it. So an upload is joined back to
// the order rows for its barcode on the analyzer's own assay code (the pending
// row's `eqIdntifier`, carried here as `identifier`). A result whose code has no
// pending row cannot be filed and is returned as `unmatched` rather than sent
// with a null id, which the server would silently drop.
// -----------------------------------------------------------------------------
/**
 * Multiply a reported value by a unit-conversion factor.
 *
 * Returns the value UNCHANGED unless it is a plain number — a flag, a censored
 * "<0.1" or a "****" must not become a number, and silently mangling one is
 * worse than filing the analyzer's own text. Binary floating point is trimmed
 * back to 12 significant digits so 8.89 x 1000 files as 8890 rather than
 * 8890.000000000002; 12 digits is far more precision than any haematology
 * channel carries, so it can only remove the artefact, never a real digit.
 */
export function scaleResultValue(value: string, factor: number): string {
  const raw = (value ?? '').trim();
  if (!raw || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw)) return value;
  const n = Number(raw);
  if (!Number.isFinite(n)) return value;
  const scaled = Number((n * factor).toPrecision(12));
  return Number.isFinite(scaled) ? String(scaled) : value;
}

/**
 * Round a reported value to a fixed number of decimal places — "0.9" → "1",
 * "1.0" → "1", "0.5" → "1" (half up). Like scaleResultValue, anything that is
 * not a plain number is returned UNCHANGED; a flag or a censored "<0.1" must
 * not be turned into a number.
 */
export function roundResultValue(value: string, decimals: number): string {
  const raw = (value ?? '').trim();
  if (!raw || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw)) return value;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(decimals) || decimals < 0) return value;
  // toFixed rounds half away from zero on the decimal string, which is what
  // a lab expects (0.5 → 1), where Math.round on binary floats is not.
  const out = Number(n.toFixed(decimals)).toFixed(decimals);
  return out === '-0' ? '0' : out;
}

export function toLisResultRows(
  upload: HmisResultUpload,
  orderRows: MirthAcknowledgeItem[],
  /**
   * Reduce an assay identifier to the key both sides agree on. Needed because
   * the two sides do not always spell it the same way: HMIS stores the VITROS
   * `eqIdntifier` as the full Universal Test ID ("1.000000+032+1") while the
   * codec reports the assay it measured as "032". Defaults to identity, so
   * analyzers whose codes already match are unaffected.
   */
  canonicalCode: (identifier: string) => string = (id) => id,
  /**
   * Analyzer assay code → the HMIS `eqIdntifier` that means the same analyte,
   * for the cases where the two genuinely differ in NAME rather than spelling:
   * the Erba H360 reports "HGB" and "LYM%" where ZHFC03's CBC parameters are
   * registered as "HAEMOGLOBIN" and "Lymphocytes". Applied at delivery time, so
   * correcting a mapping repairs results already sitting in the spool.
   *
   * Prefer fixing the Identifier column in HMIS — that keeps one source of
   * truth. This is for the analytes HMIS names after the report line rather
   * than after the instrument. Matching is case-insensitive.
   */
  aliases: Record<string, string> = {},
  /**
   * Assay codes this analyzer emits that are NOT reportable results and will
   * therefore never have a pending row: research-only channels and flag scores.
   * The BC-6000 interleaves 28 of them with the 22 CBC analytes (WBC-D, TNC-N,
   * HFC%, NLR, the whole "…?-IM" suspect-flag block). Without this they land in
   * `unmatched`, get re-queued as their own spool item, and burn 50 delivery
   * attempts before parking in failed/ — once per CBC.
   *
   * Reported as `ignored`: neither filed nor counted as unmatched, so a genuine
   * analyte that is merely missing its HMIS row still surfaces as unmatched and
   * still gets retried. An entry may lead with "*" to match by suffix
   * ("*-IM") or trail with "*" to match by prefix ("InR*"); matching is
   * case-insensitive.
   */
  ignoreTestCodes: string[] = [],
  /**
   * Analyzer assay code → the factor its value is multiplied by before it is
   * filed, for analytes the two sides report in different UNITS rather than
   * under different names. The BC-6000 reports WBC and PLT in 10^9/L (WBC 8.89,
   * PLT 226 — it labels them either "10*9/L" or the numerically identical
   * "10*3/uL") while HMIS holds them per microlitre (8890, 226000), so both
   * carry a factor of 1000.
   *
   * Applied here, at delivery time, for the same reason aliases are: a
   * corrected factor then also repairs items already sitting in the spool.
   * Non-numeric values are filed unchanged — a factor must never turn a flag
   * or a censored "<0.1" into a number.
   */
  scales: Record<string, number> = {},
  /**
   * The ONLY analyzer assay codes that may be filed. Empty means no allow-list.
   * When set, a code outside the list is reported as `ignored` — dropped
   * before the void check and before the pending-row join, so it is neither
   * filed nor retried as unmatched. The BC-6000 interface is scoped to the 22
   * CBC analytes HMIS registers under the instrument mnemonic; everything else
   * the analyzer emits (research channels, flag scores, and the analytes HMIS
   * has not interfaced) stays out of HMIS by this list, whatever pending rows
   * exist. Exact, case-insensitive, no wildcards.
   */
  allowTestCodes: string[] = [],
  /**
   * HMIS `eqIdntifier` values this analyzer must NEVER file into, whatever
   * the instrument's own code happens to be called. Needed where HMIS carries
   * a row whose identifier collides with an instrument mnemonic but means a
   * different thing: ZHPN001's CBC service has "WBC COUNT" (2123) for the
   * count AND a peripheral-smear row literally named "WBC" (2166), and the
   * BC-5150 sends its count as "WBC" — on 2026-09-12 sample PL2609120001's
   * WBC 4.76 and RBC 5.09 were filed into the smear rows 2166 and 2152. With
   * the smear identifiers excluded here the instrument code matches nothing,
   * the alias ("WBC" → "WBC COUNT") is consulted, and the count lands on the
   * count row. Matching is exact and case-insensitive.
   */
  excludeIdentifiers: string[] = [],
  /**
   * HMIS parameterIds this analyzer must never file into. The stable form of
   * excludeIdentifiers: when the lab renames rows in the HMIS master a name
   * can suddenly cover two parameters (ZHPN001, 2026-09-12 14:13Z: "WBC" on
   * both the count 2123 and the smear row 2166), but the smear row's id does
   * not change. Rows listed here are simply never offered to the join.
   */
  excludeParameterIds: number[] = [],
  /**
   * Instrument value → the value HMIS is sent, per assay code — the words a
   * lab reports a qualitative result as. The Sysmex U-WAM's strip pads say
   * "-" where the report says "Absent" / "Negative" / "Normal" and "+-"
   * where it says "trace". Code and value both match case-insensitively;
   * the value match is exact. Applied after unit scaling, at delivery time.
   */
  valueMap: Record<string, Record<string, string>> = {},
  /**
   * Decimal places to round a numeric value to, per assay code — the
   * parameters the report shows as whole numbers (UF-4000 epithelial cell
   * counts). Applied after unit scaling, before the word map.
   */
  decimals: Record<string, number> = {},
  /**
   * Parameters filed with a FIXED value whenever `withCode` is filed on the
   * same labResultId — values the instrument never sends but the report needs.
   * The CA-600's MNPT (parameter 4342) goes with every PT ("041"): HMIS lists
   * it with no identifier, so nothing could ever match it otherwise. Only a
   * pending row for that parameterId on the same labResultId is filled; a
   * value already filed into it wins.
   */
  fixed: ReadonlyArray<{ parameterId: number; value: string; withCode: string }> = [],
  /**
   * Analyzer assay code → further HMIS identifiers its value is ALSO filed
   * into (config `testCodeCopies`). The code's own row (or its alias's) is
   * still filled; each copy identifier with a pending row on this sample gets
   * the same value. The VITROS 506 / 507 also fill the Apo B/A1 ratio
   * service's "Apo_A1" / "Apo_B1" parameters.
   */
  copies: Readonly<Record<string, readonly string[]>> = {},
): {
  rows: LisInboundResultRow[];
  unmatched: string[];
  /** Codes whose HMIS identifier maps to MORE THAN ONE parameter on this
   *  sample after exclusions — never filed (which row would be right?), left
   *  waiting and reported so the master gets fixed. Also in `unmatched`. */
  ambiguous: string[];
  matched: MirthAcknowledgeItem[];
  voided: string[];
  ignored: string[];
  /** Analyte codes whose value was unit-converted, as "WBC 8.89->8890". */
  scaled: string[];
  /** Values rewritten by `valueMap`, as "CODE from->to", for the log. */
  translated: string[];
  /** Values rounded by `decimals`, as "CODE from->to", for the log. */
  rounded: string[];
  /** The analyzer's OWN code for every row in `rows`, with the HMIS
   *  identifier and labResultId it was joined to — so a caller that tracks
   *  filing per analyte (the staged result store) can mark exactly the values
   *  that went out without re-deriving the join. Same order as `rows`. */
  filedCodes: Array<{ testCode: string; identifier: string; labResultId: number | null }>;
} {
  // Analyzers are inconsistent about case and padding on assay codes; the
  // pending row is authoritative for the spelling actually sent on the wire.
  const key = (id: string) => canonicalCode((id || '').trim()).trim().toUpperCase();
  const { isAllowed, isIgnored } = interfacedCodeFilter({ allowTestCodes, ignoreTestCodes, canonicalCode });

  const aliasOf = new Map<string, string>();
  for (const [from, to] of Object.entries(aliases)) {
    const k = key(from);
    if (k) aliasOf.set(k, key(to));
  }

  const scaleOf = new Map<string, number>();
  for (const [code, factor] of Object.entries(scales)) {
    const k = key(code);
    if (k && Number.isFinite(factor) && factor > 0 && factor !== 1) scaleOf.set(k, factor);
  }

  const decimalsOf = new Map<string, number>();
  for (const [code, places] of Object.entries(decimals)) {
    const k = key(code);
    if (k && Number.isInteger(places) && places >= 0) decimalsOf.set(k, places);
  }

  const excluded = new Set(excludeIdentifiers.map(key).filter(Boolean));
  const excludedIds = new Set(excludeParameterIds);

  // Per code, the instrument's value (lower-cased) → the word HMIS reports.
  const valueMapOf = new Map<string, Map<string, string>>();
  for (const [code, words] of Object.entries(valueMap)) {
    const k = key(code);
    if (!k || !words) continue;
    const m = new Map<string, string>();
    for (const [from, to] of Object.entries(words)) m.set(from.trim().toLowerCase(), to);
    if (m.size) valueMapOf.set(k, m);
  }
  // Identifier → the rows its value is filed into: ONE PER INVESTIGATION
  // (labResultId). The same identifier on two investigations of a sample is
  // the same analyte ordered twice — VITROS 303 albumin under both the Total
  // Protein panel (labResultId A, parameter 1293) and Albumin-Serum
  // (labResultId B) — and both are filled, as the legacy middleware did; 9
  // samples 2026-11-26..12-07 had their albumin held back otherwise.
  //
  // One identifier on several PARAMETERS of the SAME investigation is an HMIS
  // master in flux, not a choice the connector may make (ZHPN001's CBC: "WBC"
  // on both the count 2123 and the smear row 2166, 2026-09-12): such a key is
  // withheld entirely and reported as ambiguous.
  const targetsOf = new Map<string, MirthAcknowledgeItem[]>();
  const ambiguousKeys = new Set<string>();
  const paramsByResult = new Map<string, Map<string, Set<string>>>();
  for (const row of orderRows) {
    const k = key(row.identifier);
    if (!k || excluded.has(k)) continue; // a row this analyzer may not touch
    if (row.parameterId != null && excludedIds.has(Number(row.parameterId))) continue;
    const rid = String(row.labResultId ?? '');
    const byResult = paramsByResult.get(k) ?? new Map<string, Set<string>>();
    paramsByResult.set(k, byResult);
    const params = byResult.get(rid) ?? new Set<string>();
    byResult.set(rid, params);
    params.add(String(row.parameterId ?? ''));
    if (params.size > 1) ambiguousKeys.add(k);
    const list = targetsOf.get(k) ?? [];
    targetsOf.set(k, list);
    // First row wins within an investigation (a re-listed identical parameter).
    if (!list.some((x) => String(x.labResultId ?? '') === rid)) list.push(row);
  }
  for (const k of ambiguousKeys) targetsOf.delete(k);

  const copiesOf = new Map<string, string[]>();
  for (const [from, to] of Object.entries(copies)) {
    const k = key(from);
    const targets = (to ?? []).map(key).filter(Boolean);
    if (k && targets.length) copiesOf.set(k, targets);
  }

  const rows: LisInboundResultRow[] = [];
  const unmatched: string[] = [];
  const ambiguous: string[] = [];
  // The pending rows these results were filed against — what the acknowledge
  // body must echo once the upload has actually succeeded.
  const matched: MirthAcknowledgeItem[] = [];
  const seen = new Set<MirthAcknowledgeItem>();
  // Placeholders that slipped into the spool before intake filtered them — an
  // item parked under the old code. Neither filed nor counted as unmatched.
  const voided: string[] = [];
  // Research channels and flag scores this analyzer always emits. Dropped
  // before the void check so a research channel reporting "****" is reported
  // as ignored rather than as a value the lab should expect on a rerun.
  const ignored: string[] = [];
  // Unit conversions actually applied, so the delivery log can show the lab the
  // number that was filed next to the number the analyzer sent.
  const scaled: string[] = [];
  const translated: string[] = [];
  const rounded: string[] = [];
  const filedCodes: Array<{ testCode: string; identifier: string; labResultId: number | null }> = [];

  for (const r of upload.results) {
    if (!isAllowed(r.testCode) || isIgnored(r.testCode)) {
      ignored.push(r.testCode);
      continue;
    }
    if (isVoidResult(r.value)) {
      voided.push(r.testCode);
      continue;
    }
    const own = key(r.testCode);
    // Try the analyzer's own code first: an alias must never shadow a code that
    // already matches a pending row.
    const primary = targetsOf.get(own) ?? (aliasOf.has(own) ? targetsOf.get(aliasOf.get(own)!) : undefined) ?? [];
    // No usable own/alias row because that identifier is ambiguous: hold the
    // code whole — copies included — so it is retried once the master is
    // fixed, rather than marked filed with its own row still empty.
    if (!primary.length && (ambiguousKeys.has(own) || (aliasOf.has(own) && ambiguousKeys.has(aliasOf.get(own)!)))) {
      ambiguous.push(r.testCode);
      unmatched.push(r.testCode);
      continue;
    }
    const targets = [...primary];
    for (const c of copiesOf.get(own) ?? []) {
      for (const row of targetsOf.get(c) ?? []) if (!targets.includes(row)) targets.push(row);
    }
    if (!targets.length) {
      unmatched.push(r.testCode);
      continue;
    }
    // Unit conversion is keyed on the analyzer's OWN code, not the alias, so a
    // factor stays readable next to the mnemonic the instrument prints.
    const factor = scaleOf.get(own);
    let value = r.value;
    if (factor !== undefined) {
      value = scaleResultValue(r.value, factor);
      if (value !== r.value) scaled.push(`${r.testCode} ${r.value}->${value}`);
    }
    // Whole-number reporting for the codes the lab asked for. Keyed on the
    // analyzer's OWN code, like the scale; a non-numeric value passes through.
    const places = decimalsOf.get(own);
    if (places !== undefined) {
      const r2 = roundResultValue(value, places);
      if (r2 !== value) {
        rounded.push(`${r.testCode} ${value}->${r2}`);
        value = r2;
      }
    }
    // The lab's word for a qualitative value ("-" → "Absent"). Keyed on the
    // analyzer's OWN code, like the scale, and only for a value listed
    // exactly — anything else is filed as the instrument sent it.
    const word = valueMapOf.get(own)?.get(value.trim().toLowerCase());
    // An EMPTY word in the map means "the instrument made no judgement":
    // nothing goes to HMIS and the row is left as it is (the UF-4000's
    // RBC-Info. / BACT-Info. code 0). Dropped as void, so it is neither
    // filed, retried, nor reported unmatched.
    if (word === '') {
      voided.push(r.testCode);
      continue;
    }
    if (word !== undefined && word !== value) {
      translated.push(`${r.testCode} ${value}->${word}`);
      value = word;
    }
    for (const ctx of targets) {
      if (!seen.has(ctx)) {
        seen.add(ctx);
        matched.push(ctx);
      }
      filedCodes.push({ testCode: r.testCode, identifier: ctx.identifier, labResultId: ctx.labResultId });
      rows.push({
        sampleId: upload.barcode,
        labServiceId: ctx.labServiceId,
        labResultId: ctx.labResultId,
        // The analyzer's OWN equipmentId, from config.json, is authoritative: it
        // names the machine that actually produced the value. The pending row's
        // equipmentId names whichever equipment the order was raised against,
        // which is not necessarily the same machine, and is only a fallback for
        // an analyzer whose config omits the id.
        equipmentId: upload.equipmentId ?? ctx.equipmentId,
        ipAddress: ctx.ipAddress,
        portNo: ctx.portNo,
        identifier: ctx.identifier,
        resultValue: value,
        // The server sets this when it loads the value; we always report false.
        isLoaded: false,
        uniqueIdentifier: ctx.identifier,
        parameterId: ctx.parameterId,
        // A converted value no longer has the analyzer's unit, so it is not sent.
        ...(r.unit && factor === undefined ? { unit: r.unit } : {}),
        ...(r.abnormalFlag ? { abnormalFlag: r.abnormalFlag } : {}),
      });
    }
  }

  for (const f of fixed) {
    const trigger = filedCodes.find((c) => key(c.testCode) === key(f.withCode));
    if (!trigger) continue;
    if (rows.some((x) => Number(x.parameterId) === f.parameterId && x.labResultId === trigger.labResultId)) continue;
    const ctx = orderRows.find((x) => Number(x.parameterId) === f.parameterId && x.labResultId === trigger.labResultId);
    if (!ctx || excludedIds.has(f.parameterId)) continue;
    if (!seen.has(ctx)) {
      seen.add(ctx);
      matched.push(ctx);
    }
    filedCodes.push({ testCode: `#${f.parameterId}`, identifier: ctx.identifier ?? '', labResultId: ctx.labResultId });
    rows.push({
      sampleId: upload.barcode,
      labServiceId: ctx.labServiceId,
      labResultId: ctx.labResultId,
      equipmentId: upload.equipmentId ?? ctx.equipmentId,
      ipAddress: ctx.ipAddress,
      portNo: ctx.portNo,
      identifier: ctx.identifier ?? '',
      resultValue: f.value,
      isLoaded: false,
      uniqueIdentifier: ctx.identifier ?? '',
      parameterId: ctx.parameterId,
    });
  }

  return { rows, unmatched, ambiguous, matched, voided, ignored, scaled, translated, rounded, filedCodes };
}
