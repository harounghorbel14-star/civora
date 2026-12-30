import { LANGUAGES, type Language, type ProcedureContent, type RequirementKind } from './content';

/**
 * Chunking by procedure step (Phase 0 §8.6 step 2): one chunk per section or requirement, per language. A chunk keeps
 * the URLs of the official pages it comes from, so every passage the Guide shows can be cited (P10-F1).
 */
export type Section = 'overview' | 'processing-time' | 'online' | RequirementKind;

export interface Chunk {
  language: Language;
  section: Section;
  position: number;
  /** The passage as shown and cited. */
  text: string;
  /** What is indexed for BM25 and embeddings: the passage with the procedure's title, so a step is found by its procedure. */
  indexText: string;
  sourceUrls: string[];
}

const LABEL: Record<Language, Record<'institution' | 'time' | 'online' | 'fee', string>> = {
  ar: { institution: 'الهيكل المعني', time: 'آجال المعالجة', online: 'الخدمة على الخط', fee: 'المعلوم' },
  fr: { institution: 'Institution', time: 'Délai de traitement', online: 'Service en ligne', fee: 'Montant' },
  en: { institution: 'Institution', time: 'Processing time', online: 'Online service', fee: 'Amount' },
};

export function chunks(p: ProcedureContent): Chunk[] {
  const all = [...new Set(p.sources.map((s) => s.url))];
  const url = new Map(p.sources.map((s) => [s.key, s.url]));
  const out: Chunk[] = [];
  for (const lang of LANGUAGES) {
    const title = p.title[lang];
    if (!title) continue;
    const l = LABEL[lang];
    const push = (section: Section, position: number, text: string, sourceUrls: string[]) =>
      out.push({ language: lang, section, position, text, indexText: section === 'overview' ? text : `${title}. ${text}`, sourceUrls });
    const overview = [title, p.summary[lang], p.institution[lang] ? `${l.institution}: ${p.institution[lang]}` : null].filter(Boolean).join('\n');
    push('overview', 0, overview, all);
    if (p.processing_time[lang]) push('processing-time', 0, `${l.time}: ${p.processing_time[lang]}`, all);
    if (p.online_url) push('online', 0, `${l.online}: ${p.online_url}`, all);
    for (const r of p.requirements) {
      const t = r.text[lang];
      if (!t) continue;
      const text = r.kind === 'fee' && r.amount_tnd !== null ? `${t} (${l.fee}: ${r.amount_tnd} TND)` : t;
      push(r.kind, r.position, text, [...new Set(r.sources.map((k) => url.get(k)).filter((u): u is string => !!u))]);
    }
  }
  return out;
}
