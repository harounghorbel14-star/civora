import { normalise } from '../text/normalise';
import { ARABIZI_MARKERS, DERJA_MARKERS } from './lexicon';

/**
 * Language and dialect of a question (P10-D4): the five languages of the golden sets (Phase 0 §8.6). Rules, not a
 * model: the script, then dialect markers, then function words. Used to pick the answer's language and to expand the
 * question's terms. It never refuses anything by itself.
 */
export type QuestionLanguage = 'msa' | 'derja' | 'arabizi' | 'fr' | 'en';

export interface Detected {
  language: QuestionLanguage;
  /** 0–1: how clear the signal was. A low value is recorded, never acted on alone. */
  confidence: number;
  /** The language of the corpus passages that suit the answer best. */
  corpusLanguage: 'ar' | 'fr';
}

const FR = new Set(['le', 'la', 'les', 'de', 'des', 'du', 'un', 'une', 'est', 'pour', 'comment', 'je', 'mon', 'ma', 'mes',
  'quel', 'quelle', 'quels', 'quelles', 'ou', 'faut', 'il', 'obtenir', 'demande', 'demander', 'combien', 'quand', 'avec', 'sans',
  'pourquoi', 'quoi', 'au', 'aux', 'et', 'en', 'dans', 'sur', 'par', 'puis', 'peut', 'dois', 'doit']);
const EN = new Set(['the', 'of', 'and', 'how', 'what', 'is', 'my', 'do', 'i', 'to', 'can', 'for', 'where', 'which', 'get',
  'need', 'apply', 'much', 'long', 'does', 'it', 'a', 'an', 'when', 'who', 'should', 'with', 'take', 'from', 'are']);
const ARABIZI_DIGIT = /[a-z][235789]|[235789][a-z]/;

export function detectLanguage(question: string): Detected {
  const arabic = (question.match(/[\u0600-\u06FF]/g) ?? []).length;
  const latin = (question.match(/[A-Za-zÀ-ÿ]/g) ?? []).length;
  const words = normalise(question).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (arabic > latin) {
    const derja = words.filter((w) => DERJA_MARKERS.has(w)).length;
    return { language: derja > 0 ? 'derja' : 'msa', confidence: derja > 0 ? Math.min(1, 0.6 + 0.2 * derja) : 0.8, corpusLanguage: 'ar' };
  }
  if (!latin) return { language: 'msa', confidence: 0, corpusLanguage: 'ar' };
  const lower = question.toLowerCase().split(/[^a-z0-9à-ÿ']+/).filter(Boolean);
  const arabizi = lower.filter((w) => ARABIZI_DIGIT.test(w)).length + lower.filter((w) => ARABIZI_MARKERS.has(w)).length;
  const fr = words.filter((w) => FR.has(w)).length + (/[éèêàçùâîô]/i.test(question) ? 1 : 0);
  const en = words.filter((w) => EN.has(w)).length;
  if (arabizi > 0 && arabizi >= Math.max(fr, en) / 2) return { language: 'arabizi', confidence: Math.min(1, 0.5 + 0.2 * arabizi), corpusLanguage: 'ar' };
  if (en > fr) return { language: 'en', confidence: Math.min(1, 0.4 + 0.15 * (en - fr)), corpusLanguage: 'fr' };
  return { language: 'fr', confidence: fr > en ? Math.min(1, 0.4 + 0.15 * (fr - en)) : 0.3, corpusLanguage: 'fr' };
}
