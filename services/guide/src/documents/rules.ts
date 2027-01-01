import { asciiDigits } from '../guard/redact';
import { phraseText } from '../guard/topics';
import { type DocumentType, type FieldSpec, type FieldKind, FIELDS, TYPE_WORDS } from './types';

const collapse = (s: string) => s.replace(/\s+/gu, ' ').trim();

/** The document as the reader works on it: composed letters, ASCII digits, no direction marks. */
export const clean = (s: string): string => asciiDigits(s.normalize('NFC')).replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '').replace(/\r\n?/g, '\n');

/** Two writings of the same value: letter case and spaces do not count, letters and accents do. */
export const same = (a: string, b: string): boolean => collapse(clean(a)).toLowerCase() === collapse(clean(b)).toLowerCase();

const MONTHS: string[][] = [
  ['janvier', 'january', 'جانفي', 'يناير'], ['février', 'fevrier', 'february', 'فيفري', 'فبراير'], ['mars', 'march', 'مارس'],
  ['avril', 'april', 'أفريل', 'افريل', 'أبريل'], ['mai', 'may', 'ماي', 'مايو'], ['juin', 'june', 'جوان', 'يونيو'],
  ['juillet', 'july', 'جويلية', 'يوليو'], ['août', 'aout', 'august', 'أوت', 'اوت', 'أغسطس'], ['septembre', 'september', 'سبتمبر'],
  ['octobre', 'october', 'أكتوبر', 'اكتوبر'], ['novembre', 'november', 'نوفمبر'], ['décembre', 'decembre', 'december', 'ديسمبر'],
];
const MONTH = new Map(MONTHS.flatMap((ms, i) => ms.map((m) => [m, i + 1] as const)));
const DATE = new RegExp(
  `(?<!\\d)(?:(\\d{4})-(\\d{2})-(\\d{2})|(\\d{1,2})\\s?[/.-]\\s?(\\d{1,2})\\s?[/.-]\\s?(\\d{4})|(\\d{1,2})(?:er|st|nd|rd|th)?\\s+(${[...MONTH.keys()].join('|')})\\s+(\\d{4}))(?!\\d)`, 'giu');

/** Every date written in a text, as YYYY-MM-DD; the day comes before the month, and an impossible date is not one. */
export function dates(text: string): string[] {
  const out: string[] = [];
  for (const m of clean(text).matchAll(DATE)) {
    const [y, mo, d] = m[1] ? [+m[1], +m[2]!, +m[3]!] : m[4] ? [+m[6]!, +m[5]!, +m[4]] : [+m[9]!, MONTH.get(m[8]!.toLowerCase())!, +m[7]!];
    const t = new Date(Date.UTC(y, mo - 1, d));
    if (y >= 1900 && y <= 2100 && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d) out.push(t.toISOString().slice(0, 10));
  }
  return out;
}

/** The value in the form of its kind, or null when it does not have that form. */
export function normaliseValue(raw: string, kind: FieldKind, pattern?: RegExp): string | null {
  const v = collapse(clean(raw)).replace(/^[\s:：.,;،-]+|[\s:：,;،.-]+$/gu, '');
  if (!v) return null;
  if (kind === 'date') {
    const ds = [...new Set(dates(v))];
    return ds.length === 1 ? ds[0]! : null;
  }
  if (kind === 'year-range') {
    const m = /(?<!\d)(20\d{2})\s*[-/–]\s*(20\d{2})(?!\d)/.exec(v);
    return m && +m[2]! === +m[1]! + 1 ? `${m[1]}-${m[2]}` : null;
  }
  if (kind === 'code') {
    const c = v.replace(/\s/g, '').toUpperCase();
    return pattern!.test(c) ? c : null;
  }
  if (v.length > 200) return null;
  // A name has letters and no digits; an address or a town has at least letters.
  return (kind === 'name' ? /^[^\d]*\p{L}{2}[^\d]*$/u : /\p{L}{2}/u).test(v) ? v : null;
}

/** Whether the document itself holds the value: what a model proposes and the document does not hold is dropped. */
export function holds(text: string, value: string, kind: FieldKind): boolean {
  const t = collapse(clean(text)).toLowerCase();
  if (kind === 'date') return dates(t).includes(value);
  const compact = kind === 'code' || kind === 'year-range';
  const chars = Array.from(value.toLowerCase().replace(/\s/g, compact ? '' : ' '));
  const esc = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const body = compact ? chars.map((c) => (c === '-' ? '\\s?[-/–]\\s?' : esc(c))).join('\\s?') : esc(chars.join(''));
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, 'u').test(t);
}

/** The kind of document its own words name, or null when they name none, or more than one. */
export function typeByRules(text: string): Exclude<DocumentType, 'other'> | null {
  const t = phraseText(clean(text));
  const named = (Object.keys(TYPE_WORDS) as Exclude<DocumentType, 'other'>[]).filter((k) => TYPE_WORDS[k].some((w) => t.includes(phraseText(w))));
  return named.length === 1 ? named[0]! : null;
}

const HEALTH = [
  'certificat medical', 'dossier medical', 'ordonnance medicale', 'compte rendu medical', 'analyses medicales', 'diagnostic', 'groupe sanguin', 'hospitalisation', 'traitement prescrit',
  'شهادة طبية', 'ملف طبي', 'وصفة طبية', 'تقرير طبي', 'تحاليل طبية', 'تشخيص', 'فصيلة الدم',
  'medical certificate', 'medical record', 'medical report', 'prescription', 'diagnosis', 'blood type',
].map(phraseText);

/** Whether the text looks like health data: in no AI flow (T0; Phase 2 doc 12 §12.3). A word list: it refuses too much rather than too little, and it can miss. */
export const healthSuspected = (text: string): boolean => {
  const t = phraseText(clean(text));
  return HEALTH.some((p) => t.includes(p));
};

const fold = (s: string) => clean(s).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').replace(/[’`]/g, '\'');

/**
 * The values written after a field's label: on the same line or cell, or alone on the next one. The longest label of
 * any field wins, so "nom du père" is never read as "nom". More than one distinct value is returned as it is: the
 * caller does not choose.
 */
export function valuesByRules(text: string, type: DocumentType): Map<string, string[]> {
  const specs = FIELDS[type];
  const labels = specs.flatMap((f) => f.labels.map((l) => ({ f, l: fold(l) }))).sort((a, b) => b.l.length - a.l.length);
  const cells = clean(text).split(/\n|\t|\s{3,}|\s*\|\s*/u).map((c) => c.trim()).filter(Boolean);
  const labelled = (cell: string): { f: FieldSpec; rest: string } | null => {
    const c = fold(cell);
    // fold() keeps one character for each composed character of these scripts, so a position in one is a position in the other.
    const hit = labels.find(({ l }) => c.startsWith(l) && !/^[\p{L}\p{N}]/u.test(c.slice(l.length)));
    if (!hit || c.length !== cell.length) return null;
    const rest = cell.slice(hit.l.length);
    // "Prénom usuel : X" is another label than "Prénom". A date or a code may follow its label without a colon, because
    // its form is checked; a name may not.
    const colon = /^\s*[:：]/u.test(rest);
    if (rest && !colon && (/[:：]/u.test(rest) || hit.f.kind === 'name' || hit.f.kind === 'text')) return null;
    return { f: hit.f, rest: rest.replace(/^[\s:：.]+/u, '') };
  };
  const out = new Map<string, string[]>();
  cells.forEach((cell, i) => {
    const hit = labelled(cell);
    if (!hit) return;
    const next = cells[i + 1];
    const raw = hit.rest || (next && !labelled(next) ? next : '');
    const v = normaliseValue(raw, hit.f.kind, hit.f.pattern);
    if (!v) return;
    const seen = out.get(hit.f.name) ?? [];
    if (!seen.some((x) => same(x, v))) out.set(hit.f.name, [...seen, v]);
  });
  return out;
}
