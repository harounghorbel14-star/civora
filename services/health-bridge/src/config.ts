import { createPrivateKey, type KeyObject } from 'node:crypto';
import type { EidSettings } from './auth/eid';
import { civoraEnvironment } from './environment';
import type { OpenBaoSettings } from './keys/openbao';
import { readFileSync } from 'node:fs';
import type { TlsSettings } from './tls';

/**
 * Settings of civora-health-bridge, from the environment. Secrets come from files mounted from the health cell's own
 * secret store (ADR-012: health has keys of its own, separate from the core's); none is read from a plain variable.
 */
export interface BridgeConfig {
  env: string;
  port: number;
  /** The metrics listener (S7-8), separate from the API port; never behind the gateway. */
  metricsPort: number;
  /**
   * TLS 1.3 on the API and metrics ports, and client certificates on the API port (ASVS V12.3.1, V12.3.3, V12.3.5;
   * tls.ts). Required outside dev and test; null in dev and test when not configured.
   */
  tls: TlsSettings | null;
  databaseUrl: string;
  /** Keycloak realms whose tokens the bridge accepts: citizens (patients) and staff (clinicians, supervisors). */
  issuers: { citizens?: string; staff?: string };
  jwksUrls: { citizens?: string; staff?: string };
  /** Development and tests only: a fixed key set instead of the realms' JWKS endpoints. */
  localJwksFile: string | null;
  /** The audience the realms put in tokens meant for the bridge. */
  audience: string;
  /** Base URLs the bridge is reached under (DPoP proofs name them); empty: the request's own scheme and host. */
  publicUrls: string[];
  /** Clients whose tokens must be DPoP-bound (the web app in its citizen and clinic deployments). */
  dpopRequiredClients: Set<string>;
  /** Issuer of the bridge's own tokens (consent receipts, scoped FHIR tokens): its public URL. */
  selfIssuer: string;
  /**
   * The health key service (S7-3): signatures, field encryption and the patient-code hash.
   *   openbao  the health OpenBao's Transit engine (the cluster; required outside dev and test)
   *   files    a signing key (EC P-256, PKCS #8 PEM) and a 32-byte field key from files: unit and database tests only
   */
  keys: ({ kind: 'openbao' } & OpenBaoSettings) | { kind: 'files'; signingKey: KeyObject; signingKeyId: string; fieldKey: Buffer };
  /** The authorised record source (SIMULATED, class 4, ADR-028). */
  sourceUrl: string;
  sourceSecret: string;
  /** The FHIR store (Medplum, ADR-007 amendment); null only in unit tests, which use an in-memory store. */
  medplum: { url: string; clientId: string; clientSecret: string } | null;
  /** The staff-realm tenant of the supervising authority (Q7-6: synthetic until the founder names it). */
  supervisorTenant: string;
  /** A sign-in older than this (seconds) asks for step-up before a consent is granted or revoked. */
  stepUpMaxAge: number;
  emergencyMinutes: number;
  /**
   * ASVS V2.4.2 (realistic human timing): an emergency access is refused if it comes sooner than this (seconds) after
   * the identity check it uses; a person reads the name and year of birth and writes a justification first.
   */
  identityConfirmSeconds: number;
  tokenMinutes: number;
  reviewHours: number;
  /** Dev and test only: a citizen may link their account to a synthetic record by its synthetic national id. */
  syntheticLinks: boolean;
  /**
   * The (SIMULATED) national eID the bridge is a relying party of, for verified links (finding PR-1); null: no eID in
   * this cell, and accounts can be linked only through the synthetic link (dev and test).
   */
  eid: EidSettings | null;
  /**
   * Shared secret the health gateway sends with every request it forwards (S7-5); the bridge serves no API request
   * without it. Required outside dev and test; null in unit and database tests (no gateway).
   */
  gatewaySecret: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const devOrTest = (env: string): boolean => env === 'dev' || env === 'test';

function int(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const v = Number(env[name] ?? fallback);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} must be an integer ${min}..${max}`);
  return v;
}

export type FileReader = (path: string) => string;
const readFile: FileReader = (p) => readFileSync(p, 'utf8');

export function loadConfig(env: NodeJS.ProcessEnv = process.env, read: FileReader = readFile): BridgeConfig {
  const environment = civoraEnvironment(env);
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const secret = (name: string): string => {
    const v = read(need(name)).trim();
    if (!v) throw new Error(`${name}: the file is empty`);
    return v;
  };
  const issuers: BridgeConfig['issuers'] = {};
  if (env.OIDC_ISSUER_CITIZENS) issuers.citizens = env.OIDC_ISSUER_CITIZENS;
  if (env.OIDC_ISSUER_STAFF) issuers.staff = env.OIDC_ISSUER_STAFF;
  const jwksUrls: BridgeConfig['jwksUrls'] = {};
  if (env.OIDC_JWKS_URL_CITIZENS) jwksUrls.citizens = env.OIDC_JWKS_URL_CITIZENS;
  if (env.OIDC_JWKS_URL_STAFF) jwksUrls.staff = env.OIDC_JWKS_URL_STAFF;
  const selfIssuer = need('HEALTH_PUBLIC_URL').replace(/\/+$/, '');
  for (const u of [...Object.values(issuers), ...Object.values(jwksUrls), selfIssuer, need('SOURCE_URL'), ...(env.MEDPLUM_URL ? [env.MEDPLUM_URL] : [])]) {
    const url = new URL(u as string);
    if (url.protocol !== 'https:' && !devOrTest(environment)) throw new Error(`${u}: https is required outside dev and test`);
  }
  if (env.OIDC_LOCAL_JWKS_FILE && !devOrTest(environment)) throw new Error('OIDC_LOCAL_JWKS_FILE is allowed only in dev and test');
  const syntheticLinks = env.SYNTHETIC_LINKS === 'on';
  if (syntheticLinks && !devOrTest(environment)) throw new Error('SYNTHETIC_LINKS is allowed only in dev and test (ADR-025)');
  const keysKind = env.HEALTH_KEYS ?? (env.OPENBAO_ADDR ? 'openbao' : 'files');
  let keys: BridgeConfig['keys'];
  if (keysKind === 'openbao') {
    const addr = need('OPENBAO_ADDR').replace(/\/+$/, '');
    if (new URL(addr).protocol !== 'https:' && !devOrTest(environment)) throw new Error(`${addr}: https is required outside dev and test`);
    keys = { kind: 'openbao', addr, roleId: secret('OPENBAO_ROLE_ID_FILE'), secretId: secret('OPENBAO_SECRET_ID_FILE'), mount: env.OPENBAO_TRANSIT_MOUNT ?? 'transit',
      signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: int(env, 'HEALTH_CODE_KEY_VERSION', 1, 1, 999) };
  } else if (keysKind === 'files') {
    if (!devOrTest(environment)) throw new Error('HEALTH_KEYS=files is allowed only in dev and test: the health key service is required (S7-3)');
    const signingKey = createPrivateKey(read(need('HEALTH_SIGNING_KEY_FILE')));
    if (signingKey.asymmetricKeyType !== 'ec' || signingKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('HEALTH_SIGNING_KEY_FILE: an EC P-256 private key');
    const fieldKey = Buffer.from(secret('HEALTH_FIELD_KEY_FILE'), 'base64');
    if (fieldKey.length !== 32) throw new Error('HEALTH_FIELD_KEY_FILE: 32 bytes, base64');
    keys = { kind: 'files', signingKey, signingKeyId: env.HEALTH_SIGNING_KEY_ID ?? 'health-1', fieldKey };
  } else {
    throw new Error('HEALTH_KEYS: openbao or files');
  }
  // The health database is reached over TLS with the server's certificate and name checked, outside dev and test
  // (ASVS V12.3.1, V12.3.3): a plain or unverified connection would carry consents and the access log in clear.
  const databaseUrl = env.HEALTH_DATABASE_URL_FILE ? secret('HEALTH_DATABASE_URL_FILE') : need('HEALTH_DATABASE_URL');
  if (!devOrTest(environment)) {
    let sslmode: string | null = null;
    try {
      sslmode = new URL(databaseUrl).searchParams.get('sslmode');
    } catch {
      throw new Error('HEALTH_DATABASE_URL: not a URL');
    }
    if (sslmode !== 'verify-full') throw new Error('HEALTH_DATABASE_URL: sslmode=verify-full is required outside dev and test');
  }
  let eid: EidSettings | null = null;
  if (env.EID_ISSUER) {
    const redirectUri = need('EID_REDIRECT_URI');
    for (const u of [env.EID_ISSUER, env.EID_INTERNAL_URL ?? env.EID_ISSUER, redirectUri]) {
      if (new URL(u).protocol !== 'https:' && !devOrTest(environment)) throw new Error(`${u}: https is required outside dev and test`);
    }
    eid = {
      issuer: env.EID_ISSUER.replace(/\/+$/, ''),
      internalUrl: env.EID_INTERNAL_URL ? env.EID_INTERNAL_URL.replace(/\/+$/, '') : null,
      clientId: env.EID_CLIENT_ID ?? 'civora-health-eid',
      clientSecret: secret('EID_CLIENT_SECRET_FILE'),
      redirectUri,
      maxAuthAgeSeconds: int(env, 'EID_MAX_AUTH_AGE_SECONDS', 600, 60, 3600),
    };
  }
  const gatewaySecret = env.GATEWAY_SECRET_FILE ? secret('GATEWAY_SECRET_FILE') : null;
  if (gatewaySecret !== null && gatewaySecret.length < 32) throw new Error('GATEWAY_SECRET_FILE: at least 32 characters');
  if (!gatewaySecret && !devOrTest(environment)) throw new Error('GATEWAY_SECRET_FILE is required outside dev and test: the API is served through the health gateway only (S7-5)');
  const supervisorTenant = need('SUPERVISOR_TENANT_ID');
  if (!UUID.test(supervisorTenant)) throw new Error('SUPERVISOR_TENANT_ID: a tenant id (uuid)');
  const publicUrls = (env.HEALTH_PUBLIC_URLS ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  for (const u of publicUrls) if (!/^https?:\/\/[^/]+$/.test(u)) throw new Error(`HEALTH_PUBLIC_URLS: ${u} is not a base URL`);
  const tlsVars = ['TLS_CERT_FILE', 'TLS_KEY_FILE', 'TLS_CLIENT_CA_FILE'] as const;
  const tlsSet = tlsVars.filter((n) => env[n]);
  if (tlsSet.length && tlsSet.length !== tlsVars.length) throw new Error(`${tlsVars.join(', ')}: all three or none`);
  if (!tlsSet.length && !devOrTest(environment)) throw new Error('TLS_CERT_FILE, TLS_KEY_FILE and TLS_CLIENT_CA_FILE are required outside dev and test: the gateway reaches the API over TLS with a client certificate (ASVS V12.3)');
  const clientNames = (env.TLS_CLIENT_NAMES ?? 'health-gateway').split(',').map((s) => s.trim()).filter(Boolean);
  for (const n of clientNames) if (!/^[A-Za-z0-9.-]{1,253}$/.test(n)) throw new Error(`TLS_CLIENT_NAMES: ${n} is not a name`);
  if (!clientNames.length) throw new Error('TLS_CLIENT_NAMES: at least one name');
  const tls: TlsSettings | null = tlsSet.length
    ? { certFile: env.TLS_CERT_FILE!, keyFile: env.TLS_KEY_FILE!, clientCaFile: env.TLS_CLIENT_CA_FILE!, clientNames }
    : null;
  const port = int(env, 'PORT', 3100, 1, 65535);
  const metricsPort = int(env, 'METRICS_PORT', 9464, 1, 65535);
  if (metricsPort === port) throw new Error('METRICS_PORT must differ from PORT: metrics are never served on the API port (S7-8)');
  return {
    env: environment,
    port,
    metricsPort,
    tls,
    // From a file in a cluster (a mounted Secret, not an environment variable); from the variable in the dev cell.
    databaseUrl,
    issuers,
    jwksUrls,
    localJwksFile: env.OIDC_LOCAL_JWKS_FILE ?? null,
    audience: env.OIDC_AUDIENCE ?? 'civora-health',
    publicUrls,
    dpopRequiredClients: new Set((env.DPOP_REQUIRED_CLIENTS ?? 'civora-health-web,civora-mobile,civora-clinic').split(',').map((s) => s.trim()).filter(Boolean)),
    selfIssuer,
    keys,
    sourceUrl: need('SOURCE_URL').replace(/\/+$/, ''),
    sourceSecret: secret('SOURCE_SECRET_FILE'),
    medplum: env.MEDPLUM_URL
      ? (() => {
          const c = JSON.parse(secret('MEDPLUM_CLIENT_FILE')) as { clientId?: string; clientSecret?: string };
          if (!c.clientId || !c.clientSecret) throw new Error('MEDPLUM_CLIENT_FILE: {"clientId","clientSecret"}');
          return { url: env.MEDPLUM_URL.replace(/\/+$/, ''), clientId: c.clientId, clientSecret: c.clientSecret };
        })()
      : null,
    supervisorTenant,
    stepUpMaxAge: int(env, 'STEP_UP_MAX_AGE', 300, 30, 3600),
    emergencyMinutes: int(env, 'EMERGENCY_MINUTES', 30, 5, 240),
    identityConfirmSeconds: int(env, 'IDENTITY_CONFIRM_SECONDS', 3, 0, 60),
    tokenMinutes: int(env, 'TOKEN_MINUTES', 15, 1, 60),
    reviewHours: int(env, 'REVIEW_HOURS', 72, 1, 720),
    syntheticLinks,
    eid,
    gatewaySecret,
  };
}
