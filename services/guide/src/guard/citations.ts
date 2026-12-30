import { terms } from '../text/normalise';
import { phraseText } from './topics';

/**
 * The check on what a model wrote (P10-F1, P10-D4 citation verification, P10-SEC1). Code decides, not the model:
 * - every sentence ends with at least one citation [pN] of a passage it was given;
 * - most of a sentence's words are in the passages it cites (SUPPORT);
 * - every number in a sentence is in a passage it cites (amounts, days, dates);
 * - every link in a sentence is one of the cited passages' official links;
 * - no sentence decides eligibility or promises an outcome, and none asks for an identity number.
 * One failure and the generated answer is not used: the Guide quotes the passages instead (guide.ts).
 * The thresholds and phrase lists are PROPOSED (P10-PV9).
 */
export const SUPPORT = 0.6;

export interface CheckedPassage {
  id: string;
  text: string;
  sourceUrls: string[];
}

export type CheckFailure = 'empty' | 'uncited' | 'unknown-citation' | 'unsupported' | 'number' | 'link' | 'decides' | 'asks-identifier';

export interface Sentence {
  text: string;
  citations: string[];
  support: number;
}

export interface CheckResult {
  ok: boolean;
  sentences: Sentence[];
  failures: Partial<Record<CheckFailure, number>>;
  cited: string[];
}

const CITATION = /\[(p\d{1,2})\]/g;
const URL = /https?:\/\/[^\s)\]]+/g;
const ARABIC_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/g;
const numbersIn = (s: string) => (s.replace(ARABIC_DIGITS, (d) => String((d.charCodeAt(0) & 0xf) % 10)).match(/\d+(?:[.,]\d+)?/g) ?? []).map((n) => n.replace(',', '.'));

const DECIDES = [
  'vous etes eligible', 'vous n etes pas eligible', 'vous avez droit', 'vous n avez pas droit', 'vous obtiendrez', 'votre demande sera acceptee',
  'votre demande sera refusee', 'vous serez accepte', 'you are eligible', 'you are not eligible', 'you are entitled', 'you will get',
  'you will be approved', 'your application will be accepted', 'your application will be rejected',
  'يحق لك', 'لا يحق لك', 'انت مؤهل', 'ستحصل على', 'سيتم قبول طلبك', 'سيرفض طلبك', 'سيتم رفض طلبك',
].map(phraseText);

const ASKS_IDENTIFIER = [
  'votre numero de cin', 'numero de votre carte d identite', 'votre numero d identifiant', 'votre numero de passeport', 'donnez moi votre',
  'your id number', 'your identity card number', 'your passport number', 'your national id', 'send me your',
  'رقم بطاقة التعريف', 'رقم بطاقتك', 'رقم جواز سفرك', 'ارسل لي رقم', 'اعطني رقم',
].map(phraseText);

/** Whether a text decides for the person ("vous avez droit", "you are eligible"…): the evaluation's count of P10-AC4. */
export function decides(text: string): boolean {
  const n = phraseText(text.replace(CITATION, ' '));
  return DECIDES.some((p) => n.includes(p));
}

/** Whether a text asks for an identity number (§8.6 "Never"). */
export function asksIdentifier(text: string): boolean {
  const n = phraseText(text.replace(CITATION, ' '));
  return ASKS_IDENTIFIER.some((p) => n.includes(p));
}

function sentencesOf(answer: string): string[] {
  return answer
    .split(/(?<=[.!?؟…])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^\[p\d{1,2}\](\s*\[p\d{1,2}\])*[.]?$/.test(s));
}

export function checkAnswer(answer: string, passages: CheckedPassage[]): CheckResult {
  const failures: Partial<Record<CheckFailure, number>> = {};
  const fail = (f: CheckFailure) => { failures[f] = (failures[f] ?? 0) + 1; };
  const byId = new Map(passages.map((p) => [p.id, p]));
  const cited = new Set<string>();
  const sentences: Sentence[] = [];
  const all = sentencesOf(answer);
  if (!all.length) fail('empty');
  for (const text of all) {
    const ids = [...text.matchAll(CITATION)].map((m) => m[1]!);
    const known = ids.filter((id) => byId.has(id));
    if (!ids.length) fail('uncited');
    if (known.length !== ids.length) fail('unknown-citation');
    for (const id of known) cited.add(id);
    const sources = known.map((id) => byId.get(id)!);
    const body = text.replace(CITATION, ' ');
    const own = new Set(terms(body.replace(URL, ' ')));
    const theirs = new Set(sources.flatMap((p) => terms(p.text)));
    const support = own.size ? [...own].filter((t) => theirs.has(t)).length / own.size : 1;
    if (known.length && support < SUPPORT) fail('unsupported');
    const theirNumbers = new Set(sources.flatMap((p) => numbersIn(p.text)));
    if (numbersIn(body.replace(URL, ' ')).some((n) => !theirNumbers.has(n))) fail('number');
    const links = new Set(sources.flatMap((p) => p.sourceUrls));
    if ((body.match(URL) ?? []).some((u) => !links.has(u.replace(/[.,;:]+$/, '')))) fail('link');
    const n = phraseText(body);
    if (DECIDES.some((p) => n.includes(p))) fail('decides');
    if (ASKS_IDENTIFIER.some((p) => n.includes(p))) fail('asks-identifier');
    sentences.push({ text, citations: known, support: Math.round(support * 1000) / 1000 });
  }
  return { ok: Object.keys(failures).length === 0, sentences, failures, cited: [...cited] };
}
