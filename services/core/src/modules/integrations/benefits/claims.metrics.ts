import { Counter } from '@prometheus-io/client';

/**
 * Claim status metrics (Phase 9 week 2; docs/phase-9/05 §5). Labels are fixed lists only: the provider is the configured
 * adapter's id (or `unknown` for any other path), never a value read from the request; no reference, handle or person.
 */
export type CallbackRejection = 'signature' | 'stale' | 'malformed' | 'unknown-provider' | 'unknown-fund';
export type ApplyOutcome = 'changed' | 'unchanged' | 'older' | 'not-found' | 'error';

const callbacks = new Counter<'provider' | 'outcome'>({
  name: 'civora_claim_callbacks_total',
  help: 'Verified fund callbacks, by what was done (applied, duplicate-event, no-claim)',
  labelNames: ['provider', 'outcome'],
});
const rejected = new Counter<'provider' | 'reason'>({
  name: 'civora_claim_callbacks_rejected_total',
  help: 'Fund callbacks refused before anything in them was used (signature, stale, malformed, unknown-provider, unknown-fund)',
  labelNames: ['provider', 'reason'],
});
const reads = new Counter<'provider' | 'outcome'>({
  name: 'civora_claim_reads_total',
  help: 'Scheduled reads of followed claims, by what applying the answer did (changed, unchanged, older, not-found, error), and unavailable',
  labelNames: ['provider', 'outcome'],
});

export const claimMetrics = {
  callback(provider: string, outcome: 'applied' | 'duplicate-event' | 'no-claim'): void { callbacks.inc({ provider, outcome }); },
  rejected(provider: string, reason: CallbackRejection): void { rejected.inc({ provider, reason }); },
  read(provider: string, outcome: ApplyOutcome | 'unavailable'): void { reads.inc({ provider, outcome }); },
};
