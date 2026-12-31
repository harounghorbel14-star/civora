/**
 * Text normalisation and terms for BM25 (P10-D2). The same rules as the directory's search (Phase 5, P5-A3: its SQL
 * normalise function), written again here because the guide shares no code or schema with the core (ADR-001):
 *   - lower case; Arabic diacritics (U+064B..U+0652) and tatweel (U+0640) removed;
 *   - alef forms to bare alef, taa marbuta to haa, alef maqsura to yaa; French accents folded;
 *   - the definite article and the prefixes joined to it (وال، بال، كال، فال، لل، ال) removed at the start of a word
 *     when at least two letters remain.
 * normalise.test.ts checks the two agree on the directory's own examples.
 */
const DIACRITICS = /[\u064B-\u0652\u0640]/g;
const FOLD: Record<string, string> = {
  'أ': 'ا', 'إ': 'ا', 'آ': 'ا', 'ٱ': 'ا', 'ة': 'ه', 'ى': 'ي',
  'à': 'a', 'â': 'a', 'ä': 'a', 'é': 'e', 'è': 'e', 'ê': 'e', 'ë': 'e', 'î': 'i', 'ï': 'i', 'ô': 'o', 'ö': 'o',
  'ù': 'u', 'û': 'u', 'ü': 'u', 'ç': 'c',
};
const FOLD_RE = new RegExp(`[${Object.keys(FOLD).join('')}]`, 'g');
const ARTICLE = /(^|[^\p{L}\p{N}])(وال|بال|كال|فال|لل|ال)([\p{L}\p{N}]{2,})/gu;

export function normalise(text: string): string {
  return text.toLowerCase().replace(DIACRITICS, '').replace(FOLD_RE, (c) => FOLD[c] ?? c).replace(ARTICLE, '$1$3');
}

/** Words too common to help ranking, after normalisation. Kept short on purpose: a missing stop word costs little. */
const STOP = new Set([
  // French
  'le', 'la', 'les', 'de', 'des', 'du', 'un', 'une', 'et', 'ou', 'en', 'au', 'aux', 'a', 'est', 'sont', 'pour', 'par',
  'sur', 'dans', 'avec', 'que', 'qui', 'quoi', 'ce', 'cet', 'cette', 'ces', 'son', 'sa', 'ses', 'se', 'ne', 'pas', 'il',
  'elle', 'on', 'je', 'j', 'l', 'd', 'qu', 's', 'n', 'c', 'y', 'mon', 'ma', 'mes', 'votre', 'vos', 'comment', 'faire',
  'quel', 'quels', 'quelle', 'quelles', 'pourquoi', 'dont', 'si', 'nous', 'vous', 'leur', 'leurs',
  // English
  'the', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'is', 'are', 'be', 'by', 'with', 'what', 'how', 'do', 'does',
  'can', 'i', 'my', 'me', 'an', 'it', 'at', 'from', 'this', 'that', 'which', 'who', 'get',
  // Arabic (normalised forms)
  'في', 'من', 'علي', 'الي', 'او', 'و', 'ان', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'هو', 'هي', 'كيف', 'ما',
  'ماذا', 'هل', 'لا', 'كل', 'بعد', 'قبل', 'عند', 'حسب', 'لدي', 'او',
]);

/**
 * The term analyser's version. Stored with every indexed source: a source indexed with another version is indexed again
 * even when its content has not changed (store.ts).
 *   v1  normalised words (work package 2);
 *   v2  v1 with light stemming (work package 3): see `stem`.
 */
export const ANALYSER = 'v2';

const ARABIC = /^[\u0621-\u064A]+$/;
const LATIN = /^[a-z]+$/;

/**
 * Light stemming, the same for the corpus and for questions, so that singular and plural, or a word with and without a
 * pronoun, meet. Deliberately small (no dictionary): a rule that collapses two unrelated words costs a little ranking,
 * which BM25 and the re-ranker absorb; a missed plural costs a whole match.
 *   Latin:  a final -s or -x after four letters or more (certificats -> certificat, impots -> impot); not -ss.
 *   Arabic: a leading conjunction or preposition joined without the article (و، ف، ب، ل، ك: لشهادة) before five
 *           letters or more; then a final ات، ون، ين before three letters or more;
 *           then a final ه (taa marbuta after normalisation, or a pronoun) before three letters or more.
 */
export function stem(w: string): string {
  if (LATIN.test(w)) return w.length > 4 && /[sx]$/.test(w) && !w.endsWith('ss') ? w.slice(0, -1) : w;
  if (!ARABIC.test(w)) return w;
  let x = w;
  if (x.length >= 6 && /^[وفبلك]/.test(x)) x = x.slice(1);
  if (x.length >= 5 && /(ات|ون|ين)$/.test(x)) x = x.slice(0, -2);
  if (x.length >= 4 && x.endsWith('ه')) x = x.slice(0, -1);
  return x;
}

/** The normalised words of a text, before stop words and stemming. */
export function words(text: string): string[] {
  return normalise(text).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 || /^\p{N}$/u.test(w));
}

export const isStopWord = (w: string): boolean => STOP.has(w);

/** Terms of a text: normalised words of two characters or more, numbers kept, stop words dropped, stemmed. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const w of words(text)) {
    if (STOP.has(w)) continue;
    out.push(stem(w).slice(0, 80));
  }
  return out;
}

/** Term frequencies of a text. */
export function termFrequencies(text: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of terms(text)) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}
