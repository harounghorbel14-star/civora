import { Module } from '@nestjs/common';
import type { LoadedPack } from '@civora/country-packs';
import { COUNTRY_PACK } from '../../country-config/country-config.module';
import { loadSimulatedEidConfig, SimulatedOidcEid } from './adapters/national-eid/simulated-oidc/simulated-oidc.adapter';
import { AdapterModeError } from './adapter-registry';
import { stdoutIntegrationLog } from './integration-log';
import { RoutingMessagingChannel, SimulatedSmsChannel } from './adapters/messaging/simulated-sms/simulated-sms.adapter';
import { loadSimulatedSmtpConfig, SimulatedSmtpChannel } from './adapters/messaging/simulated-smtp/simulated-smtp.adapter';
import type { MessagingChannel } from './ports/messaging';
import type { NationalEid } from './ports/national-eid';
import { MESSAGING, NATIONAL_EID, PAYMENT_PROVIDER, SIM_CARD_GATEWAY } from './tokens';
import { APP_CONFIG, type AppConfig, readSecret } from '../../config/app-config';
import { SimulatedCardProvider } from './adapters/payment-provider/simulated-card/simulated-card.adapter';
import { SimulatedCardGateway } from './adapters/payment-provider/simulated-card/simulated-card-gateway';
import { SimulatedCardPageController } from './adapters/payment-provider/simulated-card/simulated-card-page.controller';
import { deliverSimulatedWebhook } from './adapters/payment-provider/simulated-card/simulated-webhook-delivery';
import type { PaymentProvider } from './ports/payment-provider';

/**
 * Bounded context: integrations (ADR-028 adapter framework). Phase 3: NationalEid and MessagingChannel ports, simulated only.
 * Phase 8: the PaymentProvider port, with the SIMULATED card gateway only (decision P8-DEC1 (a); register F-01 NOT STARTED).
 * Rules (ADR-001): own schema only; other modules use ./public-api.ts or domain events; no cross-module database access.
 */

/**
 * Card payments' mode (register F-01, class 3; decision P8-DEC1 (a)): `off` (the default) or `simulated`; any other mode
 * stops the start-up. The simulated provider takes no money: in a pilot or production cell it would mark fees paid that
 * nobody paid, so it stops the start-up there too, as a synthetic country pack does (ADR-025; self-review finding S8-2,
 * docs/phase-8/03 §1).
 */
export function paymentsMode(value: string | undefined, environment: AppConfig['environment']): 'off' | 'simulated' {
  const mode = value === undefined || value === '' ? 'off' : value;
  if (mode === 'off') return 'off';
  if (mode !== 'simulated') throw new AdapterModeError(`PAYMENTS_MODE=${mode}: card payments (register entry F-01, class 3) may run in simulated mode only`);
  if (environment === 'pilot' || environment === 'prod') {
    throw new AdapterModeError(`PAYMENTS_MODE=simulated cannot run in ${environment}: the simulated provider takes no money, so fees would be marked paid that nobody paid (ADR-025)`);
  }
  return mode;
}

@Module({
  controllers: [SimulatedCardPageController],
  providers: [
    {
      // Null when no eID is configured in this cell. Any mode other than simulated stops the start-up (class 3).
      provide: NATIONAL_EID,
      inject: [COUNTRY_PACK],
      useFactory: (loaded: LoadedPack): NationalEid | null => {
        const mode = process.env.EID_MODE ?? 'simulated';
        if (mode !== 'simulated') throw new AdapterModeError(`EID_MODE=${mode}: the national eID (register entry I-01, class 3) may run in simulated mode only`);
        const cin = loaded.pack.identifiers.cin;
        if (!cin) throw new Error('the country pack declares no national identifier (identifiers.cin)');
        const cfg = loadSimulatedEidConfig(cin.syntheticPattern);
        return cfg ? new SimulatedOidcEid(cfg, stdoutIntegrationLog) : null;
      },
    },
    {
      // E-mail to a person: simulated (dev/test mail catcher) until a provider is authorised (register M-02, Q3-6).
      provide: MESSAGING,
      useFactory: (): MessagingChannel | null => {
        const cfg = loadSimulatedSmtpConfig();
        if (!cfg) return null;
        const email = new SimulatedSmtpChannel(cfg, stdoutIntegrationLog);
        // SMS (register M-01, Q3-1): simulated too, through the same mail catcher; delivery, number checks and recovery R4 (doc phase-3/16).
        return new RoutingMessagingChannel(email, process.env.MESSAGING_SMS === 'simulated' ? new SimulatedSmsChannel(email, stdoutIntegrationLog) : null);
      },
    },
    {
      // Card payments (register F-01, class 3): off unless PAYMENTS_MODE=simulated, and never in a pilot or production
      // cell (paymentsMode); any other mode stops the start-up. The simulated gateway runs in this process: no provider,
      // no money (P8-DEC1 (a)). Its page is served by SimulatedCardPageController (week 3), at PAYMENTS_SIM_PAGE_URL.
      provide: SIM_CARD_GATEWAY,
      inject: [APP_CONFIG],
      useFactory: (cfg: AppConfig): SimulatedCardGateway | null => {
        if (paymentsMode(process.env.PAYMENTS_MODE, cfg.environment) === 'off') return null;
        const secret = readSecret(process.env, 'PAYMENTS_SIM_WEBHOOK_SECRET');
        if (!secret || Buffer.byteLength(secret) < 32) throw new Error('PAYMENTS_MODE=simulated needs PAYMENTS_SIM_WEBHOOK_SECRET of at least 32 bytes');
        const pageBase = process.env.PAYMENTS_SIM_PAGE_URL ?? 'https://sim-psp.example.invalid';
        if (!/^https?:\/\/[^\s]+$/.test(pageBase)) throw new Error('PAYMENTS_SIM_PAGE_URL must be an http(s) URL');
        return new SimulatedCardGateway(Buffer.from(secret), { pageBase });
      },
    },
    {
      provide: PAYMENT_PROVIDER,
      inject: [SIM_CARD_GATEWAY],
      useFactory: (gateway: SimulatedCardGateway | null): PaymentProvider | null => {
        if (!gateway) return null;
        // Refund webhooks (week 4) are delivered like the page's payment webhooks, to PAYMENTS_SIM_WEBHOOK_URL.
        return new SimulatedCardProvider(gateway, Buffer.from(readSecret(process.env, 'PAYMENTS_SIM_WEBHOOK_SECRET')!), stdoutIntegrationLog, undefined,
          (w) => deliverSimulatedWebhook(w, process.env.PAYMENTS_SIM_WEBHOOK_URL, stdoutIntegrationLog, 'case fee refund (P8-F3)'));
      },
    },
  ],
  exports: [NATIONAL_EID, MESSAGING, PAYMENT_PROVIDER],
})
export class IntegrationsModule {}
