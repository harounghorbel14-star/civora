import type { Pool } from 'pg';

/**
 * Transactional outbox, relay side (ADR-008, P6-A3). A module that writes events to its outbox in the same transaction
 * as the change offers them to other modules through its public API as an OutboxSource. The relay claims a batch for a
 * short lease, hands it to the consumers, then marks it published. An event whose lease ends unmarked (a crash, a
 * consumer failure) is claimed again, so delivery is at least once and consumers must be idempotent (by source and id).
 */
export interface OutboxEvent {
  /** The module the event comes from (`cases`, `appointments`). */
  source: string;
  /** The outbox row's id: unique within the source, increasing. */
  id: number;
  type: string;
  /** The case or appointment the event is about. */
  aggregateId: string;
  seq: number;
  payload: Record<string, unknown>;
  /** When the change was committed (the outbox row's creation). */
  occurredAt: Date;
}

export interface OutboxSource {
  readonly name: string;
  claim(limit: number, leaseSeconds: number): Promise<OutboxEvent[]>;
  published(ids: number[]): Promise<void>;
}

/** An outbox read through the module's own `<schema>.claim_outbox` and `<schema>.outbox_published` functions. */
export class PgOutboxSource implements OutboxSource {
  constructor(readonly name: 'cases' | 'appointments' | 'payments' | 'integrations', private readonly pool: Pool) {}

  async claim(limit: number, leaseSeconds: number): Promise<OutboxEvent[]> {
    const r = await this.pool.query<{ id: string; event_type: string; aggregate_id: string; seq: number; payload: Record<string, unknown>; created_at: Date }>(
      `select id, event_type, aggregate_id, seq, payload, created_at from ${this.name}.claim_outbox($1, $2)`, [limit, leaseSeconds]);
    return r.rows.map((x) => ({ source: this.name, id: Number(x.id), type: x.event_type, aggregateId: x.aggregate_id, seq: x.seq, payload: x.payload, occurredAt: x.created_at }));
  }

  async published(ids: number[]): Promise<void> {
    if (ids.length) await this.pool.query(`select ${this.name}.outbox_published($1::bigint[])`, [ids]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
