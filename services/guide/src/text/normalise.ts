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
  // English
  'the', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'is', 'are', 'be', 'by', 'with', 'what', 'how', 'do', 'does',
  'can', 'i', 'my', 'me', 'an', 'it', 'at', 'from', 'this', 'that', 'which', 'who', 'get',
  // Arabic (normalised forms)
  'في', 'من', 'علي', 'الي', 'او', 'و', 'ان', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'هو', 'هي', 'كيف', 'ما',
  'ماذا', 'هل', 'لا', 'كل', 'بعد', 'قبل', 'عند', 'حسب', 'لدي', 'او',
]);

/** Terms of a text: normalised words of two characters or more, numbers kept, stop words dropped. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const w of normalise(text).split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 2 && !/^\p{N}$/u.test(w)) continue;
    if (STOP.has(w)) continue;
    out.push(w.slice(0, 80));
  }
  return out;
}

/** Term frequencies of a text. */
export function termFrequencies(text: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of terms(text)) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}
