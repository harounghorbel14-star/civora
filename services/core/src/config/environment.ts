/**
 * The environment the core runs in (CIVORA_ENV): the same list as the chart's (infra/helm/civora-core).
 *
 * It decides whether the dev and test relaxations apply across the modules: plain HTTP origins and token issuers, a
 * local key set, the filesystem object store, the simulated e-mail channel and eID, the synthetic case directory, a
 * country pack from another directory, missing tenants for the wallet officers and catalogue editors. It is required
 * and has no default: with a default of dev, the core ran on Railway's "production" environment with no variables at
 * all, as dev (Phase 7 record 14, decision P9-RW2 (b)). The dev cell, CI, the tests and the chart set it explicitly.
 *
 * The modules still read `CIVORA_ENV ?? 'dev'` where they need it. In the running service the default is never
 * reached: main.ts checks the variable before any module is created, and loadAppConfig checks it again.
 */
export const ENVIRONMENTS = ['dev', 'test', 'staging', 'pilot', 'prod'] as const;
export type CivoraEnvironment = (typeof ENVIRONMENTS)[number];

export function civoraEnvironment(env: NodeJS.ProcessEnv): CivoraEnvironment {
  const v = env.CIVORA_ENV;
  if (!v) throw new Error(`CIVORA_ENV is not set (${ENVIRONMENTS.join(', ')}; there is no default)`);
  if (!(ENVIRONMENTS as readonly string[]).includes(v)) throw new Error(`CIVORA_ENV: ${v} is not one of ${ENVIRONMENTS.join(', ')}`);
  return v as CivoraEnvironment;
}

export const isDevOrTest = (environment: CivoraEnvironment): boolean => environment === 'dev' || environment === 'test';
