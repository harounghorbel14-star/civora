import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../config/app-config';
import { buildCaseStatusDirectory, type CaseStatusDirectory, EngineCaseStatusDirectory } from './case-status';
import { CASE_STATUS_DIRECTORY, CASE_STATUS_ENGINE } from './tokens';
import { resilientPool } from '../../common/pg-pool';

/**
 * Bounded context: cases.
 * Built in: Phase 6 (Workspace v1 case engine; Workspace RF rule packs FR-60–FR-66). This module provides the status
 * view that the customer status page needs (P3-R2), from the case engine, plus the synthetic directory in dev and test
 * when SYNTHETIC_CASES=on. The case API is CasesApiModule.
 * Rules (ADR-001): own schema only; other modules use ./public-api.ts or domain events; no cross-module database access.
 */
@Module({
  providers: [
    {
      provide: CASE_STATUS_ENGINE,
      inject: [APP_CONFIG],
      useFactory: (cfg: AppConfig): EngineCaseStatusDirectory | null =>
        cfg.databaseUrl ? new EngineCaseStatusDirectory(resilientPool({ connectionString: cfg.databaseUrl, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'case status')) : null,
    },
    {
      provide: CASE_STATUS_DIRECTORY,
      inject: [CASE_STATUS_ENGINE],
      useFactory: (engine: EngineCaseStatusDirectory | null): CaseStatusDirectory | null => buildCaseStatusDirectory(engine),
    },
  ],
  exports: [CASE_STATUS_DIRECTORY],
})
export class CasesModule implements OnApplicationShutdown {
  constructor(@Inject(CASE_STATUS_ENGINE) private readonly engine: EngineCaseStatusDirectory | null) {}

  async onApplicationShutdown(): Promise<void> {
    await this.engine?.close();
  }
}
