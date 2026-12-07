import type { Delimiters } from './records.js';

// =============================================================================
// ASTM DIALECT LIBRARY
//
// One entry per analyzer model. Adding a machine to this file is the only edit
// needed to support it: the config enum, the order-download builder and the
// result parser all derive from this table.
//
// WHY A LIBRARY AND NOT ONE SHARED FORMAT
// ASTM E1394 fixes the record TYPES (H P O Q R L) and the delimiters, but not
// which field carries what. Every vendor lands its values on different indices,
// and an analyzer silently ignores an order it cannot parse — there is no error
// frame — so a wrong layout looks exactly like a dead cable. Each dialect below
// is therefore a literal field map confirmed against that vendor's own traffic.
//
// HOW A DIALECT IS DEFINED
// Records are sparse field maps: 0-based ASTM field index -> literal text or a
// `$placeholder` filled at build time. Unlisted indices are emitted empty, and
// the record is padded to the highest index in the map — that padding is
// load-bearing, because several analyzers reject a record that ends early.
//
// PLACEHOLDERS
//   $delims $sender $receiver $stamp $seq $sample $priority $tests
//   $patientId $name $birth $sex $specimen
// =============================================================================

/** Sparse ASTM record layout: 0-based field index -> literal or `$placeholder`. */
export type FieldMap = Readonly<Record<number, string>>;

/**
 * Encode/decode the Universal Test ID. This is the field vendors disagree on
 * most, and the one that silently loses results when it is wrong: `decode` runs
 * on every inbound R record, so a bad decoder files real results under a
 * garbage assay code rather than failing loudly.
 */
export interface TestIdCodec {
  /** Build the whole Universal Test ID field from the assay codes on a tube. */
  encode(codes: readonly string[], d: Delimiters): string;
  /** Read ONE assay code back out of an R record's Universal Test ID field. */
  decode(component: string): string;
  /** 0-based component of the Universal Test ID that carries the code. ASTM
   *  puts it in the 4th (index 3) and that is the default. */
  readonly component?: number;
  /** Is this R record a result at all? Given the Universal Test ID's
   *  components; false drops the record before it is read. The Sysmex U-WAM
   *  sends its scattergram images as R records ("^^^CW_SSH_AxCW_FSC_W^A^1^IF^…"
   *  with a PNG path as the value) and marks them "IF" where a measured value
   *  carries "S". Unset: every R record is a result. */
  reportable?(components: readonly string[]): boolean;
}

export interface DialectProfile {
  /** Vendor and model this profile was confirmed against. */
  readonly label: string;
  /** Where the confirmation came from. Keep this honest — it is the difference
   *  between a layout we have seen work and one we inferred from a datasheet. */
  readonly confirmedBy: string;
  readonly header: FieldMap;
  /** P record when demographics are sent. */
  readonly patient: FieldMap;
  /** P record when demographics are suppressed. */
  readonly patientAnonymous: FieldMap;
  readonly order: FieldMap;
  /** O record used when the download ANSWERS a host query, where the vendor
   *  wants it marked differently from an unsolicited download (ASTM report
   *  type "Q" — response to query — instead of "O"). Unset: `order` is used
   *  for both. */
  readonly orderQueryReply?: FieldMap;
  /** Echo the instrument's own specimen-id field back verbatim on a query
   *  reply — Sysmex sends "<sample no>^<rack>^<tube position>" and matches
   *  the answer on that, not on the bare barcode. Unset: the bare barcode. */
  readonly echoQuerySpecimenId?: boolean;
  /** Read the tube barcode from an inbound O or Q record, for an analyzer
   *  that puts it somewhere the ASTM default does not look. Given the
   *  record's fields; return null to fall back to the default. Unset: the
   *  default (first component of field 3) for every dialect that has always
   *  used it. */
  specimenId?(fields: readonly string[], record: 'O' | 'Q', d: Delimiters): string | null;
  /** Build the O-record specimen field of a QUERY REPLY from the barcode and
   *  the instrument's own field. Takes precedence over echoQuerySpecimenId. */
  replySpecimenId?(sampleId: string, specimenIdField: string, d: Delimiters): string;
  /** Turn the HMIS specimen type into the instrument's own specimen code for
   *  the `$specimen` placeholder. Given the tube's specimen type and, when
   *  known, every specimen type on the tube. Unset: the HMIS text as-is. */
  specimenCode?(specimenType: string | null, specimens: readonly string[]): string;
  readonly terminator: FieldMap;
  /** One O record per assay, vs one O carrying every assay for the tube. */
  readonly orderPerTest: boolean;
  /** H timestamp granularity: 8-digit date or full YYYYMMDDHHMMSS. */
  readonly timestamp: 'date' | 'datetime';
  readonly tests: TestIdCodec;
}

// -----------------------------------------------------------------------------
// Universal Test ID codecs
// -----------------------------------------------------------------------------

/** Manual dilution the host announces on a VITROS download. */
const VITROS_MANUAL_DILUTION = '1.0';
/** Per-assay dilution on a VITROS download: 1 = neat, no on-board dilution. */
const VITROS_TEST_DILUTION = '1';

/** "^^^CA125" — the bare assay code in component 4. */
const plainCode: TestIdCodec = {
  encode: (codes, d) => codes.map((c) => ['', '', '', c].join(d.component)).join(d.repeat),
  decode: (component) => component.trim(),
};

/**
 * "^^^A1c_E^^^1\^^^NA^^^1" — one full Universal Test ID per assay, joined by
 * the repeat delimiter. The trailing "^^^1" is a rank/dilution the Atellica
 * requires: the bare code is rejected as UNKNOWN_TEST even when the assay is
 * configured, because it does not resolve to a runnable assay.
 */
const rankedCode: TestIdCodec = {
  encode: (codes, d) => codes.map((c) => ['', '', '', c, '', '', '1'].join(d.component)).join(d.repeat),
  decode: (component) => component.trim(),
};

/**
 * "^^^RBC^A^1^S^  0026^02" — the Sysmex U-WAM shape, from the Ahmedabad
 * capture of 2026-09-17 (logs/wire-sysmex-uwam-2026-09-17.log). The analyte
 * is in the ASTM component (index 3): "C-GLU", "C-S.G.(Ref)" for the UC-3500
 * strip (a "C-" prefix on every chemistry item), "RBC", "X'TAL", "Squa.EC"
 * for the UF-4000 particles. The components after it are the U-WAM's own:
 * "A", "1", then "S" for a measured value or "IF" for one of the seven
 * scattergram / histogram image records (the value is a PNG path), then the
 * instrument's sample sequence and rack.
 *
 * On the O record the panel is listed with the bare "^^^CODE" shape, so a
 * download uses the same. The "^^^^CODE^1" layout the XN-series uses was
 * assumed before this capture and is NOT what this U-WAM sends.
 */
const sysmexCode: TestIdCodec = {
  encode: (codes, d) => codes.map((c) => ['', '', '', c].join(d.component)).join(d.repeat),
  decode: (component) => component.trim(),
  reportable: (c) => (c[6] ?? '').trim().toUpperCase() !== 'IF',
};

/**
 * Sysmex CS-2500: result/HMIS code → the code the analyzer takes in an order.
 * The order code itself maps to itself, so either spelling works.
 */
export const CS2500_ORDER_CODES: Readonly<Record<string, readonly string[]>> = {
  '040': ['040'], '041': ['040'], '044': ['040'],
  '050': ['050'], '051': ['050'],
  '060': ['060'], '061': ['060'], '062': ['060'],
  '180': ['180'], '181': ['180'], '182': ['180'],
  '270': ['270'], '271': ['270'],
  '280': ['280'], '281': ['280'],
  '300': ['300'], '301': ['300'], '302': ['300'],
  '411': ['270', '280'], // LA ratio is calculated from LA1 and LA2
  '610': ['610'], '611': ['610'], '612': ['610'],
};

/** "^^^041^PT THS~sec^100.00^9" in, "^^^040^^100.00^DF\^^^040^^100.00^DR" out. */
function sysmexCsCode(): TestIdCodec {
  return {
    encode: (codes, d) => {
      const out: string[] = [];
      for (const raw of codes) {
        for (const code of CS2500_ORDER_CODES[raw.trim()] ?? []) if (!out.includes(code)) out.push(code);
      }
      return out
        .flatMap((code) =>
          code === '040'
            ? [['', '', '', '040', '', '100.00', 'DF'], ['', '', '', '040', '', '100.00', 'DR']]
            : [['', '', '', code, '', '100.00']],
        )
        .map((parts) => parts.join(d.component))
        .join(d.repeat);
    },
    decode: (component) => component.trim(),
  };
}

/**
 * "^^^1.0+075+1\035+1\032+1" — the VITROS shape.
 *
 * The LIS Guide calls component 4 the LocalOrMfctrCode and defines it as
 * ManualDilution + TestCode + TestDilution, repeated per assay. On the wire
 * that reads as: a single leading manual dilution ("1.0"), then one
 * "+<assay>+<dilution>" group per test, groups joined by the REPEAT delimiter.
 *
 * Two traps live here, both confirmed against the analyzer's own traffic:
 *
 *  1. The published guide shows "~" between assays. The instrument does not use
 *     it — it uses "\". A "~"-joined download is read as one unknown assay.
 *  2. The analyzer echoes a DIFFERENT manual dilution back on results
 *     ("1.000000", not the "1.0" we send), so `decode` must never assume the
 *     value it sent. It takes the middle "+"-group, which is the assay code.
 */
/**
 * Reduce any VITROS assay identifier to the bare code.
 *
 * This has to cope with BOTH forms, because both are in play:
 *   • the analyzer sends "1.000000+032+1" on results,
 *   • the host sends "1.0+032+1" on downloads,
 *   • and HMIS stores the identifier as "1.000000+032+1" in its pending rows,
 *     while a differently-configured deployment may store the bare "032".
 * All of them canonicalise to "032", and the function is idempotent, which is
 * what lets it be used as the join key on both sides of the exchange.
 */
const bareVitrosCode = (identifier: string): string => {
  const parts = identifier.trim().split('+');
  return (parts.length >= 3 ? parts[1] : parts[0])?.trim() ?? '';
};

const vitrosDilutionCode: TestIdCodec = {
  encode: (codes, d) =>
    [
      '',
      '',
      '',
      // Normalise first: the assay codes reaching us come from the HMIS pending
      // row's `eqIdntifier`, which is the FULL "1.000000+032+1" identifier, not
      // a bare code. Wrapping that unchanged would emit
      // "^^^1.0+1.000000+032+1+1" and the analyzer would run nothing.
      `${VITROS_MANUAL_DILUTION}+${codes.map((c) => `${bareVitrosCode(c)}+${VITROS_TEST_DILUTION}`).join(d.repeat)}`,
    ].join(d.component),
  decode: bareVitrosCode,
};

/**
 * "^^^1.0000+032+1.0\035+1.0" — the VITROS 5600 shape. Same grammar as the
 * ECi codec above, but the 5600 is sent a 4-decimal manual dilution and a
 * "1.0" per-assay dilution, as the legacy Middleware.exe downloads it
 * (OCD5600_Upload.txt). Results decode to the bare assay code either way.
 */
const vitros5600Code: TestIdCodec = {
  encode: (codes, d) =>
    ['', '', '', `1.0000+${codes.map((c) => `${bareVitrosCode(c)}+1.0`).join(d.repeat)}`].join(d.component),
  decode: bareVitrosCode,
};

/** HMIS specimen text → VITROS 5600 specimen code (O field 16).
 *  2 CSF · 3 urine · 4 EDTA · 5 serum / fluoride / fluid (the default) ·
 *  6 plasma / citrate / heparin. A tube that carries any serum-type specimen
 *  is sent as 5. */
function vitros5600SpecimenCode(specimenType: string | null, specimens: readonly string[]): string {
  const one = (s: string): string => {
    const u = s.toUpperCase();
    if (u.includes('CSF')) return '2';
    if (u.includes('URINE')) return '3';
    if (u.includes('EDTA')) return '4';
    if (/SERUM|FLUORIDE|FLORIDE|FLUID/.test(u)) return '5';
    if (/PLASMA|CITRATE|HEPARIN/.test(u)) return '6';
    return '5';
  };
  const codes = (specimens.length ? specimens : [specimenType ?? '']).map(one);
  return codes.includes('5') ? '5' : codes[0] ?? '5';
}

/** Sysmex CA-600: result code → the code the analyzer is ordered with. PT is
 *  reported as 041/042/043/044 and ordered as 040; APTT 051 → 050; Fbg
 *  061/062 → 060. Anything else is passed through as-is. */
const CA600_ORDER_CODES: Readonly<Record<string, string>> = {
  '040': '040', '041': '040', '042': '040', '043': '040', '044': '040',
  '050': '050', '051': '050',
  '060': '060', '061': '060', '062': '060',
};

/** "^^^040^^100\^^^050^^100" — one de-duplicated, sorted order code per
 *  assay, as the legacy middleware's Send_Test.txt answered the CA-600. */
const sysmexCaCode: TestIdCodec = {
  encode: (codes, d) =>
    [...new Set(codes.map((c) => CA600_ORDER_CODES[c.trim()] ?? c.trim()))]
      .sort()
      .map((c) => ['', '', '', c, '', '100'].join(d.component))
      .join(d.repeat),
  decode: (component) => component.trim(),
};

// -----------------------------------------------------------------------------
// The library
// -----------------------------------------------------------------------------

export const ASTM_DIALECT_LIBRARY = {
  /**
   * Siemens Atellica CI, via the CareTech host.
   * H|\^&|||<sender>|||||<receiver>||P|LIS2-A2|<ts14>
   * O|1|<sample>||^^^GluH_3^^^1\^^^NA^^^1|R|||||||O|||<specimen>
   */
  atellica: {
    label: 'Siemens Atellica CI',
    confirmedBy: 'CareTech host wire log',
    header: { 0: 'H', 1: '$delims', 4: '$sender', 9: '$receiver', 11: 'P', 12: 'LIS2-A2', 13: '$stamp' },
    patient: { 0: 'P', 1: '$seq', 2: '$patientId', 5: '$name', 7: '$birth', 8: '$sex' },
    patientAnonymous: { 0: 'P', 1: '$seq', 8: '' },
    order: { 0: 'O', 1: '$seq', 2: '$sample', 4: '$tests', 5: '$priority', 12: 'O', 15: '$specimen' },
    terminator: { 0: 'L', 1: '1', 2: 'N' },
    orderPerTest: false,
    timestamp: 'datetime',
    tests: rankedCode,
  },

  /**
   * Snibe Maglumi — "Chapter 16: Host Result Management", §16.4.2.
   * Every Maglumi header in the spec and in all three captured wire logs
   * carries an 8-digit DATE, and the order record stops after the priority
   * field — the analyzer stops reading a longer one.
   */
  maglumi: {
    label: 'Snibe Maglumi',
    confirmedBy: 'Snibe spec §16.4.2 + three captured wire logs',
    header: { 0: 'H', 1: '$delims', 3: 'PSWD', 4: '$sender', 9: '$receiver', 11: 'P', 12: 'E1394-97', 13: '$stamp' },
    patient: { 0: 'P', 1: '$seq', 2: '$patientId', 5: '$name', 7: '$birth', 8: '$sex' },
    patientAnonymous: { 0: 'P', 1: '$seq' },
    order: { 0: 'O', 1: '$seq', 2: '$sample', 4: '$tests', 5: '$priority' },
    terminator: { 0: 'L', 1: '1', 2: 'N' },
    orderPerTest: true,
    timestamp: 'date',
    tests: plainCode,
  },

  /**
   * Ortho Clinical Diagnostics / QuidelOrtho VITROS ECi / ECiQ.
   *
   * Confirmed byte-for-byte against the outgoing traffic of the lab's existing
   * integration (E:\API_Integration\Devices\ECiQ), which has been running
   * against this analyzer in production:
   *
   *   H|\^&|||HOST|||||||||20260831095904
   *   P|1|10062026002906|||JIGISHBHATT^^|||M|||||||||||||||||||||||||||
   *   O|1|SF2608310003||^^^1.0+075+1\035+1\032+1\074+1|R||||||N||||4||||||||||O||||||
   *   L|1|N
   *
   * Note what is ABSENT from the header: no password, no receiver id, no
   * processing id and no version string — fields 4, 10, 12 and 13 are all
   * empty, where the Siemens and Snibe dialects all populate them. Only the
   * sender ("HOST") and the 14-digit timestamp are sent.
   *
   * The order record's trailing run is load-bearing: action code "N" (new) at
   * field 12, specimen descriptor "4" at field 16, report type "O" at field 26,
   * and the record padded out to field 32.
   */
  'vitros-eciq': {
    label: 'Ortho/QuidelOrtho VITROS ECi / ECiQ',
    confirmedBy: 'production wire log of the existing integration (ECiQ Serial.log / ASTM.log)',
    header: { 0: 'H', 1: '$delims', 4: '$sender', 13: '$stamp' },
    // The analyzer is sent one flat name in component 1; birth date is not sent.
    patient: { 0: 'P', 1: '$seq', 2: '$patientId', 5: '$name', 8: '$sex', 35: '' },
    patientAnonymous: { 0: 'P', 1: '$seq', 35: '' },
    order: {
      0: 'O',
      1: '$seq',
      2: '$sample',
      4: '$tests',
      5: '$priority',
      11: 'N', // action code — new order
      15: '4', // specimen descriptor, as the live integration sends it
      25: 'O', // report type — order
      31: '', // pad the record out; the analyzer expects the full run
    },
    terminator: { 0: 'L', 1: '1', 2: 'N' },
    orderPerTest: false,
    timestamp: 'datetime',
    tests: vitrosDilutionCode,
  },

  /**
   * Sysmex UF-4000 / UF-5000 urine particle analyzer, UC-3500 urine chemistry
   * analyzer and the U-WAM work-area manager that fronts both.
   *
   * Result upload as the Ahmedabad U-WAM sends it (capture 2026-09-17,
   * logs/wire-sysmex-uwam-2026-09-17.log; the second message of that file is
   * pinned in test/dialects-check.ts):
   *
   *   H|^&|||U-WAM^00-22_Build003^A1494^^^^AU501736||||||||LIS2-A2|20260917161646
   *   P|1||10032026040311||^ATULBHAI ASHOKBHAI J||19871203|M
   *   O|1|ZC2609170035||^^^C-URO^^^C-BLD…^^^RBC^^^EC…|R||20260917110245||||N|||20260917110245|*||||||||||F
   *   R|1|^^^C-GLU^A^1^S^  0009^01|4+^RAW|||H||||^^device||20260917105802|UC-3500
   *   R|2|^^^C-GLU^A^1^S^  0009^01|4+^MAINFORMAT|||H||||^^device||20260917105802|UC-3500
   *   R|29|^^^RBC^A^1^S^  0009^01|8.0^RAW|/µl||N||||^^device||20260917110354|UF-4000
   *   R|30|^^^RBC^A^1^S^  0009^01|1.4^MAINFORMAT|/HPF||N||||^^device||20260917110354|UF-4000
   *   R|65|^^^SF_DSS_PxSF_FSC_P^A^1^IF^  0009^01|20260917&R&PNG&…_[SF_DSS_PxSF_FSC_P].png^RAW|…|UF-4000
   *   L|1|N
   *
   *   • the barcode is the plain O-record specimen id — no padding, no rack.
   *   • ONE message carries both instruments' values for the sample; R field
   *     14 names which (UC-3500 / UF-4000).
   *   • every parameter comes TWICE: "<value>^RAW" (the instrument's native
   *     value, /µl for particles) and "<value>^MAINFORMAT" (the U-WAM's
   *     configured reporting format — /HPF, /LPF, or the strip's "-", "4+",
   *     "normal"). The parser keeps one of the pair per parameter: a blank
   *     half is never taken, a strip GRADE ("-", "+-", "1+" …) beats a
   *     concentration whichever half carries it, and otherwise
   *     astm.valueFormat decides (see src/config.ts and
   *     collapseValueFormats in records.ts). C-LEU has its grade in RAW and
   *     25/75/500 c/µL in MAINFORMAT; C-BIL is the mirror image.
   *   • the seven "IF"-typed records are scattergram images, not results.
   *   • demographics arrive on the P record when the U-WAM has them.
   *
   * Host query, first seen 2026-09-17 18:32Z (five in the first night):
   *
   *   Q|1|LB2609180027||||20260918003709||||||F
   *
   * The bare barcode in field 3 — no padding, no rack or tube position — with
   * the request time in field 7. The reply echoes field 3 verbatim (it IS the
   * bare barcode here) with report type "Q", and the U-WAM's own order list
   * uses the same "^^^CODE" shape, so the download is built with it. Whether
   * the U-WAM shows the downloaded tests on its screen is not yet observed:
   * every query so far met a barcode HMIS listed no rows for at that moment
   * (see answerQuery in the orchestrator for what is done about that).
   */
  sysmex: {
    label: 'Sysmex U-WAM (UC-3500 + UF-4000) / UF-4000 / UF-5000 / UC-3500',
    confirmedBy: 'Result upload captured from the Ahmedabad U-WAM 00-22_Build003, 2026-09-17; the query reply is still the ASTM norm, unconfirmed',
    // The U-WAM declares LIS2-A2 (the current name of E1394-97); mirror it.
    header: { 0: 'H', 1: '$delims', 4: '$sender', 12: 'LIS2-A2', 13: '$stamp' },
    patient: { 0: 'P', 1: '$seq', 3: '$patientId', 5: '$name', 7: '$birth', 8: '$sex' },
    patientAnonymous: { 0: 'P', 1: '$seq' },
    order: { 0: 'O', 1: '$seq', 2: '$sample', 4: '$tests', 5: '$priority', 25: 'O' },
    orderQueryReply: { 0: 'O', 1: '$seq', 2: '$sample', 4: '$tests', 5: '$priority', 25: 'Q' },
    echoQuerySpecimenId: true,
    terminator: { 0: 'L', 1: '1', 2: 'N' },
    orderPerTest: false,
    timestamp: 'datetime',
    tests: sysmexCode,
  },

  /**
   * Sysmex CS-2500 coagulation analyzer — host-query mode.
   *
   * Every layout below is copied from the legacy "Lab Integration.exe"
   * traffic the analyzer has been accepting at Ahmedabad (SYSMEX_CS_2500.txt,
   * Aug–Nov 2026, ~13 000 tubes):
   *
   *   CS → LIS  H|\^&|||CS-2500^00-16^26899^^^CP^BV981798||||||||E1394-97
   *             Q|1|001162^01^   HE2611120391^M||^^^040^PT-THS\^^^050^APTT-FS|0|20261112202141
   *   LIS → CS  H|\^&|||||||||||E1394-97|
   *             P|1|||100|^^NAME||19800428|M|||||^||||||||||||^^^|||||||||
   *             O|1|001162^01^ HE2611120391^C||^^^040^^100.00^DF\^^^040^^100.00^DR|R|20261112082432|||||N|…
   *             L|1|N
   *   CS → LIS  O|1||001160^02^   ZC2611120097^M^||R||||||N
   *             R|1|^^^041^PT THS~sec^100.00^9^^^|  10.7|sec||N||||||20261112200207
   *
   * The barcode is the THIRD component of the specimen field — Q field 3, and
   * O field 4 on results (O field 3 is empty) — after the rack and position.
   * The reply echoes rack^position, the barcode right-aligned in 13
   * characters, then "C".
   *
   * Order codes differ from result codes: PT is ordered as 040 and reported
   * as 041 (sec) / 044 (INR); APTT 050 → 051; Fbg 060 → 061/062; VIII
   * 180 → 181/182; LA1 270 → 271; LA2 280 → 281; AT3 300 → 301/302;
   * D-dimer 610 → 611/612. The order encoder maps either spelling to the
   * order code and drops anything the CS-2500 does not know. PT always goes
   * as the DF + DR pair the legacy interface sent.
   */
  'sysmex-cs': {
    label: 'Sysmex CS-2500 coagulation (host query)',
    confirmedBy: 'Legacy Lab Integration.exe traffic accepted by the Ahmedabad CS-2500 (BV981798), Aug–Nov 2026',
    header: { 0: 'H', 1: '$delims', 12: 'E1394-97', 13: '' },
    patient: { 0: 'P', 1: '$seq', 4: '100', 5: '$name', 7: '$birth', 8: '$sex', 13: '^', 25: '^^^', 34: '' },
    patientAnonymous: { 0: 'P', 1: '$seq', 34: '' },
    order: { 0: 'O', 1: '$seq', 2: '$sample', 4: '$tests', 5: '$priority', 6: '$stamp', 11: 'N', 30: '' },
    echoQuerySpecimenId: true,
    specimenId: (f, record, d) => {
      const field = record === 'Q' ? f[2] : f[3] || f[2];
      if (!field) return null;
      const c = field.split(d.component);
      return (c.length >= 3 ? c[2] : c.find((x) => x.trim()))?.trim() || null;
    },
    replySpecimenId: (sampleId, specimenIdField, d) => {
      const c = specimenIdField.split(d.component);
      if (c.length < 3) return sampleId;
      return [c[0], c[1], sampleId.padStart(13, ' '), 'C'].join(d.component);
    },
    terminator: { 0: 'L', 1: '1', 2: 'N' },
    orderPerTest: false,
    timestamp: 'datetime',
    tests: sysmexCsCode(),
  },

  /**
   * Ortho/QuidelOrtho VITROS 5600 (both Vadodara 5600s, and the 4600 on the
   * same dialect). Copied from the legacy Middleware.exe downloads the
   * analyzers have been accepting (OCD5600_Upload.txt, May–Nov 2026):
   *
   *   H|\^&|||<sender>||||||||LIS2-A|<ts14>
   *   P|1|
   *   O|1|<sample>||^^^1.0000+032+1.0\035+1.0|R||||||N||||5||||||||||F
   *   L|1|N
   *
   * The P record never carries demographics. Field 16 is the VITROS specimen
   * code (see vitros5600SpecimenCode) and report type is "F", not "O".
   */
  'vitros-5600': {
    label: 'Ortho/QuidelOrtho VITROS 5600',
    confirmedBy: 'legacy Middleware.exe downloads at Zydus Vadodara (OCD5600_Upload.txt, both 5600s, May–Nov 2026)',
    header: { 0: 'H', 1: '$delims', 4: '$sender', 12: 'LIS2-A', 13: '$stamp' },
    patient: { 0: 'P', 1: '$seq', 2: '' },
    patientAnonymous: { 0: 'P', 1: '$seq', 2: '' },
    order: { 0: 'O', 1: '$seq', 2: '$sample', 4: '$tests', 5: '$priority', 11: 'N', 15: '$specimen', 25: 'F' },
    specimenCode: vitros5600SpecimenCode,
    terminator: { 0: 'L', 1: '1', 2: 'N' },
    orderPerTest: false,
    timestamp: 'datetime',
    tests: vitros5600Code,
  },

  /**
   * Sysmex CA-600 coagulation — host-query mode. Result upload captured from
   * the Vadodara CA-600 00-30 (2026-11-02/03); the query reply is copied from
   * the legacy middleware (Send_Test.txt):
   *
   *   CA → LIS  Q|1|000013^01^   ZV2612020387^B||^^^040^PT T    \^^^050^…
   *   LIS → CA  H|\^&|||HostName^^^^|||||CA-600
   *             O|1|000013^01^ZV2612020387^C||^^^040^^100\^^^050^^100|R|20110329211501|||||N
   *   CA → LIS  O|1||000013^01^   ZV2612020387^B^||R||||||N
   *             R|1|^^^041^PT T    ^1…
   *
   * The barcode is the THIRD component of the specimen field: Q field 3, and
   * O field 4 on results (O field 3 is empty). The reply keeps the rack and
   * position, trims the barcode, and marks it "C". The fixed 2011 date in O
   * field 7 is what the legacy middleware always sent; the CA-600 accepts it.
   */
  'sysmex-ca': {
    label: 'Sysmex CA-600 coagulation',
    confirmedBy: 'Result upload captured from the Vadodara CA-600 00-30, 2026-11-02/03; query reply copied from the legacy middleware (Send_Test.txt)',
    header: { 0: 'H', 1: '$delims', 4: 'HostName^^^^', 9: 'CA-600' },
    patient: { 0: 'P', 1: '$seq' },
    patientAnonymous: { 0: 'P', 1: '$seq' },
    order: { 0: 'O', 1: '$seq', 2: '$sample', 4: '$tests', 5: '$priority', 6: '20110329211501', 11: 'N' },
    echoQuerySpecimenId: true,
    // O: field 3 first (the ASTM default); only when it is empty, the 3rd
    // component of field 4. Q: the 3rd component of field 3.
    specimenId: (f, record, d) => {
      if (record === 'O' && (f[2] ?? '').split(d.component)[0]?.trim()) return null;
      const field = record === 'Q' ? f[2] : f[3];
      const c = (field ?? '').split(d.component);
      const id = record === 'Q' ? c[2]?.trim() || c.find((x) => x.trim())?.trim() : c[2]?.trim();
      return id || null;
    },
    replySpecimenId: (sampleId, specimenIdField, d) => {
      const c = specimenIdField.split(d.component);
      if (c.length < 3) return sampleId;
      return [c[0]?.trim() ?? '', c[1]?.trim() ?? '', c[2]?.trim() || sampleId, 'C'].join(d.component);
    },
    terminator: { 0: 'L', 1: '1', 2: 'N' },
    orderPerTest: false,
    timestamp: 'datetime',
    tests: sysmexCaCode,
  },
} as const satisfies Record<string, DialectProfile>;

export type AstmDialect = keyof typeof ASTM_DIALECT_LIBRARY;

export const ASTM_DIALECT_NAMES = Object.keys(ASTM_DIALECT_LIBRARY) as [AstmDialect, ...AstmDialect[]];

export const DEFAULT_DIALECT: AstmDialect = 'atellica';

export function dialect(name: AstmDialect | undefined): DialectProfile {
  return ASTM_DIALECT_LIBRARY[name ?? DEFAULT_DIALECT];
}

/**
 * The key used to join an analyzer's results back to the HMIS pending rows.
 *
 * Both sides name the same assay, but not always with the same string: HMIS
 * carries the VITROS `eqIdntifier` as the full "1.000000+032+1" while the codec
 * reports "032". Running both through the dialect's decoder — which is
 * idempotent — puts them on common ground. Without this the join silently finds
 * nothing and real results are reported as unfileable.
 */
export function assayKey(name: AstmDialect | undefined): (identifier: string) => string {
  const profile = dialect(name);
  return (identifier) => profile.tests.decode(identifier ?? '');
}

// -----------------------------------------------------------------------------
// Field-map rendering
// -----------------------------------------------------------------------------

/**
 * Render a sparse field map into an ASTM record. Every index from 0 to the
 * highest key is emitted, so the trailing empty fields several analyzers insist
 * on are preserved. A placeholder with no value resolves to an empty field.
 */
export function renderRecord(map: FieldMap, values: Record<string, string>, d: Delimiters): string {
  const indices = Object.keys(map).map(Number);
  const max = Math.max(...indices);
  const out: string[] = [];
  for (let i = 0; i <= max; i++) {
    const slot = map[i];
    if (slot === undefined) {
      out.push('');
    } else if (slot.startsWith('$')) {
      out.push(values[slot] ?? '');
    } else {
      out.push(slot);
    }
  }
  return out.join(d.field);
}
