import type { Pool, PoolClient } from 'pg';
import type { ClaimState } from '../ports/status-feed';

/** Who asks: the signed-in person, and the principal they act for under a mandate (checked by the API first). */
export interface ClaimCaller {
  personId: string;
  principalId: string | null;
  mandateId: string | null;
}

export interface SubscriptionRow {
  id: string;
  person_id: string;
  created_by: string;
  mandate_id: string | null;
  fund: string;
  provider: string;
  mode: string;
  claim_reference: string;
  handle: string;
  status: ClaimState['status'];
  status_at: Date;
  history: { status: ClaimState['status']; at: string }[];
  amount: string | null;
  currency: string | null;
  action: string | null;
  checked_at: Date;
  last_error: 'not-found' | 'unavailable' | null;
  created_at: Date;
}

export class BenefitsError extends Error {
  constructor(readonly kind: 'too-many-claims', message: string) { super(message); }
}

const COLUMNS = `id, person_id, created_by, mandate_id, fund, provider, mode, claim_reference, handle, status, status_at, history, amount,
  currency, action, checked_at, last_error, created_at`;
const historyJson = (s: ClaimState) => JSON.stringify(s.history.map((h) => ({ status: h.status, at: h.at.toISOString() })));

/**
 * Followed claims (P9-DB1; docs/phase-9/02 §3), as the least-privilege role with the caller in transaction-local settings.
 * Row-level security shows the holder's rows to the holder, and to an agent once the API set the principal after the
 * mandate check.
 */
export class BenefitsRepository {
  constructor(private readonly pool: Pool) {}

  private async as<T>(caller: ClaimCaller, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.person_id', $1, true), set_config('app.integrations_principal', $2, true)",
        [caller.personId, caller.principalId ?? '']);
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      if ((e as { code?: string }).code === 'P9002') throw new BenefitsError('too-many-claims', 'at most 20 claims can be followed at once');
      throw e;
    } finally {
      c.release();
    }
  }

  list(caller: ClaimCaller): Promise<SubscriptionRow[]> {
    return this.as(caller, async (c) => (await c.query<SubscriptionRow>(`select ${COLUMNS} from integrations.status_subscription order by created_at`)).rows);
  }

  get(caller: ClaimCaller, id: string): Promise<SubscriptionRow | null> {
    return this.as(caller, async (c) => (await c.query<SubscriptionRow>(`select ${COLUMNS} from integrations.status_subscription where id = $1`, [id])).rows[0] ?? null);
  }

  /** A follow attempt for the signed-in person (counted for the limit), or null at the limit. */
  beginFollow(caller: ClaimCaller): Promise<string | null> {
    return this.as(caller, async (c) => (await c.query<{ a: string | null }>('select integrations.begin_follow() as a')).rows[0]!.a);
  }

  endFollow(caller: ClaimCaller, attempt: string, outcome: 'not-found' | 'unavailable'): Promise<void> {
    return this.as(caller, async (c) => { await c.query('select integrations.end_follow($1, $2)', [attempt, outcome]); });
  }

  follow(caller: ClaimCaller, attempt: string, f: { fund: string; provider: string; mode: string; reference: string; handle: string; state: ClaimState }):
    Promise<{ id: string; created: boolean }> {
    const s = f.state;
    return this.as(caller, async (c) => (await c.query<{ id: string; created: boolean }>(
      'select id, created from integrations.follow_claim($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
      [attempt, caller.mandateId, f.fund, f.provider, f.mode, f.reference, f.handle, s.status, s.statusAt, historyJson(s), s.amount ?? null,
        s.currency ?? null, s.action ?? null])).rows[0]!);
  }

  recordStatus(caller: ClaimCaller, id: string, r: { state: ClaimState } | { error: 'not-found' | 'unavailable' }): Promise<boolean> {
    const s = 'state' in r ? r.state : null;
    return this.as(caller, async (c) => (await c.query<{ ok: boolean }>('select integrations.record_status($1, $2, $3, $4, $5, $6, $7, $8) as ok',
      [id, s?.status ?? null, s?.statusAt ?? null, s ? historyJson(s) : null, s?.amount ?? null, s?.currency ?? null, s?.action ?? null,
        'error' in r ? r.error : null])).rows[0]!.ok);
  }

  unfollow(caller: ClaimCaller, id: string): Promise<boolean> {
    return this.as(caller, async (c) => (await c.query<{ ok: boolean }>('select integrations.unfollow_claim($1) as ok', [id])).rows[0]!.ok);
  }
}
