import { Counter } from '@prometheus-io/client';
import type { CheckOutcome, RefundWebhookOutcome, WebhookOutcome } from './payments.repository';

/**
 * Payment webhook and attempt-check metrics (Phase 8 week 2; docs/phase-8/01 §4.1; alerts in infra/k8s/monitoring/civora-infrastructure-alerts.yaml,
 * group civora-payments). Labels are fixed lists only: the provider is the configured adapter's id (or `unknown` for any
 * other path), never a value read from the request; no reference, amount or person.
 */
export type WebhookRejection = 'signature' | 'stale' | 'malformed' | 'unknown-provider' | 'unsupported';

const webhooks = new Counter<'provider' | 'outcome'>({
  name: 'civora_payment_webhooks_total',
  help: 'Verified provider webhooks, by what applying them did (applied, duplicate-payment, no-change, amount-mismatch, duplicate-event, unknown-intent)',
  labelNames: ['provider', 'outcome'],
});
const rejected = new Counter<'provider' | 'reason'>({
  name: 'civora_payment_webhooks_rejected_total',
  help: 'Provider webhooks refused before anything in them was used (signature, stale, malformed, unknown-provider, unsupported)',
  labelNames: ['provider', 'reason'],
});

/**
 * P8-AC1 (docs/phase-8/01 §2.3): CIVORA asked the provider about an attempt (before replacing it, or to close it after
 * another attempt succeeded), by what applying the answer did; `unavailable` when the provider did not answer or did
 * not close the page.
 */
const checks = new Counter<'provider' | 'outcome'>({
  name: 'civora_payment_attempt_checks_total',
  help: 'Provider answers about an attempt, by what applying them did (applied, duplicate-payment, no-change, amount-mismatch, unknown-intent, unavailable)',
  labelNames: ['provider', 'outcome'],
});

/** Week 4 (P8-F3): the provider's refund webhooks, by what applying them did. */
const refundWebhooks = new Counter<'provider' | 'outcome'>({
  name: 'civora_payment_refund_webhooks_total',
  help: 'Verified provider refund webhooks, by what applying them did (applied, no-change, amount-mismatch, duplicate-event, unknown-refund)',
  labelNames: ['provider', 'outcome'],
});
/** Week 4 (P8-F3): approved refunds sent to the provider: taken (sent), refused, or no answer (unavailable; tried again). */
const refundsSent = new Counter<'provider' | 'outcome'>({
  name: 'civora_payment_refunds_sent_total',
  help: 'Approved refunds sent to the provider, by its answer (sent, refused, unavailable)',
  labelNames: ['provider', 'outcome'],
});

export const refundMetrics = {
  webhook(provider: string, outcome: RefundWebhookOutcome): void { refundWebhooks.inc({ provider, outcome }); },
  sent(provider: string, outcome: 'sent' | 'refused' | 'unavailable'): void { refundsSent.inc({ provider, outcome }); },
};

export const webhookMetrics = {
  accepted(provider: string, outcome: WebhookOutcome): void { webhooks.inc({ provider, outcome }); },
  rejected(provider: string, reason: WebhookRejection): void { rejected.inc({ provider, reason }); },
  checked(provider: string, outcome: CheckOutcome | 'unavailable'): void { checks.inc({ provider, outcome }); },
};
