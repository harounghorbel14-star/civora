import { Inject, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { LoadedPack } from '@civora/country-packs';
import type { PolicyEngine } from '@civora/policies';
import { PgOutboxSource } from '../../common/outbox';
import { resilientPool } from '../../common/pg-pool';
import { APP_CONFIG, type AppConfig } from '../../config/app-config';
import { COUNTRY_PACK } from '../../country-config/country-config.module';
import { CASE_REFERENCES, type CaseReferences } from '../cases/public-api';
import { IdentityAccessModule, POLICY_ENGINE, STEP_UP_MAX_AGE } from '../identity-access/public-api';
import { IntegrationsModule, PAYMENT_PROVIDER, type PaymentProvider } from '../integrations/public-api';
import { PaymentWebhooksController } from './payment-webhooks.controller';
import { PaymentsController } from './payments.controller';
import { PaymentsRepository } from './payments.repository';
import { Payments } from './payments.service';
import type { ReceiptClaims } from './receipt-claims';
import { PAYMENT_OUTBOX, PAYMENTS, RECEIPT_CLAIMS } from './tokens';

/** Payments need a sign-in within the last five minutes (docs/phase-8/01 §3). */
export const PAYMENTS_MAX_STEP_UP_SECONDS = 300;

/**
 * Bounded context: payments (Phase 8; docs/phase-8/01). Built against a SIMULATED provider only (founder decision
 * P8-DEC1 (a)): off unless PAYMENTS_MODE=simulated (integrations module).
 * Rules (ADR-001): own schema only; other modules use ./public-api.ts or domain events; no cross-module database access.
 * A case is checked through the cases module's public API (CaseReferences), looked up when needed so that neither
 * module imports the other's Nest module.
 */
/**
 * Where the provider sends the citizen back (PAYMENTS_RETURN_URL; the payment's id is added): https; http only to this
 * machine in dev and test (the realms harness runs the web app on localhost).
 */
export function paymentsReturnBase(value: string | undefined, environment: AppConfig['environment']): string {
  const base = value ?? 'https://app.civora.example.invalid/payments';
  const local = (environment === 'dev' || environment === 'test') && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/[^\s]*$/.test(base);
  if (!/^https:\/\/[^\s]+$/.test(base) && !local) throw new Error('PAYMENTS_RETURN_URL must be an https URL (http only to localhost in dev and test)');
  return base;
}

/**
 * Week 4 (P8-F3): refunds above this many minor units need a second member of staff (PAYMENTS_REFUND_APPROVAL_ABOVE).
 * PROPOSED DEFAULT 0, so every refund needs a second person, until the founder answers Q8-5.
 */
export function refundApprovalAbove(value: string | undefined): number {
  if (value === undefined || value === '') return 0;
  if (!/^\d{1,8}$/.test(value)) throw new Error('PAYMENTS_REFUND_APPROVAL_ABOVE must be a whole number of minor units (0 to 99999999)');
  return Number(value);
}

/** How often approved refunds whose sending failed are sent again (PAYMENTS_REFUND_RETRY_SECONDS, 15 to 3600; default 60). */
export function refundRetrySeconds(value: string | undefined): number {
  const n = value === undefined || value === '' ? 60 : Number(value);
  if (!Number.isInteger(n) || n < 15 || n > 3600) throw new Error('PAYMENTS_REFUND_RETRY_SECONDS must be a whole number from 15 to 3600');
  return n;
}

/**
 * Week 5 (P8-D4): how often the reconciliation schedule looks for days to reconcile (PAYMENTS_RECONCILIATION_CHECK_SECONDS,
 * 60 to 86400; 0 turns it off; default 900).
 */
export function reconciliationCheckSeconds(value: string | undefined): number {
  const n = value === undefined || value === '' ? 900 : Number(value);
  if (!Number.isInteger(n) || (n !== 0 && (n < 60 || n > 86_400))) throw new Error('PAYMENTS_RECONCILIATION_CHECK_SECONDS must be 0 (off) or a whole number from 60 to 86400');
  return n;
}

/**
 * Week 5 (P8-D4): how long after a day ends at the provider its settlement file is complete, so that the schedule
 * reconciles it (PAYMENTS_RECONCILIATION_READY_AFTER_SECONDS, 0 to 172800). PROPOSED DEFAULT 21600 (six hours): a real
 * provider's file time sets it (sandbox agreements F-01..F-03); the simulated provider's file is complete at once.
 */
export function reconciliationReadyAfterSeconds(value: string | undefined): number {
  const n = value === undefined || value === '' ? 21_600 : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 172_800) throw new Error('PAYMENTS_RECONCILIATION_READY_AFTER_SECONDS must be a whole number from 0 to 172800');
  return n;
}

@Module({
  imports: [IdentityAccessModule, IntegrationsModule],
  controllers: [PaymentsController, PaymentWebhooksController],
  providers: [
    {
      provide: PAYMENT_OUTBOX,
      inject: [APP_CONFIG, PAYMENT_PROVIDER],
      useFactory: (cfg: AppConfig, provider: PaymentProvider | null): PgOutboxSource | null =>
        cfg.databaseUrl && provider
          ? new PgOutboxSource('payments', resilientPool({ connectionString: cfg.databaseUrl, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'payments outbox'))
          : null,
    },
    {
      provide: PAYMENTS,
      inject: [APP_CONFIG, COUNTRY_PACK, PAYMENT_PROVIDER, STEP_UP_MAX_AGE, ModuleRef, POLICY_ENGINE],
      useFactory: (cfg: AppConfig, pack: LoadedPack, provider: PaymentProvider | null, stepUpMaxAge: number, refs: ModuleRef,
        policy: PolicyEngine): Payments | null => {
        if (!cfg.databaseUrl || !provider) return null;
        if (stepUpMaxAge > PAYMENTS_MAX_STEP_UP_SECONDS) {
          throw new Error(`payments need a sign-in within ${PAYMENTS_MAX_STEP_UP_SECONDS} seconds: STEP_UP_MAX_AGE_SECONDS is ${stepUpMaxAge}`);
        }
        const cases = (): CaseReferences | null => {
          try { return refs.get<CaseReferences | null>(CASE_REFERENCES, { strict: false }); } catch { return null; }
        };
        const returnBase = paymentsReturnBase(process.env.PAYMENTS_RETURN_URL, cfg.environment);
        return new Payments(new PaymentsRepository(resilientPool({ connectionString: cfg.databaseUrl, max: 5, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'payments')),
          pack, provider, cases, returnBase, policy, refundApprovalAbove(process.env.PAYMENTS_REFUND_APPROVAL_ABOVE));
      },
    },
    {
      // Week 4 (P8-F2): a receipt's claims for the wallet's receipt credential, through the public API (receipt-claims.ts).
      provide: RECEIPT_CLAIMS,
      inject: [PAYMENTS],
      useFactory: (payments: Payments | null): ReceiptClaims | null =>
        payments ? { claimsFor: (personId, receiptId) => payments.receiptClaims(personId, receiptId) } : null,
    },
  ],
  exports: [PAYMENT_OUTBOX, RECEIPT_CLAIMS],
})
export class PaymentsModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('PaymentsModule');
  private timer: NodeJS.Timeout | null = null;
  private reconciliationTimer: NodeJS.Timeout | null = null;
  private reconciling = false;

  constructor(@Inject(PAYMENTS) private readonly payments: Payments | null, @Inject(PAYMENT_OUTBOX) private readonly outbox: PgOutboxSource | null) {}

  /**
   * Approved refunds the provider did not take (no answer) are sent again; the provider makes one refund per refund id.
   * Week 5: the reconciliation schedule (one round at a time; several instances reconcile a day once, by the database).
   */
  onApplicationBootstrap(): void {
    if (!this.payments) return;
    const payments = this.payments;
    this.timer = setInterval(() => {
      void payments.sendApprovedRefunds().catch((e: unknown) => this.log.warn(`refund sending round failed: ${e instanceof Error ? e.name : 'error'}`));
    }, refundRetrySeconds(process.env.PAYMENTS_REFUND_RETRY_SECONDS) * 1000);
    this.timer.unref();
    const every = reconciliationCheckSeconds(process.env.PAYMENTS_RECONCILIATION_CHECK_SECONDS);
    const readyAfter = reconciliationReadyAfterSeconds(process.env.PAYMENTS_RECONCILIATION_READY_AFTER_SECONDS);
    if (every > 0) {
      const round = (): void => {
        if (this.reconciling) return;
        this.reconciling = true;
        void payments.reconcileDue(readyAfter)
          .catch((e: unknown) => this.log.warn(`reconciliation round failed: ${e instanceof Error ? e.name : 'error'}`))
          .finally(() => { this.reconciling = false; });
      };
      this.reconciliationTimer = setInterval(round, every * 1000);
      this.reconciliationTimer.unref();
      setTimeout(round, 5000).unref();
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.reconciliationTimer) clearInterval(this.reconciliationTimer);
    await this.payments?.close();
    await this.outbox?.close();
  }
}
