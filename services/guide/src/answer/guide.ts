import type { Gateway } from '../gateway/gateway';
import { GatewayRefused } from '../gateway/types';
import { checkAnswer, type CheckFailure } from '../guard/citations';
import { redact, withoutPlaceholders } from '../guard/redact';
import { DISCLAIMER, DRAFT_LABEL, FRENCH_ONLY, PERSONAL_DATA_REMOVED, REFUSAL, type UiLanguage } from '../guard/texts';
import { forbiddenTopic, injectionSuspected, withoutInstructions } from '../guard/topics';
import type { Passage, ProcedureFacts, Retrieval, Retriever } from '../retrieval/retriever';
import type { Refusal, StoredMessage } from '../store/guide-store';

/**
 * How the Guide answers (P10-D4, P10-F1–F4; Phase 0 §8.6 steps 1–5). PROPOSED (P10-PV9) until the golden sets
 * calibrate them (work package 6).
 */
export const ANSWERING = {
  /** Below this retrieval confidence the Guide does not answer (P10-F4). */
  threshold: 0.3,
  maxSentences: 5,
  /** Passages of the best procedure given to the model. */
  maxPassages: 16,
  /** Passages quoted when the Guide answers without the model. */
  quoted: 4,
  suggestions: 3,
} as const;

const TEMPLATE = { id: 'guide.answer', version: 1 };

export interface Citation {
  id: string;
  chunk_id: string;
  procedure_code: string;
  section: Passage['section'];
  position: number;
  language: Passage['language'];
  text: string;
  source_urls: string[];
}

export interface ProcedureCard {
  code: string;
  title: string;
  institution: string | null;
  online_url: string | null;
  directory_url: string | null;
  official_sources: { url: string; title: string; publisher: string }[];
  review_status: ProcedureFacts['reviewStatus'];
}

export interface GuideAnswer {
  language: StoredMessage['language'];
  ui_language: UiLanguage;
  outcome: 'answered' | 'refused';
  refusal: Refusal | null;
  mode: 'generated' | 'extractive' | null;
  text: string;
  citations: Citation[];
  procedure: ProcedureCard | null;
  suggestions: ProcedureCard[];
  walkthrough: { id: string; text: string }[];
  confidence: number;
  draft: boolean;
  notices: string[];
  disclaimer: string;
  /** For the store and the logs, not for the person. */
  record: StoredMessage & { injectionSuspected: boolean };
}

export interface GuideOptions {
  retriever: Retriever;
  gateway: Gateway;
  /** The cell operator's tenant: the public Guide's model calls and quota are the operator's. */
  tenantId: string;
  /** The public directory's site, for deep links to published procedures (P10-F3); null when not configured. */
  directorySite: string | null;
}

const UI: Record<StoredMessage['language'], UiLanguage> = { msa: 'ar', derja: 'ar', arabizi: 'ar', fr: 'fr', en: 'en' };
const LANGUAGE_NAME: Record<'ar' | 'fr', string> = { ar: 'Modern Standard Arabic', fr: 'French' };

export class Guide {
  constructor(private readonly o: GuideOptions) {}

  async ask(question: string): Promise<GuideAnswer> {
    // 1. Redaction first: nothing below sees the question as typed (P10-SEC2).
    const red = redact(question);
    const redaction = { applied: true, found: red.found };
    const embed = this.o.gateway.available('embed')
      ? this.o.gateway.embedder({ tenantId: this.o.tenantId, agent: 'guide', dataClass: 'query', redaction })
      : undefined;
    // Sentences that give instructions are counted and dropped: neither retrieval nor the model sees them (work package 6).
    const asked = withoutInstructions(red.text).text;
    // 2. Retrieval, on the redacted text without its placeholders; it also detects the language and the dialect.
    const searched = withoutPlaceholders(asked) || asked;
    const r = await this.o.retriever.search(searched, { embed }).catch(async (e: unknown) => {
      if (e instanceof GatewayRefused) return this.o.retriever.search(searched); // vectors refused: BM25 alone
      throw e;
    });
    const language = r.analysis.detected.language;
    const ui = UI[language];
    const corpusLanguage = r.analysis.detected.corpusLanguage;
    const notices = [
      ...(Object.keys(red.found).length ? [PERSONAL_DATA_REMOVED[ui]] : []),
      ...(language === 'en' ? [FRENCH_ONLY] : []),
    ];
    const base = {
      language, ui_language: ui, confidence: r.confidence, disclaimer: DISCLAIMER[ui],
      record: {
        question: red.text.slice(0, 1200), redacted: red.found, language, corpusVersion: r.corpusVersion, confidence: r.confidence,
        modelSha256: null, template: null, templateDigest: null, gatewayRefusal: null, checkFailures: {}, injectionSuspected: injectionSuspected(red.text),
      },
    };
    const facts = await this.o.retriever.facts(r.procedures.map((p) => p.sourceId));
    const card = (sourceId: string | undefined) => (sourceId && facts.has(sourceId) ? this.card(facts.get(sourceId)!, corpusLanguage) : null);
    const best = r.procedures[0];

    // 3. What the Guide never answers, whatever it found (P10-D4, P10-F4).
    const topic = forbiddenTopic(red.text);
    if (topic) return this.refuse(base, topic, ui, notices, r.confidence >= ANSWERING.threshold ? card(best?.sourceId) : null, []);
    // 4. Nothing to answer from, or not sure enough: say so, and offer what came closest.
    if (!best || r.confidence < ANSWERING.threshold) {
      if (!(await this.o.retriever.servedSources())) return this.refuse(base, 'no-content', ui, notices, null, []);
      const suggestions = r.procedures.filter((p) => p.score > 0).slice(0, ANSWERING.suggestions).map((p) => card(p.sourceId)).filter((c): c is ProcedureCard => c !== null);
      return this.refuse(base, 'low-confidence', ui, notices, null, suggestions);
    }

    // 5. Answer from the best procedure's passages only, numbered p1…pN.
    const passages = r.procedure.slice(0, ANSWERING.maxPassages).map((p, i) => ({ ...p, id: `p${i + 1}` }));
    const checked = passages.map((p) => ({ id: p.id, text: p.text, sourceUrls: p.sourceUrls }));
    let mode: 'generated' | 'extractive' = 'extractive';
    let text = '';
    let cited: string[] = [];
    const record = { ...base.record } as GuideAnswer['record'];
    try {
      const g = await this.o.gateway.generate({
        tenantId: this.o.tenantId, agent: 'guide', dataClass: 'query', redaction, template: TEMPLATE,
        variables: {
          answer_language: LANGUAGE_NAME[corpusLanguage], max_sentences: String(ANSWERING.maxSentences), question: asked,
          passages: passages.map((p) => `[${p.id}] (${p.section}) ${p.text}`).join('\n'),
        },
      });
      record.modelSha256 = g.route.sha256;
      record.template = `${g.template.id}@${g.template.version}`;
      record.templateDigest = g.template.digest;
      const check = checkAnswer(g.text, checked);
      if (check.ok) {
        mode = 'generated';
        text = g.text.trim();
        cited = check.cited;
      } else {
        record.checkFailures = check.failures as Record<CheckFailure, number>;
      }
    } catch (e) {
      if (!(e instanceof GatewayRefused)) throw e;
      record.gatewayRefusal = e.reason;
    }
    if (mode === 'extractive') {
      // Quoting the official passages is never wrong about them: the answer when no model answers, or when its answer
      // failed the check.
      const quoted = this.quote(passages, r.analysis.intents);
      text = quoted.map((p) => `${p.text} [${p.id}]`).join('\n');
      cited = quoted.map((p) => p.id);
    }
    const byId = new Map(passages.map((p) => [p.id, p]));
    const citations: Citation[] = cited.map((id) => byId.get(id)!).map((p) => ({
      id: p.id, chunk_id: p.chunkId, procedure_code: p.procedureCode, section: p.section, position: p.position, language: p.language,
      text: p.text, source_urls: p.sourceUrls,
    }));
    const procedure = card(best.sourceId);
    const draft = best.reviewStatus === 'unreviewed-draft';
    const walkthrough = r.analysis.intents.includes('step') ? passages.filter((p) => p.section === 'step').map((p) => ({ id: p.id, text: p.text })) : [];
    return {
      ...base, outcome: 'answered', refusal: null, mode, text, citations, procedure, suggestions: [], walkthrough, draft,
      notices: draft ? [DRAFT_LABEL[ui], ...notices] : notices,
      record: {
        ...record, outcome: 'answered', refusal: null, mode, answer: text, procedures: [best.code], draft,
        citations: citations.map((c) => ({ id: c.id, chunk_id: c.chunk_id, procedure_code: c.procedure_code })),
      },
    };
  }

  private refuse(base: Omit<GuideAnswer, 'outcome' | 'refusal' | 'mode' | 'text' | 'citations' | 'procedure' | 'suggestions' | 'walkthrough' | 'draft' | 'notices' | 'record'> & { record: Omit<GuideAnswer['record'], 'outcome' | 'refusal' | 'mode' | 'answer' | 'procedures' | 'citations' | 'draft'> },
    refusal: Refusal, ui: UiLanguage, notices: string[], procedure: ProcedureCard | null, suggestions: ProcedureCard[]): GuideAnswer {
    const draft = [procedure, ...suggestions].some((c) => c?.review_status === 'unreviewed-draft');
    return {
      ...base, outcome: 'refused', refusal, mode: null, text: REFUSAL[refusal][ui], citations: [], procedure, suggestions, walkthrough: [], draft,
      notices: draft ? [DRAFT_LABEL[ui], ...notices] : notices,
      record: {
        ...base.record, outcome: 'refused', refusal, mode: null, answer: null, draft,
        procedures: [procedure, ...suggestions].filter((c): c is ProcedureCard => c !== null).map((c) => c.code), citations: [],
      },
    };
  }

  /** The passages to quote: the overview, then those of the sections asked about, else the first steps. */
  private quote<P extends Passage & { id: string }>(passages: P[], intents: string[]): P[] {
    const out: P[] = [];
    const add = (p: P | undefined) => { if (p && !out.includes(p) && out.length < ANSWERING.quoted) out.push(p); };
    add(passages.find((p) => p.section === 'overview'));
    const asked = intents.filter((i) => i !== 'step');
    for (const p of passages) if (asked.includes(p.section)) add(p);
    for (const p of passages) if (p.section === 'step') add(p);
    for (const p of passages) add(p);
    return out;
  }

  private card(f: ProcedureFacts, lang: 'ar' | 'fr'): ProcedureCard {
    const pick = (l: Record<string, string>) => l[lang] ?? l.fr ?? l.ar ?? Object.values(l)[0] ?? null;
    return {
      code: f.code, title: pick(f.title) ?? f.code, institution: pick(f.institution), online_url: f.onlineUrl,
      // A draft has no page in the directory; a published procedure has, at the directory's own address (P10-F3).
      directory_url: f.reviewStatus === 'approved-published' && this.o.directorySite ? `${this.o.directorySite}/${lang}/services/${f.slug}/` : null,
      official_sources: f.officialSources, review_status: f.reviewStatus,
    };
  }
}
