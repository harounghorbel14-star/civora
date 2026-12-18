/**
 * A SIMULATED university's diplomas in the Workspace and the citizen's wallet (Phase 9 week 6; P9-API2, P9-F4;
 * docs/phase-9/09). The university's staff send a CSV file of diplomas, a second member of staff approves it, every
 * diploma is signed and gets a one-time collection code; the graduate collects it with that code. The core decides who
 * may do what (Cedar ED1 to ED4, FED1, FED2, PROPOSED pending Q9-3) and checks every row again; these helpers read the
 * file and the core's answers defensively. Synthetic data only.
 */

/** The diploma's columns, in the order of the template (PROPOSED claims, PV-23). */
export const DIPLOMA_COLUMNS = ['given_name', 'family_name', 'birth_date', 'degree_level', 'degree_title', 'field_of_study', 'award_date', 'diploma_number', 'honours'] as const;
export const REQUIRED_COLUMNS = DIPLOMA_COLUMNS.filter((c) => c !== 'honours');
/** PV-22: at most 2,000 rows a batch; the file itself at most 1 MiB (the core's and the gateway's limit). */
export const MAX_ROWS = 2000;
export const MAX_FILE_BYTES = 1_048_576;
export const DEGREE_LEVELS = ['licence', 'master', 'ingenieur', 'doctorat'] as const;
export const HONOURS = ['passable', 'assez-bien', 'bien', 'tres-bien'] as const;
export const REJECT_REASONS = ['errors-in-rows', 'not-ours', 'sent-twice', 'other'] as const;
export const REVOKE_REASONS = ['issued-in-error', 'data-changed', 'fraud'] as const;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type CsvRead =
  | { ok: true; rows: Record<string, string>[] }
  | { ok: false; error: 'empty' | 'malformed' | 'too-many-rows' | 'columns'; unknown?: string[]; missing?: string[] };

/** RFC 4180 records (quotes, doubled quotes, line breaks in quotes), with `,` or `;` (a spreadsheet in French saves `;`). */
export function csvRecords(text: string): string[][] | null {
  const src = text.replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = !firstLine.includes(',') && firstLine.includes(';') ? ';' : ',';
  const out: string[][] = [];
  let rec: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"') {
      if (field !== '') return null; // a quote inside an unquoted field
      quoted = true; i++; continue;
    }
    if (c === sep) { rec.push(field); field = ''; i++; continue; }
    if (c === '\r' || c === '\n') {
      rec.push(field); field = '';
      out.push(rec); rec = [];
      i += c === '\r' && src[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += c; i++;
  }
  if (quoted) return null;
  if (field !== '' || rec.length) { rec.push(field); out.push(rec); }
  return out.filter((r) => !(r.length === 1 && r[0]!.trim() === ''));
}

/**
 * The rows of a diploma file: a header of the diploma's column names (any order; `honours` may be left out), one line
 * per diploma. Values are trimmed; an empty `honours` is left out. The core checks every value (diplomaProblems).
 */
export function diplomaRowsFromCsv(text: string): CsvRead {
  const recs = csvRecords(text);
  if (recs === null) return { ok: false, error: 'malformed' };
  if (recs.length < 2) return { ok: false, error: 'empty' };
  const header = recs[0]!.map((h) => h.trim().toLowerCase());
  const known = new Set<string>(DIPLOMA_COLUMNS);
  const unknown = header.filter((h) => !known.has(h)).map((h) => h.slice(0, 40));
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (unknown.length || missing.length || new Set(header).size !== header.length) return { ok: false, error: 'columns', unknown, missing };
  if (recs.length - 1 > MAX_ROWS) return { ok: false, error: 'too-many-rows' };
  const rows: Record<string, string>[] = [];
  for (const r of recs.slice(1)) {
    if (r.length !== header.length) return { ok: false, error: 'malformed' };
    const row: Record<string, string> = {};
    header.forEach((h, i) => {
      const v = r[i]!.trim();
      if (!(h === 'honours' && v === '')) row[h] = v;
    });
    rows.push(row);
  }
  return { ok: true, rows };
}

/** A cell of a CSV file this site writes: quoted, and never read as a formula by a spreadsheet (OWASP CSV injection). */
export function csvCell(v: string | number): string {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export interface IssuedCode { diploma: string; row: number; diplomaNumber: string; code: string }

/** The collection codes as a CSV file for the university to give each graduate theirs (only once: they are not kept). */
export function codesCsv(codes: IssuedCode[]): string {
  const lines = [['row', 'diploma_number', 'collection_code'].map(csvCell).join(',')];
  for (const c of [...codes].sort((a, b) => a.row - b.row)) lines.push([c.row, c.diplomaNumber, c.code].map(csvCell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** The template a university fills in (the column names, one synthetic example). */
export function templateCsv(): string {
  return `${DIPLOMA_COLUMNS.join(',')}\r\nAmira,Ben Salah,2001-03-14,licence,Licence fondamentale en informatique,Informatique,2026-07-01,SIM-2026-00001,bien\r\n`;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const uuid = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const CODE = /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/;
const NUMBER = /^[A-Z0-9][A-Z0-9/-]{3,39}$/;
const BATCH_STATES = ['prepared', 'approved', 'issued', 'rejected'] as const;
const DIPLOMA_STATES = ['prepared', 'signing', 'valid', 'suspended', 'revoked'] as const;

export interface IssuerView {
  id: string; name: Record<string, string>; simulated: boolean;
  may: { prepare: boolean; view: boolean; approve: boolean; revoke: boolean }; maxBatchRows: number;
}
export function issuerViewOf(body: unknown): IssuerView | null {
  if (!isObj(body) || !isObj(body.issuer) || !isObj(body.you) || !isObj(body.you.may)) return null;
  const i = body.issuer, may = body.you.may;
  const id = str(i.id);
  if (!id || !isObj(i.name) || i.simulated !== true) return null;
  const name: Record<string, string> = {};
  for (const l of ['ar', 'fr', 'en']) if (typeof i.name[l] === 'string') name[l] = i.name[l] as string;
  const rows = isObj(i.issuance) ? count(i.issuance.maxBatchRows) : null;
  return { id, name, simulated: true, may: { prepare: may.prepare === true, view: may.view === true, approve: may.approve === true, revoke: may.revoke === true }, maxBatchRows: rows ?? MAX_ROWS };
}

export interface Batch {
  id: string; status: (typeof BATCH_STATES)[number]; rows: number; preparedBy: string; preparedAt: string; decidedAt: string | null;
  issuedAt: string | null; rejectReason: string | null; issued: number | null; collected: number | null; revoked: number | null;
}
function batchOf1(b: unknown): Batch | null {
  if (!isObj(b)) return null;
  const id = uuid(b.id), status = str(b.status), rows = count(b.rows), preparedBy = uuid(b.preparedBy), preparedAt = iso(b.preparedAt);
  if (!id || !status || !(BATCH_STATES as readonly string[]).includes(status) || rows === null || !preparedBy || !preparedAt) return null;
  return { id, status: status as Batch['status'], rows, preparedBy, preparedAt, decidedAt: iso(b.decidedAt), issuedAt: iso(b.issuedAt),
    rejectReason: (REJECT_REASONS as readonly unknown[]).includes(b.rejectReason) ? (b.rejectReason as string) : null,
    issued: count(b.issued), collected: count(b.collected), revoked: count(b.revoked) };
}
export function batchesOf(body: unknown): Batch[] | null {
  if (!isObj(body) || !Array.isArray(body.batches)) return null;
  return body.batches.map(batchOf1).filter((b): b is Batch => b !== null);
}

export interface BatchDiploma {
  id: string; row: number; diplomaNumber: string; claims: Record<string, string>; status: (typeof DIPLOMA_STATES)[number];
  statusReason: string | null; collected: boolean;
}
export interface BatchDetail extends Batch { mayDecide: boolean; mayChangeStatus: boolean; diplomas: BatchDiploma[] }
export function batchDetailOf(body: unknown): BatchDetail | null {
  const b = batchOf1(body);
  if (!b || !isObj(body) || !isObj(body.you) || !Array.isArray(body.diplomas)) return null;
  const diplomas: BatchDiploma[] = [];
  for (const d of body.diplomas) {
    if (!isObj(d) || !isObj(d.claims)) continue;
    const id = uuid(d.id), row = count(d.row), n = str(d.diplomaNumber), status = str(d.status);
    if (!id || row === null || !n || !NUMBER.test(n) || !status || !(DIPLOMA_STATES as readonly string[]).includes(status)) continue;
    const claims: Record<string, string> = {};
    for (const c of DIPLOMA_COLUMNS) if (typeof d.claims[c] === 'string') claims[c] = d.claims[c] as string;
    diplomas.push({ id, row, diplomaNumber: n, claims, status: status as BatchDiploma['status'], statusReason: str(d.statusReason), collected: d.collected === true });
  }
  return { ...b, mayDecide: body.you.mayDecide === true, mayChangeStatus: body.you.mayChangeStatus === true, diplomas };
}

/** The codes of an approval or a replacement, or null when the answer is not one. */
export function codesOf(body: unknown): IssuedCode[] | null {
  const list = isObj(body) && Array.isArray(body.codes) ? body.codes : isObj(body) && typeof body.code === 'string' ? [body] : null;
  if (!list) return null;
  const out: IssuedCode[] = [];
  for (const c of list) {
    if (!isObj(c)) return null;
    const diploma = uuid(c.diploma), row = count(c.row), n = str(c.diplomaNumber), code = str(c.code);
    if (!diploma || row === null || !n || !NUMBER.test(n) || !code || !CODE.test(code)) return null;
    out.push({ diploma, row, diplomaNumber: n, code });
  }
  return out;
}

/** Rows the core refused, as it listed them (row numbers and fixed text), for the page that sent the file. */
export interface RowProblems { row: number; problems: string[] }
export function rowProblemsOf(body: unknown): { rows: RowProblems[]; total: number } | null {
  if (!isObj(body) || !Array.isArray(body.rows)) return null;
  const rows: RowProblems[] = [];
  for (const r of body.rows.slice(0, 200)) {
    if (!isObj(r) || count(r.row) === null || !Array.isArray(r.problems)) continue;
    rows.push({ row: r.row as number, problems: r.problems.filter((p): p is string => typeof p === 'string').map((p) => p.slice(0, 200)).slice(0, 12) });
  }
  return { rows, total: count(body.rowsWithProblems) ?? rows.length };
}

export interface HeldDiploma {
  id: string; issuer: { id: string; name: Record<string, string>; simulated: boolean }; claims: Record<string, string>;
  status: 'valid' | 'suspended' | 'revoked'; issuedAt: string; collectedAt: string;
}
export function heldDiplomasOf(body: unknown): HeldDiploma[] {
  if (!isObj(body) || !Array.isArray(body.diplomas)) return [];
  const out: HeldDiploma[] = [];
  for (const d of body.diplomas) {
    if (!isObj(d) || !isObj(d.issuer) || !isObj(d.claims) || !isObj(d.issuer.name)) continue;
    const id = uuid(d.id), issuerId = str(d.issuer.id), status = str(d.status), issuedAt = iso(d.issuedAt), collectedAt = iso(d.collectedAt);
    if (!id || !issuerId || !status || !['valid', 'suspended', 'revoked'].includes(status) || !issuedAt || !collectedAt) continue;
    const claims: Record<string, string> = {};
    for (const c of DIPLOMA_COLUMNS) if (typeof d.claims[c] === 'string') claims[c] = d.claims[c] as string;
    const name: Record<string, string> = {};
    for (const l of ['ar', 'fr', 'en']) if (typeof d.issuer.name[l] === 'string') name[l] = d.issuer.name[l] as string;
    out.push({ id, issuer: { id: issuerId, name, simulated: d.issuer.simulated === true }, claims, status: status as HeldDiploma['status'], issuedAt, collectedAt });
  }
  return out;
}

/** The notice after sending a file, from the core's answer. */
export function sendNotice(status: number, code: string | null): string {
  if (status === 201) return 'diplomaBatchSent';
  if (status === 200) return 'diplomaBatchSame';
  if (status === 409) return 'diplomaBatchKeyReused';
  if (status === 422 && code === 'duplicate-diploma-numbers') return 'diplomaBatchDuplicates';
  if (status === 422 && code === 'too-many-rows') return 'diplomaBatchTooMany';
  if (status === 422) return 'diplomaBatchProblems';
  // The rows as JSON are larger than the CSV file: a file near 1 MiB can pass here and be refused by the core (1 MiB).
  if (status === 413) return 'diplomaFileTooLarge';
  if (status === 403 || status === 404) return 'diplomaNotAllowed';
  return 'diplomaUnavailable';
}

/** The notice after a decision or a status change, from the core's answer. */
export function decisionNotice(status: number, done: string): string {
  if (status === 200) return done;
  if (status === 403 || status === 404) return 'diplomaNotAllowed';
  if (status === 409) return 'diplomaConflict';
  if (status === 400) return 'diplomaInvalid';
  return 'diplomaUnavailable';
}
