import { Counter, Gauge } from '@prometheus-io/client';
import { type CheckOutcome, DIFFERENCE_KINDS, type DifferenceKind, FRAUD_RULES, type FraudRule, type RefundWebhookOutcome, type WebhookOutcome } from './payments.repository';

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

/**
 * Week 5 (P8-D4, P8-O3): reconciliation with the provider's settlement. A run of one institution's day, by who started it
 * and how it ended (matched, differences, already-done, failed: the file was refused; unavailable: the provider gave no
 * file); the differences found, by kind and by whether reconciliation applied them or left them for a person (open);
 * and when the schedule last finished a round. No institution, reference or amount in a label.
 */
export type ReconciliationRunOutcome = 'matched' | 'differences' | 'already-done' | 'failed' | 'unavailable';
const reconciliationRuns = new Counter<'provider' | 'source' | 'outcome'>({
  name: 'civora_payment_reconciliation_runs_total',
  help: 'Reconciliations of one institution\'s day with the provider\'s settlement, by source (schedule, staff) and outcome (matched, differences, already-done, failed, unavailable)',
  labelNames: ['provider', 'source', 'outcome'],
});
const reconciliationDifferences = new Counter<'provider' | 'kind' | 'resolution'>({
  name: 'civora_payment_reconciliation_differences_total',
  help: 'Differences between the provider\'s settlement and CIVORA\'s record, by kind and resolution (applied by reconciliation, or open for a person)',
  labelNames: ['provider', 'kind', 'resolution'],
});
const reconciliationRound = new Gauge<'provider'>({
  name: 'civora_payment_reconciliation_last_round_timestamp_seconds',
  help: 'When the reconciliation schedule last finished a round (Unix seconds); absent while the schedule is off',
  labelNames: ['provider'],
});

export const reconciliationMetrics = {
  run(provider: string, source: 'schedule' | 'staff', outcome: ReconciliationRunOutcome, kinds: Record<string, number> = {}): void {
    reconciliationRuns.inc({ provider, source, outcome });
    for (const [k, n] of Object.entries(kinds)) {
      const [kind, resolution] = k.split(':') as [DifferenceKind, 'open' | 'applied'];
      if (n > 0) reconciliationDifferences.inc({ provider, kind, resolution }, n);
    }
  },
  round(provider: string, at: Date): void { reconciliationRound.set({ provider }, Math.floor(at.getTime() / 1000)); },
};

/**
 * Week 6 (self-review finding S8-1; docs/phase-8/03 §1): every label set these counters can take for the configured
 * provider, so that each series is there at 0 from the start. Prometheus' increase() needs a series to exist before its
 * first event: without this, the first amount mismatch, duplicate charge, refused refund or failed reconciliation after
 * each start of an instance would raise no alert. Each list is a Record over its type, so that a new outcome without
 * its line here does not compile. (A rejection for a path of no configured provider is counted as `unknown` and has no
 * alert.)
 */
const each = <T extends string>(r: Record<T, true>): T[] => Object.keys(r) as T[];
const WEBHOOK_OUTCOMES = each<WebhookOutcome>({ applied: true, 'duplicate-payment': true, 'no-change': true, 'amount-mismatch': true,
  'duplicate-event': true, 'unknown-intent': true });
const REJECTIONS = each<Exclude<WebhookRejection, 'unknown-provider'>>({ signature: true, stale: true, malformed: true, unsupported: true });
const CHECK_OUTCOMES = each<CheckOutcome | 'unavailable'>({ applied: true, 'duplicate-payment': true, 'no-change': true, 'amount-mismatch': true,
  'unknown-intent': true, unavailable: true });
const REFUND_WEBHOOK_OUTCOMES = each<RefundWebhookOutcome>({ applied: true, 'no-change': true, 'amount-mismatch': true, 'duplicate-event': true,
  'unknown-refund': true });
const REFUND_SENT_OUTCOMES = each<Parameters<typeof refundMetrics.sent>[1]>({ sent: true, refused: true, unavailable: true });
const RUN_SOURCES = each<Parameters<typeof reconciliationMetrics.run>[1]>({ schedule: true, staff: true });
const RUN_OUTCOMES = each<ReconciliationRunOutcome>({ matched: true, differences: true, 'already-done': true, failed: true, unavailable: true });
const RESOLUTIONS = each<'open' | 'applied'>({ open: true, applied: true });

export const paymentMetrics = {
  start(provider: string): void {
    for (const outcome of WEBHOOK_OUTCOMES) webhooks.inc({ provider, outcome }, 0);
    for (const reason of REJECTIONS) rejected.inc({ provider, reason }, 0);
    for (const outcome of CHECK_OUTCOMES) checks.inc({ provider, outcome }, 0);
    for (const outcome of REFUND_WEBHOOK_OUTCOMES) refundWebhooks.inc({ provider, outcome }, 0);
    for (const outcome of REFUND_SENT_OUTCOMES) refundsSent.inc({ provider, outcome }, 0);
    for (const source of RUN_SOURCES) for (const outcome of RUN_OUTCOMES) reconciliationRuns.inc({ provider, source, outcome }, 0);
    for (const kind of DIFFERENCE_KINDS) for (const resolution of RESOLUTIONS) reconciliationDifferences.inc({ provider, kind, resolution }, 0);
  },
};

/**
 * Week 6 (P8-SEC4; docs/phase-8/01 §7): the fraud signals the check recorded, by rule (payment attempts or declines above
 * a threshold in a window, per person at an institution or per institution; thresholds PROPOSED pending Q8-8), and when
 * the check last finished. Every rule's series starts at 0 when the check is turned on, so that the alerts' increase()
 * sees the first signal. No institution, person, reference or amount in a label.
 */
const fraudSignals = new Counter<'provider' | 'rule'>({
  name: 'civora_payment_fraud_signals_total',
  help: 'Fraud signals recorded: payment attempts or declines above a threshold (PROPOSED pending Q8-8) in a window, by rule',
  labelNames: ['provider', 'rule'],
});
const fraudCheck = new Gauge<'provider'>({
  name: 'civora_payment_fraud_last_check_timestamp_seconds',
  help: 'When the fraud check last finished (Unix seconds); absent while the check is off',
  labelNames: ['provider'],
});

export const fraudMetrics = {
  start(provider: string): void { for (const rule of FRAUD_RULES) fraudSignals.inc({ provider, rule }, 0); },
  signal(provider: string, rule: FraudRule): void { fraudSignals.inc({ provider, rule }); },
  checked(provider: string, at: Date): void { fraudCheck.set({ provider }, Math.floor(at.getTime() / 1000)); },
};
