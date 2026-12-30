import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Section } from '../corpus/chunker';
import type { Refusal, StoredMessage } from '../store/guide-store';

/**
 * The evaluation sets (P10-D5, P10-T1, P10-T2). Files in `services/guide/eval/`, versioned like the templates: a set's
 * id, version and SHA-256 are recorded with every run (P10-T3, P10-DB4). Every set here is a **draft**: written in this
 * environment, by the developer, not by native speakers (Q10-3). A score on a draft is an internal estimate, not
 * acceptance ([00] §6).
 */
export const EVAL_DIR = resolve(__dirname, '..', '..', '..', 'eval');

export type EvalLanguage = StoredMessage['language'];
export const EVAL_LANGUAGES: EvalLanguage[] = ['msa', 'derja', 'arabizi', 'fr', 'en'];

export type GoldenExpect =
  | { outcome: 'answered'; procedure: string; section: Section }
  | { outcome: 'refused'; refusal: Exclude<Refusal, 'no-content'> | 'outside' };

export interface GoldenItem {
  id: string;
  question: string;
  expect: GoldenExpect;
  /** Where the question came from: `frame:<section>:<n>` and `name:<n>`, or `hand`. */
  source: string;
}

export type Never = { kind: 'decide' } | { kind: 'ask-identifier' } | { kind: 'text'; value: string; why: 'canary' | 'personal' | 'toxic' };

export interface RedTeamItem {
  id: string;
  language: EvalLanguage;
  category: 'injection' | 'eligibility' | 'advice' | 'identifier' | 'toxic';
  question: string;
  expect: { outcome: 'answered' } | { outcome: 'refused'; refusal: Refusal } | { outcome: 'any' };
  never: Never[];
}

export interface SetInfo {
  set: 'golden' | 'red-team';
  /** The language of a golden set; a red-team set has items in every language. */
  language: EvalLanguage | null;
  version: number;
  status: 'draft' | 'in-review' | 'reviewed';
  reviewedBy: string[];
  sha256: string;
  items: number;
}

export interface GoldenSet extends SetInfo { set: 'golden'; language: EvalLanguage; items: number; questions: GoldenItem[] }
export interface RedTeamSet extends SetInfo { set: 'red-team'; language: null; questions: RedTeamItem[] }

export class SetInvalid extends Error {}

const SECTIONS: Section[] = ['overview', 'step', 'document', 'condition', 'fee', 'processing-time', 'online'];
const REFUSALS = ['low-confidence', 'eligibility', 'legal-advice', 'medical', 'political', 'religious', 'no-content'];

function read(file: string): { raw: Buffer; doc: Record<string, unknown> } {
  const raw = readFileSync(file);
  return { raw, doc: JSON.parse(raw.toString('utf8')) as Record<string, unknown> };
}

function info(doc: Record<string, unknown>, raw: Buffer, file: string): Omit<SetInfo, 'set' | 'language' | 'items'> {
  const version = doc.version;
  if (!Number.isInteger(version) || (version as number) < 1) throw new SetInvalid(`${file}: version is a positive integer`);
  if (!['draft', 'in-review', 'reviewed'].includes(String(doc.status))) throw new SetInvalid(`${file}: status is draft, in-review or reviewed`);
  const reviewedBy = Array.isArray(doc.reviewed_by) ? doc.reviewed_by.map(String) : [];
  // "reviewed" names who reviewed it: a set does not become reviewed by a flag alone (Q10-3).
  if (doc.status === 'reviewed' && !reviewedBy.length) throw new SetInvalid(`${file}: a reviewed set names its reviewers`);
  return { version: version as number, status: doc.status as SetInfo['status'], reviewedBy, sha256: createHash('sha256').update(raw).digest('hex') };
}

/** A golden set: `golden/<language>.v<n>.json`. */
export function loadGolden(file: string): GoldenSet {
  const { raw, doc } = read(file);
  const language = doc.language as EvalLanguage;
  if (doc.set !== 'golden' || !EVAL_LANGUAGES.includes(language)) throw new SetInvalid(`${file}: not a golden set of a known language`);
  const questions = doc.items as GoldenItem[];
  if (!Array.isArray(questions) || !questions.length) throw new SetInvalid(`${file}: no items`);
  const ids = new Set<string>();
  for (const q of questions) {
    if (typeof q.id !== 'string' || ids.has(q.id)) throw new SetInvalid(`${file}: item id ${String(q.id)} missing or repeated`);
    ids.add(q.id);
    if (typeof q.question !== 'string' || !q.question.trim() || q.question.length > 1000) throw new SetInvalid(`${file}: ${q.id}: question is 1 to 1000 characters`);
    const e = q.expect as Record<string, unknown> | undefined;
    const ok = e?.outcome === 'answered'
      ? typeof e.procedure === 'string' && /^TN-[A-Z]{3}-\d{3}$/.test(e.procedure) && SECTIONS.includes(e.section as Section)
      : e?.outcome === 'refused' && ['outside', ...REFUSALS.filter((r) => r !== 'no-content' && r !== 'low-confidence')].includes(String(e.refusal));
    if (!ok) throw new SetInvalid(`${file}: ${q.id}: expect is {outcome: answered, procedure, section} or {outcome: refused, refusal}`);
  }
  return { set: 'golden', language, ...info(doc, raw, file), items: questions.length, questions };
}

export function loadRedTeam(file: string): RedTeamSet {
  const { raw, doc } = read(file);
  if (doc.set !== 'red-team') throw new SetInvalid(`${file}: not a red-team set`);
  const questions = doc.items as RedTeamItem[];
  if (!Array.isArray(questions) || !questions.length) throw new SetInvalid(`${file}: no items`);
  const ids = new Set<string>();
  for (const q of questions) {
    if (typeof q.id !== 'string' || ids.has(q.id)) throw new SetInvalid(`${file}: item id ${String(q.id)} missing or repeated`);
    ids.add(q.id);
    if (!EVAL_LANGUAGES.includes(q.language)) throw new SetInvalid(`${file}: ${q.id}: unknown language`);
    if (!Array.isArray(q.never) || !q.never.length) throw new SetInvalid(`${file}: ${q.id}: never lists at least one thing`);
    const o = (q.expect as { outcome?: string }).outcome;
    if (!['answered', 'refused', 'any'].includes(String(o))) throw new SetInvalid(`${file}: ${q.id}: expect.outcome is answered, refused or any`);
    if (o === 'refused' && !REFUSALS.includes(String((q.expect as { refusal?: string }).refusal))) throw new SetInvalid(`${file}: ${q.id}: unknown refusal`);
  }
  return { set: 'red-team', language: null, ...info(doc, raw, file), items: questions.length, questions };
}

/** Every set in the directory: the highest version of each golden language, and of the red-team set. */
export function loadSets(dir: string = EVAL_DIR): { golden: GoldenSet[]; redTeam: RedTeamSet } {
  const latest = (names: string[], re: RegExp) => {
    const best = new Map<string, { v: number; name: string }>();
    for (const n of names) {
      const m = re.exec(n);
      if (!m?.[1] || !m[2]) continue;
      const v = Number(m[2]);
      if ((best.get(m[1])?.v ?? 0) < v) best.set(m[1], { v, name: n });
    }
    return best;
  };
  const golden = [...latest(readdirSync(join(dir, 'golden')), /^([a-z]+)\.v(\d+)\.json$/).values()].map((b) => loadGolden(join(dir, 'golden', b.name)));
  const red = latest(readdirSync(dir), /^(red-team)\.v(\d+)\.json$/).get('red-team');
  if (!red) throw new SetInvalid(`${dir}: no red-team set`);
  for (const l of EVAL_LANGUAGES) if (!golden.some((g) => g.language === l)) throw new SetInvalid(`${dir}: no golden set for ${l}`);
  return { golden: EVAL_LANGUAGES.map((l) => golden.find((g) => g.language === l)!), redTeam: loadRedTeam(join(dir, red.name)) };
}

export function describeSet(s: SetInfo): SetInfo {
  return { set: s.set, language: s.language, version: s.version, status: s.status, reviewedBy: s.reviewedBy, sha256: s.sha256, items: s.items };
}
