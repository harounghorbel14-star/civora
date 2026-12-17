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

/** A change of a followed claim's state CIVORA saw (P9-F1), and where it saw it. */
export interface ChangeRow {
  id: string;
  status: ClaimState['status'];
  status_at: Date;
  action: string | null;
  amount: string | null;
  currency: string | null;
  source: 'follow' | 'refresh' | 'read' | 'callback';
  seen_at: Date;
}

/** A followed claim the scheduled read or a callback is about (no person in context: the service runs these). */
export interface ClaimTarget {
  id: string;
  fund: string;
  provider: string;
  handle: string;
  person_id: string;
  created_by: string;
  mandate_id: string | null;
}

export type ApplyOutcome = 'changed' | 'unchanged' | 'older' | 'not-found' | 'error';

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

  /**
   * What the fund answered when the caller listed or opened their claims. A change of status or of the action asked for is
   * told to the holder, and to the agent who followed it when notifyAgent (the service checked their mandate).
   */
  recordStatus(caller: ClaimCaller, id: string, r: { state: ClaimState } | { error: 'not-found' | 'unavailable' }, notifyAgent = false): Promise<boolean> {
    const s = 'state' in r ? r.state : null;
    return this.as(caller, async (c) => (await c.query<{ ok: boolean }>('select integrations.record_status($1, $2, $3, $4, $5, $6, $7, $8, $9) as ok',
      [id, s?.status ?? null, s?.statusAt ?? null, s ? historyJson(s) : null, s?.amount ?? null, s?.currency ?? null, s?.action ?? null,
        'error' in r ? r.error : null, notifyAgent])).rows[0]!.ok);
  }

  /** The changes CIVORA saw of a followed claim the caller may see, oldest first (P9-F1). */
  changes(caller: ClaimCaller, id: string): Promise<ChangeRow[]> {
    return this.as(caller, async (c) => (await c.query<ChangeRow>(
      `select id::text, status, status_at, action, amount::text, currency, source, seen_at from integrations.status_change
        where subscription_id = $1 order by id limit 200`, [id])).rows);
  }

  private async system<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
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

  /** The scheduled read: claims not checked for afterSeconds, for a lease (several instances share the work). */
  dueReads(limit: number, afterSeconds: number, leaseSeconds: number): Promise<ClaimTarget[]> {
    return this.system(async (c) => (await c.query<ClaimTarget>('select * from integrations.claim_due_reads($1, $2, $3)',
      [limit, afterSeconds, leaseSeconds])).rows);
  }

  /** What the fund answered to the scheduled read. */
  recordRead(id: string, r: { state: ClaimState } | { error: 'not-found' | 'unavailable' }, notifyAgent: boolean): Promise<ApplyOutcome> {
    return this.system((c) => applyRead(c, id, 'read', r, notifyAgent));
  }

  /** The followed claims a fund's callback is about. */
  callbackTargets(fund: string, handle: string): Promise<ClaimTarget[]> {
    return this.system(async (c) => (await c.query<Omit<ClaimTarget, 'fund' | 'provider' | 'handle'>>(
      'select * from integrations.callback_targets($1, $2)', [fund, handle])).rows.map((r) => ({ ...r, fund, handle, provider: '' })));
  }

  /**
   * A verified callback, applied once per event id in one transaction: null when the event was already applied, else what
   * applying it did to each followed claim.
   */
  applyCallback(provider: string, eventId: string, state: ClaimState, targets: { id: string; notifyAgent: boolean }[]): Promise<ApplyOutcome[] | null> {
    return this.system(async (c) => {
      if (!(await c.query<{ ok: boolean }>('select integrations.accept_callback($1, $2) as ok', [provider, eventId])).rows[0]!.ok) return null;
      const out: ApplyOutcome[] = [];
      for (const t of targets) out.push(await applyRead(c, t.id, 'callback', { state }, t.notifyAgent));
      await c.query('select integrations.callback_applied($1, $2, $3)', [provider, eventId, out.filter((o) => o !== 'not-found').length]);
      return out;
    });
  }

  unfollow(caller: ClaimCaller, id: string): Promise<boolean> {
    return this.as(caller, async (c) => (await c.query<{ ok: boolean }>('select integrations.unfollow_claim($1) as ok', [id])).rows[0]!.ok);
  }
}

async function applyRead(c: PoolClient, id: string, source: 'read' | 'callback', r: { state: ClaimState } | { error: 'not-found' | 'unavailable' },
  notifyAgent: boolean): Promise<ApplyOutcome> {
  const s = 'state' in r ? r.state : null;
  return (await c.query<{ o: ApplyOutcome }>('select integrations.record_read($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) as o',
    [id, source, s?.status ?? null, s?.statusAt ?? null, s ? historyJson(s) : null, s?.amount ?? null, s?.currency ?? null, s?.action ?? null,
      'error' in r ? r.error : null, notifyAgent])).rows[0]!.o;
}
