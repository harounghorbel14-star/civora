import type { Pool, PoolClient } from 'pg';

/** Who calls: a citizen (no tenant). Institution staff read payments from week 3, through Cedar. */
export interface Caller {
  personId: string;
  tenantId: string | null;
}

export class PaymentsError extends Error {
  constructor(
    readonly kind: 'not-found' | 'forbidden' | 'conflict' | 'invalid' | 'key-reused' | 'already-paid' | 'open' | 'unavailable' | 'provider-refused'
      | 'unsettled' | 'under-review',
    message: string,
    /**
     * For `open`: the caller's open intent for this fee, to resume. For `unsettled` (P8004): the earlier attempt the
     * provider must be asked about; for the module only, never given to a client.
     */
    readonly openIntentId?: string,
  ) {
    super(message);
  }
}

function mapError(e: unknown): never {
  if (e instanceof PaymentsError) throw e;
  const x = e as { code?: string; hint?: string; constraint?: string };
  const msg = (e as Error).message;
  if (x.code === 'P8001') throw new PaymentsError('key-reused', msg);
  if (x.code === 'P8002') throw new PaymentsError('already-paid', msg);
  if (x.code === 'P8003') throw new PaymentsError('open', msg, x.hint && /^[0-9a-f-]{36}$/.test(x.hint) ? x.hint : undefined);
  if (x.code === 'P8004' && x.hint && /^[0-9a-f-]{36}$/.test(x.hint)) throw new PaymentsError('unsettled', msg, x.hint);
  if (x.code === '42501') throw new PaymentsError('forbidden', msg);
  if (x.code === '42704') throw new PaymentsError('not-found', msg);
  if (x.code === '23505') throw new PaymentsError('conflict', x.constraint === 'payment_intent_paid_once' ? 'this fee is already paid' : 'please try again');
  if (x.code === '55000' || x.code === '40P01' || x.code === '40001') throw new PaymentsError('conflict', msg);
  if (x.code === '22023' || x.code === '23514' || x.code === '22P02') throw new PaymentsError('invalid', msg);
  throw e;
}

export interface IntentRow {
  id: string; reference: string; tenantId: string; officeId: string | null; caseId: string; caseType: string; caseTypeVersion: string;
  feeCode: string; amount: number; currency: string; payerId: string; provider: string; mode: string; providerRef: string | null;
  redirectUrl: string | null; state: string; expiresAt: Date; paidAt: Date | null; version: number; createdAt: Date; updatedAt: Date;
}
export interface IntentEventRow { seq: number; at: Date; kind: string; source: string; state: string }

/** What applying a provider's event did (migration 1766793600000). */
export type WebhookOutcome = 'applied' | 'duplicate-payment' | 'no-change' | 'amount-mismatch' | 'duplicate-event' | 'unknown-intent';
/** What applying the provider's answer about an attempt did (migration 1766880000000, apply_provider_status). */
export type CheckOutcome = Exclude<WebhookOutcome, 'duplicate-event'>;

/** The provider's final answer about an attempt; `amount` and `currency` for `charged` only. */
export interface ProviderPaymentAnswer {
  provider: string; intentId: string; providerRef: string | null; state: 'charged' | 'expired' | 'cancelled' | 'none';
  amount: number | null; currency: string | null;
}

/** What applying a provider's event or answer did, and the attempts a success closed (to close at the provider too). */
export interface Applied<O> { outcome: O; intentId: string | null; state: string | null; cancelled: string[] }

/** A provider's payment event whose signature and time the adapter has verified. */
export interface ProviderPaymentEvent {
  provider: string; eventId: string; kind: 'payment.succeeded' | 'payment.failed'; intentId: string; providerRef: string;
  amount: number; currency: string; occurredAt: Date;
}

export interface NewIntent {
  caseId: string; tenantId: string; officeId: string | null; caseType: string; caseTypeVersion: string; feeCode: string; amount: number;
  currency: string; provider: string; mode: string; idempotencyKey: string; requestDigest: string; ttlSeconds: number;
}

const INTENT_COLUMNS = `i.id, i.reference, i.tenant_id as "tenantId", i.office_id as "officeId", i.case_id as "caseId", i.case_type as "caseType",
  i.case_type_version as "caseTypeVersion", i.fee_code as "feeCode", i.amount::integer as amount, i.currency, i.payer_id as "payerId", i.provider, i.mode,
  i.provider_ref as "providerRef", i.redirect_url as "redirectUrl", i.state, i.expires_at as "expiresAt", i.paid_at as "paidAt", i.version,
  i.created_at as "createdAt", i.updated_at as "updatedAt"`;

/**
 * The payments schema, as the least-privilege application role. Every call runs in one transaction with the caller's
 * person and tenant set for that transaction only; row-level security and the SECURITY DEFINER functions decide with
 * them (migration 1766707200000).
 */
export class PaymentsRepository {
  constructor(private readonly pool: Pool) {}

  /** `authorisedCase`: for staff, the one case whose payments the API has authorised (Cedar) for this transaction. */
  private async as<T>(caller: Caller, fn: (c: PoolClient) => Promise<T>, authorisedCase = ''): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.payments_case', $3, true)",
        [caller.personId, caller.tenantId ?? '', authorisedCase]);
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      mapError(e);
    } finally {
      c.release();
    }
  }

  /** A new intent, or the one this key already made for the same request (`created` false). */
  create(caller: Caller, n: NewIntent): Promise<{ id: string; created: boolean }> {
    return this.as(caller, async (c) => (await c.query<{ id: string; created: boolean }>(
      'select id, created from payments.create_intent($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
      [n.caseId, n.tenantId, n.officeId, n.caseType, n.caseTypeVersion, n.feeCode, n.amount, n.currency, n.provider, n.mode, n.idempotencyKey,
        n.requestDigest, n.ttlSeconds])).rows[0]!);
  }

  setRedirect(caller: Caller, id: string, providerRef: string, redirectUrl: string): Promise<{ version: number; state: string }> {
    return this.as(caller, async (c) => (await c.query<{ version: number; state: string }>(
      'select version, state from payments.set_redirect($1, $2, $3)', [id, providerRef, redirectUrl])).rows[0]!);
  }

  /**
   * P8-A3. Applies a verified provider event, for the provider: no person and no tenant in the transaction (the
   * function refuses a call that carries one). Two deliveries of one event that race are told apart by the unique
   * event id: the second is a duplicate.
   */
  async applyProviderEvent(e: ProviderPaymentEvent): Promise<Applied<WebhookOutcome>> {
    try {
      return await this.asSystem('select outcome, intent, intent_state, cancelled from payments.apply_provider_event($1, $2, $3, $4, $5, $6, $7, $8)',
        [e.provider, e.eventId, e.kind, e.intentId, e.providerRef, e.amount, e.currency, e.occurredAt]);
    } catch (err) {
      const x = err as { code?: string; constraint?: string };
      if (x.code === '23505' && x.constraint === 'payment_event_provider_once') return { outcome: 'duplicate-event', intentId: null, state: null, cancelled: [] };
      mapError(err);
    }
  }

  /**
   * P8-AC1. Applies the provider's final answer about an attempt (docs/phase-8/01 §2.3), for the system: no person and
   * no tenant in the transaction.
   */
  async applyProviderStatus(a: ProviderPaymentAnswer): Promise<Applied<CheckOutcome>> {
    try {
      return await this.asSystem<CheckOutcome>('select outcome, intent, intent_state, cancelled from payments.apply_provider_status($1, $2, $3, $4, $5, $6)',
        [a.provider, a.intentId, a.providerRef, a.state, a.amount, a.currency]);
    } catch (err) {
      mapError(err);
    }
  }

  private async asSystem<O>(sql: string, params: unknown[]): Promise<Applied<O>> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.person_id', '', true), set_config('app.tenant_id', '', true)");
      const r = (await c.query<{ outcome: O; intent: string | null; intent_state: string | null; cancelled: string[] | null }>(sql, params)).rows[0]!;
      await c.query('commit');
      return { outcome: r.outcome, intentId: r.intent, state: r.intent_state, cancelled: r.cancelled ?? [] };
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
  }

  /** The intent if the caller may read it (row-level security), with its history; null otherwise. */
  intent(caller: Caller, id: string): Promise<{ intent: IntentRow; events: IntentEventRow[] } | null> {
    return this.as(caller, async (c) => {
      const intent = (await c.query<IntentRow>(`select ${INTENT_COLUMNS} from payments.payment_intent i where i.id = $1`, [id])).rows[0];
      if (!intent) return null;
      const events = (await c.query<IntentEventRow>(
        'select seq, at, kind, source, state from payments.payment_event where intent_id = $1 order by seq limit 200', [id])).rows;
      return { intent, events };
    });
  }

  /**
   * The intents of a case the caller may read, oldest first, with their history (P8-F1, week 3). A citizen reads the
   * ones they paid; a member of staff (a tenant in `caller`) those of their institution, and only after the API has
   * authorised them for this case (migration 1766966400000).
   */
  caseIntents(caller: Caller, caseId: string): Promise<{ intent: IntentRow; events: IntentEventRow[] }[]> {
    return this.as(caller, async (c) => {
      const intents = (await c.query<IntentRow>(
        `select ${INTENT_COLUMNS} from payments.payment_intent i where i.case_id = $1 order by i.created_at, i.id limit 100`, [caseId])).rows;
      if (intents.length === 0) return [];
      const events = (await c.query<IntentEventRow & { intentId: string }>(
        `select intent_id as "intentId", seq, at, kind, source, state from payments.payment_event where intent_id = any($1::uuid[])
          order by at, intent_id, seq limit 1000`, [intents.map((i) => i.id)])).rows;
      return intents.map((intent) => ({ intent, events: events.filter((e) => e.intentId === intent.id).map(({ intentId: _, ...e }) => e) }));
    }, caller.tenantId ? caseId : '');
  }

  /** The caller's intents, newest first. */
  mine(caller: Caller, limit: number): Promise<IntentRow[]> {
    return this.as(caller, async (c) => (await c.query<IntentRow>(
      `select ${INTENT_COLUMNS} from payments.payment_intent i where i.payer_id = $1 order by i.created_at desc limit $2`, [caller.personId, limit])).rows);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
