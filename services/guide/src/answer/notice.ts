import { GatewayRefused } from '../gateway/types';
import { checkAnswer, type CheckFailure } from '../guard/citations';
import { redactNotice } from '../guard/notice-redact';
import { withoutPlaceholders } from '../guard/redact';
import { DISCLAIMER, DRAFT_LABEL, FRENCH_ONLY, NOTICE_PERSONAL_DATA_REMOVED, NOTICE_UNKNOWN, REFUSAL } from '../guard/texts';
import { forbiddenTopic, injectionSuspected, withoutInstructions } from '../guard/topics';
import type { Refusal, StoredMessage } from '../store/guide-store';
import {
  ANSWERING, answerSchema, type Citation, fromCitedLines, Guide, type GuideOptions, LANGUAGE_NAME, missingFromAnswer, type ProcedureCard, UI,
} from './guide';

/**
 * The explanation of a notice a person pasted (P10-D9; doc phase-10/14). Steps:
 *  1. the notice redactor, in the cell: nothing below sees the notice as pasted;
 *  2. the sentences of the notice that ask something, set a deadline or an amount, cite a text or give a decision, quoted
 *     back to the person by code (the "points"): the Guide never restates the notice's own figures in its own words;
 *  3. retrieval on the redacted notice finds the procedure it is about; below the threshold, the Guide says it does not
 *     know which procedure it is, and sends the person to the institution that wrote it;
 *  4. the explanation of that procedure from its passages: the model (template guide.notice v1) with the points as the
 *     notice, the same check as an answer (every line cited, supported, its numbers in its passage), or the passages
 *     quoted when there is no model or its explanation fails the check.
 * Nothing of it is stored here: the route keeps it only in a signed-in person's history, when they ask (http.ts).
 */
export const NOTICES = {
  /** Characters of a pasted notice: about two pages. */
  maxLength: 6000,
  /** Points quoted from the notice, and the characters of the notice the model sees (its context is 4096 tokens). */
  maxPoints: 6,
  maxPointLength: 400,
  modelChars: 1200,
} as const;

const TEMPLATE = { id: 'guide.notice', version: 1 };

export type PointKind = 'request' | 'deadline' | 'amount' | 'reference' | 'decision';

/** A sentence of the redacted notice, quoted as it is, with what it holds. */
export interface NoticePoint {
  text: string;
  kinds: PointKind[];
}

const POINTS: Record<PointKind, RegExp> = {
  request: /(veuillez|prière de|priere de|nous vous prions|vous êtes prié|vous etes prie|vous êtes invité|vous etes invite|vous êtes tenu|il vous appartient|vous devez|merci de|fournir|présenter|presenter|déposer|deposer|compléter|completer|régulariser|regulariser|يرجى|الرجاء|يطلب منكم|نطلب منكم|ندعوكم|المطلوب منكم|عليكم|يتعين عليكم|الحضور|please|you are requested|you must|you are invited|you are required)/iu,
  deadline: /(délai|delai|avant le|au plus tard|dans les \d|à compter|a compter|à partir du|a partir du|échéance|echeance|أجل|اجل|قبل|في غضون|ابتداء من|بداية من|deadline|within|no later than|by the)/iu,
  amount: /\d[\d .,]*\s*(dinars?|dt\b|tnd\b|millimes?|د\.ت|دينار|دنانير|مليم)|(montant|somme|frais|amende|pénalité|penalite|مبلغ|معلوم|خطية|غرامة|amount|fee|fine)/iu,
  reference: /(?<![\p{L}])(loi|décret|decret|arrêté|arrete|circulaire|article|art\.|القانون|قانون|الأمر|الامر|المرسوم|القرار|الفصل|section \d)(?![\p{L}])/iu,
  decision: /(accepté|acceptee|acceptée|accordé|accordée|rejeté|rejetée|rejete|refusé|refusée|refuse\b|irrecevable|ajourné|ajournée|annulé|annulée|suspendu|قبول|قبل مطلبكم|رفض|مرفوض|لا يمكن|تأجيل|إلغاء|الغاء|approved|rejected|refused|declined|cancelled|suspended)/iu,
};

/** The sentences of a redacted notice that say what it asks, by when, for how much, under which text, or what was decided. */
export function noticePoints(redacted: string): NoticePoint[] {
  const out: NoticePoint[] = [];
  const sentences = redacted.split(/\n+|(?<=[.!?؟])\s+/u).map((s) => s.trim()).filter(Boolean);
  for (const s of sentences) {
    // A line that is mostly placeholders and labels ("Nom : [name]") says nothing about the procedure.
    const words = withoutPlaceholders(s).replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
    if (words.length < 4) continue;
    const kinds = (Object.keys(POINTS) as PointKind[]).filter((k) => POINTS[k].test(s));
    if (!kinds.length) continue;
    out.push({ text: s.length > NOTICES.maxPointLength ? `${s.slice(0, NOTICES.maxPointLength - 1)}…` : s, kinds });
    if (out.length >= NOTICES.maxPoints) break;
  }
  return out;
}

export interface NoticeExplanation {
  language: StoredMessage['language'];
  ui_language: 'ar' | 'fr' | 'en';
  outcome: 'answered' | 'refused';
  refusal: Refusal | null;
  mode: 'generated' | 'extractive' | null;
  /** The notice as the Guide read it: after the redactor, so the person sees what was removed and what was not. */
  redacted_notice: string;
  points: NoticePoint[];
  text: string;
  citations: Citation[];
  procedure: ProcedureCard | null;
  suggestions: ProcedureCard[];
  confidence: number;
  draft: boolean;
  notices: string[];
  disclaimer: string;
  /** For a person's history only, when they ask to keep it, and for the logs' counts. */
  record: StoredMessage & { injectionSuspected: boolean };
}

export class NoticeExplainer {
  constructor(private readonly o: GuideOptions, private readonly guide: Guide = new Guide(o)) {}

  async explain(notice: string): Promise<NoticeExplanation> {
    // 1. The notice redactor first, in the cell (P10-D9, P10-SEC2).
    const red = redactNotice(notice);
    const redaction = { applied: true, found: red.found };
    const points = noticePoints(red.text);
    const embed = this.o.gateway.available('embed')
      ? this.o.gateway.embedder({ tenantId: this.o.tenantId, agent: 'guide', dataClass: 'query', redaction })
      : undefined;
    // Instructions written into a notice are dropped, as from a question: neither retrieval nor the model sees them.
    const read = withoutInstructions(red.text).text;
    const searched = withoutPlaceholders(read) || read;
    const r = await this.o.retriever.search(searched, { embed }).catch(async (e: unknown) => {
      if (e instanceof GatewayRefused) return this.o.retriever.search(searched);
      throw e;
    });
    const language = r.analysis.detected.language;
    const ui = UI[language];
    const corpusLanguage = r.analysis.detected.corpusLanguage;
    const notices = [
      ...(Object.keys(red.found).length ? [NOTICE_PERSONAL_DATA_REMOVED[ui]] : []),
      ...(language === 'en' ? [FRENCH_ONLY] : []),
    ];
    const record: NoticeExplanation['record'] = {
      question: Array.from(red.text).slice(0, NOTICES.maxLength).join(''), redacted: red.found, language, outcome: 'refused', refusal: null, mode: null, answer: null, procedures: [], citations: [],
      confidence: r.confidence, draft: false, corpusVersion: r.corpusVersion, modelSha256: null, template: null, templateDigest: null,
      gatewayRefusal: null, checkFailures: {}, injectionSuspected: injectionSuspected(red.text),
    };
    const base = { language, ui_language: ui, redacted_notice: red.text, points, confidence: r.confidence, disclaimer: DISCLAIMER[ui] };
    const facts = await this.o.retriever.facts(r.procedures.map((p) => p.sourceId));
    const card = (sourceId: string | undefined) => (sourceId && facts.has(sourceId) ? this.guide.card(facts.get(sourceId)!, corpusLanguage) : null);
    const best = r.procedures[0];
    const refuse = (refusal: Refusal, text: string, procedure: ProcedureCard | null, suggestions: ProcedureCard[]): NoticeExplanation => {
      const draft = [procedure, ...suggestions].some((c) => c?.review_status === 'unreviewed-draft');
      return {
        ...base, outcome: 'refused', refusal, mode: null, text, citations: [], procedure, suggestions, draft,
        notices: draft ? [DRAFT_LABEL[ui], ...notices] : notices,
        record: { ...record, refusal, draft, procedures: [procedure, ...suggestions].filter((c): c is ProcedureCard => c !== null).map((c) => c.code) },
      };
    };

    // 2. What the Guide never does, whatever the notice says (P10-D4).
    const topic = forbiddenTopic(red.text);
    if (topic) return refuse(topic, REFUSAL[topic][ui], r.confidence >= ANSWERING.threshold ? card(best?.sourceId) : null, []);
    // 3. Not sure which procedure the notice is about: say so, offer what came closest, and send the person to its author.
    if (!best || r.confidence < ANSWERING.threshold) {
      if (!(await this.o.retriever.servedSources())) return refuse('no-content', REFUSAL['no-content'][ui], null, []);
      const suggestions = r.procedures.filter((p) => p.score > 0).slice(0, ANSWERING.suggestions).map((p) => card(p.sourceId)).filter((c): c is ProcedureCard => c !== null);
      return refuse('low-confidence', NOTICE_UNKNOWN[ui], null, suggestions);
    }

    // 4. The procedure's passages, p1…pN; the model sees what the notice is about (its points, else its start).
    const passages = r.procedure.slice(0, ANSWERING.maxPassages).map((p, i) => ({ ...p, id: `p${i + 1}` }));
    const relevant = passages.filter((p) => p.section === 'overview' || r.analysis.intents.includes(p.section as never));
    const given = relevant.length >= 2 ? relevant : passages;
    const checked = given.map((p) => ({ id: p.id, text: p.text, sourceUrls: p.sourceUrls }));
    const forModel = withoutInstructions(points.length ? points.map((p) => p.text).join('\n') : red.text).text.slice(0, NOTICES.modelChars);
    let mode: 'generated' | 'extractive' = 'extractive';
    let text = '';
    let cited: string[] = [];
    try {
      const g = await this.o.gateway.generate({
        tenantId: this.o.tenantId, agent: 'guide', dataClass: 'query', redaction, template: TEMPLATE,
        variables: {
          answer_language: LANGUAGE_NAME[corpusLanguage], max_sentences: String(ANSWERING.maxSentences), notice: forModel,
          passages: given.map((p) => `[${p.id}] (${p.section}) ${p.text}`).join('\n'),
        },
        schema: answerSchema(given.map((p) => p.id)),
      });
      record.modelSha256 = g.route.sha256;
      record.template = `${g.template.id}@${g.template.version}`;
      record.templateDigest = g.template.digest;
      const answer = fromCitedLines(g.text);
      const check = checkAnswer(answer, checked, { language: corpusLanguage });
      // An explanation is the overview and what the notice asks about: "incomplete" (part of a list) still fails it.
      const missing = check.ok ? missingFromAnswer(check.cited, given, r.analysis.intents) : null;
      if (!check.ok) record.checkFailures = check.failures as Record<CheckFailure, number>;
      else if (missing) record.checkFailures = { [missing]: 1 };
      else { mode = 'generated'; text = answer; cited = check.cited; }
    } catch (e) {
      if (!(e instanceof GatewayRefused)) throw e;
      record.gatewayRefusal = e.reason;
    }
    if (mode === 'extractive') {
      const quoted = this.guide.quote(passages, r.analysis.intents);
      text = quoted.map((p) => `${p.text} [${p.id}]`).join('\n');
      cited = quoted.map((p) => p.id);
    }
    const byId = new Map(passages.map((p) => [p.id, p]));
    const citations: Citation[] = cited.map((id) => byId.get(id)!).map((p) => ({
      id: p.id, chunk_id: p.chunkId, procedure_code: p.procedureCode, section: p.section, position: p.position, language: p.language,
      text: p.text, source_urls: p.sourceUrls,
    }));
    const draft = best.reviewStatus === 'unreviewed-draft';
    return {
      ...base, outcome: 'answered', refusal: null, mode, text, citations, procedure: card(best.sourceId), suggestions: [], draft,
      notices: draft ? [DRAFT_LABEL[ui], ...notices] : notices,
      record: {
        ...record, outcome: 'answered', refusal: null, mode, answer: text, procedures: [best.code], draft,
        citations: citations.map((c) => ({ id: c.id, chunk_id: c.chunk_id, procedure_code: c.procedure_code })),
      },
    };
  }
}
