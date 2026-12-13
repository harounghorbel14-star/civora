import { randomUUID } from 'node:crypto';
import type { IntegrationLogger } from '../../../integration-log';
import type { SimulatedWebhook } from './simulated-card-gateway';

const DELIVERY_TIMEOUT_MS = 5000;

/**
 * The SIMULATED provider's webhook to CIVORA, as a provider sends it: the exact bytes and the signature header, POSTed to
 * PAYMENTS_SIM_WEBHOOK_URL (two tries; nothing if it is not set). Used by the provider's page (payments, week 3) and by
 * the adapter after a refund (week 4). A webhook that is not delivered is not lost to CIVORA: a payment is checked with
 * the provider before another attempt starts (P8-AC1); a refund stays `pending` until reconciliation (week 5).
 */
export async function deliverSimulatedWebhook(w: SimulatedWebhook, url: string | undefined, log: IntegrationLogger, purpose: string): Promise<void> {
  if (!url) return;
  if (!/^https?:\/\/[^\s]+$/.test(url)) throw new Error('PAYMENTS_SIM_WEBHOOK_URL must be an http(s) URL');
  const correlationId = randomUUID();
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const started = Date.now();
    let outcome: 'ok' | 'rejected' | 'unavailable' = 'unavailable';
    try {
      const r = await fetch(url, { method: 'POST', headers: w.headers, body: w.body, signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS), redirect: 'error' });
      await r.arrayBuffer();
      outcome = r.ok ? 'ok' : r.status >= 500 ? 'unavailable' : 'rejected';
    } catch {
      outcome = 'unavailable';
    }
    log({ correlationId, port: 'PaymentProvider', provider: 'simulated-card', mode: 'simulated', operation: 'deliverWebhook',
      purpose, legalBasisRef: 'SIMULATED: no agreement (register F-01 NOT STARTED)', outcome, latencyMs: Date.now() - started });
    if (outcome !== 'unavailable') return;
  }
}
