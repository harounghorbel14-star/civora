import { Inject, Logger, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { Pool } from 'pg';
import { PgOutboxSource } from '../../common/outbox';
import { resilientPool } from '../../common/pg-pool';
import { APP_CONFIG, type AppConfig, readSecret } from '../../config/app-config';
import { IdentityAccessModule, MANDATE_AUTHORITY, type MandateAuthority } from '../identity-access/public-api';
import { SimulatedFund, statusFeedMode } from './adapters/status-feed/simulated-fund/simulated-fund.adapter';
import { BenefitsController } from './benefits/benefits.controller';
import { BenefitsRepository } from './benefits/benefits.repository';
import { Benefits } from './benefits/benefits.service';
import { StatusFeedWebhooksController } from './benefits/status-feed-webhooks.controller';
import { BENEFITS, CLAIM_OUTBOX, STATUS_FEED } from './benefits/tokens';
import { stdoutIntegrationLog } from './integration-log';
import type { StatusFeed } from './ports/status-feed';

const POOL = Symbol('BENEFITS_POOL');

/**
 * The scheduled read of followed claims (P9-F2; docs/phase-9/05 §3): every STATUS_FEED_READ_SECONDS (60 to 86400, default
 * 900, or off), claims not checked for STATUS_FEED_READ_AFTER_SECONDS (300 to 604800; PROPOSED 21600, six hours, PV-9).
 */
export function claimReadSchedule(env: NodeJS.ProcessEnv = process.env): { every: number; after: number } | null {
  const v = env.STATUS_FEED_READ_SECONDS ?? '900';
  if (v === 'off') return null;
  const every = Number(v);
  if (!Number.isInteger(every) || every < 60 || every > 86_400) throw new Error('STATUS_FEED_READ_SECONDS: 60 to 86400, or off');
  const after = Number(env.STATUS_FEED_READ_AFTER_SECONDS ?? '21600');
  if (!Number.isInteger(after) || after < 300 || after > 604_800) throw new Error('STATUS_FEED_READ_AFTER_SECONDS: 300 to 604800');
  return { every, after };
}

/** Claims read in one round; the rest wait for the next. */
const READ_BATCH = 50;

/**
 * Claims at social funds (Phase 9; P9-API1, P9-D1, P9-F1 to P9-F3; docs/phase-9/02 and 05). Part of the integrations
 * bounded context (ADR-001 unchanged): the StatusFeed port, its adapters and the followed claims (schema integrations).
 * A Nest module of its own because it needs identity-access (the mandate authority), which itself imports
 * IntegrationsModule. Off unless STATUS_FEED_MODE=simulated, and never in a pilot or production cell (statusFeedMode).
 * Week 2: the changes CIVORA saw, the fund's callbacks, the scheduled read, and the claims outbox the notifications
 * module relays (CLAIM_OUTBOX, in the public API).
 */
@Module({
  imports: [IdentityAccessModule],
  controllers: [BenefitsController, StatusFeedWebhooksController],
  providers: [
    {
      provide: STATUS_FEED,
      inject: [APP_CONFIG],
      useFactory: (cfg: AppConfig): StatusFeed | null => {
        if (statusFeedMode(process.env.STATUS_FEED_MODE, cfg.environment) === 'off') return null;
        const secret = readSecret(process.env, 'STATUS_FEED_SIM_SECRET');
        if (!secret || Buffer.byteLength(secret) < 32) throw new Error('STATUS_FEED_MODE=simulated needs STATUS_FEED_SIM_SECRET of at least 32 bytes');
        return new SimulatedFund(Buffer.from(secret), stdoutIntegrationLog);
      },
    },
    {
      provide: POOL,
      inject: [APP_CONFIG, STATUS_FEED],
      useFactory: (cfg: AppConfig, feed: StatusFeed | null): Pool | null =>
        cfg.databaseUrl && feed ? resilientPool({ connectionString: cfg.databaseUrl, max: 5, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'benefits') : null,
    },
    {
      provide: BENEFITS,
      inject: [POOL, STATUS_FEED, MANDATE_AUTHORITY],
      useFactory: (pool: Pool | null, feed: StatusFeed | null, mandates: MandateAuthority | null): Benefits | null =>
        pool && feed ? new Benefits(new BenefitsRepository(pool), feed, mandates) : null,
    },
    {
      provide: CLAIM_OUTBOX,
      inject: [APP_CONFIG, STATUS_FEED],
      useFactory: (cfg: AppConfig, feed: StatusFeed | null): PgOutboxSource | null =>
        cfg.databaseUrl && feed
          ? new PgOutboxSource('integrations', resilientPool({ connectionString: cfg.databaseUrl, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'claims outbox'))
          : null,
    },
  ],
  exports: [CLAIM_OUTBOX],
})
export class BenefitsModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('BenefitsModule');
  private timer: NodeJS.Timeout | null = null;
  private reading = false;

  constructor(@Inject(POOL) private readonly pool: Pool | null, @Inject(BENEFITS) private readonly benefits: Benefits | null,
    @Inject(CLAIM_OUTBOX) private readonly outbox: PgOutboxSource | null) {}

  /** One round at a time per instance; instances share the claims through a lease in the database. */
  onApplicationBootstrap(): void {
    const schedule = claimReadSchedule();
    if (!this.benefits || !schedule) return;
    const benefits = this.benefits;
    const round = (): void => {
      if (this.reading) return;
      this.reading = true;
      void benefits.readDue({ limit: READ_BATCH, afterSeconds: schedule.after, leaseSeconds: 120 })
        .catch((e: unknown) => this.log.warn(`claim read round failed: ${e instanceof Error ? e.name : 'error'}`))
        .finally(() => { this.reading = false; });
    };
    this.timer = setInterval(round, schedule.every * 1000);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.outbox?.close();
    await this.pool?.end();
  }
}
