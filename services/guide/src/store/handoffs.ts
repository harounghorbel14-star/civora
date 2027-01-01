import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { HistoryMessage } from './guide-store';

/**
 * The hand-off to a person (Phase 10 work package 11a, P10-D11; doc phase-10/15). A person asks for a person in one of
 * their conversations; an agent of the cell operator's call centre reads it as stored (redacted), takes it, and answers
 * in writing; the person reads the answer with the conversation's secret, or in their history. Every step is logged
 * without text. The rules of who may do what are also the database's (migration 1768176000000).
 */
export const HANDOFFS = {
  /** PROPOSED (P10-PV20): what the person may add, and the length of an agent's answer. */
  noteMax: 500,
  answerMax: 2000,
  /** PROPOSED (P10-PV20): how long the log of steps is kept after each step, whatever happens to the conversation. */
  eventDays: 365,
  pageSize: 50,
} as const;

export const HANDOFF_STATES = ['waiting', 'claimed', 'answered', 'withdrawn'] as const;
export type HandoffState = (typeof HANDOFF_STATES)[number];
export type HandoffAction = 'requested' | 'claimed' | 'released' | 'viewed' | 'answered' | 'withdrawn';

export interface Handoff {
  id: string;
  conversationId: string;
  state: HandoffState;
  uiLanguage: 'ar' | 'fr' | 'en';
  note: string | null;
  requestedAt: Date;
  /** `staff:` and the agent's subject while taken and once answered; null otherwise. */
  claimedBy: string | null;
  claimedAt: Date | null;
  answer: string | null;
  answeredAt: Date | null;
  withdrawnAt: Date | null;
  /** The conversation's number of exchanges, and the first question (redacted, at most 160 characters). */
  messages: number;
  firstQuestion: string | null;
}

export interface HandoffEvent { action: HandoffAction; at: Date; actor: string }

export class HandoffNotFound extends Error {}
/** The conversation already has a hand-off (one per conversation, P10-PV20). */
export class HandoffExists extends Error {}
/** Nothing to hand off: the conversation has no exchange yet. */
export class NothingToHandOff extends Error {}
/** The hand-off is not in a state that allows this (taken by another agent, closed, not taken by this agent). */
export class HandoffConflict extends Error {
  constructor(readonly state: HandoffState, readonly mine: boolean) { super('the hand-off is not in a state that allows this'); }
}

type Row = {
  id: string; conversation_id: string; state: HandoffState; ui_language: 'ar' | 'fr' | 'en'; note: string | null; requested_at: Date;
  claimed_by: string | null; claimed_at: Date | null; answer: string | null; answered_at: Date | null; withdrawn_at: Date | null;
  messages: number; first: string | null;
};
const COLUMNS = 'h.id, h.conversation_id, h.state, h.ui_language, h.note, h.requested_at, h.claimed_by, h.claimed_at, h.answer, h.answered_at, h.withdrawn_at';
const FIRST = `LEFT JOIN LATERAL (SELECT left(m.question, 160) AS first FROM guide_store.message m
                                   WHERE m.conversation_id = h.conversation_id ORDER BY m.position LIMIT 1) f ON true`;
const of = (r: Row): Handoff => ({
  id: r.id, conversationId: r.conversation_id, state: r.state, uiLanguage: r.ui_language, note: r.note, requestedAt: r.requested_at,
  claimedBy: r.claimed_by, claimedAt: r.claimed_at, answer: r.answer, answeredAt: r.answered_at, withdrawnAt: r.withdrawn_at,
  messages: r.messages, firstQuestion: r.first,
});
const actorOf = (staffSubject: string) => `staff:${staffSubject}`;

export class Handoffs {
  constructor(private readonly pool: Pool, private readonly now: () => Date = () => new Date()) {}

  private expiry(at: Date): Date {
    return new Date(at.getTime() + HANDOFFS.eventDays * 86_400_000);
  }

  /**
   * The person asks for a person in this conversation (opened with its secret by the caller). The note is already
   * redacted. HandoffExists if it has one, NothingToHandOff if nothing was asked in it yet.
   */
  async request(conversationId: string, r: { uiLanguage: 'ar' | 'fr' | 'en'; note: string | null }): Promise<Handoff> {
    const id = randomUUID();
    const now = this.now();
    const q = await this.pool.query<Row>(
      `WITH c AS (
         SELECT id, messages FROM guide_store.conversation WHERE id = $2 AND expires_at > $5 AND messages > 0
       ), h AS (
         INSERT INTO guide_store.handoff (id, conversation_id, state, ui_language, note, requested_at)
         SELECT $1, c.id, 'waiting', $3, $4, $5 FROM c
         ON CONFLICT (conversation_id) DO NOTHING
         RETURNING *
       ), e AS (
         INSERT INTO guide_store.handoff_event (id, handoff_id, action, at, actor, expires_at)
         SELECT $6, h.id, 'requested', $5, 'person', $7 FROM h
       )
       SELECT ${COLUMNS}, c.messages, NULL::text AS first FROM h JOIN c ON c.id = h.conversation_id`,
      [id, conversationId, r.uiLanguage, r.note, now, randomUUID(), this.expiry(now)],
    );
    if (q.rows[0]) return of(q.rows[0]);
    const c = await this.pool.query<{ messages: number; handoff: boolean }>(
      `SELECT c.messages, EXISTS (SELECT 1 FROM guide_store.handoff h WHERE h.conversation_id = c.id) AS handoff
         FROM guide_store.conversation c WHERE c.id = $1`, [conversationId]);
    if (c.rows[0]?.handoff) throw new HandoffExists('this conversation already has a hand-off');
    throw new NothingToHandOff('nothing was asked in this conversation yet');
  }

  /** The conversation's hand-off, if any (the person's view; the caller opened the conversation with its secret). */
  async ofConversation(conversationId: string): Promise<Handoff | null> {
    const q = await this.pool.query<Row>(
      `SELECT ${COLUMNS}, c.messages, NULL::text AS first FROM guide_store.handoff h
         JOIN guide_store.conversation c ON c.id = h.conversation_id WHERE h.conversation_id = $1 AND c.expires_at > $2`,
      [conversationId, this.now()]);
    return q.rows[0] ? of(q.rows[0]) : null;
  }

  /** The person withdraws their request while it is waiting or taken. */
  async withdraw(conversationId: string): Promise<Handoff> {
    const now = this.now();
    const q = await this.pool.query<Row>(
      `WITH h AS (
         UPDATE guide_store.handoff SET state = 'withdrawn', claimed_by = NULL, claimed_at = NULL, withdrawn_at = $2
          WHERE conversation_id = $1 AND state IN ('waiting', 'claimed') RETURNING *
       ), e AS (
         INSERT INTO guide_store.handoff_event (id, handoff_id, action, at, actor, expires_at)
         SELECT $3, h.id, 'withdrawn', $2, 'person', $4 FROM h
       )
       SELECT ${COLUMNS}, c.messages, NULL::text AS first FROM h JOIN guide_store.conversation c ON c.id = h.conversation_id`,
      [conversationId, now, randomUUID(), this.expiry(now)]);
    if (q.rows[0]) return of(q.rows[0]);
    const h = await this.ofConversation(conversationId);
    if (!h) throw new HandoffNotFound('no hand-off in this conversation');
    throw new HandoffConflict(h.state, false);
  }

  /** The call centre's queue: open (waiting or taken) by default, oldest first; the first question of each. */
  async list(f: { state: HandoffState | 'open'; limit?: number; after?: { requestedAt: Date; id: string } | null }): Promise<Handoff[]> {
    const states = f.state === 'open' ? ['waiting', 'claimed'] : [f.state];
    const q = await this.pool.query<Row>(
      `SELECT ${COLUMNS}, c.messages, f.first FROM guide_store.handoff h
         JOIN guide_store.conversation c ON c.id = h.conversation_id ${FIRST}
        WHERE h.state = ANY($1) AND c.expires_at > $2 AND ($3::timestamptz IS NULL OR (h.requested_at, h.id) > ($3, $4::uuid))
        ORDER BY h.requested_at, h.id LIMIT $5`,
      [states, this.now(), f.after?.requestedAt ?? null, f.after?.id ?? null, Math.min(f.limit ?? HANDOFFS.pageSize, HANDOFFS.pageSize)]);
    return q.rows.map(of);
  }

  async counts(): Promise<Record<HandoffState, number>> {
    const q = await this.pool.query<{ state: HandoffState; n: number }>(
      `SELECT h.state, count(*)::int AS n FROM guide_store.handoff h JOIN guide_store.conversation c ON c.id = h.conversation_id
        WHERE c.expires_at > $1 GROUP BY h.state`, [this.now()]);
    const out: Record<HandoffState, number> = { waiting: 0, claimed: 0, answered: 0, withdrawn: 0 };
    for (const r of q.rows) out[r.state] = r.n;
    return out;
  }

  /**
   * An agent opens a hand-off: the conversation's exchanges as stored (redacted), and the steps so far. The reading is
   * itself logged ('viewed'): who read which conversation, and when.
   */
  async read(id: string, staffSubject: string): Promise<{ handoff: Handoff; messages: HistoryMessage[]; events: HandoffEvent[] }> {
    const now = this.now();
    const q = await this.pool.query<Row>(
      `SELECT ${COLUMNS}, c.messages, f.first FROM guide_store.handoff h
         JOIN guide_store.conversation c ON c.id = h.conversation_id ${FIRST}
        WHERE h.id = $1 AND c.expires_at > $2`, [id, now]);
    const row = q.rows[0];
    if (!row) throw new HandoffNotFound('no such hand-off');
    await this.pool.query(
      `INSERT INTO guide_store.handoff_event (id, handoff_id, action, at, actor, expires_at) VALUES ($1, $2, 'viewed', $3, $4, $5)`,
      [randomUUID(), id, now, actorOf(staffSubject), this.expiry(now)]);
    const m = await this.pool.query<{ id: string; position: number; question: string; kind: 'question' | 'notice'; outcome: 'answered' | 'refused'; refusal: string | null;
      answer: string | null; procedures: string[]; citations: unknown[]; draft: boolean; created_at: Date }>(
      `SELECT id, position, question, kind, outcome, refusal, answer, procedures, citations, draft, created_at
         FROM guide_store.message WHERE conversation_id = $1 ORDER BY position`, [row.conversation_id]);
    return {
      handoff: of(row),
      messages: m.rows.map((x) => ({ id: x.id, position: x.position, question: x.question, kind: x.kind, outcome: x.outcome, refusal: x.refusal,
        answer: x.answer, procedures: x.procedures, citations: x.citations, draft: x.draft, createdAt: x.created_at })),
      events: await this.events(id),
    };
  }

  /** The steps of one hand-off, in order (no text). */
  async events(id: string): Promise<HandoffEvent[]> {
    const q = await this.pool.query<{ action: HandoffAction; at: Date; actor: string }>(
      'SELECT action, at, actor FROM guide_store.handoff_event WHERE handoff_id = $1 ORDER BY at, id', [id]);
    return q.rows;
  }

  /** One step by an agent, in one statement with its log line; HandoffNotFound or HandoffConflict when it cannot be done. */
  private async step(id: string, staffSubject: string, action: 'claimed' | 'released' | 'answered', set: string, where: string, extra: unknown[]): Promise<Handoff> {
    const now = this.now();
    const actor = actorOf(staffSubject);
    const q = await this.pool.query<Row>(
      `WITH h AS (
         UPDATE guide_store.handoff h SET ${set}
          WHERE h.id = $1 AND ${where}
            AND EXISTS (SELECT 1 FROM guide_store.conversation c WHERE c.id = h.conversation_id AND c.expires_at > $3)
          RETURNING *
       ), e AS (
         INSERT INTO guide_store.handoff_event (id, handoff_id, action, at, actor, expires_at)
         SELECT $4, h.id, '${action}', $3, $2, $5 FROM h
       )
       SELECT ${COLUMNS}, c.messages, NULL::text AS first FROM h JOIN guide_store.conversation c ON c.id = h.conversation_id`,
      [id, actor, now, randomUUID(), this.expiry(now), ...extra]);
    if (q.rows[0]) return of(q.rows[0]);
    const cur = await this.pool.query<{ state: HandoffState; claimed_by: string | null }>(
      `SELECT h.state, h.claimed_by FROM guide_store.handoff h JOIN guide_store.conversation c ON c.id = h.conversation_id
        WHERE h.id = $1 AND c.expires_at > $2`, [id, now]);
    if (!cur.rows[0]) throw new HandoffNotFound('no such hand-off');
    throw new HandoffConflict(cur.rows[0].state, cur.rows[0].claimed_by === actor);
  }

  /** An agent takes a waiting hand-off; only one agent holds it at a time. */
  claim(id: string, staffSubject: string): Promise<Handoff> {
    return this.step(id, staffSubject, 'claimed', 'state = \'claimed\', claimed_by = $2, claimed_at = $3', 'h.state = \'waiting\'', []);
  }

  /** The agent who holds it gives it back to the queue. */
  release(id: string, staffSubject: string): Promise<Handoff> {
    return this.step(id, staffSubject, 'released', 'state = \'waiting\', claimed_by = NULL, claimed_at = NULL', 'h.state = \'claimed\' AND h.claimed_by = $2', []);
  }

  /** The agent who holds it answers; the answer is checked for personal data by the caller. It closes the hand-off. */
  answer(id: string, staffSubject: string, text: string): Promise<Handoff> {
    return this.step(id, staffSubject, 'answered', 'state = \'answered\', answer = $6, answered_by = $2, answered_at = $3', 'h.state = \'claimed\' AND h.claimed_by = $2', [text]);
  }

  /** Deletes the log lines whose year has passed (the purge). */
  async purgeEvents(): Promise<number> {
    const r = await this.pool.query('DELETE FROM guide_store.handoff_event WHERE expires_at <= $1', [this.now()]);
    return r.rowCount ?? 0;
  }
}
