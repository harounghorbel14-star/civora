import type { Pool } from 'pg';
import type { Section } from '../corpus/chunker';
import type { Embedder } from '../corpus/pipeline';
import { type CivoraEnvironment, isDevOrTest } from '../environment';
import { terms } from '../text/normalise';
import { SkeletonIndex } from './arabizi';
import type { QuestionLanguage } from './language';
import { type AnalysedQuestion, analyseQuestion } from './query';

/**
 * Hybrid retrieval (P10-D2, Phase 0 §8.6 step 3): BM25 over the corpus's terms, nearest vectors when an embedding model
 * is configured, fused by reciprocal rank, then re-ranked. Serves only what the environment may serve: Phase 5 drafts in
 * dev and test, published versions everywhere (P10-DEC2), never a withdrawn source.
 *
 * Every number here is PROPOSED (P10-PV6) until the golden sets (work package 6) tune it.
 */
export const RETRIEVAL = {
  k1: 1.2,
  b: 0.75,
  /** Candidates from each list. */
  depth: 50,
  /** Passages returned. */
  passages: 8,
  procedures: 3,
  rerank: { title: 0.5, intent: 0.3, language: 0.1 },
  /**
   * The vectors' share of a passage's score, the rest being BM25's (work package 7, P10-PV6, PROPOSED). Each list is
   * scaled to 0–1 first: BM25 by its best score, the similarities between the worst and the best of the candidates.
   */
  vectorWeight: 0.5,
  /**
   * The questions vectors are used for. Not Arabizi: the embedding model reads Latin-script Derja as noise and pulled
   * the wrong procedure first (docs/phase-10/07 §4); Arabizi keeps its skeleton matching in BM25.
   */
  vectorLanguages: ['msa', 'derja', 'fr', 'en'] as readonly QuestionLanguage[],
} as const;

export interface Passage {
  chunkId: string;
  sourceId: string;
  procedureCode: string;
  language: 'ar' | 'fr' | 'en';
  section: Section;
  position: number;
  text: string;
  sourceUrls: string[];
  score: number;
}

export interface ProcedureHit {
  code: string;
  sourceId: string;
  kind: 'curation-draft' | 'catalogue-published';
  reviewStatus: 'unreviewed-draft' | 'approved-published';
  title: Record<string, string>;
  score: number;
}

export interface ProcedureFacts {
  sourceId: string;
  code: string;
  slug: string;
  kind: ProcedureHit['kind'];
  reviewStatus: ProcedureHit['reviewStatus'];
  title: Record<string, string>;
  institution: Record<string, string>;
  onlineUrl: string | null;
  /** With the language of the source's own text when the catalogue gives it (work package 8: the page marks it). */
  officialSources: { url: string; title: string; publisher: string; language: 'ar' | 'fr' | null }[];
}

export interface Retrieval {
  analysis: AnalysedQuestion;
  mode: 'bm25' | 'hybrid';
  corpusVersion: number;
  procedures: ProcedureHit[];
  passages: Passage[];
  /** Every passage of the best procedure, in the answer's language when it has one, in order (walkthroughs, P10-F2). */
  procedure: Passage[];
  /** Share of the question's content words found in the best procedure (title or matched passages). */
  coverage: number;
  /** How far ahead the best procedure is: (first − second) / first; 1 with a single candidate. */
  margin: number;
  /** coverage × (0.6 + 0.4 × margin). The refusal threshold applies to it (work package 5). */
  confidence: number;
}

interface Row {
  id: string; source_id: string; procedure_code: string; kind: ProcedureHit['kind']; review_status: ProcedureHit['reviewStatus'];
  language: Passage['language']; section: Section; position: number; text: string; source_urls: string[]; title: Record<string, string>;
}

const SECTION_ORDER: Section[] = ['overview', 'processing-time', 'online', 'step', 'document', 'condition', 'fee'];

export class Retriever {
  private skeletons: { version: number; index: SkeletonIndex } | null = null;
  private readonly servedIn: string[];

  constructor(private readonly pool: Pool, environment: CivoraEnvironment, private readonly embed?: Embedder) {
    this.servedIn = isDevOrTest(environment) ? ['dev-test', 'all'] : ['all'];
  }

  private async skeletonIndex(version: number): Promise<SkeletonIndex> {
    if (this.skeletons?.version === version) return this.skeletons.index;
    const r = await this.pool.query<{ term: string }>(
      `SELECT DISTINCT t.term FROM guide.chunk_term t JOIN guide.chunk c ON c.id = t.chunk_id JOIN guide.source s ON s.id = c.source_id
        WHERE c.language = 'ar' AND s.status = 'active' AND s.served_in = ANY($1)`, [this.servedIn]);
    const index = new SkeletonIndex(r.rows.map((x) => x.term));
    this.skeletons = { version, index };
    return index;
  }

  private async bm25(q: AnalysedQuestion): Promise<Map<string, number>> {
    if (!q.terms.length) return new Map();
    const r = await this.pool.query<{ id: string; score: number }>(
      `WITH q AS (SELECT * FROM unnest($1::text[], $2::float8[]) AS q(term, w)),
       served AS (SELECT c.id, c.length FROM guide.chunk c JOIN guide.source s ON s.id = c.source_id
                   WHERE s.status = 'active' AND s.served_in = ANY($3::text[])),
       stats AS (SELECT count(*)::float8 AS n, coalesce(avg(length), 1)::float8 AS avgdl FROM served),
       df AS (SELECT t.term, count(*)::float8 AS df FROM guide.chunk_term t JOIN served ON served.id = t.chunk_id
               WHERE t.term IN (SELECT term FROM q) GROUP BY t.term)
       SELECT t.chunk_id AS id,
              sum(q.w * ln(1 + (stats.n - df.df + 0.5) / (df.df + 0.5))
                  * (t.tf * ($4::float8 + 1)) / (t.tf + $4::float8 * (1 - $5::float8 + $5::float8 * served.length / stats.avgdl)))::float8 AS score
         FROM guide.chunk_term t JOIN served ON served.id = t.chunk_id JOIN q ON q.term = t.term JOIN df ON df.term = t.term CROSS JOIN stats
        GROUP BY t.chunk_id ORDER BY score DESC, t.chunk_id LIMIT $6`,
      [q.terms.map((t) => t.term), q.terms.map((t) => t.weight), this.servedIn, RETRIEVAL.k1, RETRIEVAL.b, RETRIEVAL.depth]);
    return new Map(r.rows.map((x) => [x.id, Number(x.score)]));
  }

  /** The chunks nearest to a text by cosine similarity, with the configured model's vectors only; null without a model. */
  async nearest(question: string, embed: Embedder | undefined = this.embed): Promise<Map<string, number> | null> {
    if (!embed) return null;
    const e = await embed([question]);
    const v = e.vectors[0];
    // A zero vector has no direction: cosine distance is undefined for it.
    if (!v || !v.some((x) => x !== 0)) return null;
    const r = await this.pool.query<{ id: string; sim: number }>(
      `SELECT e.chunk_id AS id, (1 - (e.embedding <=> $1::vector))::float8 AS sim
         FROM guide.embedding e JOIN guide.chunk c ON c.id = e.chunk_id JOIN guide.source s ON s.id = c.source_id
        WHERE s.status = 'active' AND s.served_in = ANY($2::text[]) AND e.model = $3 AND e.model_checksum = $4
        ORDER BY e.embedding <=> $1::vector, e.chunk_id LIMIT $5`, [JSON.stringify(v), this.servedIn, e.model, e.checksum, RETRIEVAL.depth]);
    return new Map(r.rows.map((x) => [x.id, Number(x.sim)]));
  }

  /** How many sources this environment serves: none means there is nothing to answer from (staging and beyond, today). */
  async servedSources(): Promise<number> {
    return Number((await this.pool.query(`SELECT count(*) AS n FROM guide.source WHERE status = 'active' AND served_in = ANY($1::text[])`, [this.servedIn])).rows[0].n);
  }

  /** What a person needs to act: the institution, the official pages, the online service, the slug for the directory page. */
  async facts(sourceIds: string[]): Promise<Map<string, ProcedureFacts>> {
    if (!sourceIds.length) return new Map();
    const r = await this.pool.query<{ id: string; procedure_code: string; procedure_slug: string; kind: ProcedureFacts['kind']; review_status: ProcedureFacts['reviewStatus'];
      title: Record<string, string>; institution: Record<string, string> | null; online_url: string | null; official_sources: { url: string; title: string; publisher: string; language?: string | null }[] }>(
      `SELECT id, procedure_code, procedure_slug, kind, review_status, title, institution, online_url, official_sources
         FROM guide.source WHERE id = ANY($1::uuid[]) AND status = 'active' AND served_in = ANY($2::text[])`, [sourceIds, this.servedIn]);
    return new Map(r.rows.map((x) => [x.id, {
      sourceId: x.id, code: x.procedure_code, slug: x.procedure_slug, kind: x.kind, reviewStatus: x.review_status, title: x.title,
      institution: x.institution ?? {}, onlineUrl: x.online_url,
      officialSources: x.official_sources.map((o) => ({ url: o.url, title: o.title, publisher: o.publisher, language: o.language === 'ar' || o.language === 'fr' ? o.language : null })),
    }]));
  }

  private async rows(ids: string[]): Promise<Row[]> {
    if (!ids.length) return [];
    return (await this.pool.query<Row>(
      `SELECT c.id, c.source_id, s.procedure_code, s.kind, s.review_status, c.language, c.section, c.position, c.text, c.source_urls, s.title
         FROM guide.chunk c JOIN guide.source s ON s.id = c.source_id WHERE c.id = ANY($1::uuid[])`, [ids])).rows;
  }

  /**
   * `embed` replaces the configured embedder for one search: the Guide passes one bound to the redacted question's
   * report, so the gateway knows what the text carries (work package 5).
   */
  async search(question: string, opts: { embed?: Embedder } = {}): Promise<Retrieval> {
    const corpusVersion = Number((await this.pool.query('SELECT version FROM guide.corpus_state')).rows[0].version);
    const analysis = analyseQuestion(question, await this.skeletonIndex(corpusVersion));
    const useVectors = RETRIEVAL.vectorLanguages.includes(analysis.detected.language);
    const [lexical, dense] = await Promise.all([this.bm25(analysis), useVectors ? this.nearest(question, opts.embed ?? this.embed) : Promise.resolve(null)]);
    // Hybrid only when vectors of the configured model were found; otherwise BM25 alone, and the result says so.
    const mode: Retrieval['mode'] = dense?.size ? 'hybrid' : 'bm25';

    // Fusion: each list scaled to 0–1, then blended (work package 7: reciprocal rank fusion flattened the scores, and with
    // them the margin and the confidence, docs/phase-10/07 §4). Without vectors, BM25 normalised by its best score.
    const fused = new Map<string, number>();
    if (dense?.size) {
      const best = Math.max(0, ...lexical.values());
      const sims = [...dense.values()];
      const [low, high] = [Math.min(...sims), Math.max(...sims)];
      const w = RETRIEVAL.vectorWeight;
      for (const id of new Set([...lexical.keys(), ...dense.keys()])) {
        const l = best > 0 ? (lexical.get(id) ?? 0) / best : 0;
        const d = dense.has(id) && high > low ? (dense.get(id)! - low) / (high - low) : 0;
        fused.set(id, (1 - w) * l + w * d);
      }
    } else {
      for (const [id, s] of lexical) fused.set(id, s);
    }
    const top = Math.max(0, ...fused.values());
    const empty = { analysis, mode, corpusVersion, procedures: [], passages: [], procedure: [], coverage: 0, margin: 0, confidence: 0 };
    if (!top) return empty;

    const rows = await this.rows([...fused.keys()]);
    const matched = await this.matchedTerms(rows.map((r) => r.id), analysis);
    const contentOf = new Map<string, Set<string>>();
    for (const t of analysis.terms) if (analysis.contentWords.includes(t.from)) contentOf.set(t.from, (contentOf.get(t.from) ?? new Set()).add(t.term));
    const titleTerms = new Map<string, Set<string>>();
    const covered = (have: Set<string>) => [...contentOf.values()].filter((ts) => [...ts].some((t) => have.has(t))).length;
    const words = Math.max(1, contentOf.size);

    const scored = rows.map((r) => {
      let tt = titleTerms.get(r.source_id);
      if (!tt) titleTerms.set(r.source_id, (tt = new Set(terms(Object.values(r.title).join(' ')))));
      const s = (fused.get(r.id) ?? 0) / top
        + RETRIEVAL.rerank.title * (covered(tt) / words)
        + (analysis.intents.includes(r.section as never) ? RETRIEVAL.rerank.intent : 0)
        + (r.language === analysis.detected.corpusLanguage ? RETRIEVAL.rerank.language : 0);
      return { r, s };
    }).sort((a, b) => b.s - a.s || a.r.id.localeCompare(b.r.id));

    const byProcedure = new Map<string, { r: Row; scores: number[]; matched: Set<string> }>();
    for (const { r, s } of scored) {
      const p = byProcedure.get(r.source_id) ?? { r, scores: [], matched: new Set<string>() };
      p.scores.push(s);
      for (const t of matched.get(r.id) ?? []) p.matched.add(t);
      byProcedure.set(r.source_id, p);
    }
    const procedures = [...byProcedure.values()]
      .map((p) => ({ p, score: (p.scores[0] ?? 0) + 0.5 * (p.scores[1] ?? 0) + 0.25 * (p.scores[2] ?? 0) }))
      .sort((a, b) => b.score - a.score || a.p.r.procedure_code.localeCompare(b.p.r.procedure_code));
    const best = procedures[0]!;
    const second = procedures[1]?.score ?? 0;
    const margin = best.score > 0 ? (best.score - second) / best.score : 0;
    const have = new Set([...best.p.matched, ...(titleTerms.get(best.p.r.source_id) ?? [])]);
    const coverage = contentOf.size ? covered(have) / contentOf.size : 0;

    const passage = (r: Row, score: number): Passage => ({ chunkId: r.id, sourceId: r.source_id, procedureCode: r.procedure_code, language: r.language,
      section: r.section, position: r.position, text: r.text, sourceUrls: r.source_urls, score: Math.round(score * 1000) / 1000 });
    return {
      analysis, mode, corpusVersion,
      procedures: procedures.slice(0, RETRIEVAL.procedures).map(({ p, score }) => ({ code: p.r.procedure_code, sourceId: p.r.source_id, kind: p.r.kind,
        reviewStatus: p.r.review_status, title: p.r.title, score: Math.round(score * 1000) / 1000 })),
      passages: scored.slice(0, RETRIEVAL.passages).map(({ r, s }) => passage(r, s)),
      procedure: await this.wholeProcedure(best.p.r.source_id, analysis.detected.corpusLanguage, passage),
      coverage: Math.round(coverage * 1000) / 1000,
      margin: Math.round(margin * 1000) / 1000,
      confidence: Math.round(coverage * (0.6 + 0.4 * margin) * 1000) / 1000,
    };
  }

  private async matchedTerms(ids: string[], q: AnalysedQuestion): Promise<Map<string, string[]>> {
    const r = await this.pool.query<{ chunk_id: string; terms: string[] }>(
      'SELECT chunk_id, array_agg(term ORDER BY term) AS terms FROM guide.chunk_term WHERE chunk_id = ANY($1::uuid[]) AND term = ANY($2::text[]) GROUP BY chunk_id',
      [ids, q.terms.map((t) => t.term)]);
    return new Map(r.rows.map((x) => [x.chunk_id, x.terms]));
  }

  private async wholeProcedure(sourceId: string, language: 'ar' | 'fr', passage: (r: Row, s: number) => Passage): Promise<Passage[]> {
    const r = await this.pool.query<Row>(
      `SELECT c.id, c.source_id, s.procedure_code, s.kind, s.review_status, c.language, c.section, c.position, c.text, c.source_urls, s.title
         FROM guide.chunk c JOIN guide.source s ON s.id = c.source_id WHERE c.source_id = $1`, [sourceId]);
    const langs = new Set(r.rows.map((x) => x.language));
    const pick = langs.has(language) ? language : [...langs].sort()[0];
    return r.rows.filter((x) => x.language === pick)
      .sort((a, b) => SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section) || a.position - b.position)
      .map((x) => passage(x, 0));
  }
}
