import type { Section } from '../corpus/chunker';
import { isStopWord, stem, terms, words } from '../text/normalise';
import { SkeletonIndex } from './arabizi';
import { type Detected, detectLanguage } from './language';
import { DERJA_MSA, DIALECT_STOP, EN_FR, INTENT_WORDS, REQUEST_WORDS } from './lexicon';

/** One weighted search term, and where it came from (recorded with each evaluation, P10-T3). */
export interface QueryTerm {
  term: string;
  weight: number;
  /** The question's word it was derived from. */
  from: string;
  via: 'word' | 'arabizi' | 'glossary' | 'dialect' | 'intent' | 'request';
}

export interface AnalysedQuestion {
  detected: Detected;
  terms: QueryTerm[];
  /** The question's content words: each must be found for full coverage (the confidence's first factor). */
  contentWords: string[];
  intents: Exclude<Section, 'overview'>[];
}

/** Words that only ask (how, how much, when): they set an intent and are not searched for. */
const QUESTION_ONLY = new Set(['combien', 'quand', 'comment', 'much', 'long', 'when', 'how', 'kifech', 'kifach', 'kifeh',
  '9adech', 'gadech', 'wa9tech', 'كيفاش', 'قداش', 'وقتاش', 'متي', 'كيف']);
/** "How" alone asks for the steps; with "much" or "long" it asks for something else. */
const WEAK_STEP = new Set(['comment', 'how', 'kifech', 'kifach', 'kifeh', 'كيفاش', 'كيف']);

const INTENT_OF = new Map<string, Exclude<Section, 'overview'>[]>();
for (const [section, list] of Object.entries(INTENT_WORDS) as [Exclude<Section, 'overview'>, string[]][]) {
  for (const w of list) INTENT_OF.set(w, [...(INTENT_OF.get(w) ?? []), section]);
}

export const WEIGHTS = { word: 1, intent: 0.5, request: 0.3, glossary: 0.8, dialect: 0.8, arabizi: 0.7 } as const;

/**
 * The question as search terms (P10-D2): its own words, stemmed as the corpus is; English words given their French
 * terms (the corpus has no English); Arabizi words given the corpus's Arabic terms with the same skeleton; Tunisian words
 * given the corpus's words. Weights: PROPOSED (P10-PV6), tuned on the golden sets (work package 6).
 */
export function analyseQuestion(question: string, skeletons: SkeletonIndex | null): AnalysedQuestion {
  const detected = detectLanguage(question);
  const out = new Map<string, QueryTerm>();
  const add = (t: QueryTerm) => {
    const had = out.get(t.term);
    if (!had || had.weight < t.weight) out.set(t.term, t);
  };
  const intents = new Set<Exclude<Section, 'overview'>>();
  let weakStep = false;
  const contentWords: string[] = [];
  for (const w of words(question)) {
    for (const s of INTENT_OF.get(w) ?? []) {
      if (s === 'step' && WEAK_STEP.has(w)) weakStep = true;
      else intents.add(s);
    }
    if (QUESTION_ONLY.has(w) || isStopWord(w) || DIALECT_STOP.has(w)) continue;
    const isIntent = INTENT_OF.has(w);
    const own = stem(w).slice(0, 80);
    if (REQUEST_WORDS.has(w)) {
      add({ term: own, weight: WEIGHTS.request, from: w, via: 'request' });
      continue;
    }
    let derived = 0;
    if (w.length >= 2) {
      add({ term: own, weight: isIntent ? WEIGHTS.intent : WEIGHTS.word, from: w, via: isIntent ? 'intent' : 'word' });
      derived++;
    }
    if (detected.language === 'en') {
      for (const fr of EN_FR[w] ?? []) for (const t of terms(fr)) { add({ term: t, weight: WEIGHTS.glossary, from: w, via: 'glossary' }); derived++; }
    }
    if (detected.language !== 'fr' && detected.language !== 'en') {
      for (const msa of DERJA_MSA[w] ?? []) for (const t of terms(msa)) { add({ term: t, weight: WEIGHTS.dialect, from: w, via: 'dialect' }); derived++; }
    }
    if (detected.language === 'arabizi' && skeletons && /^[a-z0-9]+$/.test(w)) {
      const c = skeletons.candidates(w);
      for (const t of c) { add({ term: t, weight: WEIGHTS.arabizi / Math.sqrt(c.length), from: w, via: 'arabizi' }); derived++; }
    }
    if (derived && !isIntent) contentWords.push(w);
  }
  if (weakStep && intents.size === 0) intents.add('step');
  return { detected, terms: [...out.values()], contentWords: [...new Set(contentWords)], intents: [...intents] };
}
