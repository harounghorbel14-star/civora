import type { AdapterMode } from '../adapter-registry';

/**
 * PaymentProvider port (ADR-028; docs/phase-8/01 §4; P8-D2, P8-A2, P8-A3). A provider takes the citizen's payment on its
 * own page for the institution, the merchant of record (Q8-3): CIVORA never holds funds and never sees card data
 * (P8-SEC1). CIVORA keeps an intent, the provider's references and the statuses the provider reports by webhook.
 *
 * Amounts are integers in the currency's smallest unit (millimes for TND). Every adapter, whatever its mode, passes the
 * same contract tests (adapters/payment-provider/payment-provider.contract.ts).
 */
export interface CreatePayment {
  /** CIVORA's intent id: the provider keeps one payment per intent, so a retry after a timeout finds the same one. */
  intentId: string;
  amount: number;
  currency: string;
  /** Where the provider sends the citizen back after its page. */
  returnUrl: string;
  /** The institution's merchant reference at the provider. */
  merchant: string;
  correlationId: string;
  /**
   * The provider's page refuses the payment after this time: the intent's own expiry, with no grace period. Before
   * another attempt replaces this one, CIVORA asks the provider what became of it and closes its page (docs/phase-8/01
   * §2.3), so a payment taken at the last moment is never charged twice (P8-AC1).
   */
  payableUntil: Date;
}

export interface CreatedPayment {
  providerRef: string;
  /** The provider's payment page. */
  redirectUrl: string;
}

export type WebhookKind = 'payment.succeeded' | 'payment.failed' | 'refund.succeeded' | 'refund.failed';

/** A webhook whose signature and time were verified. Only references, statuses and amounts: never card data. */
export interface WebhookEvent {
  /** The provider's event id: a webhook delivered twice carries the same one. */
  eventId: string;
  kind: WebhookKind;
  providerRef: string;
  /** The intent id given when the payment was created. */
  intentId: string;
  amount: number;
  currency: string;
  occurredAt: Date;
  /** For a refund: CIVORA's refund id. */
  refundId?: string;
}

export interface Refund {
  providerRef: string;
  amount: number;
  currency: string;
  /** CIVORA's refund id: the provider makes one refund per id. */
  refundId: string;
  correlationId: string;
}

/**
 * One line of the provider's settlement for a merchant and a day (reconciliation, P8-D4; week 5). `intentId` is the order
 * reference CIVORA gave (its intent id); `refundId`, for a refund, the refund id CIVORA gave.
 */
export interface SettlementLine {
  providerRef: string;
  intentId: string;
  kind: 'payment' | 'refund';
  refundId?: string;
  amount: number;
  currency: string;
  /** YYYY-MM-DD. */
  settledOn: string;
}

/**
 * What the provider says about the payment of an intent when CIVORA asks (docs/phase-8/01 §2.3). `none`: the provider
 * has no payment for this intent. `awaiting` and `declined`: its page can still be paid. `charged`: paid, with the amount
 * and currency charged. `expired` and `cancelled`: it can no longer be paid.
 */
export type ProviderPaymentState = 'none' | 'awaiting' | 'declined' | 'charged' | 'expired' | 'cancelled';

export interface ProviderPaymentStatus {
  intentId: string;
  providerRef: string | null;
  state: ProviderPaymentState;
  /** For `charged`: what was charged. */
  amount: number | null;
  currency: string | null;
}

/** The webhook is refused before anything in it is used: a bad signature, a time outside the window, or a body that is not a webhook. */
export class WebhookRejected extends Error {
  constructor(readonly reason: 'signature' | 'stale' | 'malformed', message: string) {
    super(message);
  }
}

/** The provider did not answer in time or failed: the call may be retried with the same intent or refund id. */
export class PaymentProviderUnavailable extends Error {}

/** The provider refused the request (for example a refund above what is left). */
export class PaymentRequestRejected extends Error {}

export interface PaymentProvider {
  /** e.g. `simulated-card`; later the provider's adapter name. */
  readonly id: string;
  readonly mode: AdapterMode;
  /** Shown on every screen and receipt while the provider is simulated. */
  readonly simulated: boolean;
  /**
   * The request headers `verifyWebhook` reads, in lower case. Only these are taken from a webhook request; their names
   * come from the adapter, never from the request.
   */
  readonly webhookHeaders: readonly string[];
  /** The institution's merchant reference at this provider (the institution is the merchant of record, Q8-3). */
  merchant(tenantId: string): string;
  createPayment(p: CreatePayment): Promise<CreatedPayment>;
  /** The payment of an intent, looked up by CIVORA's intent id (the provider's order reference). */
  paymentStatus(intentId: string, correlationId: string): Promise<ProviderPaymentStatus>;
  /**
   * Closes the provider's page for the intent's payment, so that it can no longer be paid. A payment already charged
   * stays charged, and the answer says so: CIVORA then records it.
   */
  cancelPayment(intentId: string, correlationId: string): Promise<ProviderPaymentStatus>;
  /** Throws WebhookRejected. Nothing of a refused webhook may be stored or acted on. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | undefined>, now: Date): WebhookEvent;
  refund(r: Refund): Promise<{ providerRefundRef: string }>;
  /**
   * The IANA time zone of the provider's settlement days: a day's file lists what it charged and refunded between
   * midnight and midnight there (week 5, reconciliation).
   */
  readonly settlementTimeZone: string;
  /** The provider's settlement for one merchant (an institution, `merchant()`) and one day (YYYY-MM-DD in `settlementTimeZone`). */
  settlement(day: string, merchant: string): Promise<SettlementLine[]>;
}
