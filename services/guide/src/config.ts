import { type CivoraEnvironment, civoraEnvironment, isDevOrTest } from './environment';

export interface GuideConfig {
  environment: CivoraEnvironment;
  port: number;
  publicDatabaseUrl: string;
  /** The directory's public API, for published procedures. */
  catalogueUrl: string | null;
  /** Phase 5 drafts (dev and test only, P10-DEC2). */
  draftsDir: string | null;
  staffIssuer: string;
  staffJwksUrl: string;
  /** Test only: a local key set instead of the realm's. */
  localJwksFile: string | null;
  /** Only the cell operator's staff manage the corpus and the evaluations. */
  operatorTenant: string;
  /** The country pack: its model routes and the agents' default switches (P10-D3). */
  countryPack: string;
  /** Dev and test only: packs from a directory instead of the image's. */
  countryPacksDir: string | null;
  /** Tenants' overrides of the ai.* switches, from a file the operator controls. */
  flagOverridesFile: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

/** Fails closed: a missing value stops the start, and dev-only settings are refused anywhere else. */
export function loadConfig(env: NodeJS.ProcessEnv): GuideConfig {
  const environment = civoraEnvironment(env);
  const devOrTest = isDevOrTest(environment);
  const port = Number(env.PORT ?? '3200');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT is not a port number');
  const draftsDir = env.GUIDE_DRAFTS_DIR || null;
  if (draftsDir && !devOrTest) throw new Error(`GUIDE_DRAFTS_DIR: Phase 5 drafts are unreviewed and refused in ${environment} (P10-DEC2)`);
  const localJwksFile = env.GUIDE_LOCAL_JWKS_FILE || null;
  if (localJwksFile && environment !== 'test') throw new Error('GUIDE_LOCAL_JWKS_FILE is for tests only');
  const catalogueUrl = env.CATALOGUE_URL || null;
  if (!catalogueUrl && !devOrTest) throw new Error('CATALOGUE_URL is not set');
  if (catalogueUrl && !devOrTest && !catalogueUrl.startsWith('https://')) throw new Error('CATALOGUE_URL must be https outside dev and test');
  const staffIssuer = required(env, 'OIDC_ISSUER_STAFF');
  if (!devOrTest && !staffIssuer.startsWith('https://')) throw new Error('OIDC_ISSUER_STAFF must be https outside dev and test');
  const operatorTenant = required(env, 'GUIDE_OPERATOR_TENANT');
  if (!UUID.test(operatorTenant)) throw new Error('GUIDE_OPERATOR_TENANT is not a tenant id');
  const countryPack = env.COUNTRY_PACK || 'tn';
  if (!/^[a-z]{2}$/.test(countryPack)) throw new Error('COUNTRY_PACK is not a pack id');
  const countryPacksDir = env.COUNTRY_PACKS_DIR?.trim() || null;
  if (countryPacksDir && !devOrTest) throw new Error(`COUNTRY_PACKS_DIR is for dev and test only (here ${environment}): packs come from the image`);
  return {
    environment, port, publicDatabaseUrl: required(env, 'GUIDE_PUBLIC_DATABASE_URL'), catalogueUrl, draftsDir,
    staffIssuer, staffJwksUrl: env.OIDC_JWKS_URL_STAFF || `${staffIssuer}/protocol/openid-connect/certs`, localJwksFile, operatorTenant,
    countryPack, countryPacksDir, flagOverridesFile: env.GUIDE_FLAG_OVERRIDES_FILE || null,
  };
}
