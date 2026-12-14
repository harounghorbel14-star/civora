import type { Pool, PoolClient } from 'pg';

/** Who calls: a citizen (no tenant). Institution staff read payments from week 3, through Cedar. */
export interface Caller {
  personId: string;
  tenantId: string | null;
}

export class PaymentsError extends Error {
  constructor(
    readonly kind: 'not-found' | 'forbidden' | 'conflict' | 'invalid' | 'key-reused' | 'already-paid' | 'open' | 'unavailable' | 'provider-refused'
      | 'unsettled' | 'under-review' | 'refund-open' | 'above-remaining',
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
  if (x.code === 'P8005') throw new PaymentsError('refund-open', msg);
  if (x.code === 'P8006') throw new PaymentsError('above-remaining', msg);
  if (x.code === '42501') throw new PaymentsError('forbidden', msg);
  if (x.code === '42704') throw new PaymentsError('not-found', msg);
  if (x.code === '23505') {
    if (x.constraint === 'refund_one_open') throw new PaymentsError('refund-open', 'a refund of this payment is already open');
    throw new PaymentsError('conflict', x.constraint === 'payment_intent_paid_once' ? 'this fee is already paid' : 'please try again');
  }
  if (x.code === '55000' || x.code === '40P01' || x.code === '40001') throw new PaymentsError('conflict', msg);
  if (x.code === '22023' || x.code === '23514' || x.code === '22P02') throw new PaymentsError('invalid', msg);
  throw e;
}

export interface IntentRow {
  id: string; reference: string; tenantId: string; officeId: string | null; caseId: string; caseType: string; caseTypeVersion: string;
  feeCode: string; amount: number; currency: string; payerId: string; provider: string; mode: string; providerRef: string | null;
  redirectUrl: string | null; state: string; expiresAt: Date; paidAt: Date | null; version: number; createdAt: Date; updatedAt: Date;
  /** Week 4: a second charge of a paid fee (owed back), and what its refunds gave back so far. */
  secondCharge: boolean; refundedAmount: number;
}
export interface IntentEventRow { seq: number; at: Date; kind: string; source: string; state: string; refundId: string | null }

/** P8-F3 (week 4, migration 1767139200000). `requestedBy` and `decidedBy` are staff ids: for staff views only. */
export interface RefundRow {
  id: string; reference: string; intentId: string; caseId: string; amount: number; currency: string; reason: 'second-charge' | 'institution-decision';
  state: 'awaiting-approval' | 'approved' | 'pending' | 'succeeded' | 'failed' | 'rejected'; needsApproval: boolean; requestedBy: string;
  requestedAt: Date; decidedBy: string | null; decidedAt: Date | null; settledAt: Date | null; version: number;
}
/** P8-F2 (week 4). What a receipt says; written once. */
export interface ReceiptRow {
  id: string; tenantId: string; number: number; kind: 'payment' | 'refund'; intentId: string; refundId: string | null; refersTo: string | null;
  intentReference: string; refundReference: string | null; payerId: string; caseId: string; caseType: string; feeCode: string; amount: number;
  currency: string; provider: string; mode: string; secondCharge: boolean; movedAt: Date; issuedAt: Date;
}
/** What applying a provider's refund event did (migration 1767139200000, apply_refund_event). */
export type RefundWebhookOutcome = 'applied' | 'no-change' | 'amount-mismatch' | 'duplicate-event' | 'unknown-refund';
/** A provider's refund event whose signature and time the adapter has verified. */
export interface ProviderRefundEvent {
  provider: string; eventId: string; kind: 'refund.succeeded' | 'refund.failed'; intentId: string; refundId: string; providerRef: string;
  amount: number; currency: string; occurredAt: Date;
}
/** An approved refund the system has to send to the provider. */
export interface RefundToSend { refundId: string; intentId: string; provider: string; providerRef: string; amount: number; currency: string }

/** Week 5 (P8-D4, migration 1767398400000): the kinds of difference between a settlement file and CIVORA's record. */
export const DIFFERENCE_KINDS = ['charge-without-intent', 'charge-not-recorded', 'charge-amount-differs', 'charge-without-line', 'refund-without-record',
  'refund-not-recorded', 'refund-amount-differs', 'refund-without-line', 'line-repeated'] as const;
export type DifferenceKind = typeof DIFFERENCE_KINDS[number];
/** One settlement file of one institution and one day, as the adapter gave it, to reconcile (for the system). */
export interface ReconcileInput {
  tenantId: string; provider: string; mode: string; day: string; timeZone: string; currency: string; lines: unknown[]; digest: string;
  source: 'schedule' | 'staff'; requestedBy: string | null;
}
/** What reconciling a file did. `kinds`: how many differences of each kind, by resolution (`<kind>:<open|applied>`). */
export interface ReconcileResult {
  batchId: string; outcome: 'reconciled' | 'already-done'; state: 'matched' | 'differences'; differences: number; openDifferences: number;
  kinds: Record<string, number>; cancelled: string[];
}
/** A reconciliation batch as the institution's finance staff read it. `current`: the latest batch of its day. */
export interface BatchRow {
  id: string; provider: string; mode: string; settlementDate: string; timeZone: string; currency: string; fileDigest: string; lineCount: number;
  paymentsExpected: number; paymentsExpectedAmount: number; paymentsFound: number; paymentsFoundAmount: number;
  refundsExpected: number; refundsExpectedAmount: number; refundsFound: number; refundsFoundAmount: number;
  differenceCount: number; openCount: number; state: 'matched' | 'differences'; source: 'schedule' | 'staff'; requestedBy: string | null;
  createdAt: Date; current: boolean;
}
/** A difference, by intent, refund and provider reference (never by card). */
export interface DifferenceRow {
  seq: number; kind: DifferenceKind; resolution: 'open' | 'applied'; lineSeq: number | null; intentId: string | null; intentReference: string | null;
  refundId: string | null; refundReference: string | null; providerRef: string | null; expectedAmount: number | null; expectedCurrency: string | null;
  foundAmount: number | null; foundCurrency: string | null; outcome: 'applied' | 'duplicate-payment' | null;
}

/** Week 6 (P8-SEC4, migration 1767571200000): the rules of the fraud check. Their thresholds are PROPOSED pending Q8-8. */
export const FRAUD_RULES = ['attempts-per-person', 'declines-per-person', 'attempts-per-institution', 'declines-per-institution'] as const;
export type FraudRule = typeof FRAUD_RULES[number];
/** The check's window (seconds) and each rule's threshold: a count above it in the window is a signal. */
export type FraudLimits = { window: number } & Record<FraudRule, number>;
/** A signal the check recorded (for the system's metrics and log: no person). */
export interface FraudCheckHit { signal: string; rule: FraudRule; tenantId: string; observed: number; threshold: number }
/** One attempt a signal counted, as it was then. */
export interface FraudSignalPaymentRow { intentId: string; reference: string; caseId: string; state: string; startedAt: string }
/** A fraud signal as the institution's finance staff read it, with the attempts it counted (the latest 50). */
export interface FraudSignalRow {
  id: string; provider: string; rule: FraudRule; windowStart: Date; windowEnd: Date; observed: number; threshold: number; createdAt: Date;
  payments: FraudSignalPaymentRow[];
}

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
  i.created_at as "createdAt", i.updated_at as "updatedAt", i.second_charge as "secondCharge", i.refunded_amount::integer as "refundedAmount"`;
const REFUND_COLUMNS = `r.id, r.reference, r.intent_id as "intentId", r.case_id as "caseId", r.amount::integer as amount, r.currency, r.reason, r.state,
  r.needs_approval as "needsApproval", r.requested_by as "requestedBy", r.requested_at as "requestedAt", r.decided_by as "decidedBy",
  r.decided_at as "decidedAt", r.settled_at as "settledAt", r.version`;
const RECEIPT_COLUMNS = `r.id, r.tenant_id as "tenantId", r.number::integer as number, r.kind, r.intent_id as "intentId", r.refund_id as "refundId",
  r.refers_to as "refersTo", r.intent_reference as "intentReference", r.refund_reference as "refundReference", r.payer_id as "payerId",
  r.case_id as "caseId", r.case_type as "caseType", r.fee_code as "feeCode", r.amount::integer as amount, r.currency, r.provider, r.mode,
  r.second_charge as "secondCharge", r.moved_at as "movedAt", r.issued_at as "issuedAt"`;

const BATCH_COLUMNS = `b.id, b.provider, b.mode, b.settlement_date::text as "settlementDate", b.time_zone as "timeZone", b.currency,
  b.file_digest as "fileDigest", b.line_count as "lineCount", b.payments_expected as "paymentsExpected",
  b.payments_expected_amount::integer as "paymentsExpectedAmount", b.payments_found as "paymentsFound",
  b.payments_found_amount::integer as "paymentsFoundAmount", b.refunds_expected as "refundsExpected", b.refunds_expected_amount::integer as "refundsExpectedAmount",
  b.refunds_found as "refundsFound", b.refunds_found_amount::integer as "refundsFoundAmount", b.difference_count as "differenceCount",
  b.open_count as "openCount", b.state, b.source, b.requested_by as "requestedBy", b.created_at as "createdAt"`;
/** Is a batch the latest of its day (the current one)? The same order as payments.listed_on_another_day. */
const BATCH_CURRENT = `not exists (select 1 from payments.reconciliation_batch c where c.tenant_id = b.tenant_id and c.provider = b.provider
  and c.settlement_date = b.settlement_date and (c.created_at, c.id) > (b.created_at, b.id)) as current`;
const DIFFERENCE_COLUMNS = `d.seq, d.kind, d.resolution, d.line_seq as "lineSeq", d.intent_id as "intentId", d.intent_reference as "intentReference",
  d.refund_id as "refundId", d.refund_reference as "refundReference", d.provider_ref as "providerRef", d.expected_amount::integer as "expectedAmount",
  d.expected_currency as "expectedCurrency", d.found_amount::integer as "foundAmount", d.found_currency as "foundCurrency", d.outcome`;

/**
 * The payments schema, as the least-privilege application role. Every call runs in one transaction with the caller's
 * person and tenant set for that transaction only; row-level security and the SECURITY DEFINER functions decide with
 * them (migration 1766707200000).
 */
export class PaymentsRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * `authorisedCase`: for staff, the one case whose payments the API has authorised (Cedar) for this transaction.
   * `authorisedLedger` (week 5): the institution whose reconciliation the API has authorised its finance staff to read.
   */
  private async as<T>(caller: Caller, fn: (c: PoolClient) => Promise<T>, authorisedCase = '', authorisedLedger = ''): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.payments_case', $3, true),
        set_config('app.payments_ledger', $4, true)`, [caller.personId, caller.tenantId ?? '', authorisedCase, authorisedLedger]);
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

  /** The intent if the caller may read it (row-level security), with its history, refunds and receipts; null otherwise. */
  intent(caller: Caller, id: string): Promise<{ intent: IntentRow; events: IntentEventRow[]; refunds: RefundRow[]; receipts: ReceiptRow[] } | null> {
    return this.as(caller, async (c) => {
      const intent = (await c.query<IntentRow>(`select ${INTENT_COLUMNS} from payments.payment_intent i where i.id = $1`, [id])).rows[0];
      if (!intent) return null;
      const events = (await c.query<IntentEventRow>(
        'select seq, at, kind, source, state, refund_id as "refundId" from payments.payment_event where intent_id = $1 order by seq limit 200', [id])).rows;
      const refunds = (await c.query<RefundRow>(`select ${REFUND_COLUMNS} from payments.refund r where r.intent_id = $1 order by r.requested_at, r.id limit 50`, [id])).rows;
      const receipts = (await c.query<ReceiptRow>(`select ${RECEIPT_COLUMNS} from payments.receipt r where r.intent_id = $1 order by r.number limit 50`, [id])).rows;
      return { intent, events, refunds, receipts };
    });
  }

  /**
   * The intents of a case the caller may read, oldest first, with their history (P8-F1, week 3). A citizen reads the
   * ones they paid; a member of staff (a tenant in `caller`) those of their institution, and only after the API has
   * authorised them for this case (migration 1766966400000).
   */
  caseIntents(caller: Caller, caseId: string): Promise<{ intent: IntentRow; events: IntentEventRow[]; refunds: RefundRow[]; receipts: ReceiptRow[] }[]> {
    return this.as(caller, async (c) => {
      const intents = (await c.query<IntentRow>(
        `select ${INTENT_COLUMNS} from payments.payment_intent i where i.case_id = $1 order by i.created_at, i.id limit 100`, [caseId])).rows;
      if (intents.length === 0) return [];
      const ids = intents.map((i) => i.id);
      const events = (await c.query<IntentEventRow & { intentId: string }>(
        `select intent_id as "intentId", seq, at, kind, source, state, refund_id as "refundId" from payments.payment_event where intent_id = any($1::uuid[])
          order by at, intent_id, seq limit 1000`, [ids])).rows;
      const refunds = (await c.query<RefundRow>(`select ${REFUND_COLUMNS} from payments.refund r where r.intent_id = any($1::uuid[]) order by r.requested_at, r.id limit 500`,
        [ids])).rows;
      const receipts = (await c.query<ReceiptRow>(`select ${RECEIPT_COLUMNS} from payments.receipt r where r.intent_id = any($1::uuid[]) order by r.number limit 500`,
        [ids])).rows;
      return intents.map((intent) => ({
        intent, events: events.filter((e) => e.intentId === intent.id).map(({ intentId: _, ...e }) => e),
        refunds: refunds.filter((r) => r.intentId === intent.id), receipts: receipts.filter((r) => r.intentId === intent.id),
      }));
    }, caller.tenantId ? caseId : '');
  }

  /** The caller's intents, newest first. */
  mine(caller: Caller, limit: number): Promise<IntentRow[]> {
    return this.as(caller, async (c) => (await c.query<IntentRow>(
      `select ${INTENT_COLUMNS} from payments.payment_intent i where i.payer_id = $1 order by i.created_at desc limit $2`, [caller.personId, limit])).rows);
  }

  /**
   * Week 4. The case of a payment, refund or receipt of the staff member's institution (and, for a refund, who asked),
   * for the API to authorise (cases module, then Cedar) before anything else is read. Null if none.
   */
  staffCaseOf(caller: Caller, kind: 'intent' | 'refund' | 'receipt', id: string): Promise<{ caseId: string; requestedBy: string | null } | null> {
    return this.as(caller, async (c) => {
      const r = (await c.query<{ case_id: string; requested_by: string | null }>('select case_id, requested_by from payments.staff_case_of($1, $2)', [kind, id])).rows[0];
      return r ? { caseId: r.case_id, requestedBy: r.requested_by } : null;
    });
  }

  /** P8-F3. Staff start a refund of a payment of the case the API authorised (`authorisedCase`). */
  requestRefund(caller: Caller, authorisedCase: string, n: { intentId: string; amount: number; reason: string; idempotencyKey: string; requestDigest: string;
    approvalAbove: number }): Promise<{ id: string; created: boolean; state: RefundRow['state'] }> {
    return this.as(caller, async (c) => (await c.query<{ id: string; created: boolean; state: RefundRow['state'] }>(
      'select id, created, state from payments.request_refund($1, $2, $3, $4, $5, $6)',
      [n.intentId, n.amount, n.reason, n.idempotencyKey, n.requestDigest, n.approvalAbove])).rows[0]!, authorisedCase);
  }

  /** P8-F3. A second member of staff approves or rejects a refund (four eyes, checked by the function too). */
  decideRefund(caller: Caller, authorisedCase: string, refundId: string, approve: boolean): Promise<{ state: RefundRow['state']; version: number }> {
    return this.as(caller, async (c) => (await c.query<{ state: RefundRow['state']; version: number }>(
      'select state, version from payments.decide_refund($1, $2)', [refundId, approve])).rows[0]!, authorisedCase);
  }

  /** A refund as the caller may read it (row-level security; staff: the case the API authorised). */
  refund(caller: Caller, authorisedCase: string, refundId: string): Promise<RefundRow | null> {
    return this.as(caller, async (c) => (await c.query<RefundRow>(`select ${REFUND_COLUMNS} from payments.refund r where r.id = $1`, [refundId])).rows[0] ?? null,
      authorisedCase);
  }

  /** P8-F2. A receipt as the caller may read it: the payer, or staff for the case the API authorised. */
  receipt(caller: Caller, authorisedCase: string, receiptId: string): Promise<ReceiptRow | null> {
    return this.as(caller, async (c) => (await c.query<ReceiptRow>(`select ${RECEIPT_COLUMNS} from payments.receipt r where r.id = $1`, [receiptId])).rows[0] ?? null,
      authorisedCase);
  }

  /** The caller's receipts, newest first (citizens). */
  myReceipts(caller: Caller, limit: number): Promise<ReceiptRow[]> {
    return this.as(caller, async (c) => (await c.query<ReceiptRow>(
      `select ${RECEIPT_COLUMNS} from payments.receipt r where r.payer_id = $1 order by r.issued_at desc, r.number desc limit $2`, [caller.personId, limit])).rows);
  }

  /** Approved refunds to send to the provider, for the system (`refundId`: only that one). */
  refundsToSend(refundId: string | null, limit: number): Promise<RefundToSend[]> {
    return this.system(async (c) => (await c.query<RefundToSend>(
      `select refund as "refundId", intent as "intentId", provider, provider_ref as "providerRef", amount::integer as amount, currency
         from payments.refunds_to_send($1, $2)`, [refundId, limit])).rows);
  }

  /** The provider took the refund; for the system. */
  refundSent(refundId: string, providerRefundRef: string): Promise<{ outcome: 'sent' | 'recorded' | 'no-change'; state: string }> {
    return this.system(async (c) => {
      const r = (await c.query<{ outcome: 'sent' | 'recorded' | 'no-change'; refund_state: string }>(
        'select outcome, refund_state from payments.refund_sent($1, $2)', [refundId, providerRefundRef])).rows[0]!;
      return { outcome: r.outcome, state: r.refund_state };
    });
  }

  /** The provider refused the refund; for the system. */
  refundRefused(refundId: string): Promise<{ outcome: 'refused' | 'no-change'; state: string }> {
    return this.system(async (c) => {
      const r = (await c.query<{ outcome: 'refused' | 'no-change'; refund_state: string }>(
        'select outcome, refund_state from payments.refund_refused($1)', [refundId])).rows[0]!;
      return { outcome: r.outcome, state: r.refund_state };
    });
  }

  /** P8-A3 for refunds: applies a verified provider refund event, for the provider (no person, no tenant). */
  async applyRefundEvent(e: ProviderRefundEvent): Promise<{ outcome: RefundWebhookOutcome; refundId: string | null; refundState: string | null;
    intentState: string | null }> {
    try {
      return await this.system(async (c) => {
        const r = (await c.query<{ outcome: RefundWebhookOutcome; refund: string | null; refund_state: string | null; intent_state: string | null }>(
          'select outcome, refund, refund_state, intent_state from payments.apply_refund_event($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [e.provider, e.eventId, e.kind, e.intentId, e.refundId, e.providerRef, e.amount, e.currency, e.occurredAt])).rows[0]!;
        return { outcome: r.outcome, refundId: r.refund, refundState: r.refund_state, intentState: r.intent_state };
      });
    } catch (err) {
      const x = err as { code?: string; constraint?: string };
      if (x.code === '23505' && x.constraint === 'payment_event_provider_once') return { outcome: 'duplicate-event', refundId: null, refundState: null, intentState: null };
      mapError(err);
    }
  }

  /**
   * P8-D4 (week 5). Reconciles one settlement file with CIVORA's record, for the system (migration 1767398400000). What
   * the provider's word settles is applied in the same transaction; the rest is listed for a person.
   */
  reconcile(r: ReconcileInput): Promise<ReconcileResult> {
    return this.system(async (c) => {
      const x = (await c.query<{ batch: string; outcome: ReconcileResult['outcome']; state: ReconcileResult['state']; differences: number;
        open_differences: number; kinds: Record<string, number> | null; cancelled: string[] | null }>(
        'select batch, outcome, state, differences, open_differences, kinds, cancelled from payments.reconcile($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [r.tenantId, r.provider, r.mode, r.day, r.timeZone, r.currency, JSON.stringify(r.lines), r.digest, r.source, r.requestedBy])).rows[0]!;
      return { batchId: x.batch, outcome: x.outcome, state: x.state, differences: x.differences, openDifferences: x.open_differences,
        kinds: x.kinds ?? {}, cancelled: x.cancelled ?? [] };
    });
  }

  /** The institutions whose day the schedule has not reconciled with this provider yet (for the system). */
  reconciliationDue(provider: string, day: string, timeZone: string): Promise<string[]> {
    return this.system(async (c) => (await c.query<{ tenant_id: string }>('select tenant_id from payments.reconciliation_due($1, $2, $3)',
      [provider, day, timeZone])).rows.map((x) => x.tenant_id));
  }

  /**
   * The institution's reconciliation batches of the days from `from` to `to` (YYYY-MM-DD), newest day first, as its
   * finance staff read them once the API has authorised them (Cedar reconciliation:view; row-level security).
   */
  batches(caller: Caller, authorisedLedger: string, from: string, to: string, limit: number): Promise<BatchRow[]> {
    return this.as(caller, async (c) => (await c.query<BatchRow>(
      `select ${BATCH_COLUMNS}, ${BATCH_CURRENT} from payments.reconciliation_batch b
        where b.settlement_date between $1::date and $2::date order by b.settlement_date desc, b.created_at desc, b.id desc limit $3`,
      [from, to, limit])).rows, '', authorisedLedger);
  }

  /** One batch and its differences, as above; null when there is none the caller may read. */
  batch(caller: Caller, authorisedLedger: string, id: string): Promise<{ batch: BatchRow; differences: DifferenceRow[] } | null> {
    return this.as(caller, async (c) => {
      const batch = (await c.query<BatchRow>(`select ${BATCH_COLUMNS}, ${BATCH_CURRENT} from payments.reconciliation_batch b where b.id = $1`, [id])).rows[0];
      if (!batch) return null;
      const differences = (await c.query<DifferenceRow>(
        `select ${DIFFERENCE_COLUMNS} from payments.reconciliation_difference d where d.batch_id = $1 order by d.seq limit 5000`, [id])).rows;
      return { batch, differences };
    }, '', authorisedLedger);
  }

  /**
   * P8-SEC4 (week 6). Records the fraud signals of the window that ends at `now` (for the system: the function refuses a
   * person or an institution). Replicas that check at once are serialised by the database.
   */
  fraudCheck(provider: string, now: Date, limits: FraudLimits): Promise<FraudCheckHit[]> {
    return this.system(async (c) => (await c.query<FraudCheckHit>(
      'select signal, rule, tenant_id as "tenantId", observed, threshold from payments.fraud_check($1, $2, $3)',
      [provider, now, JSON.stringify(limits)])).rows);
  }

  /**
   * The institution's fraud signals recorded from `from` (included) to `to` (excluded), newest first, with the attempts
   * each counted, as its finance staff read them once the API has authorised them (Cedar payment-alerts:view; row-level
   * security). Never the person: a per-person signal shows their attempts, not who they are.
   */
  fraudSignals(caller: Caller, authorisedLedger: string, from: Date, to: Date, limit: number): Promise<FraudSignalRow[]> {
    return this.as(caller, async (c) => (await c.query<FraudSignalRow>(
      `select s.id, s.provider, s.rule, s.window_start as "windowStart", s.window_end as "windowEnd", s.observed, s.threshold,
              s.created_at as "createdAt",
              coalesce((select json_agg(json_build_object('intentId', p.intent_id, 'reference', p.reference, 'caseId', p.case_id, 'state', p.state,
                          'startedAt', p.started_at) order by p.started_at desc, p.intent_id)
                          from payments.fraud_signal_payment p where p.signal_id = s.id), '[]'::json) as payments
         from payments.fraud_signal s
        where s.created_at >= $1 and s.created_at < $2
        order by s.created_at desc, s.id desc limit $3`, [from, to, limit])).rows, '', authorisedLedger);
  }

  /** One transaction with no person and no tenant: the provider, or the system. */
  private async system<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.person_id', '', true), set_config('app.tenant_id', '', true), set_config('app.payments_case', '', true),
        set_config('app.payments_ledger', '', true)`);
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (err) {
      await c.query('rollback').catch(() => undefined);
      if (err instanceof PaymentsError) throw err;
      const x = err as { code?: string; constraint?: string };
      if (x.code === '23505' && x.constraint === 'payment_event_provider_once') throw err;
      mapError(err);
    } finally {
      c.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
