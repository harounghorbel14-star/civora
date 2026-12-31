import type { Embedder } from './pipeline';
import type { Pool, PoolClient } from 'pg';
import type { Chunk } from './chunker';
import { ANALYSER, termFrequencies } from '../text/normalise';
import type { ProcedureContent } from './content';

/** What the corpus records about a source (P10-DB1; Phase 0 §8.6 provenance). */
export interface SourceRecord {
  id: string;
  kind: 'curation-draft' | 'catalogue-published';
  procedureCode: string;
  procedureVersion: number | null;
  reviewStatus: 'unreviewed-draft' | 'approved-published';
  servedIn: 'dev-test' | 'all';
  checksum: string;
  status: 'active' | 'withdrawn';
  lastVerifiedOn: string;
  indexedAt: string | null;
  indexedCorpusVersion: number | null;
  chunks: number;
  /** Withdrawn from the admin console (work package 8b): by whom (a staff subject), when, why; null while active. */
  withdrawal: { by: string; at: string; reason: string } | null;
}

export class SourceNotActive extends Error {}

export interface NewSource {
  kind: SourceRecord['kind'];
  content: ProcedureContent;
  checksum: string;
  registeredBy: string;
}

const LICENCE = {
  'curation-draft': 'Phase 5 manual curation from public official pages, each fact cited; no bulk copying (X-04). Unreviewed draft: dev and test only (P10-DEC2)',
  'catalogue-published': 'Published in the directory after four-eyes approval with the approver\'s attestation (Phase 5 doc 12); facts cited (X-04)',
} as const;

const SELECT = `SELECT s.id, s.kind, s.procedure_code, s.procedure_version, s.review_status, s.served_in, s.checksum, s.status,
  to_char(s.last_verified_on, 'YYYY-MM-DD') AS last_verified_on, s.indexed_at, s.indexed_corpus_version, s.withdrawn_by, s.withdrawn_at, s.withdrawal_reason,
  (SELECT count(*) FROM guide.chunk c WHERE c.source_id = s.id)::int AS chunks FROM guide.source s`;

function record(r: Record<string, unknown>): SourceRecord {
  return {
    id: r.id as string, kind: r.kind as SourceRecord['kind'], procedureCode: r.procedure_code as string,
    procedureVersion: (r.procedure_version as number | null) ?? null, reviewStatus: r.review_status as SourceRecord['reviewStatus'],
    servedIn: r.served_in as SourceRecord['servedIn'], checksum: r.checksum as string, status: r.status as SourceRecord['status'],
    lastVerifiedOn: r.last_verified_on as string,
    indexedAt: r.indexed_at ? (r.indexed_at as Date).toISOString() : null,
    indexedCorpusVersion: r.indexed_corpus_version === null || r.indexed_corpus_version === undefined ? null : Number(r.indexed_corpus_version),
    chunks: r.chunks as number,
    withdrawal: r.withdrawn_at ? { by: r.withdrawn_by as string, at: (r.withdrawn_at as Date).toISOString(), reason: r.withdrawal_reason as string } : null,
  };
}

export class CorpusStore {
  constructor(private readonly pool: Pool) {}

  async list(): Promise<SourceRecord[]> {
    return (await this.pool.query(`${SELECT} ORDER BY s.procedure_code, s.kind`)).rows.map(record);
  }

  async get(id: string): Promise<SourceRecord | null> {
    const r = (await this.pool.query(`${SELECT} WHERE s.id = $1`, [id])).rows[0];
    return r ? record(r) : null;
  }

  /**
   * Takes a source out of answers (work package 8b): it is no longer searched or cited, and the corpus version moves on.
   * Its passages stay, so an editor who registers or reindexes it again brings it back. Refused unless it is active.
   */
  async withdraw(id: string, by: string, reason: string): Promise<SourceRecord> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(`UPDATE guide.source SET status = 'withdrawn', withdrawn_by = $2, withdrawn_at = now(), withdrawal_reason = $3
         WHERE id = $1 AND status = 'active' RETURNING id`, [id, by, reason]);
      if (!r.rowCount) throw new SourceNotActive('no active source with this id');
      await client.query('UPDATE guide.corpus_state SET version = version + 1, changed_at = now()');
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    return (await this.get(id))!;
  }

  async corpusVersion(): Promise<number> {
    return Number((await this.pool.query('SELECT version FROM guide.corpus_state')).rows[0].version);
  }

  /**
   * Registers or refreshes a source and replaces its chunks, terms and embeddings in one transaction. Unchanged content
   * (same checksum, already indexed) changes nothing and keeps the corpus version. Returns the source and whether the
   * corpus changed.
   */
  async upsert(s: NewSource, chunks: Chunk[], embed?: Embedder): Promise<{ id: string; changed: boolean }> {
    const p = s.content;
    const draft = s.kind === 'curation-draft';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const existing = (await client.query('SELECT id, checksum, indexed_at, analyser, status FROM guide.source WHERE kind = $1 AND procedure_code = $2 FOR UPDATE', [s.kind, p.code])).rows[0] as
        { id: string; checksum: string; indexed_at: Date | null; analyser: string; status: SourceRecord['status'] } | undefined;
      // Unchanged content is not indexed again, unless some passage lacks a vector from the embedding model in use
      // (work package 7: the model came after the content, or the model changed).
      const model = embed?.current?.();
      const vectorsMissing = existing && model ? Number((await client.query(
        `SELECT count(*) AS n FROM guide.chunk c LEFT JOIN guide.embedding e ON e.chunk_id = c.id AND e.model = $2 AND e.model_checksum = $3
          WHERE c.source_id = $1 AND e.chunk_id IS NULL`, [existing.id, model.model, model.checksum])).rows[0].n) > 0 : false;
      if (existing && existing.checksum === s.checksum && existing.indexed_at && existing.analyser === ANALYSER && !vectorsMissing) {
        await client.query(`UPDATE guide.source SET status = 'active', withdrawn_by = NULL, withdrawn_at = NULL, withdrawal_reason = NULL, retrieved_at = now()
          WHERE id = $1`, [existing.id]);
        // A withdrawn source served again changes what can be cited, though its content did not change.
        const back = existing.status === 'withdrawn';
        if (back) await client.query('UPDATE guide.corpus_state SET version = version + 1, changed_at = now()');
        await client.query('COMMIT');
        return { id: existing.id, changed: back };
      }
      const version = Number((await client.query('UPDATE guide.corpus_state SET version = version + 1, changed_at = now() RETURNING version')).rows[0].version);
      const publishers = [...new Set(p.sources.map((x) => x.publisher))].join('; ').slice(0, 300);
      const values = [
        s.kind, p.code, p.slug, p.version, p.category, JSON.stringify(p.title), JSON.stringify(p.institution), publishers, JSON.stringify(p.sources),
        p.online_url, p.last_verified_on, s.checksum, draft ? null : `catalogue four-eyes approval, version ${p.version}`,
        draft ? 'unreviewed-draft' : 'approved-published', LICENCE[s.kind], draft ? 'dev-test' : 'all', s.registeredBy, version, ANALYSER,
      ];
      const id = existing
        ? (await client.query(`UPDATE guide.source SET kind = $1, procedure_code = $2, procedure_slug = $3, procedure_version = $4, category = $5, title = $6,
            institution = $7, publisher = $8, official_sources = $9, online_url = $10, retrieved_at = now(), last_verified_on = $11, checksum = $12,
            human_reviewer = $13, review_status = $14, licence_status = $15, served_in = $16, registered_by = $17, status = 'active', withdrawn_by = NULL, withdrawn_at = NULL, withdrawal_reason = NULL, indexed_at = now(),
            indexed_corpus_version = $18, analyser = $19 WHERE id = $20 RETURNING id`, [...values, existing.id])).rows[0].id as string
        : (await client.query(`INSERT INTO guide.source (kind, procedure_code, procedure_slug, procedure_version, category, title, institution, publisher,
            official_sources, online_url, retrieved_at, last_verified_on, checksum, human_reviewer, review_status, licence_status, served_in, registered_by,
            indexed_at, indexed_corpus_version, analyser)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), $11, $12, $13, $14, $15, $16, $17, now(), $18, $19) RETURNING id`, values)).rows[0].id as string;
      await client.query('DELETE FROM guide.chunk WHERE source_id = $1', [id]);
      const ids = await insertChunks(client, id, chunks);
      if (embed && chunks.length) {
        const e = await embed(chunks.map((c) => c.indexText));
        for (let i = 0; i < ids.length; i++) {
          await client.query('INSERT INTO guide.embedding (chunk_id, model, model_checksum, embedding) VALUES ($1, $2, $3, $4::vector)', [ids[i], e.model, e.checksum, JSON.stringify(e.vectors[i])]);
        }
      }
      await client.query('COMMIT');
      return { id, changed: true };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}

async function insertChunks(client: PoolClient, sourceId: string, chunks: Chunk[]): Promise<string[]> {
  const ids: string[] = [];
  for (const c of chunks) {
    const tf = termFrequencies(c.indexText);
    const length = [...tf.values()].reduce((a, b) => a + b, 0) || 1;
    const id = (await client.query('INSERT INTO guide.chunk (source_id, language, section, position, text, source_urls, length) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [sourceId, c.language, c.section, c.position, c.text, c.sourceUrls, length])).rows[0].id as string;
    if (tf.size) {
      await client.query('INSERT INTO guide.chunk_term (chunk_id, term, tf) SELECT $1, t, f FROM unnest($2::text[], $3::int[]) AS x(t, f)', [id, [...tf.keys()], [...tf.values()]]);
    }
    ids.push(id);
  }
  return ids;
}
