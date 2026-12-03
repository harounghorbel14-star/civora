import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { LoadedPack } from '@civora/country-packs';
import { Pool } from 'pg';
import { APP_CONFIG, type AppConfig } from '../../config/app-config';
import { COUNTRY_PACK } from '../../country-config/country-config.module';
import { IdentityAccessModule } from '../identity-access/public-api';
import { CasesController, CaseTypesController, OfferingsController } from './cases.controller';
import { CasesRepository } from './cases.repository';
import { Cases } from './cases.service';
import { CASES } from './tokens';

/**
 * The case engine's API (Phase 6). A module of its own because identity-access imports CasesModule for the status
 * page directory: the API needs identity-access (the guard), so it cannot live in CasesModule without a cycle.
 * Rules (ADR-001): schema cases only; other modules use ./public-api.ts or the outbox events.
 */
@Module({
  imports: [IdentityAccessModule],
  controllers: [CaseTypesController, CasesController, OfferingsController],
  providers: [
    {
      provide: CASES,
      inject: [APP_CONFIG, COUNTRY_PACK],
      useFactory: (cfg: AppConfig, pack: LoadedPack): Cases | null =>
        cfg.databaseUrl ? new Cases(new CasesRepository(new Pool({ connectionString: cfg.databaseUrl, max: 5, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 })), pack) : null,
    },
  ],
})
export class CasesApiModule implements OnApplicationShutdown {
  constructor(@Inject(CASES) private readonly cases: Cases | null) {}

  async onApplicationShutdown(): Promise<void> {
    await this.cases?.close();
  }
}
