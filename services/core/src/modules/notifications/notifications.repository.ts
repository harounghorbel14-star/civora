import type { Pool, PoolClient } from 'pg';
import type { Channel, PlannedMessage } from './planner';
import type { TemplateRow } from './templates';

export interface DueMessage { id: string; personId: string; templateKey: string; params: Record<string, unknown>; channel: Channel; attempts: number; subjectId: string }
export interface InboxRow {
  id: string; eventType: string; subjectKind: string; subjectId: string; templateKey: string; params: Record<string, unknown>;
  occurredAt: Date; createdAt: Date; readAt: Date | null; delivery: Record<string, string> | null;
}
export interface OfficeRow { id: string; officeId: string; eventType: string; subjectKind: string; subjectId: string; templateKey: string; params: Record<string, unknown>; occurredAt: Date; createdAt: Date }

/**
 * The notifications schema, as the least-privilege application role (migration 1766275200000). Reads for a person or
 * an office run in a transaction with the caller set for that transaction only; row-level security decides.
 */
export class NotificationsRepository {
  constructor(private readonly pool: Pool) {}

  private async as<T>(who: { personId?: string; tenantId?: string; supervised?: string[] }, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.notify_supervised', $3, true)",
        [who.personId ?? '', who.tenantId ?? '', (who.supervised ?? []).join(',')]);
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /** Records an event's messages; a repeated event adds nothing (unique by source, event and channel). */
  async record(messages: PlannedMessage[]): Promise<number> {
    if (!messages.length) return 0;
    return (await this.pool.query<{ n: number }>('select notifications.record_messages($1::jsonb) as n', [JSON.stringify(messages)])).rows[0]!.n;
  }

  async templates(): Promise<TemplateRow[]> {
    return (await this.pool.query<TemplateRow>('select key, channel, locale, version, subject, body from notifications.template')).rows;
  }

  async claimDue(limit: number, leaseSeconds: number): Promise<DueMessage[]> {
    return (await this.pool.query<DueMessage>(
      `select id, person_id as "personId", template_key as "templateKey", params, channel, attempts, subject_id as "subjectId"
         from notifications.claim_due($1, $2)`, [limit, leaseSeconds])).rows;
  }

  async markSent(id: string, locale: string, version: number): Promise<void> {
    await this.pool.query('select notifications.mark_sent($1, $2, $3)', [id, locale, version]);
  }

  async markUnsent(id: string, state: 'pending' | 'failed' | 'skipped', error: string, retryAt: Date | null): Promise<void> {
    await this.pool.query('select notifications.mark_unsent($1, $2, $3, $4)', [id, state, error, retryAt]);
  }

  /** The citizen's in-app messages, newest first, with how the e-mail and SMS for the same change went. */
  inbox(personId: string, limit: number): Promise<{ rows: InboxRow[]; unread: number }> {
    return this.as({ personId }, async (c) => {
      const rows = (await c.query<InboxRow>(
        `select m.id, m.event_type as "eventType", m.subject_kind as "subjectKind", m.subject_id as "subjectId", m.template_key as "templateKey",
                m.params, m.occurred_at as "occurredAt", m.created_at as "createdAt", m.read_at as "readAt",
                (select jsonb_object_agg(o.channel, o.state) from notifications.message o
                  where o.source = m.source and o.source_event_id = m.source_event_id and o.channel <> 'in-app') as delivery
           from notifications.message m
          where m.channel = 'in-app' and m.person_id = $1
          order by m.created_at desc, m.id limit $2`, [personId, limit])).rows;
      const unread = (await c.query<{ n: number }>(
        "select count(*)::integer as n from notifications.message where channel = 'in-app' and person_id = $1 and read_at is null", [personId])).rows[0]!.n;
      return { rows, unread };
    });
  }

  markRead(personId: string, id: string): Promise<boolean> {
    return this.as({ personId }, async (c) => (await c.query<{ ok: boolean }>('select notifications.mark_read($1) as ok', [id])).rows[0]!.ok);
  }

  /** The messages of the offices a supervisor supervises (row-level security), newest first. */
  officeMessages(tenantId: string, supervised: string[], limit: number): Promise<OfficeRow[]> {
    if (!supervised.length) return Promise.resolve([]);
    return this.as({ tenantId, supervised }, async (c) => (await c.query<OfficeRow>(
      `select id, office_id as "officeId", event_type as "eventType", subject_kind as "subjectKind", subject_id as "subjectId",
              template_key as "templateKey", params, occurred_at as "occurredAt", created_at as "createdAt"
         from notifications.message where office_id is not null order by created_at desc, id limit $1`, [limit])).rows);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
