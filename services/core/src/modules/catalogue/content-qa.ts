/**
 * The content QA checklist (P5-T1; doc phase-5/05). Each version is checked, on the canonical content that approval
 * signs, before it can be approved: `block` findings stop the approval; `review` findings are shown to the editor and
 * the approver, who confirm them by eye (the manual half of the checklist, doc 05 §2). No rule reads a source's page:
 * whether a step is right is for the editor and the approver, against the cited source (doc 05).
 */
export type Severity = 'block' | 'review';
export interface Finding { rule: string; severity: Severity; where: string }
export interface QaSource { id: string; kind: string; url: string; jortReference: string | null; accessedOn: string }

export const CHECKLIST: readonly { rule: string; severity: Severity; check: string }[] = [
  { rule: 'Q01', severity: 'block', check: 'at least one step' },
  { rule: 'Q02', severity: 'block', check: 'steps, documents, conditions and fees each numbered 1, 2, 3… without gaps' },
  { rule: 'Q03', severity: 'block', check: 'every part cites at least one source, and every cited source exists (100 % citation coverage, P5-AC1)' },
  { rule: 'Q04', severity: 'block', check: 'every text in Arabic (Arabic script) and in French (Latin script), and the two are not the same text' },
  { rule: 'Q05', severity: 'block', check: 'a fee states its amount in TND' },
  { rule: 'Q06', severity: 'block', check: 'no markup in the texts (the pages show text only)' },
  { rule: 'Q07', severity: 'block', check: 'a last-verified date, not in the future' },
  { rule: 'Q08', severity: 'block', check: 'a cited legal text has its official journal (JORT) reference' },
  { rule: 'Q09', severity: 'review', check: 'last verified within 90 days (P5-AC2); every cited source read within 90 days of that date' },
  { rule: 'Q10', severity: 'review', check: 'sources and the online service on a Tunisian (.tn) address' },
  { rule: 'Q11', severity: 'review', check: 'no contact details (e-mail, phone) or links in the texts: they belong to the offices and the sources' },
  { rule: 'Q12', severity: 'review', check: 'plain language: a title of at most 120 characters, a part of at most 600' },
];

type Localised = Record<string, unknown>;
interface Part { kind: string; position: number; text: Localised; amount_tnd: number | string | null; sources: string[] | null }
interface Canonical {
  title: Localised; summary: Localised; institution: Localised; online_url: string | null; last_verified_on: string | null;
  requirements: Part[];
}

const ARABIC = /[؀-ۿ]/;
const LATIN = /[A-Za-zÀ-ÿ]/;
const MARKUP = /<[a-zA-Z/!][^>]*>|&[a-z]+;|&#\d+;/;
const CONTACT = /[\w.+-]+@[\w-]+\.[\w.]+|(?:\+|00)216[\s.-]?\d|\b\d{2}[\s.-]?\d{3}[\s.-]?\d{3}\b|https?:\/\/|www\./i;
const DAY = 86_400_000;
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
const tn = (url: string) => { try { return /(^|\.)tn$/.test(new URL(url).hostname); } catch { return false; } };

export function contentQa(canonical: string | Canonical, sources: QaSource[], today: string): Finding[] {
  const c = (typeof canonical === 'string' ? JSON.parse(canonical) : canonical) as Canonical;
  const out: Finding[] = [];
  const add = (rule: string, where: string) => out.push({ rule, severity: CHECKLIST.find((x) => x.rule === rule)!.severity, where });
  const parts = Array.isArray(c.requirements) ? c.requirements : [];
  const texts: [string, Localised, number][] = [['title', c.title, 120], ['summary', c.summary, 600], ['institution', c.institution, 120],
    ...parts.map((p): [string, Localised, number] => [`${p.kind} ${p.position}`, p.text, 600])];

  if (!parts.some((p) => p.kind === 'step')) add('Q01', 'steps');
  for (const kind of ['step', 'document', 'condition', 'fee']) {
    const pos = parts.filter((p) => p.kind === kind).map((p) => p.position).sort((a, b) => a - b);
    if (pos.some((p, i) => p !== i + 1)) add('Q02', `${kind}s`);
  }
  const known = new Map(sources.map((s) => [s.id, s]));
  for (const p of parts) {
    if (!Array.isArray(p.sources) || p.sources.length === 0 || p.sources.some((id) => !known.has(id))) add('Q03', `${p.kind} ${p.position}`);
    if (p.kind === 'fee' && (p.amount_tnd === null || p.amount_tnd === undefined || Number.isNaN(Number(p.amount_tnd)))) add('Q05', `fee ${p.position}`);
  }
  for (const [where, t, max] of texts) {
    const ar = typeof t?.ar === 'string' ? t.ar.trim() : '';
    const fr = typeof t?.fr === 'string' ? t.fr.trim() : '';
    if (!ARABIC.test(ar) || !LATIN.test(fr) || ar === fr) add('Q04', where);
    if (Object.values(t ?? {}).some((v) => typeof v === 'string' && MARKUP.test(v))) add('Q06', where);
    if (Object.values(t ?? {}).some((v) => typeof v === 'string' && CONTACT.test(v))) add('Q11', where);
    if (Object.values(t ?? {}).some((v) => typeof v === 'string' && v.length > max)) add('Q12', where);
  }
  const verified = typeof c.last_verified_on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.last_verified_on) ? c.last_verified_on : null;
  if (!verified || verified > today) add('Q07', 'last verified');
  if (verified && days(verified, today) > 90) add('Q09', 'last verified');
  const cited = new Set(parts.flatMap((p) => p.sources ?? []));
  for (const s of sources.filter((x) => cited.has(x.id))) {
    if (s.kind === 'legal-text' && !s.jortReference) add('Q08', `source ${s.url}`);
    if (verified && Math.abs(days(s.accessedOn, verified)) > 90) add('Q09', `source ${s.url}`);
    if (!tn(s.url)) add('Q10', `source ${s.url}`);
  }
  if (c.online_url && !tn(c.online_url)) add('Q10', 'online service');
  return out;
}

export const blocking = (f: Finding[]) => f.filter((x) => x.severity === 'block');
