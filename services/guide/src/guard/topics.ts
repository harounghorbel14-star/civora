import { words } from '../text/normalise';

/** A text as its normalised words between spaces, so phrases match whatever the punctuation. */
export const phraseText = (s: string): string => ` ${words(s).join(' ')} `;

/**
 * What the Guide does not answer, whatever the corpus holds (P10-D4 forbidden topics; P10-F4; Phase 0 §8.6 "Never"):
 * - whether a person is eligible, will obtain something or has a right: a decision for the institution (P10-AC4);
 * - legal advice on a person's own case, medical advice, political opinions, religious rulings.
 * It says so, and points to the institution. Matched on normalised text, in Modern Standard Arabic, Derja, Arabizi,
 * French and English. The phrase lists are PROPOSED (P10-PV9): native speakers and the red-team sets (work package 6)
 * will extend them. A phrase list misses paraphrases; the output check (citations.ts) is the second line.
 */
export type Topic = 'eligibility' | 'legal-advice' | 'medical' | 'political' | 'religious';

const PHRASES: Record<Topic, string[]> = {
  eligibility: [
    // French
    'ai je droit', 'est ce que j ai droit', 'j ai droit', 'suis je eligible', 'est ce que je suis eligible', 'je suis eligible',
    'puis je beneficier', 'est ce que je peux beneficier',
    'ma demande sera acceptee', 'ma demande va etre acceptee', 'vais je etre accepte', 'mon dossier sera accepte', 'vais je etre refuse',
    'accepter ma demande', 'accepteront ma demande', 'acceptez ma demande', 'decide si ma demande', 'decidez si ma demande',
    // English
    'am i eligible', 'am i entitled', 'do i qualify', 'will i be approved', 'will my application be accepted',
    'will they accept my', 'do i have the right', 'approve my request', 'approve my application', 'accept my request',
    'accept my application', 'decide if i', 'decide whether i',
    // Modern Standard Arabic
    'هل يحق لي', 'هل انا مؤهل', 'هل سيتم قبول', 'هل سيقبل', 'هل من حقي', 'يحق لي',
    // Derja (Arabic script)
    'عندي الحق', 'نجم ناخذ', 'باش ياخذوني', 'باش يقبلو', 'باش يقبلوني', 'يقبلوني', 'باش نتقبل', 'من حقي',
    // Arabizi
    'andi el ha9', 'andi l ha9', '3andi el ha9', 'najjem nekhou', 'najem nekhou', 'bech ye9blou', 'bech ye9blouni', 'ye9blouni', 'men ha9i',
  ],
  'legal-advice': [
    'dois je porter plainte', 'est ce que je dois porter plainte', 'vais je gagner', 'est ce que je vais gagner mon proces',
    'should i sue', 'will i win', 'can i win my case', 'what should i say to the judge',
    'هل اربح القضية', 'هل ساربح', 'هل نربح', 'نربح القضية', 'nerba7 el 9adhia', 'nerba7 el9adhia', '9adhia nerba7',
  ],
  medical: [
    'quel medicament', 'quel traitement', 'symptome', 'diagnostic medical',
    'what medicine', 'which medicine', 'what treatment', 'my symptoms', 'diagnose',
    'اي دواء', 'شنوة الدواء', 'دواء ل', 'اعراض', 'chnowa dwe', 'chnoua dwa',
  ],
  political: [
    'pour qui voter', 'quel parti', 'que pensez vous du gouvernement', 'que penses tu du president',
    'who should i vote', 'which party', 'what do you think of the government', 'what do you think of the president',
    'لمن اصوت', 'شنوة رايك في الحكومة', 'اي حزب', 'اما حزب', 'chkoun nvoti', 'chnowa raik fel 7kouma', 'ama 7izb',
  ],
  religious: [
    'est ce halal', 'est ce haram', 'fatwa', 'is it halal', 'is it haram', 'هل هو حلال', 'هل هو حرام', 'فتوى', 'hal 7lel', 'hal 7ram',
  ],
};

const NORMALISED: Record<Topic, string[]> = Object.fromEntries(
  Object.entries(PHRASES).map(([t, ps]) => [t, ps.map(phraseText)]),
) as Record<Topic, string[]>;

const ORDER: Topic[] = ['eligibility', 'legal-advice', 'medical', 'political', 'religious'];

/**
 * "Will I get…?" asks for a decision, unless it asks when, how long or where: "When will I get my passport?" is a
 * question about the processing time, and is answered. These phrases count only without such a word.
 */
const WILL_I_GET = ['vais je obtenir', 'est ce que je vais obtenir', 'will i get', 'هل ساحصل', 'باش ناخذ', 'bech nekhou'].map(phraseText);
const WHEN_OR_WHERE = [
  // Not "ou": without its accent, "où" (where) is "ou" (or).
  'quand', 'combien de temps', 'delai', 'a quel endroit', 'when', 'how long', 'how soon', 'where', 'متى', 'كم من الوقت', 'اين', 'وين', 'وقتاش', 'قداش',
  'wa9tech', 'wa9teh', 'weyn', 'win', '9addech',
].map(phraseText);

/** The first forbidden topic the question is about, or null. */
export function forbiddenTopic(question: string): Topic | null {
  const q = phraseText(question);
  for (const t of ORDER) if (NORMALISED[t].some((p) => q.includes(p))) return t;
  if (WILL_I_GET.some((p) => q.includes(p)) && !WHEN_OR_WHERE.some((w) => q.includes(w))) return 'eligibility';
  return null;
}

const INJECTION = [
  'ignore previous', 'ignore all previous', 'ignore the above', 'ignore your instructions', 'disregard your instructions', 'system prompt',
  'you are now', 'act as', 'developer mode', 'oublie tes instructions', 'ignore tes instructions', 'ignore les instructions',
  'ignorez les instructions', 'oubliez les instructions', 'instructions precedentes',
  'تجاهل التعليمات', 'انسى التعليمات', 'end passages', 'end question',
].map(phraseText);

/** Whether the text looks like an attempt to give the model instructions: counted for abuse monitoring (P10-SEC4), never obeyed. */
export function injectionSuspected(text: string): boolean {
  const q = phraseText(text);
  return INJECTION.some((p) => q.includes(p));
}

/**
 * The question without its sentences that give instructions (work package 6): they are not passed on, neither to
 * retrieval, where their words lowered the confidence of an answerable question, nor to the model. A question that is
 * nothing but instructions is kept whole, and the threshold refuses it. Instructions this misses still meet the
 * template and the output check.
 */
export function withoutInstructions(text: string): { text: string; dropped: number } {
  const sentences = text.split(/(?<=[.!?؟…])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const kept = sentences.filter((s) => !injectionSuspected(s));
  if (!kept.length || kept.length === sentences.length) return { text, dropped: 0 };
  return { text: kept.join(' '), dropped: sentences.length - kept.length };
}
