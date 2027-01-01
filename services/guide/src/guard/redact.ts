/**
 * Redaction of personal data before any model sees a person's words, and before anything is stored (P10-SEC2; Phase 0
 * §8.6). Runs in the cell, by rules: identity card, passport, phone, e-mail, bank account and card numbers, tax ids,
 * dates of birth, and names a person gives. Each is replaced by a placeholder of its kind, and the report says how many
 * of each kind were replaced, never what they were.
 *
 * Rules, not a model: they miss what they do not describe, and they also remove some numbers that were not personal
 * (an 8-digit file number). Removing too much costs an answer a detail; removing too little would send personal data on.
 * The lists of context words are PROPOSED (P10-PV9).
 */
export interface Redaction {
  text: string;
  found: Record<string, number>;
}

const ARABIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9\uFF10-\uFF19]/g;
/** Arabic-Indic, Persian and full-width digits as ASCII, one code unit for one, so positions do not move (S10-3). */
export function asciiDigits(s: string): string {
  return s.replace(ARABIC_DIGITS, (d) => String((d.charCodeAt(0) & 0xf) % 10));
}

const ID_CONTEXT = /(cin|c\.i\.n|carte d['’ ]?identit[ée]|identity card|id card|national id|بطاقة التعريف|ب\.ت\.و|بطاقة تعريف|رقم الهوية|carta|ta3rif|ta3rifa)/i;
const PASSPORT_CONTEXT = /(passeport|passport|جواز|باسبور|passbor|paspor)/i;
export const BIRTH_CONTEXT = /(n[ée]e? le|date de naissance|born on|date of birth|birthday|مولود|مولودة|تاريخ الولادة|تاريخ الميلاد|mawloud|mouloud)/i;
const NAME_INTRO = /(je m['’ ]?appelle|mon nom est|mon nom c['’ ]?est|my name is|i am called|انا اسمي|اسمي|إسمي|ana esmi|esmi|ismi)\s+/;

/** Words that end a name: "my name is Sami and I…" keeps "and I". */
const NAME_ENDS = new Set(['and', 'et', 'w', 'wa', 'و', 'but', 'mais', 'i', 'je', 'j', 'nheb', 'n7eb', 'نحب', 'أريد', 'اريد', 'want', 'need', 'veux']);

type Rule = { kind: string; re: RegExp; test?: (match: string, before: string) => boolean };

const digitsOf = (s: string) => s.replace(/\D/g, '');

function luhn(d: string): boolean {
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let x = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { x *= 2; if (x > 9) x -= 9; }
    sum += x;
  }
  return sum % 10 === 0;
}

// Order matters: the longer and more specific patterns first. A replaced span is not looked at again.
const RULES: Rule[] = [
  { kind: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { kind: 'bank-account', re: /\bTN\s?\d{2}(?:[\s-]?\d){20}\b/gi },
  { kind: 'bank-account', re: /(?<![\d])(?:\d[\s-]?){19}\d(?![\d])/g, test: (m) => digitsOf(m).length === 20 },
  { kind: 'card', re: /(?<![\d])(?:\d[\s-]?){12,18}\d(?![\d])/g, test: (m) => luhn(digitsOf(m)) },
  { kind: 'tax-id', re: /\b\d{7}\s?[A-Z]\s?\/?\s?[A-Z]\s?\/?\s?[A-Z]\s?\/?\s?\d{3}\b/g },
  { kind: 'phone', re: /(?:\+|00)\s?216[\s.-]?(?:\d[\s.-]?){7}\d\b/g },
  { kind: 'passport', re: /\b[A-Z]{1,2}\s?\d{6,8}\b/gi, test: (_m, before) => PASSPORT_CONTEXT.test(before) },
  { kind: 'date-of-birth', re: /\b\d{1,2}[/.-]\d{1,2}[/.-](?:19|20)\d{2}\b|\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g, test: (_m, before) => BIRTH_CONTEXT.test(before) },
  // Any other run of nine digits or more (an account, a file or a card number that failed its checksum).
  { kind: 'number', re: /(?<![\d])(?:\d[\s.-]?){8,}\d(?![\d])/g },
  // Eight digits: a national identity card after its words, a phone number when it starts like one, else a number.
  { kind: 'national-id', re: /(?<![\d])\d{8}(?![\d])/g, test: (_m, before) => ID_CONTEXT.test(before) },
  { kind: 'phone', re: /(?<![\d])[234579]\d(?:[\s.-]?\d){6}(?![\d])/g },
  { kind: 'number', re: /(?<![\d])(?:\d[\s.-]?){7}\d(?![\d])/g },
];

const PLACEHOLDER = (kind: string) => `[${kind}]`;

export function redact(input: string): Redaction {
  const found: Record<string, number> = {};
  const note = (kind: string) => { found[kind] = (found[kind] ?? 0) + 1; };
  let text = asciiDigits(input.normalize('NFC'));

  // Names a person gives: up to three words after "my name is" and its equivalents, ending at a joining word.
  text = text.replace(new RegExp(`${NAME_INTRO.source}((?:[\\p{L}\\p{N}'’-]+)(?:\\s+[\\p{L}\\p{N}'’-]+){0,2})`, 'giu'), (_m, intro: string, words: string) => {
    const all = words.split(/\s+/);
    const end = all.findIndex((w, i) => i > 0 && NAME_ENDS.has(w.toLowerCase()));
    const rest = end > 0 ? ` ${all.slice(end).join(' ')}` : '';
    note('name');
    return `${intro} ${PLACEHOLDER('name')}${rest}`;
  });

  for (const rule of RULES) {
    text = text.replace(rule.re, (m: string, ...rest: unknown[]) => {
      const offset = rest.find((x) => typeof x === 'number') as number;
      if (m.includes('[')) return m;
      const before = text.slice(Math.max(0, offset - 40), offset);
      if (rule.test && !rule.test(m, before)) return m;
      note(rule.kind);
      return PLACEHOLDER(rule.kind);
    });
  }
  return { text, found };
}

/** Every kind a redactor replaces, this one's and the notices' (notice-redact.ts). */
export const KINDS = ['name', 'email', 'bank-account', 'card', 'tax-id', 'phone', 'passport', 'date-of-birth', 'national-id', 'number', 'address', 'reference', 'place-of-birth'] as const;
const PLACEHOLDERS = new RegExp(`\\[(?:${KINDS.join('|')})\\]`, 'g');

/** The text without the redactor's placeholders, for retrieval: "[phone]" is not a word the person asked about. */
export function withoutPlaceholders(text: string): string {
  return text.replace(PLACEHOLDERS, ' ').replace(/\s{2,}/g, ' ').trim();
}
