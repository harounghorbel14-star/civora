import { Counter } from '@prometheus-io/client';
import type { WebhookOutcome } from './payments.repository';

/**
 * Payment webhook metrics (Phase 8 week 2; docs/phase-8/01 §4.1; alerts in infra/k8s/monitoring/civora-infrastructure-alerts.yaml,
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

export const webhookMetrics = {
  accepted(provider: string, outcome: WebhookOutcome): void { webhooks.inc({ provider, outcome }); },
  rejected(provider: string, reason: WebhookRejection): void { rejected.inc({ provider, reason }); },
};
