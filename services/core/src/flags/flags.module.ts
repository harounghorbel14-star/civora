import { readFileSync } from 'node:fs';
import { Global, Module } from '@nestjs/common';
import type { LoadedPack } from '@civora/country-packs';
import { type FlagValue, initFlags } from '@civora/feature-flags';
import { COUNTRY_PACK } from '../country-config/country-config.module';

export const FLAGS = Symbol('FLAGS');

/**
 * Tenant overrides from a JSON file ({ "<tenant>": { "<flag>": value } }), for dev and test only: the Workspace
 * assistant reads synthetic documents only (P10-WAI, Q10-7), so no other environment can turn it on.
 */
export function flagOverrides(env: NodeJS.ProcessEnv = process.env): Record<string, Record<string, FlagValue>> {
  const file = env.CORE_FLAG_OVERRIDES_FILE;
  if (!file) return {};
  if (!['dev', 'test'].includes(env.CIVORA_ENV ?? '')) throw new Error('CORE_FLAG_OVERRIDES_FILE is allowed only in dev and test');
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, Record<string, FlagValue>>;
}

@Global()
@Module({
  providers: [
    {
      provide: FLAGS,
      inject: [COUNTRY_PACK],
      // Tenant overrides come from the tenant registry in Phase 3; Phase 2 uses pack defaults only.
      useFactory: (loaded: LoadedPack) => initFlags({ packDefaults: loaded.pack.featureFlags, tenantOverrides: flagOverrides() }, `core-${loaded.pack.packId}`),
    },
  ],
  exports: [FLAGS],
})
export class FlagsModule {}
