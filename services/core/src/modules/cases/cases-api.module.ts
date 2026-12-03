import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { LoadedPack } from '@civora/country-packs';
import type { PolicyEngine } from '@civora/policies';
import { Pool } from 'pg';
import { APP_CONFIG, type AppConfig } from '../../config/app-config';
import { COUNTRY_PACK } from '../../country-config/country-config.module';
import { IdentityAccessModule, POLICY_ENGINE, STAFF_DIRECTORY, type StaffDirectory } from '../identity-access/public-api';
import { CasesController, CaseTypesController, OfferingsController, WorkspaceCasesController } from './cases.controller';
import { type Caller, CasesRepository } from './cases.repository';
import { Cases } from './cases.service';
import { CASES } from './tokens';

/**
 * The case engine's API (Phase 6). A module of its own because identity-access imports CasesModule for the status
 * page directory: the API needs identity-access (the guard), so it cannot live in CasesModule without a cycle.
 * Rules (ADR-001): schema cases only; other modules use ./public-api.ts or the outbox events.
 */
@Module({
  imports: [IdentityAccessModule],
  controllers: [CaseTypesController, CasesController, WorkspaceCasesController, OfferingsController],
  providers: [
    {
      provide: CASES,
      inject: [APP_CONFIG, COUNTRY_PACK, POLICY_ENGINE, STAFF_DIRECTORY],
      useFactory: (cfg: AppConfig, pack: LoadedPack, policy: PolicyEngine, staff: StaffDirectory | null): Cases | null => {
        if (!cfg.databaseUrl || !staff) return null;
        const ctx = (c: Caller) => ({ personId: c.personId, tenantId: c.tenantId!, tenantAdmin: c.tenantAdmin });
        return new Cases(new CasesRepository(new Pool({ connectionString: cfg.databaseUrl, max: 5, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 })), pack, policy, {
          isMember: async (c, personId, unitId) => !!c.tenantId && (await staff.roleIn(ctx(c), personId, unitId)) !== null,
          unitExists: async (c, unitId) => !!c.tenantId && staff.unitExists(ctx(c), unitId),
        });
      },
    },
  ],
})
export class CasesApiModule implements OnApplicationShutdown {
  constructor(@Inject(CASES) private readonly cases: Cases | null) {}

  async onApplicationShutdown(): Promise<void> {
    await this.cases?.close();
  }
}
