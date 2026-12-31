import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { CountryPack } from '@civora/country-packs';
import { type FlagClient, type FlagValue, initFlags } from '@civora/feature-flags';
import type { Agent } from './types';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The agents' switches (ADR-026 kill switch): `ai.<agent>.enabled` and `ai.<agent>.foreign-routes`, per tenant. The
 * country pack gives the defaults (off in a pilot or production pack, which its loader checks); a tenant's overrides
 * come from a file the operator controls. A flag that is missing or cannot be read counts as off.
 */
export class AgentFlags {
  private constructor(private readonly client: FlagClient) {}

  static async create(pack: CountryPack, overrides: Record<string, Record<string, FlagValue>> = {}): Promise<AgentFlags> {
    for (const [tenant, flags] of Object.entries(overrides)) {
      if (!UUID.test(tenant)) throw new Error(`flag overrides: ${tenant} is not a tenant id`);
      for (const flag of Object.keys(flags)) if (!flag.startsWith('ai.')) throw new Error(`flag overrides: guide-ai sets ai.* flags only, not ${flag}`);
    }
    return new AgentFlags(await initFlags({ packDefaults: pack.featureFlags, tenantOverrides: overrides }, `guide-${pack.packId}-${randomUUID()}`));
  }

  static readOverrides(file: string | null): Record<string, Record<string, FlagValue>> {
    if (!file) return {};
    let v: unknown;
    try {
      v = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new Error(`GUIDE_FLAG_OVERRIDES_FILE cannot be read as JSON (${e instanceof Error ? e.name : 'error'})`);
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('flag overrides: the file holds { tenant: { flag: value } }');
    return v as Record<string, Record<string, FlagValue>>;
  }

  enabled(agent: Agent, tenant: string): Promise<boolean> {
    return this.client.getBooleanValue(`ai.${agent}.enabled`, false, { tenantId: tenant });
  }

  foreignRoutes(agent: Agent, tenant: string): Promise<boolean> {
    return this.client.getBooleanValue(`ai.${agent}.foreign-routes`, false, { tenantId: tenant });
  }
}
