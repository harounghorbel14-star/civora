/**
 * CIVORA_ENV, required, with no default: an unset value must never mean "dev" and its relaxations (the lesson of Phase 7
 * record 14, S7-15). The values are the chart's.
 */
export const ENVIRONMENTS = ['dev', 'test', 'staging', 'pilot', 'prod'] as const;
export type CivoraEnvironment = (typeof ENVIRONMENTS)[number];

export function civoraEnvironment(env: NodeJS.ProcessEnv): CivoraEnvironment {
  const v = env.CIVORA_ENV;
  if (!v) throw new Error(`CIVORA_ENV is not set (${ENVIRONMENTS.join(', ')}; there is no default)`);
  if (!(ENVIRONMENTS as readonly string[]).includes(v)) throw new Error(`CIVORA_ENV: ${v} is not one of ${ENVIRONMENTS.join(', ')}`);
  return v as CivoraEnvironment;
}

/** Drafts (P10-DEC2) and test-only adapters exist only here. */
export const isDevOrTest = (e: CivoraEnvironment): boolean => e === 'dev' || e === 'test';
