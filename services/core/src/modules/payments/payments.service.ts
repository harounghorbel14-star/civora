import { createHash, randomUUID } from 'node:crypto';
import { feeOf, type Label, type LoadedPack } from '@civora/country-packs';
import type { CaseReferences } from '../cases/public-api';
import { type PaymentProvider, PaymentProviderUnavailable, PaymentRequestRejected } from '../integrations/public-api';
import { type Caller, type IntentEventRow, type IntentRow, PaymentsError, type PaymentsRepository } from './payments.repository';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEE_CODE = /^[A-Z][A-Z0-9-]{1,31}$/;
/** How long an intent stays open at the provider before a new attempt may replace it. */
export const INTENT_TTL_SECONDS = 1800;

const invalid = (m: string): never => { throw new PaymentsError('invalid', m); };

/** The digest of what an Idempotency-Key was first used for: the case and the fee (the only inputs). */
export function requestDigest(caseId: string, feeCode: string): string {
  return createHash('sha256').update(`${caseId}\n${feeCode}`).digest('hex');
}

export interface StartInput { caseId?: unknown; feeCode?: unknown }

/** What the API answers about an intent. The redirect is given only while the payment is open at the provider. */
export interface IntentView {
  id: string; reference: string; caseId: string; feeCode: string;
  fee: { label: Label; basis: string } | null;
  amount: number; currency: string; minorUnits: number; state: string;
  provider: string; simulated: boolean; redirectUrl: string | null; expiresAt: string; version: number; createdAt: string; updatedAt: string;
  events?: { seq: number; at: string; kind: string; source: string; state: string }[];
}

/**
 * Payments (Phase 8 week 1: P8-F1, P8-API1, P8-API2; docs/phase-8/01). A citizen pays a fee of their own open case on
 * the provider's page; CIVORA keeps the intent. The amount comes from the case type's fee in the country pack, never
 * from the client (P8-SEC3). The Idempotency-Key and "one open attempt, at most one success per fee" are kept by the
 * database (migration 1766707200000). The provider is SIMULATED only (founder decision P8-DEC1 (a)).
 */
export class Payments {
  constructor(
    private readonly repo: PaymentsRepository,
    private readonly pack: LoadedPack,
    private readonly provider: PaymentProvider,
    private readonly cases: () => CaseReferences | null,
    private readonly returnBase: string,
  ) {}

  private view(i: IntentRow, events?: IntentEventRow[]): IntentView {
    const ct = this.pack.caseTypes[i.caseType];
    const fee = ct && ct.version === i.caseTypeVersion ? feeOf(ct, i.feeCode) : null;
    return {
      id: i.id, reference: i.reference, caseId: i.caseId, feeCode: i.feeCode,
      fee: fee ? { label: fee.label, basis: fee.basis } : null,
      amount: Number(i.amount), currency: i.currency, minorUnits: this.pack.pack.currency.minorUnits, state: i.state,
      provider: i.provider, simulated: i.mode === 'simulated',
      redirectUrl: i.state === 'pending' && i.expiresAt.getTime() > Date.now() ? i.redirectUrl : null,
      expiresAt: i.expiresAt.toISOString(), version: i.version, createdAt: i.createdAt.toISOString(), updatedAt: i.updatedAt.toISOString(),
      ...(events ? { events: events.map((e) => ({ seq: e.seq, at: e.at.toISOString(), kind: e.kind, source: e.source, state: e.state })) } : {}),
    };
  }

  /**
   * P8-API1. Starts (or, with the same Idempotency-Key and request, finds) the payment of a fee of the caller's open
   * case, and sends it to the provider. `created` is false when the key was seen before.
   */
  async start(caller: Caller, idempotencyKey: unknown, body: StartInput): Promise<{ created: boolean; intent: IntentView }> {
    if (caller.tenantId) throw new PaymentsError('forbidden', 'a fee is paid by a citizen for their own case');
    if (typeof idempotencyKey !== 'string' || !UUID.test(idempotencyKey)) invalid('the Idempotency-Key header is required: a UUID');
    const key = (idempotencyKey as string).toLowerCase();
    if (typeof body.caseId !== 'string' || !UUID.test(body.caseId)) invalid('caseId: a case id');
    const caseId = (body.caseId as string).toLowerCase();
    const { feeCode } = body;
    if (typeof feeCode !== 'string' || !FEE_CODE.test(feeCode)) invalid('feeCode: the code of one of the case type\'s fees');
    const refs = this.cases();
    if (!refs) throw new PaymentsError('unavailable', 'cases are not available in this cell');
    const kase = await refs.applicantCase(caller.personId, caseId);
    if (!kase) throw new PaymentsError('not-found', 'case not found');
    if (!kase.open) throw new PaymentsError('conflict', 'the case is closed');
    const ct = this.pack.caseTypes[kase.caseType];
    // The fee of the case type the case was opened under; if the pack has moved on, the institution confirms the fee first.
    if (!ct || ct.version !== kase.caseTypeVersion) throw new PaymentsError('conflict', 'the case type has changed since the case was opened; the institution confirms the fee');
    const fee = feeOf(ct, feeCode as string);
    if (!fee) throw new PaymentsError('not-found', 'this case type has no such fee');
    const { id, created } = await this.repo.create(caller, {
      caseId, tenantId: kase.tenantId, officeId: kase.officeId, caseType: kase.caseType, caseTypeVersion: kase.caseTypeVersion,
      feeCode: fee.code, amount: fee.amount, currency: this.pack.pack.currency.code, provider: this.provider.id, mode: this.provider.mode,
      idempotencyKey: key, requestDigest: requestDigest(caseId, fee.code), ttlSeconds: INTENT_TTL_SECONDS,
    });
    let found = await this.repo.intent(caller, id);
    if (!found) throw new PaymentsError('not-found', 'payment not found');
    // Not yet at the provider (new, or a retry after the provider timed out): the provider keeps one payment per intent,
    // so asking again cannot start a second charge.
    if (found.intent.state === 'created' && found.intent.expiresAt.getTime() > Date.now()) {
      const i = found.intent;
      let sent;
      try {
        sent = await this.provider.createPayment({
          intentId: i.id, amount: Number(i.amount), currency: i.currency, returnUrl: `${this.returnBase.replace(/\/$/, '')}/${i.id}`,
          merchant: this.provider.merchant(i.tenantId), correlationId: randomUUID(),
        });
      } catch (e) {
        if (e instanceof PaymentProviderUnavailable) throw new PaymentsError('unavailable', 'the payment provider did not answer; try again with the same Idempotency-Key');
        if (e instanceof PaymentRequestRejected) throw new PaymentsError('provider-refused', 'the payment provider refused the payment');
        throw e;
      }
      await this.repo.setRedirect(caller, i.id, sent.providerRef, sent.redirectUrl);
      found = await this.repo.intent(caller, id);
      if (!found) throw new PaymentsError('not-found', 'payment not found');
    }
    return { created, intent: this.view(found.intent) };
  }

  /** P8-API2. The caller's payment, with its history; another person's → not found. */
  async get(caller: Caller, id: string): Promise<IntentView> {
    if (!UUID.test(id)) throw new PaymentsError('not-found', 'payment not found');
    const found = await this.repo.intent(caller, id);
    if (!found) throw new PaymentsError('not-found', 'payment not found');
    return this.view(found.intent, found.events);
  }

  /** The caller's payments, newest first. */
  async mine(caller: Caller): Promise<IntentView[]> {
    return (await this.repo.mine(caller, 100)).map((i) => this.view(i));
  }

  async close(): Promise<void> {
    await this.repo.close();
  }
}
