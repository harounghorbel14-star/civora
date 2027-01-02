import { readFileSync } from 'node:fs';
import { type CivoraEnvironment, civoraEnvironment, isDevOrTest } from './environment';

export interface GuideConfig {
  environment: CivoraEnvironment;
  port: number;
  /** The metrics' own port (P10-SEC4), never the API's: Prometheus reads it, nothing calls the API through it. */
  metricsPort: number;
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
  /** The guide store (T2, DI-38): a database of its own, never pg-public. */
  storeDatabaseUrl: string;
  /** The public directory's site, for deep links to published procedures (P10-F3). */
  directorySite: string | null;
  /** Behind the edge gateway: take the client's address from the last X-Forwarded-For entry. */
  trustProxy: boolean;
  /** The pack's model files, checked against their SHA-256 at start (work package 7); null: no model, BM25 and quotes. */
  modelsDir: string | null;
  /**
   * The base URLs callers use to reach guide-ai, for DPoP proofs (work package 8b): a proof names the URL it was made for.
   * Empty: the request's own Host, over http or https (dev and test only).
   */
  publicUrls: string[];
  /** Clients whose staff tokens must be bound to a key (DPoP): a bearer token from them is refused. */
  dpopRequiredClients: Set<string>;
  /**
   * 10b (P10-D8, work package 10): the citizens realm, for the opt-in history of a signed-in person. Null: no history in
   * this cell; the /v1/guide/me routes answer 404 and every conversation is anonymous, as in 10a.
   */
  citizens: { issuer: string; jwksUrl: string; clients: Set<string> } | null;
  /**
   * The Workspace assistant (work package 12, P10-WAI): the core it works for, and its account for each institution.
   * Null: it does no work here. Dev and test only: it reads synthetic documents (Q10-7).
   */
  workspace: { coreUrl: string; tokenUrl: string; agentsFile: string } | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

/**
 * A credential from NAME, or from the file NAME_FILE names: in a cluster, a Secret mounted as a file (not an environment
 * variable, which other processes and crash reports can show). Never both, so which one counts is never a guess.
 */
export function secret(env: NodeJS.ProcessEnv, name: string): string {
  const file = env[`${name}_FILE`];
  if (file && env[name]) throw new Error(`${name} and ${name}_FILE are both set`);
  if (!file) return required(env, name);
  let v: string;
  try { v = readFileSync(file, 'utf8').trim(); } catch { throw new Error(`${name}_FILE: the file cannot be read`); }
  if (!v) throw new Error(`${name}_FILE: the file is empty`);
  return v;
}

/** Fails closed: a missing value stops the start, and dev-only settings are refused anywhere else. */
export function loadConfig(env: NodeJS.ProcessEnv): GuideConfig {
  const environment = civoraEnvironment(env);
  const devOrTest = isDevOrTest(environment);
  const port = Number(env.PORT ?? '3200');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT is not a port number');
  const metricsPort = Number(env.GUIDE_METRICS_PORT ?? '9464');
  if (!Number.isInteger(metricsPort) || metricsPort < 1 || metricsPort > 65535) throw new Error('GUIDE_METRICS_PORT is not a port number');
  if (metricsPort === port) throw new Error('GUIDE_METRICS_PORT must not be the API port');
  const modelsDir = env.GUIDE_MODELS_DIR || null;
  if (modelsDir && !modelsDir.startsWith('/')) throw new Error('GUIDE_MODELS_DIR: an absolute path');
  const draftsDir = env.GUIDE_DRAFTS_DIR || null;
  if (draftsDir && !devOrTest) throw new Error(`GUIDE_DRAFTS_DIR: Phase 5 drafts are unreviewed and refused in ${environment} (P10-DEC2)`);
  const localJwksFile = env.GUIDE_LOCAL_JWKS_FILE || null;
  if (localJwksFile && environment !== 'test') throw new Error('GUIDE_LOCAL_JWKS_FILE is for tests only');
  const catalogueUrl = env.CATALOGUE_URL || null;
  if (!catalogueUrl && !devOrTest) throw new Error('CATALOGUE_URL is not set');
  if (catalogueUrl && !devOrTest && !catalogueUrl.startsWith('https://')) throw new Error('CATALOGUE_URL must be https outside dev and test');
  const staffIssuer = required(env, 'OIDC_ISSUER_STAFF');
  if (!devOrTest && !staffIssuer.startsWith('https://')) throw new Error('OIDC_ISSUER_STAFF must be https outside dev and test');
  // The keys that sign staff tokens: read over plain http, anyone on the path could replace them (S10-1; the core's rule).
  const staffJwksUrl = env.OIDC_JWKS_URL_STAFF || `${staffIssuer}/protocol/openid-connect/certs`;
  if (!devOrTest && !staffJwksUrl.startsWith('https://')) throw new Error('OIDC_JWKS_URL_STAFF must be https outside dev and test');
  const operatorTenant = required(env, 'GUIDE_OPERATOR_TENANT');
  if (!UUID.test(operatorTenant)) throw new Error('GUIDE_OPERATOR_TENANT is not a tenant id');
  const countryPack = env.COUNTRY_PACK || 'tn';
  if (!/^[a-z]{2}$/.test(countryPack)) throw new Error('COUNTRY_PACK is not a pack id');
  const countryPacksDir = env.COUNTRY_PACKS_DIR?.trim() || null;
  if (countryPacksDir && !devOrTest) throw new Error(`COUNTRY_PACKS_DIR is for dev and test only (here ${environment}): packs come from the image`);
  const publicDatabaseUrl = secret(env, 'GUIDE_PUBLIC_DATABASE_URL');
  const storeDatabaseUrl = secret(env, 'GUIDE_STORE_DATABASE_URL');
  if (storeDatabaseUrl === publicDatabaseUrl) throw new Error('GUIDE_STORE_DATABASE_URL must not be pg-public: conversations are T2 (P10-A2)');
  const directorySite = env.GUIDE_DIRECTORY_SITE_URL?.replace(/\/+$/, '') || null;
  if (directorySite && !/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(directorySite)) throw new Error('GUIDE_DIRECTORY_SITE_URL is an origin, without a path');
  if (directorySite && !devOrTest && !directorySite.startsWith('https://')) throw new Error('GUIDE_DIRECTORY_SITE_URL must be https outside dev and test');
  const trust = env.GUIDE_TRUST_PROXY ?? 'false';
  if (trust !== 'true' && trust !== 'false') throw new Error('GUIDE_TRUST_PROXY is true or false');
  const publicUrls = (env.GUIDE_PUBLIC_URLS ?? '').split(',').map((u) => u.trim().replace(/\/+$/, '')).filter(Boolean);
  for (const u of publicUrls) if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(u)) throw new Error(`GUIDE_PUBLIC_URLS: ${u} is not a base URL (an origin)`);
  if (!publicUrls.length && !devOrTest) throw new Error('GUIDE_PUBLIC_URLS is not set: DPoP proofs name the URL they were made for');
  const dpopRequiredClients = new Set((env.GUIDE_DPOP_REQUIRED_CLIENTS ?? 'civora-guide-web').split(',').map((c) => c.trim()).filter(Boolean));
  for (const c of dpopRequiredClients) if (!/^[A-Za-z0-9._-]{1,255}$/.test(c)) throw new Error(`GUIDE_DPOP_REQUIRED_CLIENTS: ${c} is not a client id`);
  const citizensIssuer = env.OIDC_ISSUER_CITIZENS?.replace(/\/+$/, '') || null;
  let citizens: GuideConfig['citizens'] = null;
  if (citizensIssuer) {
    if (!devOrTest && !citizensIssuer.startsWith('https://')) throw new Error('OIDC_ISSUER_CITIZENS must be https outside dev and test');
    if (citizensIssuer === staffIssuer) throw new Error('OIDC_ISSUER_CITIZENS must not be the staff realm');
    const jwksUrl = env.OIDC_JWKS_URL_CITIZENS || `${citizensIssuer}/protocol/openid-connect/certs`;
    if (!devOrTest && !jwksUrl.startsWith('https://')) throw new Error('OIDC_JWKS_URL_CITIZENS must be https outside dev and test');
    const clients = new Set((env.GUIDE_CITIZEN_CLIENTS ?? 'civora-guide-web').split(',').map((c) => c.trim()).filter(Boolean));
    if (!clients.size) throw new Error('GUIDE_CITIZEN_CLIENTS is empty');
    for (const c of clients) if (!/^[A-Za-z0-9._-]{1,255}$/.test(c)) throw new Error(`GUIDE_CITIZEN_CLIENTS: ${c} is not a client id`);
    citizens = { issuer: citizensIssuer, jwksUrl, clients };
  } else if (env.OIDC_JWKS_URL_CITIZENS || env.GUIDE_CITIZEN_CLIENTS) {
    throw new Error('OIDC_JWKS_URL_CITIZENS and GUIDE_CITIZEN_CLIENTS need OIDC_ISSUER_CITIZENS');
  }
  const agentsFile = env.GUIDE_WORKSPACE_AGENTS_FILE || null;
  const coreUrl = env.GUIDE_CORE_URL?.replace(/\/+$/, '') || null;
  let workspace: GuideConfig['workspace'] = null;
  if (agentsFile || coreUrl) {
    if (!devOrTest) throw new Error(`GUIDE_WORKSPACE_AGENTS_FILE and GUIDE_CORE_URL: the Workspace assistant reads synthetic documents in dev and test only (here ${environment})`);
    if (!agentsFile || !coreUrl) throw new Error('GUIDE_WORKSPACE_AGENTS_FILE and GUIDE_CORE_URL go together');
    if (!agentsFile.startsWith('/')) throw new Error('GUIDE_WORKSPACE_AGENTS_FILE: an absolute path');
    if (!/^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(coreUrl)) throw new Error('GUIDE_CORE_URL is an origin, without a path');
    const tokenUrl = env.OIDC_TOKEN_URL_STAFF || `${staffIssuer}/protocol/openid-connect/token`;
    if (!/^https?:\/\//.test(tokenUrl)) throw new Error('OIDC_TOKEN_URL_STAFF is not a URL');
    workspace = { coreUrl, tokenUrl, agentsFile };
  }
  return {
    environment, port, metricsPort, publicDatabaseUrl, catalogueUrl, draftsDir,
    staffIssuer, staffJwksUrl, localJwksFile, operatorTenant,
    countryPack, countryPacksDir, flagOverridesFile: env.GUIDE_FLAG_OVERRIDES_FILE || null, storeDatabaseUrl, directorySite, trustProxy: trust === 'true',
    modelsDir, publicUrls, dpopRequiredClients, citizens, workspace,
  };
}
