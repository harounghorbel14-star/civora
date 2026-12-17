import { Inject, Module, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { LoadedPack } from '@civora/country-packs';
import type { OutboxSource } from '../../common/outbox';
import { APP_CONFIG, type AppConfig } from '../../config/app-config';
import { COUNTRY_PACK } from '../../country-config/country-config.module';
import { APPOINTMENT_OUTBOX } from '../appointments/public-api';
import { CASE_OUTBOX } from '../cases/public-api';
import { PAYMENT_OUTBOX } from '../payments/public-api';
import { IdentityAccessModule, PERSON_CONTACTS, type PersonContacts } from '../identity-access/public-api';
import { CLAIM_OUTBOX, IntegrationsModule, MESSAGING, type MessagingChannel } from '../integrations/public-api';
import { NotificationsController } from './notifications.controller';
import { NotificationsRepository } from './notifications.repository';
import { Notifications } from './notifications.service';
import { NOTIFICATIONS } from './tokens';
import { resilientPool } from '../../common/pg-pool';

/** How often each API instance relays the outboxes and sends what is due: NOTIFY_INTERVAL_MS (250 to 60000, default 2000), or 'off'. */
export function notifyInterval(env: NodeJS.ProcessEnv = process.env): number | null {
  const v = env.NOTIFY_INTERVAL_MS ?? '2000';
  if (v === 'off') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 250 || n > 60_000) throw new Error('NOTIFY_INTERVAL_MS: 250 to 60000, or off');
  return n;
}

/**
 * Bounded context: notifications (Phase 6 week 6: P6-D5, P6-F8, P6-DB8, P6-DB9, P6-A3).
 * Rules (ADR-001): own schema only; other modules use ./public-api.ts or domain events; no cross-module database access.
 * The cases, appointments, payments and claims (integrations, Phase 9 week 2) outboxes are read through those modules' public APIs (an OutboxSource each), looked up
 * when the relay runs, so that this module does not import their Nest modules.
 */
@Module({
  imports: [IdentityAccessModule, IntegrationsModule],
  controllers: [NotificationsController],
  providers: [
    {
      provide: NOTIFICATIONS,
      inject: [APP_CONFIG, COUNTRY_PACK, PERSON_CONTACTS, MESSAGING, ModuleRef],
      useFactory: (cfg: AppConfig, pack: LoadedPack, contacts: PersonContacts | null, messaging: MessagingChannel | null, refs: ModuleRef): Notifications | null => {
        if (!cfg.databaseUrl) return null;
        const find = (token: symbol): OutboxSource | null => {
          try { return refs.get<OutboxSource | null>(token, { strict: false }); } catch { return null; }
        };
        const log = (entry: Record<string, unknown>) => process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), service: 'civora-core', context: 'notifications', ...entry }) + '\n');
        return new Notifications({
          repo: new NotificationsRepository(resilientPool({ connectionString: cfg.databaseUrl, max: 3, connectionTimeoutMillis: 3000, idleTimeoutMillis: 10_000 }, 'notifications')),
          sources: () => [find(CASE_OUTBOX), find(APPOINTMENT_OUTBOX), find(PAYMENT_OUTBOX), find(CLAIM_OUTBOX)].filter((s): s is OutboxSource => !!s),
          contacts, messaging, sms: process.env.MESSAGING_SMS === 'simulated', timeZone: pack.pack.timeZone, log,
        });
      },
    },
  ],
})
export class NotificationsModule implements OnApplicationBootstrap, OnApplicationShutdown {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;

  constructor(@Inject(NOTIFICATIONS) private readonly notifications: Notifications | null) {}

  /** One run at a time per instance: a slow run is not overlapped by the next tick. */
  onApplicationBootstrap(): void {
    const ms = notifyInterval();
    if (!this.notifications || ms === null) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.notifications!.runOnce().catch(() => undefined).finally(() => { this.running = null; });
    }, ms);
    this.timer.unref();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
    await this.notifications?.close();
  }
}
