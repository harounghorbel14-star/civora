import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

/** How long a conversation, its messages and their feedback are kept (PROPOSED P10-PV3; DI-38; counsel, Q10-1). */
export const RETENTION_DAYS = 30;
/** 10b (P10-D8): how long a signed-in person's history is kept, from each conversation's start. PROPOSED (P10-PV17, Q10-1). */
export const HISTORY_DAYS = 90;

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
export class FeedbackNotFound extends Error {}

/** A conversation in a person's history (10b): what they asked first, redacted, and how many exchanges. */
export interface HistoryItem {
  id: string;
  createdAt: Date;
  expiresAt: Date;
  messages: number;
  firstQuestion: string | null;
  /** What the conversation starts with: a question, or a notice the person asked to keep (P10-D9). */
  kind: 'question' | 'notice';
}

/** One exchange of a conversation in a person's history: as stored (the question redacted). */
export interface HistoryMessage {
  id: string;
  position: number;
  question: string;
  kind: 'question' | 'notice';
  outcome: 'answered' | 'refused';
  refusal: string | null;
  answer: string | null;
  procedures: string[];
  citations: unknown[];
  draft: boolean;
  createdAt: Date;
}

export type Review = 'new' | 'reviewed' | 'corrected';

/** One item of the review queue (P10-D7, P10-F5): the feedback, the question as stored (redacted) and the answer. */
export interface QueueItem {
  id: string;
  rating: 'up' | 'down';
  reason: string | null;
  comment: string | null;
  review: Review;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  expiresAt: string;
  message: {
    id: string;
    question: string;
    redacted: Record<string, number>;
    language: StoredMessage['language'];
    outcome: StoredMessage['outcome'];
    refusal: Refusal | null;
    mode: StoredMessage['mode'];
    answer: string | null;
    procedures: string[];
    citations: StoredMessage['citations'];
    confidence: number;
    draft: boolean;
    corpusVersion: number;
    modelSha256: string | null;
    template: string | null;
    checkFailures: Record<string, number>;
    createdAt: string;
  };
}

export interface QueueFilter {
  review: Review | 'all';
  rating: 'up' | 'down' | 'all';
  limit: number;
  /** Items after this one in the queue's order (the previous page's last: its time and id), for paging. */
  after: { createdAt: Date; id: string } | null;
}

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

  /**
   * A new conversation. With an owner who has the history on (10b), it is kept in their history for HISTORY_DAYS and
   * the person row lives at least as long; otherwise it is anonymous, as in 10a (also for a signed-in person with the
   * history off). `kept` says which.
   */
  async createConversation(owner: string | null = null): Promise<{ id: string; token: string; expiresAt: Date; kept: boolean }> {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    if (owner) {
      const expiresAt = new Date(now.getTime() + HISTORY_DAYS * 86_400_000);
      // One statement: the conversation is owned only if the person row exists, and extends it.
      const r = await this.pool.query(
        `WITH p AS (
           UPDATE guide_store.person SET expires_at = greatest(expires_at, $6) WHERE subject = $7 AND expires_at > $4 RETURNING subject
         )
         INSERT INTO guide_store.conversation (id, token_hash, channel, created_at, expires_at, owner)
         SELECT $1, $2, $3, $4, $5, subject FROM p`,
        [id, sha256(token), 'web', now, expiresAt, expiresAt, owner],
      );
      if (r.rowCount === 1) return { id, token, expiresAt, kept: true };
    }
    const expiresAt = this.expiry(now);
    await this.pool.query(
      'INSERT INTO guide_store.conversation (id, token_hash, channel, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [id, sha256(token), 'web', now, expiresAt],
    );
    return { id, token, expiresAt, kept: false };
  }

  /** Whether this person has the history on, and since when (10b). */
  async person(subject: string): Promise<{ since: Date; expiresAt: Date } | null> {
    const r = await this.pool.query<{ history_since: Date; expires_at: Date }>(
      'SELECT history_since, expires_at FROM guide_store.person WHERE subject = $1 AND expires_at > $2', [subject, this.now()],
    );
    return r.rows[0] ? { since: r.rows[0].history_since, expiresAt: r.rows[0].expires_at } : null;
  }

  /** Turns the history on: from now on, this person's new conversations are kept. Earlier ones are not linked. */
  async historyOn(subject: string): Promise<{ since: Date }> {
    const now = this.now();
    const r = await this.pool.query<{ history_since: Date }>(
      `INSERT INTO guide_store.person (subject, history_since, expires_at) VALUES ($1, $2, $3)
       ON CONFLICT (subject) DO UPDATE SET
         -- A row that expired but was not purged yet starts again from now.
         history_since = CASE WHEN guide_store.person.expires_at <= $2 THEN excluded.history_since ELSE guide_store.person.history_since END,
         expires_at = greatest(guide_store.person.expires_at, excluded.expires_at)
       RETURNING history_since`,
      [subject, now, new Date(now.getTime() + HISTORY_DAYS * 86_400_000)],
    );
    return { since: r.rows[0]!.history_since };
  }

  /** Turns the history off and deletes it: the person row and every conversation it owns, with their messages and feedback. */
  async historyOff(subject: string): Promise<{ conversations: number }> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const c = await client.query('SELECT 1 FROM guide_store.conversation WHERE owner = $1', [subject]);
      await client.query('DELETE FROM guide_store.person WHERE subject = $1', [subject]);
      await client.query('COMMIT');
      return { conversations: c.rowCount ?? 0 };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  /** This person's conversations, newest first, that have not expired. Only theirs: every query filters on the owner. */
  async history(subject: string, limit = 50): Promise<HistoryItem[]> {
    const r = await this.pool.query<{ id: string; created_at: Date; expires_at: Date; messages: number; first: string | null; kind: 'question' | 'notice' | null }>(
      `SELECT c.id, c.created_at, c.expires_at, c.messages, f.first, f.kind
         FROM guide_store.conversation c
         LEFT JOIN LATERAL (SELECT left(m.question, 160) AS first, m.kind FROM guide_store.message m
                             WHERE m.conversation_id = c.id ORDER BY m.position LIMIT 1) f ON true
        WHERE c.owner = $1 AND c.expires_at > $2
        ORDER BY c.created_at DESC, c.id LIMIT $3`, [subject, this.now(), limit],
    );
    return r.rows.map((x) => ({ id: x.id, createdAt: x.created_at, expiresAt: x.expires_at, messages: x.messages, firstQuestion: x.first, kind: x.kind ?? 'question' }));
  }

  /** One of this person's conversations, its exchanges in order; ConversationNotFound if it is not theirs (or has expired). */
  async historyConversation(subject: string, id: string): Promise<{ item: HistoryItem; messages: HistoryMessage[] }> {
    const c = await this.pool.query<{ created_at: Date; expires_at: Date; messages: number }>(
      'SELECT created_at, expires_at, messages FROM guide_store.conversation WHERE id = $1 AND owner = $2 AND expires_at > $3', [id, subject, this.now()],
    );
    const row = c.rows[0];
    if (!row) throw new ConversationNotFound('no such conversation in this history');
    const m = await this.pool.query<{ id: string; position: number; question: string; kind: 'question' | 'notice'; outcome: 'answered' | 'refused'; refusal: string | null;
      answer: string | null; procedures: string[]; citations: unknown[]; draft: boolean; created_at: Date }>(
      `SELECT id, position, question, kind, outcome, refusal, answer, procedures, citations, draft, created_at
         FROM guide_store.message WHERE conversation_id = $1 ORDER BY position`, [id],
    );
    const messages = m.rows.map((x) => ({ id: x.id, position: x.position, question: x.question, kind: x.kind, outcome: x.outcome, refusal: x.refusal, answer: x.answer,
      procedures: x.procedures, citations: x.citations, draft: x.draft, createdAt: x.created_at }));
    return { item: { id, createdAt: row.created_at, expiresAt: row.expires_at, messages: row.messages,
      firstQuestion: messages[0] ? Array.from(messages[0].question).slice(0, 160).join('') : null, kind: messages[0]?.kind ?? 'question' }, messages };
  }

  /** Deletes one of this person's conversations, with its messages and feedback. False if it is not theirs. */
  async deleteHistoryConversation(subject: string, id: string): Promise<boolean> {
    const r = await this.pool.query('DELETE FROM guide_store.conversation WHERE id = $1 AND owner = $2', [id, subject]);
    return r.rowCount === 1;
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

  /**
   * Keeps an explained notice in this person's history (P10-D9, work package 10b): a new conversation they own, holding
   * the notice after the notice redactor and its explanation as one message. Null if they do not have the history on:
   * then nothing is written. The database refuses a notice in a conversation nobody owns (migration 1768089600000).
   */
  async keepNotice(subject: string, m: StoredMessage): Promise<{ conversationId: string; messageId: string } | null> {
    const id = randomUUID();
    const messageId = randomUUID();
    const now = this.now();
    const expiresAt = new Date(now.getTime() + HISTORY_DAYS * 86_400_000);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // No secret is handed out: nobody adds a message to it or rates it; the person reads and deletes it with their token.
      const c = await client.query(
        `WITH p AS (
           UPDATE guide_store.person SET expires_at = greatest(expires_at, $5) WHERE subject = $6 AND expires_at > $3 RETURNING subject
         )
         INSERT INTO guide_store.conversation (id, token_hash, channel, created_at, expires_at, owner, messages)
         SELECT $1, $2, 'web', $3, $4, subject, 1 FROM p`,
        [id, sha256(randomBytes(32).toString('base64url')), now, expiresAt, expiresAt, subject],
      );
      if (c.rowCount !== 1) {
        await client.query('ROLLBACK');
        return null;
      }
      await this.insertMessage(client, messageId, id, 0, m, 'notice', now, expiresAt);
      await client.query('COMMIT');
      return { conversationId: id, messageId };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  private async insertMessage(client: PoolClient, id: string, conversationId: string, position: number, m: StoredMessage, kind: 'question' | 'notice', now: Date, expiresAt: Date): Promise<void> {
    await client.query(
      `INSERT INTO guide_store.message (id, conversation_id, position, question, redacted, language, outcome, refusal, mode, answer,
         procedures, citations, confidence, draft, corpus_version, model_sha256, template, template_digest, gateway_refusal,
         check_failures, created_at, expires_at, kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)`,
      [id, conversationId, position, m.question, JSON.stringify(m.redacted), m.language, m.outcome, m.refusal, m.mode, m.answer,
        m.procedures, JSON.stringify(m.citations), m.confidence, m.draft, m.corpusVersion, m.modelSha256, m.template, m.templateDigest,
        m.gatewayRefusal, JSON.stringify(m.checkFailures), now, expiresAt, kind],
    );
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
      await this.insertMessage(client, id, conversationId, conv.messages, m, 'question', this.now(), conv.expires_at);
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

  /** The review queue, newest first. Only what has not expired is there; nothing in it names the person who asked. */
  async queue(f: QueueFilter): Promise<QueueItem[]> {
    const r = await this.pool.query(
      `SELECT f.id, f.rating, f.reason, f.comment, f.review, f.reviewed_by, f.reviewed_at, f.review_note, f.created_at, f.expires_at,
              m.id AS m_id, m.question, m.redacted, m.language, m.outcome, m.refusal, m.mode, m.answer, m.procedures, m.citations,
              m.confidence, m.draft, m.corpus_version, m.model_sha256, m.template, m.check_failures, m.created_at AS m_created_at
         FROM guide_store.feedback f JOIN guide_store.message m ON m.id = f.message_id
        WHERE f.expires_at > $1 AND ($2::text = 'all' OR f.review = $2) AND ($3::text = 'all' OR f.rating = $3)
          AND ($4::timestamptz IS NULL OR (f.created_at, f.id) < ($4::timestamptz, $5::uuid))
        ORDER BY f.created_at DESC, f.id DESC LIMIT $6`, [this.now(), f.review, f.rating, f.after?.createdAt ?? null, f.after?.id ?? null, f.limit]);
    return r.rows.map((x) => ({
      id: x.id, rating: x.rating, reason: x.reason, comment: x.comment, review: x.review, reviewedBy: x.reviewed_by,
      reviewedAt: x.reviewed_at ? (x.reviewed_at as Date).toISOString() : null, reviewNote: x.review_note,
      createdAt: (x.created_at as Date).toISOString(), expiresAt: (x.expires_at as Date).toISOString(),
      message: {
        id: x.m_id, question: x.question, redacted: x.redacted, language: x.language, outcome: x.outcome, refusal: x.refusal, mode: x.mode,
        answer: x.answer, procedures: x.procedures, citations: x.citations, confidence: Number(x.confidence), draft: x.draft,
        corpusVersion: Number(x.corpus_version), modelSha256: x.model_sha256, template: x.template, checkFailures: x.check_failures,
        createdAt: (x.m_created_at as Date).toISOString(),
      },
    }));
  }

  /** How many items wait in each state (not expired). */
  async queueCounts(): Promise<Record<Review, number>> {
    const r = await this.pool.query<{ review: Review; n: string }>(
      'SELECT review, count(*) AS n FROM guide_store.feedback WHERE expires_at > $1 GROUP BY review', [this.now()]);
    const out: Record<Review, number> = { new: 0, reviewed: 0, corrected: 0 };
    for (const x of r.rows) out[x.review] = Number(x.n);
    return out;
  }

  /**
   * Records a review: who (a staff subject), when, the outcome and a short note. A review can be changed (a later one
   * replaces it), never undone to new. What the person wrote and what the Guide answered stay as they were.
   */
  async review(id: string, outcome: Exclude<Review, 'new'>, by: string, note: string | null): Promise<void> {
    const r = await this.pool.query(
      `UPDATE guide_store.feedback SET review = $2, reviewed_by = $3, reviewed_at = $4, review_note = $5
        WHERE id = $1 AND expires_at > $4`, [id, outcome, by, this.now(), note]);
    if (!r.rowCount) throw new FeedbackNotFound('no such feedback');
  }

  /** Records a DPoP proof's identifier (a SHA-256) for ttlSeconds; false when it was already used (RFC 9449 §11.1). */
  async claimDpopJti(digest: Buffer, ttlSeconds: number): Promise<boolean> {
    await this.pool.query('DELETE FROM guide_store.dpop_jti WHERE expires_at < $1', [this.now()]);
    const r = await this.pool.query(
      'INSERT INTO guide_store.dpop_jti (digest, expires_at) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [digest, new Date(this.now().getTime() + ttlSeconds * 1000)]);
    return r.rowCount === 1;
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
      // 10b: a person whose history has nothing left to keep (each owned conversation has gone first, counted above).
      await client.query('DELETE FROM guide_store.person WHERE expires_at <= $1', [now]);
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

