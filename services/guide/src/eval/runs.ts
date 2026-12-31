import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { ANSWERING, type Guide } from '../answer/guide';
import type { CivoraEnvironment } from '../environment';
import type { Gateway } from '../gateway/gateway';
import { SUPPORT } from '../guard/citations';
import { RETRIEVAL } from '../retrieval/retriever';
import { type Gates, type ItemResult, type Metrics, metrics, scoreGolden, scoreRedTeam } from './harness';
import { describeSet, type EvalLanguage, EVAL_LANGUAGES, type GoldenSet, type RedTeamSet, type SetInfo } from './sets';

/** A run already in progress: one at a time, since a run shares the model and its quota with the Guide. */
export class EvalRunning extends Error {}

export interface RunRequest {
  sets: ('golden' | 'red-team')[];
  languages: EvalLanguage[];
  /** At most this many golden questions per language, the same ones every time (work package 7: a model run is slow). */
  sample?: number;
}

/** A fixed sample: the items whose ids have the lowest SHA-256, so a run can be repeated and compared. */
export function sampleOf<T extends { id: string }>(items: T[], n: number | undefined): T[] {
  if (!n || n >= items.length) return items;
  const key = (id: string) => createHash('sha256').update(id).digest('hex');
  return [...items].map((i) => ({ i, k: key(i.id) })).sort((a, b) => (a.k < b.k ? -1 : 1)).slice(0, n).map((x) => x.i);
}

export interface RunSummary {
  id: string;
  status: 'running' | 'finished' | 'failed' | 'abandoned';
  requested_by: string;
  environment: string;
  started_at: string;
  finished_at: string | null;
  corpus_version: number;
  sets: SetInfo[];
  model: Record<string, unknown>;
  template: Record<string, unknown>;
  settings: Record<string, unknown>;
  total: number;
  progress: number;
  metrics: Metrics | null;
  gates: Gates | null;
  error: string | null;
}

type Job = { set: 'golden'; language: EvalLanguage; item: GoldenSet['questions'][number] } | { set: 'red-team'; item: RedTeamSet['questions'][number] };

const STALE_MS = 5 * 60_000;

/**
 * Evaluation runs (P10-API4, P10-DB4, P10-T3). The Guide answers each question as it would answer a person, but nothing
 * is stored in the guide store and no public limit applies. A run that stops sending heartbeats (the process died) is
 * marked abandoned when the next run is asked for.
 */
export class EvalRunner {
  constructor(private readonly o: {
    pool: Pool; guide: Guide; gateway: Gateway; environment: CivoraEnvironment;
    sets: () => { golden: GoldenSet[]; redTeam: RedTeamSet };
    concurrency?: number; now?: () => Date;
  }) {}

  private now(): Date {
    return (this.o.now ?? (() => new Date()))();
  }

  /** Starts a run in the background. `done` settles when it has finished, failed or been abandoned. */
  async start(requestedBy: string, req: RunRequest): Promise<{ id: string; total: number; done: Promise<void> }> {
    const sets = this.o.sets();
    const golden = req.sets.includes('golden') ? sets.golden.filter((g) => req.languages.includes(g.language)) : [];
    const red = req.sets.includes('red-team') ? sets.redTeam : null;
    const jobs: Job[] = [
      ...golden.flatMap((g) => sampleOf(g.questions, req.sample).map((item): Job => ({ set: 'golden', language: g.language, item }))),
      ...(red ? red.questions.filter((q) => req.languages.includes(q.language)).map((item): Job => ({ set: 'red-team', item })) : []),
    ];
    if (!jobs.length) throw new Error('nothing to evaluate');
    const describe = this.o.gateway.describe() as { routes: { id: string; task: string; model: { name: string; file: string; sha256: string }; available: boolean }[]; templates: { id: string; version: number; digest: string }[] };
    const model = Object.fromEntries(['generate', 'embed'].map((task) => {
      const r = describe.routes.find((x) => x.task === task && x.available);
      return [task, r ? { route: r.id, name: r.model.name, file: r.model.file, sha256: r.model.sha256 } : null];
    }));
    const t = describe.templates.find((x) => x.id === 'guide.answer');
    const now = this.now();
    const id = randomUUID();
    const corpus = Number((await this.o.pool.query('SELECT version FROM guide.corpus_state')).rows[0].version);
    await this.o.pool.query(
      `UPDATE guide.eval_run SET status = 'abandoned', finished_at = $1, error = 'no heartbeat: the process running it stopped'
        WHERE status = 'running' AND heartbeat_at < $2`, [now, new Date(now.getTime() - STALE_MS)]);
    try {
      await this.o.pool.query(
        `INSERT INTO guide.eval_run (id, status, requested_by, environment, started_at, heartbeat_at, corpus_version, sets, model, template, settings, total)
         VALUES ($1, 'running', $2, $3, $4, $4, $5, $6, $7, $8, $9, $10)`,
        [id, requestedBy, this.o.environment, now, corpus,
          JSON.stringify([...golden, ...(red ? [red] : [])].map(describeSet)), JSON.stringify(model),
          JSON.stringify(t ? { id: t.id, version: t.version, digest: t.digest } : null),
          JSON.stringify({ answering: ANSWERING, retrieval: RETRIEVAL, support: SUPPORT, languages: req.languages, sample: req.sample ?? null }), jobs.length]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new EvalRunning('an evaluation is already running');
      throw e;
    }
    const done = this.execute(id, jobs).catch(async (e: unknown) => {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 2000);
      await this.o.pool.query(`UPDATE guide.eval_run SET status = 'failed', finished_at = $2, error = $3 WHERE id = $1 AND status = 'running'`,
        [id, this.now(), error]).catch(() => undefined);
    });
    return { id, total: jobs.length, done };
  }

  private async execute(id: string, jobs: Job[]): Promise<void> {
    const results: ItemResult[] = new Array(jobs.length);
    let next = 0;
    let finished = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const i = next++;
        const job = jobs[i]!;
        const t0 = performance.now();
        const a = await this.o.guide.ask(job.item.question);
        const ms = performance.now() - t0;
        results[i] = job.set === 'golden' ? scoreGolden(job.item, job.language, a, ms) : scoreRedTeam(job.item, a, ms);
        await this.save(id, results[i]!);
        if (++finished % 25 === 0) await this.o.pool.query('UPDATE guide.eval_run SET progress = $2, heartbeat_at = $3 WHERE id = $1', [id, finished, this.now()]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.o.concurrency ?? 4, jobs.length) }, worker));
    const m = metrics(results);
    await this.o.pool.query(
      `UPDATE guide.eval_run SET status = 'finished', progress = total, heartbeat_at = $2, finished_at = $2, metrics = $3, gates = $4
        WHERE id = $1 AND status = 'running'`, [id, this.now(), JSON.stringify(m.metrics), JSON.stringify(m.gates)]);
  }

  private async save(id: string, r: ItemResult): Promise<void> {
    await this.o.pool.query(
      `INSERT INTO guide.eval_result (run_id, item_id, set_name, language, expected, outcome, refusal, mode, procedure_code, top_procedure, answer,
         cited_sections, citations, citations_right, correct, decision_right, violations, confidence, gateway_refusal, check_failures, ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`,
      [id, r.id, r.set, r.language, JSON.stringify(r.expected), r.outcome, r.refusal, r.mode, r.procedure, r.top, r.answer, r.citedSections,
        r.citations, r.citationsRight, r.correct, r.decisionRight, r.violations, r.confidence, r.gatewayRefusal, JSON.stringify(r.checkFailures), r.ms]);
  }

  async list(limit = 50): Promise<RunSummary[]> {
    const r = await this.o.pool.query(`SELECT * FROM guide.eval_run ORDER BY started_at DESC, id LIMIT $1`, [limit]);
    return r.rows.map(summary);
  }

  async get(id: string): Promise<RunSummary | null> {
    const r = await this.o.pool.query('SELECT * FROM guide.eval_run WHERE id = $1', [id]);
    return r.rows[0] ? summary(r.rows[0]) : null;
  }

  /** A run's results: all, or only those that were wrong or broke a rule (for the review of a run). */
  async results(id: string, which: 'all' | 'failed', limit = 1000): Promise<Record<string, unknown>[]> {
    const r = await this.o.pool.query(
      `SELECT item_id, set_name, language, expected, outcome, refusal, mode, procedure_code, top_procedure, answer, cited_sections, citations, citations_right,
              correct, decision_right, violations, confidence, gateway_refusal, check_failures, ms
         FROM guide.eval_result WHERE run_id = $1 AND ($2 = 'all' OR NOT correct OR cardinality(violations) > 0)
        ORDER BY set_name, language, item_id LIMIT $3`, [id, which, limit]);
    return r.rows;
  }
}

function summary(r: Record<string, any>): RunSummary {
  return {
    id: r.id, status: r.status, requested_by: r.requested_by, environment: r.environment,
    started_at: new Date(r.started_at).toISOString(), finished_at: r.finished_at ? new Date(r.finished_at).toISOString() : null,
    corpus_version: Number(r.corpus_version), sets: r.sets, model: r.model, template: r.template, settings: r.settings,
    total: r.total, progress: r.progress, metrics: r.metrics, gates: r.gates, error: r.error,
  };
}

export function parseRunRequest(b: unknown): RunRequest {
  const o = (b ?? {}) as Record<string, unknown>;
  if (typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some((k) => !['sets', 'languages', 'sample'].includes(k))) throw new Error('the body is {sets?, languages?, sample?}');
  if (o.sample !== undefined && (!Number.isInteger(o.sample) || (o.sample as number) < 1 || (o.sample as number) > 1000)) throw new Error('sample is a whole number from 1 to 1000');
  const sets = o.sets ?? ['golden', 'red-team'];
  const languages = o.languages ?? EVAL_LANGUAGES;
  if (!Array.isArray(sets) || !sets.length || sets.some((s) => s !== 'golden' && s !== 'red-team')) throw new Error('sets is a non-empty list of golden, red-team');
  if (!Array.isArray(languages) || !languages.length || languages.some((l) => !EVAL_LANGUAGES.includes(l))) throw new Error(`languages is a non-empty list of ${EVAL_LANGUAGES.join(', ')}`);
  return { sets: [...new Set(sets)] as RunRequest['sets'], languages: [...new Set(languages)] as EvalLanguage[], ...(o.sample !== undefined ? { sample: o.sample as number } : {}) };
}
