import type { InstrumentResult } from '../../types.js';

// =============================================================================
// Immucor NEO Iris (blood bank) — result FILE parser.
//
// The NEO Iris does not talk on a socket here: it writes one text file per
// transmission onto a Windows share, and each file holds ASTM LIS2-A2 RECORDS
// (no E1381 framing, no checksums), CR-separated:
//
//   H|\^&|||NEO|||||LIS|||LIS2-A2|20261207103315
//   P|1
//   O|1|<sample id>||^^^ABDLONG2
//   R|1|^^^ABDLONG2|<reaction pattern>^<interpretation> |||||F||<op>^<op>||<ts>|<serial>^<plate>
//   L|1|N
//
// A file may carry several P/O/R groups. The sample id is O-3 (first
// component), upper-cased. The assay is R-3 component 4: ABDLONG2 is the ABO/RH
// grouping profile, 3_CELL the three-cell antibody screen. The value is the
// SECOND component of R-4 — the instrument's interpretation; the first
// component is the well reaction pattern ("---333--44-"), which is not filed.
//
//   ABDLONG2 "O RH+"     → ABO = O, RH = POSITIVE
//   ABDLONG2 "A"         → ABO = A filed alone, RH skipped (no RH given)
//   ABDLONG2 "B RH?"     → ABO = B filed alone, RH skipped (not determined)
//   ABDLONG2 "NTD" / ""  → nothing filed
//   3_CELL   "Negative"  → ABScr = NEGATIVE
//
// Anything not filed is returned in `skipped` with a reason, so the link can
// log it — a blood-bank result that silently does not reach HMIS is worse than
// one that visibly does not.
//
// The live analyzer's own timestamps are sometimes not zero-padded
// ("202612071:5:2 "); R-13 is passed through trimmed, as received.
// =============================================================================

/** The connector's codes for what a NEO Iris file can file. */
export const NEO_IRIS_CODES = { abo: 'ABO', rh: 'RH', antibodyScreen: 'ABScr' } as const;

const ABO_GROUPS = new Set(['A', 'B', 'AB', 'O']);
const RH_VALUES: Record<string, string> = { 'RH+': 'POSITIVE', 'RH-': 'NEGATIVE' };
const SCREEN_VALUES: Record<string, string> = { NEGATIVE: 'NEGATIVE', POSITIVE: 'POSITIVE' };
/** Interfaced assay (R-3 component 4, upper-cased) → how its interpretation is read. */
const ASSAYS: Record<string, 'grouping' | 'screen'> = { ABDLONG2: 'grouping', '3_CELL': 'screen' };

export interface NeoIrisSkip {
  sampleId: string;
  assay: string;
  interpretation: string;
  reason: string;
}

export interface NeoIrisFile {
  /** H-5 first component ("NEO"), or null. */
  sender: string | null;
  /** Number of R records in the file. */
  records: number;
  results: InstrumentResult[];
  skipped: NeoIrisSkip[];
}

interface Delimiters {
  field: string;
  component: string;
}

/** Read the delimiters from the H record ("H|\^&"), falling back to the defaults. */
function delimiters(header: string | undefined): Delimiters {
  return header && header.length >= 5 && header[0] === 'H'
    ? { field: header[1]!, component: header[3]! }
    : { field: '|', component: '^' };
}

export function parseNeoIrisFile(text: string): NeoIrisFile {
  const lines = text.split(/\r\n|\r|\n/).filter((l) => l.trim().length > 0);
  const d = delimiters(lines.find((l) => l[0] === 'H'));
  const out: NeoIrisFile = { sender: null, records: 0, results: [], skipped: [] };
  let sampleId = '';

  for (const line of lines) {
    const f = line.split(d.field);
    switch (line[0]) {
      case 'H':
        out.sender = (f[4] ?? '').split(d.component)[0]?.trim() || null;
        break;
      case 'O':
        sampleId = (f[2] ?? '').split(d.component)[0]!.trim().toUpperCase();
        break;
      case 'R': {
        out.records++;
        const assay = (f[2] ?? '').split(d.component)[3]?.trim() ?? '';
        const assayKey = assay.toUpperCase();
        const interpretation = ((f[3] ?? '').split(d.component)[1] ?? '').trim().replace(/\s+/g, ' ');
        const status = (f[8] ?? '').trim().toUpperCase();
        const skip = (reason: string) => out.skipped.push({ sampleId, assay, interpretation, reason });

        if (!sampleId) {
          skip('no sample id on the O record');
          break;
        }
        const kind = ASSAYS[assayKey];
        if (!kind) {
          skip('assay not interfaced');
          break;
        }
        if (status && status !== 'F' && status !== 'C') {
          skip(`result status "${status}" is not final`);
          break;
        }

        const base = {
          sampleId,
          status: status || null,
          completedAt: (f[12] ?? '').trim() || null,
          operator: (f[10] ?? '').split(d.component)[0]?.trim() || null,
          instrument: (f[13] ?? '').split(d.component)[0]?.trim() || null,
        };

        if (kind === 'screen') {
          const value = SCREEN_VALUES[interpretation.toUpperCase()];
          if (!value) {
            skip('antibody screen interpretation is not Negative / Positive');
            break;
          }
          out.results.push({ ...base, testCode: NEO_IRIS_CODES.antibodyScreen, value });
          break;
        }

        // Grouping: "<ABO> [<RH>]" — exactly one or two words.
        const [abo = '', rh = '', ...rest] = interpretation.toUpperCase().split(' ').filter(Boolean);
        if (!ABO_GROUPS.has(abo)) {
          skip(interpretation ? 'ABO group not determined' : 'empty interpretation');
          break;
        }
        if (rest.length) {
          skip('unexpected grouping interpretation');
          break;
        }
        out.results.push({ ...base, testCode: NEO_IRIS_CODES.abo, value: abo });
        if (!rh) {
          skip('no RH in the interpretation — ABO filed alone');
          break;
        }
        const rhValue = RH_VALUES[rh];
        if (!rhValue) {
          skip('RH not determined — ABO filed alone');
          break;
        }
        out.results.push({ ...base, testCode: NEO_IRIS_CODES.rh, value: rhValue });
        break;
      }
      default:
        break;
    }
  }
  return out;
}
