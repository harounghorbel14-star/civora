import { readFileSync } from 'node:fs';

/** Environment configuration, validated at start-up. Secrets are injected by the platform (ADR-012), never committed. */
export interface AppConfig {
  port: number;
  version: string;
  countryPack: string;
  /**
   * Where the country packs are read from: the packages' own directory by default (the packs built into the signed
   * image). Another directory only in dev and test (a pack under review, an acceptance test), until packs are signed
   * (ADR-017): the manifest proves integrity, not origin.
   */
  countryPacksDir: string | null;
  databaseUrl: string | null;
  environment: 'dev' | 'staging' | 'pilot' | 'prod' | 'test';
}

/**
 * Secrets may be passed as files (Kubernetes secret volumes) instead of environment variables:
 * NAME_FILE takes precedence over NAME. Files keep secrets out of the pod spec and process listings.
 */
export function readSecret(env: NodeJS.ProcessEnv, name: string): string | null {
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, 'utf8').trim();
  return env[name] ?? null;
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const environment = (env.CIVORA_ENV ?? 'dev') as AppConfig['environment'];
  if (!['dev', 'staging', 'pilot', 'prod', 'test'].includes(environment)) throw new Error(`invalid CIVORA_ENV ${environment}`);
  const port = Number(env.PORT ?? '3000');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid PORT');
  return {
    port,
    version: env.APP_VERSION ?? '0.1.0-dev',
    countryPack: env.COUNTRY_PACK ?? 'tn',
    countryPacksDir: countryPacksDir(env, environment),
    databaseUrl: readSecret(env, 'DATABASE_URL'),
    environment,
  };
}

function countryPacksDir(env: NodeJS.ProcessEnv, environment: AppConfig['environment']): string | null {
  const dir = env.COUNTRY_PACKS_DIR?.trim();
  if (!dir) return null;
  if (environment !== 'dev' && environment !== 'test') throw new Error(`COUNTRY_PACKS_DIR is for dev and test only (here ${environment}): packs come from the image`);
  return dir;
}

export const APP_CONFIG = Symbol('APP_CONFIG');
