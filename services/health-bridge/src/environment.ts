/**
 * The environment the health cluster runs in (CIVORA_ENV): the same list as the chart's (infra/helm/civora-health).
 *
 * It decides whether the dev and test relaxations apply: plain HTTP, keys from files, no gateway secret, no TLS, a
 * database without verified TLS, synthetic links, no FHIR store, the SIMULATED record source. It is required and has
 * no default (finding S7-15): with a default of dev, a platform that started the bridge with no configuration at all
 * (Railway's "production" environment, 18 Dec 2026) needed only the ordinary variables to bring it up with every
 * relaxation, in a network shared with the core (P7-C8). The dev cell, CI and the chart set it explicitly.
 */
export const ENVIRONMENTS = ['dev', 'test', 'staging', 'pilot', 'prod'] as const;
export type CivoraEnvironment = (typeof ENVIRONMENTS)[number];

export function civoraEnvironment(env: NodeJS.ProcessEnv): CivoraEnvironment {
  const v = env.CIVORA_ENV;
  if (!v) {
    throw new Error(`CIVORA_ENV is not set (${ENVIRONMENTS.join(', ')}; there is no default). The health bridge runs only in the health cluster: the dev cell, CI or infra/helm/civora-health (services/health-bridge/README.md)`);
  }
  if (!(ENVIRONMENTS as readonly string[]).includes(v)) throw new Error(`CIVORA_ENV: ${v} is not one of ${ENVIRONMENTS.join(', ')}`);
  return v as CivoraEnvironment;
}

export const isDevOrTest = (environment: CivoraEnvironment): boolean => environment === 'dev' || environment === 'test';
