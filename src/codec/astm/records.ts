import type {
  InstrumentResult,
  OrderDownload,
  ParsedMessage,
  PatientDemographics,
  HostQuery,
} from '../../types.js';
import { dialect, renderRecord, type AstmDialect } from './dialects.js';

export {
  assayKey,
  ASTM_DIALECT_LIBRARY,
  ASTM_DIALECT_NAMES,
  DEFAULT_DIALECT,
  type AstmDialect,
  type DialectProfile,
} from './dialects.js';

// =============================================================================
// ASTM E1394 (LIS2-A2) record layer — pure text ⇄ structured conversion.
//
// Records are delimited lines:  H | P | O | R | Q | C | L
// Field delimiter defaults to '|', component '^', repeat '\', escape '&'.
// The H record's second field redefines them, so we read them from there.
//
// Record POSITIONS here follow the ASTM standard and read every analyzer we
// have logs for. Everything a vendor does differently — the order-download
// field maps and the Universal Test ID's inner shape — lives in the dialect
// library, ./dialects.ts. Add a machine there, not here.
// =============================================================================

export interface Delimiters {
  field: string;
  repeat: string;
  component: string;
  escape: string;
}

export const DEFAULT_DELIMS: Delimiters = { field: '|', repeat: '\\', component: '^', escape: '&' };

// Atellica result-type tokens (Universal Test ID component 8) that are NOT the
// reportable clinical value: RLU = raw light signal, COFF = assay cutoff
// coefficient. Only the DOSE (or an untyped) row carries the result to file.
const NON_REPORTABLE_RESULT_TYPES = new Set(['RLU', 'COFF']);

// The Sysmex U-WAM sends every parameter twice, the value tagged with its
// format in the second component of the result field: "8.0^RAW" (the
// instrument's native value) and "1.4^MAINFORMAT" (the U-WAM's configured
// reporting format). One of the pair is filed; see `valueFormat`.
const VALUE_FORMAT_TAGS: Record<string, ValueFormat> = { RAW: 'raw', MAINFORMAT: 'main' };
export type ValueFormat = 'main' | 'raw';

/** Split "<value>^<FORMAT>" when the tag is one of the U-WAM's; any other
 *  value (including one that merely contains a component delimiter) is
 *  returned whole. */
function splitValueFormat(field: string, d: Delimiters): { value: string; format: ValueFormat | null } {
  const c = field.split(d.component);
  if (c.length === 2) {
    const format = VALUE_FORMAT_TAGS[(c[1] ?? '').trim().toUpperCase()];
    if (format) return { value: (c[0] ?? '').trim(), format };
  }
  return { value: field.trim(), format: null };
}

// A test-strip GRADE: "-", "+-", "+", "1+" … "4+", "normal". The UC-3500
// reads every strip pad on this scale and HMIS registers strip parameters
// against it; the U-WAM's "main format" for some pads is a concentration
// instead, and then only for a positive pad. Measured over 193 messages on
// 2026-09-17/18: C-LEU RAW is the grade ("-" ×124, "1+" ×13, "2+" ×11,
// "3+" ×14) while MAINFORMAT is blank for every negative and 25 / 75 / 500
// c/µL for the positives; C-BIL is the mirror image (RAW blank or 0.5 / 1.0
// mg/dL, MAINFORMAT the grade). Filing the configured half would put "-"
// and "25 c/µL" on the same parameter.
const GRADE = /^(-|\+-|-\+|\+|\d\+|normal)$/i;
const isGrade = (v: string) => GRADE.test(v);

/**
 * Keep ONE of each RAW/MAINFORMAT pair per parameter:
 *   1. never a blank half — the other is taken (a parameter blank in both is
 *      not a result and is dropped);
 *   2. when exactly one half is a strip GRADE, that half — whichever format
 *      it came in — so a pad is always filed on one scale (C-LEU from RAW,
 *      C-BIL from MAINFORMAT);
 *   3. otherwise the preferred format (`valueFormat`): the UF-4000's
 *      particle counts are numeric in both halves and MAINFORMAT is the
 *      /HPF the lab reports.
 * Results that carried no format tag pass through untouched, in order.
 */
function collapseValueFormats(
  results: InstrumentResult[],
  formats: Map<InstrumentResult, ValueFormat>,
  prefer: ValueFormat,
): InstrumentResult[] {
  if (formats.size === 0) return results;
  const out: InstrumentResult[] = [];
  const slot = new Map<string, number>(); // parameter → index in `out`
  for (const r of results) {
    const format = formats.get(r);
    if (!format) {
      out.push(r);
      continue;
    }
    const key = `${r.sampleId}\u0000${r.testCode.toUpperCase()}`;
    const at = slot.get(key);
    if (at === undefined) {
      slot.set(key, out.length);
      out.push(r);
      continue;
    }
    const held = out[at]!;
    let takeThis: boolean;
    if (r.value === '') takeThis = false;
    else if (held.value === '') takeThis = true;
    else if (isGrade(r.value) !== isGrade(held.value)) takeThis = isGrade(r.value); // the grade half wins
    else takeThis = format === prefer;
    if (takeThis) out[at] = r;
  }
  return out.filter((r) => r.value !== '');
}

function detectDelims(lines: string[]): Delimiters {
  const h = lines.find((l) => l.startsWith('H'));
  if (!h || h.length < 6) return DEFAULT_DELIMS;
  // H<field><delims-field><...>  e.g.  H|\^&|...
  const field = h[1] ?? '|';
  const delimField = h.slice(2, h.indexOf(field, 2) === -1 ? undefined : h.indexOf(field, 2));
  // delimField is typically "\^&" = repeat, component, escape
  return {
    field,
    repeat: delimField[0] ?? '\\',
    component: delimField[1] ?? '^',
    escape: delimField[2] ?? '&',
  };
}

const comps = (v: string | undefined, d: Delimiters) => (v ?? '').split(d.component);
const reps = (v: string | undefined, d: Delimiters) => (v ?? '').split(d.repeat).filter((x) => x !== '');

/**
 * Pick the assay code out of a Universal Test ID field ("^^^CODE^Name").
 *
 * ASTM places the code in the 4th component (index 3), but what that component
 * CONTAINS is vendor-specific — a VITROS wraps the code in a dilution pair
 * ("1.000000+032+1"), so the dialect's own decoder unpacks it. Getting this
 * wrong does not fail loudly: real results simply get filed under a garbage
 * assay code.
 */
function testCodeFromUniversalId(field: string | undefined, d: Delimiters, name?: AstmDialect): string {
  const c = comps(field, d);
  const { tests } = dialect(name);
  // Sysmex lands the code one component later ("^^^^RBC^1"); the codec says
  // where. Falling back to the first non-empty component keeps a layout we
  // have not seen filing SOMETHING rather than nothing.
  const at = c[tests.component ?? 3];
  const raw = at && at.trim() ? at.trim() : (c.find((x) => x.trim())?.trim() ?? '');
  return raw ? tests.decode(raw) : '';
}

// -----------------------------------------------------------------------------
// Parse a whole inbound message (record lines, control chars already stripped).
//
// Record POSITIONS here are vendor-neutral — they read every analyzer we have
// logs for. Only the Universal Test ID's inner shape needs the dialect.
// -----------------------------------------------------------------------------
export function parseMessage(
  recordLines: string[],
  raw: string,
  name?: AstmDialect,
  /** Which record carries the barcode HMIS keys on. See `sampleIdFrom` in
   *  src/config.ts — "order" (the ASTM norm) for every analyzer but the ABL9. */
  opts?: {
    sampleIdFrom?: 'order' | 'patient';
    /** Which half of a RAW/MAINFORMAT pair to file — see `valueFormat` in
     *  src/config.ts. Only the Sysmex U-WAM tags its values this way. */
    valueFormat?: ValueFormat;
  },
): ParsedMessage {
  // Records may arrive one-per-frame OR packed several-per-frame separated by CR
  // (the CareTech/Atellica host puts H/Q/L in a single ETX-terminated frame).
  // Split on CR/LF so every ASTM record is parsed regardless of framing style.
  const lines = recordLines.flatMap((l) => l.split(/\r\n|\r|\n/)).filter((l) => l.length > 0);
  const d = detectDelims(lines);

  const msg: ParsedMessage = { protocol: 'astm', sender: null, patient: null, queries: [], results: [], raw };

  let currentPatient: PatientDemographics | null = null;
  let currentSampleId = '';
  // Results that arrived tagged RAW / MAINFORMAT, collapsed to one per
  // parameter once the whole message is read.
  const valueFormats = new Map<InstrumentResult, ValueFormat>();

  for (const line of lines) {
    const type = line[0]?.toUpperCase();
    const f = line.split(d.field);

    switch (type) {
      case 'H': {
        // 5th field (index 4) = sender name/ID (informational).
        msg.sender = comps(f[4], d)[0] || null;
        break;
      }
      case 'P': {
        // 6 = name (Last^First^Middle), 8 = birthdate, 9 = sex.
        const name = comps(f[5], d);
        currentPatient = {
          patientId: (f[3] || f[2] || '').trim() || null, // VERIFY-SPEC: lab vs practice PID
          lastName: name[0]?.trim() || null,
          firstName: name[1]?.trim() || null,
          middleName: name[2]?.trim() || null,
          birthDate: (f[7] || '').trim() || null,
          sex: normaliseSex(f[8]),
        };
        msg.patient = currentPatient;
        break;
      }
      case 'O': {
        // 3 = specimen ID (the tube barcode / accession).
        //
        // Not every analyzer puts the barcode here. The Radiometer ABL9 either
        // leaves it empty, keeping only its own run counter in the next field
        // ("O|1||Sample #^5696|..."), or fills it with the patient's MRN
        // ("O|1|10032022012933|Sample #^5696|..."). Either way its ZC tube
        // barcode is on the P record — which is why that analyzer is configured
        // sampleIdFrom:"patient"; see where the R record is built.
        currentSampleId =
          dialect(name).specimenId?.(f, 'O', d) ?? (comps(f[2], d)[0]?.trim() || (f[2] || '').trim());
        break;
      }
      case 'Q': {
        // Host query starting-range ID, e.g. "^lab-2026-0000011^CC031887^3":
        // component 1 is the HMIS accession barcode; the later components are the
        // container id / aliquot sequence. Use the FIRST non-empty component, to
        // match the O-record specimen-id logic and the barcode HMIS registers.
        const rangeComps = comps(f[2], d);
        const sampleId = dialect(name).specimenId?.(f, 'Q', d) ?? (rangeComps.find((x) => x.trim())?.trim() || '');
        // Keep the field verbatim as well: a Sysmex matches the reply on the
        // padded sample number + rack + tube position it sent, not on the
        // bare barcode.
        const query: HostQuery = { sampleId, testCodes: [], specimenIdField: f[2] ?? '' };
        currentSampleId = sampleId;
        msg.queries.push(query);
        break;
      }
      case 'R': {
        // Siemens Atellica emits several R records per analyte: a raw RLU signal
        // ("^^^Ca^^^1^RLU^..."), intermediate coefficients such as the assay
        // cutoff ("...^COFF^..."), and the reportable DOSE result ("...^DOSE^..").
        // The result-type is the 8th component (index 7) of the Universal Test
        // ID. File only the reportable value — skip the raw/intermediate rows so
        // HMIS receives one result per analyte (otherwise the COFF value is filed
        // as a second, conflicting result). Analyzers that omit this component
        // (empty index 7) are unaffected and still file.
        const testIdComps = comps(f[2], d);
        const resultType = testIdComps[7]?.trim().toUpperCase();
        if (resultType && NON_REPORTABLE_RESULT_TYPES.has(resultType)) break;
        // The dialect may know a record is not a result at all — the Sysmex
        // U-WAM's scattergram images travel as R records marked "IF".
        const { tests } = dialect(name);
        if (tests.reportable && !tests.reportable(testIdComps)) break;

        const { value, format } = splitValueFormat(f[3] || '', d);
        const result: InstrumentResult = {
          // WHICH FIELD IS THE BARCODE — the two orders, and why both exist.
          //
          // "order" (the default, and the ASTM norm): the specimen id on the O
          // record, falling back to the P-record id when the O record named no
          // specimen. Atellica and the VITROS family fill O-2 and never reach
          // the fallback.
          //
          // "patient": the P-record id first. The Radiometer ABL9 needs this
          // because it fills the two fields the other way round — the ZC tube
          // barcode goes in the P record's laboratory-assigned patient id, and
          // the patient's 14-digit MRN goes in the O record's specimen id:
          //
          //   P|1||ZC2608030162||paresh
          //   O|1|10032022012933|Sample #^5696|...
          //
          // Measured over a month of ABL9 traffic (414 messages): 130 carry
          // BOTH, and taking the O one there would file against an MRN HMIS
          // never matches. The legacy integration filed the P value for exactly
          // those samples — verified against its own InsertData_Param.txt.
          //
          // Where the chosen id is not a barcode HMIS knows, the result finds
          // no pending row and waits visibly in the upload queue — the same
          // outcome as any unmatched barcode, and a strictly better one than
          // vanishing silently. It cannot cross-file onto another patient: the
          // results endpoint writes against the labResultId carried by the
          // matched pending row, never against this.
          sampleId:
            opts?.sampleIdFrom === 'patient'
              ? currentPatient?.patientId || currentSampleId || ''
              : currentSampleId || currentPatient?.patientId || '',
          testCode: testCodeFromUniversalId(f[2], d, name),
          value,
          unit: (f[4] || '').trim() || null,
          referenceRange: (f[5] || '').trim() || null,
          abnormalFlag: (f[6] || '').trim() || null,
          // Result status may carry a repeat delimiter (Atellica sends "F\R");
          // keep the first component so HMIS gets a clean F | P | C | X.
          status: reps(f[8], d)[0]?.trim() || null,
          completedAt: (f[12] || '').trim() || null, // VERIFY-SPEC: date completed position
          instrument: (f[13] || '').trim() || null,
        };
        if (result.testCode) {
          msg.results.push(result);
          if (format) valueFormats.set(result, format);
        }
        break;
      }
      // C (comment) and L (terminator) carry no data we file today.
      default:
        break;
    }
  }
  msg.results = collapseValueFormats(msg.results, valueFormats, opts?.valueFormat ?? 'main');
  return msg;
}

function normaliseSex(v: string | undefined): 'M' | 'F' | 'O' | null {
  const s = (v || '').trim().toUpperCase();
  if (s === 'M') return 'M';
  if (s === 'F') return 'F';
  if (!s) return null;
  return 'O';
}
// -----------------------------------------------------------------------------
// Build an order-download message (host-query reply / broadcast download).
//
// Every vendor difference lives in the dialect library (./dialects.ts) — this
// function only fills placeholders into that dialect's field maps. Supporting a
// new analyzer means adding one entry there, not editing this code.
//
// Returns record strings WITHOUT frame numbers/checksums — the link frames them.
// -----------------------------------------------------------------------------
export function buildOrderMessage(
  orders: OrderDownload[],
  opts: { senderId: string; receiverId: string; sendDemographics: boolean; dialect?: AstmDialect },
  d: Delimiters = DEFAULT_DELIMS,
): string[] {
  const fmt = dialect(opts.dialect);
  const lines: string[] = [];

  const stamp = astmTimestamp();
  lines.push(
    renderRecord(fmt.header, {
      $delims: `${d.repeat}${d.component}${d.escape}`,
      $sender: opts.senderId,
      $receiver: opts.receiverId,
      $stamp: fmt.timestamp === 'date' ? stamp.slice(0, 8) : stamp,
    }, d),
  );

  orders.forEach((o, i) => {
    const seq = i + 1;

    if (opts.sendDemographics && o.patient) {
      const p = o.patient;
      lines.push(
        renderRecord(fmt.patient, {
          $seq: String(seq),
          $patientId: p.patientId ?? '',
          $name: [p.lastName ?? '', p.firstName ?? '', p.middleName ?? ''].join(d.component),
          $birth: p.birthDate ?? '',
          $sex: p.sex ?? '',
        }, d),
      );
    } else {
      lines.push(renderRecord(fmt.patientAnonymous, { $seq: String(seq) }, d));
    }

    // A query reply may take a different O layout (Sysmex marks it report
    // type "Q") and may echo the instrument's own specimen-id field.
    const isReply = !!o.queryReply;
    const orderMap = isReply && fmt.orderQueryReply ? fmt.orderQueryReply : fmt.order;
    const sample =
      isReply && fmt.replySpecimenId && o.specimenIdField
        ? fmt.replySpecimenId(o.sampleId, o.specimenIdField, d)
        : isReply && fmt.echoQuerySpecimenId && o.specimenIdField
          ? o.specimenIdField
          : o.sampleId;
    const orderRecord = (n: number, codes: readonly string[]) =>
      renderRecord(orderMap, {
        $seq: String(n),
        $stamp: stamp,
        $sample: sample,
        $tests: fmt.tests.encode(codes, d),
        $priority: o.priority ?? 'R',
        $specimen: fmt.specimenCode ? fmt.specimenCode(o.specimenType ?? null, []) : o.specimenType ?? '',
      }, d);

    if (fmt.orderPerTest) {
      // ASTM restarts the sequence number for each new parent record, so the O
      // records count 1..n within this patient.
      o.testCodes.forEach((code, k) => lines.push(orderRecord(k + 1, [code])));
    } else {
      lines.push(orderRecord(seq, o.testCodes));
    }
  });

  lines.push(renderRecord(fmt.terminator, {}, d));
  return lines;
}


/** ASTM timestamp YYYYMMDDHHMMSS in local time. */
export function astmTimestamp(dt = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    String(dt.getFullYear()) +
    p(dt.getMonth() + 1) +
    p(dt.getDate()) +
    p(dt.getHours()) +
    p(dt.getMinutes()) +
    p(dt.getSeconds())
  );
}
