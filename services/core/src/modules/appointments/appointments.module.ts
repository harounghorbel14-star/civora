import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { LoadedPack } from '@civora/country-packs';
import type { PolicyEngine } from '@civora/policies';
import { PgOutboxSource } from '../../common/outbox';
import { APP_CONFIG, type AppConfig } from '../../config/app-config';
import { COUNTRY_PACK } from '../../country-config/country-config.module';
import { CASE_REFERENCES, type CaseReferences } from '../cases/public-api';
import { IdentityAccessModule, POLICY_ENGINE, STAFF_DIRECTORY, type StaffDirectory } from '../identity-access/public-api';
import { AppointmentOfficesController, AppointmentsController, WorkspaceAppointmentsController } from './appointments.controller';
import { AppointmentsRepository } from './appointments.repository';
import { Appointments } from './appointments.service';
import { APPOINTMENT_OUTBOX, APPOINTMENTS } from './tokens';
import { resilientPool } from '../../common/pg-pool';

/**
 * Bounded context: appointments (Phase 6 week 5: P6-D4, P6-F7, P6-DB5..DB7, P6-API3).
 * Rules (ADR-001): own schema only; other modules use ./public-api.ts or domain events; no cross-module database access.
 * A case is checked through the cases module's public API (CaseReferences), looked up when needed so that neither
 * module imports the other's Nest module.
 */
@Module({
  imports: [IdentityAccessModule],
  controllers: [AppointmentOfficesController, AppointmentsController, WorkspaceAppointmentsController],
  providers: [
    {
      // The outbox for the relay (P6-A3): the notifications module reads it through the public API, never the table.
      provide: APPOINTMENT_OUTBOX,
      inject: [APP_CONFIG],
      useFactory: (cfg: AppConfig): PgOutboxSource | null =>
        cfg.databaseUrl ? new PgOutboxSource('appointments', resilientPool({ connectionString: cfg.databaseUrl, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'appointments outbox')) : null,
    },
    {
      provide: APPOINTMENTS,
      inject: [APP_CONFIG, COUNTRY_PACK, POLICY_ENGINE, STAFF_DIRECTORY, ModuleRef],
      useFactory: (cfg: AppConfig, pack: LoadedPack, policy: PolicyEngine, staff: StaffDirectory | null, refs: ModuleRef): Appointments | null => {
        if (!cfg.databaseUrl || !staff) return null;
        const cases = (): CaseReferences | null => {
          try { return refs.get<CaseReferences | null>(CASE_REFERENCES, { strict: false }); } catch { return null; }
        };
        return new Appointments(new AppointmentsRepository(resilientPool({ connectionString: cfg.databaseUrl, max: 5, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'appointments')),
          pack, policy, {
            unitExists: async (c, unitId) => !!c.tenantId && staff.unitExists({ personId: c.personId, tenantId: c.tenantId, tenantAdmin: c.tenantAdmin }, unitId),
          }, cases);
      },
    },
  ],
  exports: [APPOINTMENT_OUTBOX],
})
export class AppointmentsModule implements OnApplicationShutdown {
  constructor(@Inject(APPOINTMENTS) private readonly appointments: Appointments | null, @Inject(APPOINTMENT_OUTBOX) private readonly outbox: PgOutboxSource | null) {}

  async onApplicationShutdown(): Promise<void> {
    await this.appointments?.close();
    await this.outbox?.close();
  }
}
