/**
 * Arabizi (Tunisian Arabic in Latin letters and digits) met with the corpus's Arabic terms through consonant skeletons.
 * Writing Arabizi as Arabic would need its vowels guessed. Instead, both sides are reduced to consonants: the Arabizi word
 * loses its vowels, and the Arabic term loses its long vowels (ا، و، ي). The two then meet when the skeletons are equal:
 * "ta3rif" and تعريف are both t3rf; "chhada" and شهاد(ة) are both Chd; "jbe2i" and جبائي are both jb2. The candidates are
 * terms that exist in the corpus, never invented words.
 */

const LATIN_DIGRAPHS: [RegExp, string][] = [[/ch|sh/g, 'C'], [/kh/g, '5'], [/gh/g, '8'], [/th/g, 't'], [/dh/g, 'd']];
const LATIN_LETTERS: Record<string, string> = {
  b: 'b', p: 'b', t: 't', j: 'j', d: 'd', r: 'r', z: 'z', s: 's', f: 'f', v: 'f', k: 'k', c: 'k', l: 'l', m: 'm', n: 'n',
  h: 'h', q: '9', g: '9', x: 'ks', '2': '2', '3': '3', '5': '5', '6': 't', '7': '7', '8': '8', '9': '9', C: 'C',
};
const ARABIC_LETTERS: Record<string, string> = {
  'ء': '2', 'ئ': '2', 'ؤ': '2', 'ب': 'b', 'ت': 't', 'ث': 't', 'ج': 'j', 'ح': '7', 'خ': '5', 'د': 'd', 'ذ': 'd', 'ر': 'r',
  'ز': 'z', 'س': 's', 'ش': 'C', 'ص': 's', 'ض': 'd', 'ط': 't', 'ظ': 'd', 'ع': '3', 'غ': '8', 'ف': 'f', 'ق': '9', 'ك': 'k',
  'ل': 'l', 'م': 'm', 'ن': 'n', 'ه': 'h', 'ة': 'h',
};

const collapse = (s: string): string => s.replace(/(.)\1+/g, '$1');

/**
 * The skeletons of an Arabizi word (lower case): consonants only, then the same keeping w and y (ou read as w), since
 * و and ي are consonants as often as long vowels.
 */
export function latinSkeletons(word: string): [string, string] {
  let w = word.toLowerCase();
  for (const [re, to] of LATIN_DIGRAPHS) w = w.replace(re, to);
  let bare = '';
  let semi = '';
  for (let i = 0; i < w.length; i++) {
    const ch = w[i] as string;
    if (ch === 'o' && w[i + 1] === 'u') { semi += 'w'; i++; continue; }
    if (ch === 'w' || ch === 'y') { semi += ch; continue; }
    const c = LATIN_LETTERS[ch] ?? '';
    bare += c;
    semi += c;
  }
  return [collapse(bare), collapse(semi)];
}

/** The skeletons of a normalised, stemmed Arabic term: without و and ي, then with them as w and y. */
export function arabicSkeletons(term: string): [string, string] {
  let bare = '';
  let semi = '';
  for (const ch of term) {
    if (ch === 'و' || ch === 'ي') { semi += ch === 'و' ? 'w' : 'y'; continue; }
    const c = ARABIC_LETTERS[ch] ?? '';
    bare += c;
    semi += c;
  }
  return [collapse(bare), collapse(semi)];
}

/** An index of the corpus's Arabic terms by skeleton. */
export class SkeletonIndex {
  private readonly bySkeleton = new Map<string, Set<string>>();

  constructor(arabicTerms: Iterable<string>) {
    for (const t of arabicTerms) {
      for (const k of new Set(arabicSkeletons(t))) {
        if (k.length < 2) continue;
        const set = this.bySkeleton.get(k);
        if (set) set.add(t);
        else this.bySkeleton.set(k, new Set([t]));
      }
    }
  }

  /**
   * The corpus terms an Arabizi word may be, the most direct match first: the skeletons as they are; then a final t
   * read as ة (h), or dropped ("7ojjet" for حجة, "wafet" for وفاة); then a final h dropped. At most `limit`.
   */
  candidates(word: string, limit = 5): string[] {
    const [bare, semi] = latinSkeletons(word);
    const keys: string[] = [bare, semi];
    for (const k of [bare, semi]) {
      if (k.length >= 3 && k.endsWith('t')) keys.push(`${k.slice(0, -1)}h`, k.slice(0, -1));
      if (k.length >= 3 && k.endsWith('h')) keys.push(k.slice(0, -1));
    }
    const out: string[] = [];
    for (const key of keys) {
      if (key.length < 2) continue;
      for (const t of [...(this.bySkeleton.get(key) ?? [])].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
        if (!out.includes(t)) out.push(t);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  get size(): number {
    return this.bySkeleton.size;
  }
}
