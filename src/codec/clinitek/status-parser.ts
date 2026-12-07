import type { InstrumentResult } from '../../types.js';

// =============================================================================
// CLINITEK Status+ (Siemens urine chemistry, point-of-care) line parser.
//
// Unlike the Advantus (ASTM, see parser.ts), the Status+ prints each strip as
// ONE comma-separated line on its serial port — no ENQ/ACK, no framing, no
// checksum. The link (status-link.ts) splits the stream on CR/LF; this module
// turns one line into a strip record.
//
// Field layout (0-based, as the instrument emits it):
//    0  run number (digits)          e.g. "6638"
//    1  read date  DD-MM-YYYY        e.g. "06-12-2026"
//    2  read time  h:mmAM/PM         e.g. " 7:58PM" (leading space when h < 10)
//    3  (operator, usually empty)
//    4  sample id                    e.g. "ZV2612069999"
//    5  patient name                 not used
//    6-7  (empty)
//    8  strip lot / count            not used
//    9  strip type                   e.g. "Multistix 10 SG"
//   10  colour, 11 clarity           not used ("Not Entered" when unset)
//   12  first test code — or a strip-read error code (E69, E60, E58, ...)
//   then repeating triplets from 12:  code, value, abnormal flag ("*" or empty)
//
// A strip-read error ("E" + digits in field 12) means the instrument read no
// values at all; the strip is returned with `error` set and no results.
//
// Transcribed 1:1 from the Zydus Vadodara deployment build (D:\lab\deploy),
// whose source is not in this repository. Keep the behaviour identical — that
// build is in production.
//
// As everywhere in this connector, the instrument-code → HMIS-parameter mapping
// stays on the SERVER (LabInstrumentCodeMap); we emit the instrument's own code.
// =============================================================================

export interface ClinitekStatusStrip {
  /** Instrument's own sequence number (field 0). */
  runNo: string;
  /** Upper-cased sample id (field 4); '' when the operator entered none. */
  sampleId: string;
  /** Read date/time (local time), or null when it could not be parsed. */
  readAt: Date | null;
  /** Strip type, e.g. "Multistix 10 SG" (field 9). Informational. */
  strip: string;
  /** Strip-read error code (e.g. "E69") when the instrument read no values. */
  error: string | null;
  results: InstrumentResult[];
}

/**
 * Parse the read date + time fields ("06-12-2026", " 7:58PM") into a local
 * Date. Returns null for anything that does not match that exact shape.
 */
export function parseStatusDateTime(date: string, time: string): Date | null {
  const d = /^(\d\d)-(\d\d)-(\d{4})$/.exec(date.trim());
  const t = /^(\d{1,2}):(\d\d)\s*([AP])M$/i.exec(time.trim());
  if (!d || !t) return null;
  // 12-hour clock: 12AM → 0, 12PM → 12.
  let hour = Number(t[1]) % 12;
  if (t[3]!.toUpperCase() === 'P') hour += 12;
  const at = new Date(Number(d[3]), Number(d[2]) - 1, Number(d[1]), hour, Number(t[2]));
  return Number.isNaN(at.getTime()) ? null : at;
}

/**
 * Parse one CLINITEK Status+ strip line. Returns null when the line is not a
 * strip record (fewer than 13 fields, or a non-numeric run number).
 */
export function parseClinitekStatusLine(line: string): ClinitekStatusStrip | null {
  const f = line.replace(/[\r\n]+$/, '').split(',');
  if (f.length < 13 || !/^\d+$/.test(f[0]!.trim())) return null;

  const sampleId = f[4]!.trim().toUpperCase();
  const readAt = parseStatusDateTime(f[1]!, f[2]!);
  // completedAt in the connector's YYYYMMDDHHMMSS form (seconds always 00).
  const completedAt = readAt
    ? `${readAt.getFullYear()}${pad2(readAt.getMonth() + 1)}${pad2(readAt.getDate())}${pad2(readAt.getHours())}${pad2(readAt.getMinutes())}00`
    : null;

  const strip: ClinitekStatusStrip = {
    runNo: f[0]!.trim(),
    sampleId,
    readAt,
    strip: (f[9] ?? '').trim(),
    error: null,
    results: [],
  };

  // Strip-read error: field 12 carries "E<n>" instead of the first test code.
  const first = (f[12] ?? '').trim();
  if (/^E\d+$/i.test(first)) {
    strip.error = first.toUpperCase();
    return strip;
  }

  // code, value, flag triplets until the first empty code (trailing commas).
  // A code with an empty value is skipped but does not stop the scan.
  for (let i = 12; i + 1 < f.length; i += 3) {
    const testCode = f[i]!.trim();
    if (!testCode) break;
    const value = (f[i + 1] ?? '').trim();
    if (!value) continue;
    strip.results.push({
      sampleId,
      testCode,
      value,
      abnormalFlag: (f[i + 2] ?? '').trim() === '*' ? 'A' : null,
      status: 'F',
      completedAt,
      instrument: 'CLINITEK Status+',
    });
  }

  return strip;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
