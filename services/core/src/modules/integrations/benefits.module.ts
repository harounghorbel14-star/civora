import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { Pool } from 'pg';
import { resilientPool } from '../../common/pg-pool';
import { APP_CONFIG, type AppConfig, readSecret } from '../../config/app-config';
import { IdentityAccessModule, MANDATE_AUTHORITY, type MandateAuthority } from '../identity-access/public-api';
import { SimulatedFund, statusFeedMode } from './adapters/status-feed/simulated-fund/simulated-fund.adapter';
import { BenefitsController } from './benefits/benefits.controller';
import { BenefitsRepository } from './benefits/benefits.repository';
import { Benefits } from './benefits/benefits.service';
import { BENEFITS, STATUS_FEED } from './benefits/tokens';
import { stdoutIntegrationLog } from './integration-log';
import type { StatusFeed } from './ports/status-feed';

const POOL = Symbol('BENEFITS_POOL');

/**
 * Claims at social funds (Phase 9; P9-API1, P9-D1, P9-F3; docs/phase-9/02). Part of the integrations bounded context
 * (ADR-001 unchanged): the StatusFeed port, its adapters and the followed claims (schema integrations). A Nest module of
 * its own because it needs identity-access (the mandate authority), which itself imports IntegrationsModule.
 * Off unless STATUS_FEED_MODE=simulated, and never in a pilot or production cell (statusFeedMode).
 */
@Module({
  imports: [IdentityAccessModule],
  controllers: [BenefitsController],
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
  ],
})
export class BenefitsModule implements OnApplicationShutdown {
  constructor(@Inject(POOL) private readonly pool: Pool | null) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool?.end();
  }
}
