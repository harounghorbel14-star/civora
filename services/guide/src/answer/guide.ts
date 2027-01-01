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
  /** Passages quoted when the Guide answers without the model; a list asked about is quoted whole (LISTS). */
  quoted: 4,
  suggestions: 3,
} as const;

/** Version 2 (work package 7): one cited fact per line; version 1 stays for the answers it made. */
const TEMPLATE = { id: 'guide.answer', version: 2 };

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
  official_sources: { url: string; title: string; publisher: string; language: 'ar' | 'fr' | null }[];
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

export const UI: Record<StoredMessage['language'], UiLanguage> = { msa: 'ar', derja: 'ar', arabizi: 'ar', fr: 'fr', en: 'en' };
export const LANGUAGE_NAME: Record<'ar' | 'fr', string> = { ar: 'Modern Standard Arabic', fr: 'French' };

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
    // The model is given what the question asks about, with the overview, under the same ids: given every passage, the
    // small model often answered from another section (work package 7, docs/phase-10/07 §5). Quoting still uses all.
    const relevant = passages.filter((p) => p.section === 'overview' || r.analysis.intents.includes(p.section as never));
    const given = relevant.length >= 2 ? relevant : passages;
    const checked = given.map((p) => ({ id: p.id, text: p.text, sourceUrls: p.sourceUrls }));
    let mode: 'generated' | 'extractive' = 'extractive';
    let text = '';
    let cited: string[] = [];
    const record = { ...base.record } as GuideAnswer['record'];
    try {
      const g = await this.o.gateway.generate({
        tenantId: this.o.tenantId, agent: 'guide', dataClass: 'query', redaction, template: TEMPLATE,
        variables: {
          answer_language: LANGUAGE_NAME[corpusLanguage], max_sentences: String(ANSWERING.maxSentences), question: asked,
          passages: given.map((p) => `[${p.id}] (${p.section}) ${p.text}`).join('\n'),
        },
        schema: answerSchema(given.map((p) => p.id)),
      });
      record.modelSha256 = g.route.sha256;
      record.template = `${g.template.id}@${g.template.version}`;
      record.templateDigest = g.template.digest;
      const answer = fromCitedLines(g.text);
      const check = checkAnswer(answer, checked, { language: corpusLanguage });
      if (!check.ok) {
        record.checkFailures = check.failures as Record<CheckFailure, number>;
      } else if (missingFromAnswer(check.cited, given, r.analysis.intents)) {
        // Supported, and not the answer asked for: the overview for a question about steps, or three of eight documents.
        // Quoting gives the overview and the sections asked for, lists whole (work package 7, docs/phase-10/07 §5.2).
        record.checkFailures = { [missingFromAnswer(check.cited, given, r.analysis.intents)!]: 1 } as Record<CheckFailure, number>;
      } else {
        mode = 'generated';
        text = answer;
        cited = check.cited;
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

  /** The passages to quote: the overview, then those of the sections asked about, else the first steps. Also the notice explainer's. */
  quote<P extends Passage & { id: string }>(passages: P[], intents: string[]): P[] {
    const out: P[] = [];
    const add = (p: P | undefined, upTo: number = ANSWERING.quoted) => { if (p && !out.includes(p) && out.length < upTo) out.push(p); };
    add(passages.find((p) => p.section === 'overview'));
    // A list asked about is quoted whole: three of eight documents would send a person to the office without the other
    // five (work package 7). Other sections asked about, and what fills the answer, stop at ANSWERING.quoted.
    for (const p of passages) if (intents.includes(p.section)) add(p, LISTS.includes(p.section) ? ANSWERING.maxPassages : ANSWERING.quoted);
    for (const p of passages) if (p.section === 'step') add(p);
    for (const p of passages) add(p);
    return out;
  }

  /** A procedure's card in the corpus language. Also the notice explainer's (notice.ts). */
  card(f: ProcedureFacts, lang: 'ar' | 'fr'): ProcedureCard {
    const pick = (l: Record<string, string>) => l[lang] ?? l.fr ?? l.ar ?? Object.values(l)[0] ?? null;
    return {
      code: f.code, title: pick(f.title) ?? f.code, institution: pick(f.institution), online_url: f.onlineUrl,
      // A draft has no page in the directory; a published procedure has, at the directory's own address (P10-F3).
      directory_url: f.reviewStatus === 'approved-published' && this.o.directorySite ? `${this.o.directorySite}/${lang}/services/${f.slug}/` : null,
      official_sources: f.officialSources, review_status: f.reviewStatus,
    };
  }
}

/** Sections that are lists: an answer about one gives every item, or the Guide quotes them all. */
export const LISTS: readonly string[] = ['document', 'step', 'condition'];

/**
 * What an answer misses of what was asked (its intents), among the passages the model was given: `off-question` when it
 * cites none of the sections asked about, `incomplete` when it leaves out items of a list asked about, null otherwise. A
 * question without intents, or about sections the procedure lacks, asks nothing more specific than the overview.
 */
export function missingFromAnswer(cited: string[], given: { id: string; section: string }[], intents: string[]): 'off-question' | 'incomplete' | null {
  const asked = given.filter((p) => intents.includes(p.section));
  if (asked.length === 0) return null;
  if (!cited.some((id) => asked.some((p) => p.id === id))) return 'off-question';
  return asked.some((p) => LISTS.includes(p.section) && !cited.includes(p.id)) ? 'incomplete' : null;
}

/**
 * The answer's shape (template version 2, work package 7): lines of one fact each, each naming one of the passages it
 * was given. The runtime constrains its decoding to this, so no line can lack a citation or cite a passage that does not
 * exist; whether the passage supports the line is still the output check's to say.
 */
export function answerSchema(ids: string[]): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      lines: {
        type: 'array', minItems: 1, maxItems: ANSWERING.maxSentences,
        items: {
          type: 'object',
          // The passage first: the model chooses it, then writes the fact from it.
          properties: { passage: { enum: ids }, fact: { type: 'string', minLength: 1, maxLength: 400 } },
          required: ['passage', 'fact'],
        },
      },
    },
    required: ['lines'],
  };
}

/**
 * The lines as text, each ending with its citation: "fact [p2]." Text that is not that JSON (a model without a
 * grammar, the scripted test model) is returned as it is, and the check reads it as it is.
 */
export function fromCitedLines(output: string): string {
  let lines: unknown;
  try {
    lines = (JSON.parse(output) as { lines?: unknown }).lines;
  } catch {
    return output.trim();
  }
  if (!Array.isArray(lines)) return output.trim();
  // A fact the model wrote as several sentences: each sentence names the fact's passage, and the check reads each.
  const out: string[] = [];
  for (const l of lines) {
    if (typeof l?.fact !== 'string' || typeof l?.passage !== 'string') continue;
    for (const sentence of l.fact.replace(/\s*\[p\d{1,2}\]\s*/g, ' ').split(/(?<=[.!?؟…])\s+|\n+/)) {
      const text = sentence.trim().replace(/[.!?؟…;:,،\s]+$/u, '');
      if (text) out.push(`${text} [${l.passage}].`);
    }
  }
  return out.join('\n');
}
