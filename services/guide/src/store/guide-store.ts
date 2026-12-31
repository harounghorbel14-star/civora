import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

/** How long a conversation, its messages and their feedback are kept (PROPOSED P10-PV3; DI-38; counsel, Q10-1). */
export const RETENTION_DAYS = 30;

export type Refusal = 'low-confidence' | 'eligibility' | 'legal-advice' | 'medical' | 'political' | 'religious' | 'no-content';

export interface StoredMessage {
  question: string;
  redacted: Record<string, number>;
  language: 'msa' | 'derja' | 'arabizi' | 'fr' | 'en';
  outcome: 'answered' | 'refused';
  refusal: Refusal | null;
  mode: 'generated' | 'extractive' | null;
  answer: string | null;
  procedures: string[];
  citations: { id: string; chunk_id: string; procedure_code: string }[];
  confidence: number;
  draft: boolean;
  corpusVersion: number;
  modelSha256: string | null;
  template: string | null;
  templateDigest: string | null;
  gatewayRefusal: string | null;
  checkFailures: Record<string, number>;
}

export class ConversationNotFound extends Error {}
export class ConversationFull extends Error {}
export class MessageNotFound extends Error {}
export class FeedbackExists extends Error {}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/**
 * The guide store (T2, DI-38): a database of its own. It holds redacted text only, and every row expires; after expiry
 * only daily counts remain. A conversation is reached with its secret; the store keeps the secret's SHA-256.
 */
export class GuideStore {
  constructor(private readonly pool: Pool, private readonly now: () => Date = () => new Date(), readonly maxMessages = 50) {}

  private expiry(from: Date): Date {
    return new Date(from.getTime() + RETENTION_DAYS * 86_400_000);
  }

  async createConversation(): Promise<{ id: string; token: string; expiresAt: Date }> {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    const expiresAt = this.expiry(now);
    await this.pool.query(
      'INSERT INTO guide_store.conversation (id, token_hash, channel, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [id, sha256(token), 'web', now, expiresAt],
    );
    return { id, token, expiresAt };
  }

  /** The conversation if the secret matches and it has not expired; otherwise ConversationNotFound (the same either way). */
  async open(id: string, token: string): Promise<{ id: string; messages: number }> {
    const r = await this.pool.query<{ token_hash: Buffer; messages: number }>(
      'SELECT token_hash, messages FROM guide_store.conversation WHERE id = $1 AND expires_at > $2', [id, this.now()],
    );
    const row = r.rows[0];
    const given = sha256(token);
    if (!row || row.token_hash.length !== given.length || !timingSafeEqual(row.token_hash, given)) throw new ConversationNotFound('no such conversation');
    return { id, messages: row.messages };
  }

  /** Records one exchange. The position is taken under a row lock, so two messages at once keep their order. */
  async addMessage(conversationId: string, m: StoredMessage): Promise<{ id: string; position: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const c = await client.query<{ messages: number; expires_at: Date }>(
        'SELECT messages, expires_at FROM guide_store.conversation WHERE id = $1 FOR UPDATE', [conversationId],
      );
      const conv = c.rows[0];
      if (!conv) throw new ConversationNotFound('no such conversation');
      if (conv.messages >= this.maxMessages) throw new ConversationFull('the conversation is full');
      const id = randomUUID();
      const now = this.now();
      await client.query(
        `INSERT INTO guide_store.message (id, conversation_id, position, question, redacted, language, outcome, refusal, mode, answer,
           procedures, citations, confidence, draft, corpus_version, model_sha256, template, template_digest, gateway_refusal,
           check_failures, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
        [id, conversationId, conv.messages, m.question, JSON.stringify(m.redacted), m.language, m.outcome, m.refusal, m.mode, m.answer,
          m.procedures, JSON.stringify(m.citations), m.confidence, m.draft, m.corpusVersion, m.modelSha256, m.template, m.templateDigest,
          m.gatewayRefusal, JSON.stringify(m.checkFailures), now, conv.expires_at],
      );
      await client.query('UPDATE guide_store.conversation SET messages = messages + 1 WHERE id = $1', [conversationId]);
      await client.query('COMMIT');
      return { id, position: conv.messages };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async addFeedback(conversationId: string, messageId: string, f: { rating: 'up' | 'down'; reason: string | null; comment: string | null }): Promise<{ id: string }> {
    const m = await this.pool.query<{ expires_at: Date }>(
      'SELECT expires_at FROM guide_store.message WHERE id = $1 AND conversation_id = $2', [messageId, conversationId],
    );
    if (!m.rows[0]) throw new MessageNotFound('no such message in this conversation');
    const id = randomUUID();
    try {
      await this.pool.query(
        'INSERT INTO guide_store.feedback (id, message_id, rating, reason, comment, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [id, messageId, f.rating, f.reason, f.comment, this.now(), m.rows[0].expires_at],
      );
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new FeedbackExists('this answer already has feedback');
      throw e;
    }
    return { id };
  }

  /**
   * Removes everything that has expired, after adding it to the daily counts (no text, no identifier). Idempotent; safe
   * to run from several replicas (each row is counted by the transaction that deletes it).
   */
  async purge(): Promise<{ conversations: number; messages: number; feedback: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = this.now();
      const msgs = await client.query<{ id: string }>(
        `WITH gone AS (
           DELETE FROM guide_store.message m WHERE m.expires_at <= $1
           RETURNING m.id, m.created_at, m.language, m.outcome, coalesce(m.refusal, m.mode, '') AS detail
         ), fb AS (
           SELECT g.id, f.rating FROM gone g LEFT JOIN guide_store.feedback f ON f.message_id = g.id
         ), counted AS (
           INSERT INTO guide_store.daily_count AS d (day, language, outcome, detail, messages, up, down)
           SELECT g.created_at::date, g.language, g.outcome, g.detail, count(*),
                  count(*) FILTER (WHERE fb.rating = 'up'), count(*) FILTER (WHERE fb.rating = 'down')
             FROM gone g JOIN fb ON fb.id = g.id
            GROUP BY 1, 2, 3, 4
           ON CONFLICT (day, language, outcome, detail) DO UPDATE
             SET messages = d.messages + excluded.messages, up = d.up + excluded.up, down = d.down + excluded.down
           RETURNING 1
         )
         SELECT id FROM gone`, [now]);
      const fb = await client.query('DELETE FROM guide_store.feedback WHERE expires_at <= $1', [now]);
      const conv = await client.query('DELETE FROM guide_store.conversation WHERE expires_at <= $1', [now]);
      await client.query('COMMIT');
      return { conversations: conv.rowCount ?? 0, messages: msgs.rowCount ?? 0, feedback: fb.rowCount ?? 0 };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}

