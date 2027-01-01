import { Inject, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { LoadedPack } from '@civora/country-packs';
import type { PolicyEngine } from '@civora/policies';
import { loadEnvelopeCipher } from '../../common/envelope';
import { PgOutboxSource } from '../../common/outbox';
import { loadMalwareScanner } from '../../common/malware-scanner';
import { loadObjectStore, S3ObjectStore } from '../../common/object-store';
import { APP_CONFIG, type AppConfig } from '../../config/app-config';
import { COUNTRY_PACK } from '../../country-config/country-config.module';
import { FLAGS } from '../../flags/flags.module';
import type { FlagClient } from '@civora/feature-flags';
import { IdentityAccessModule, POLICY_ENGINE, STAFF_DIRECTORY, type StaffDirectory } from '../identity-access/public-api';
import { AgentDraftsController, CasesController, CaseTypesController, OfferingsController, WorkspaceCasesController } from './cases.controller';
import { type Caller, CasesRepository } from './cases.repository';
import { Cases, type DocumentServices } from './cases.service';
import { SlaSweeper } from './sla-sweeper';
import type { CaseReferences } from './case-references';
import { CASE_OUTBOX, CASE_REFERENCES, CASES } from './tokens';
import { resilientPool } from '../../common/pg-pool';

/**
 * The case engine's API (Phase 6). A module of its own because identity-access imports CasesModule for the status
 * page directory: the API needs identity-access (the guard), so it cannot live in CasesModule without a cycle.
 * Rules (ADR-001): schema cases only; other modules use ./public-api.ts or the outbox events.
 */
/**
 * Documents need all three: an object store, a key-encryption key and a malware scanner (P6-SEC4). Without any one of
 * them uploads answer 503 and nothing is stored. A misconfiguration (a value that is set but wrong) stops the start.
 */
async function documentServices(env: NodeJS.ProcessEnv = process.env): Promise<DocumentServices | null> {
  const log = new Logger('Cases');
  const store = loadObjectStore(env);
  const cipher = loadEnvelopeCipher(env, (m) => log.warn(m));
  const scanner = loadMalwareScanner(env);
  if (!store || !cipher || !scanner) {
    const missing = [!store && 'OBJECT_STORE', !cipher && 'OBJECT_KEKS', !scanner && 'MALWARE_SCANNER'].filter(Boolean).join(', ');
    log.warn(`case documents are off: ${missing} not configured`);
    return null;
  }
  // In dev and test the bucket is created on start; elsewhere it is provisioned with the cell (infrastructure as code).
  if (store instanceof S3ObjectStore && ['dev', 'test'].includes(env.CIVORA_ENV ?? 'dev')) {
    await store.ensureBucket().catch((e: Error) => log.warn(`object store bucket not created: ${e.message}`));
  }
  if (scanner.kind === 'eicar-test-only') log.warn('MALWARE_SCANNER=eicar-test-only: a test stand-in that recognises the EICAR file only; it is not a malware scanner');
  return { store, cipher, scanner };
}

@Module({
  imports: [IdentityAccessModule],
  controllers: [AgentDraftsController, CaseTypesController, CasesController, WorkspaceCasesController, OfferingsController],
  providers: [
    SlaSweeper,
    {
      // The outbox for the relay (P6-A3): the notifications module reads it through the public API, never the table.
      provide: CASE_OUTBOX,
      inject: [APP_CONFIG],
      useFactory: (cfg: AppConfig): PgOutboxSource | null =>
        cfg.databaseUrl ? new PgOutboxSource('cases', resilientPool({ connectionString: cfg.databaseUrl, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'cases outbox')) : null,
    },
    {
      provide: CASE_REFERENCES,
      inject: [CASES],
      useFactory: (cases: Cases | null): CaseReferences | null => cases && {
        applicantCase: (personId, caseId) => cases.caseReference(personId, caseId),
        staffCase: (staff, caseId) => cases.staffCaseReference(staff, caseId),
      },
    },
    {
      provide: CASES,
      inject: [APP_CONFIG, COUNTRY_PACK, POLICY_ENGINE, STAFF_DIRECTORY, FLAGS],
      useFactory: async (cfg: AppConfig, pack: LoadedPack, policy: PolicyEngine, staff: StaffDirectory | null, flags: FlagClient): Promise<Cases | null> => {
        if (!cfg.databaseUrl || !staff) return null;
        const ctx = (c: Caller) => ({ personId: c.personId, tenantId: c.tenantId!, tenantAdmin: c.tenantAdmin });
        return new Cases(new CasesRepository(resilientPool({ connectionString: cfg.databaseUrl, max: 5, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'cases')), pack, policy, {
          isMember: async (c, personId, unitId) => !!c.tenantId && (await staff.roleIn(ctx(c), personId, unitId)) !== null,
          unitExists: async (c, unitId) => !!c.tenantId && staff.unitExists(ctx(c), unitId),
          unitsOf: async (tenantId, personId) => (await staff.memberships({ personId, tenantId, tenantAdmin: false })).map((m) => m.unitId),
        }, await documentServices(), undefined, (flag, tenantId) => flags.getBooleanValue(flag, false, { tenantId }));
      },
    },
  ],
  exports: [CASE_REFERENCES, CASE_OUTBOX],
})
export class CasesApiModule implements OnApplicationShutdown {
  constructor(@Inject(CASES) private readonly cases: Cases | null, @Inject(CASE_OUTBOX) private readonly outbox: PgOutboxSource | null) {}

  async onApplicationShutdown(): Promise<void> {
    await this.cases?.close();
    await this.outbox?.close();
  }
}
