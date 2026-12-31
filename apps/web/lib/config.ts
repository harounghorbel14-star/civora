import { readFileSync } from 'node:fs';

/**
 * Settings of the citizen web app (backend-for-frontend), from the environment. The browser never sees tokens: the
 * server exchanges the code, keeps the tokens in its session store and calls civora-core with them.
 */
export interface WebConfig {
  /** Public origin of this app as the browser sees it, e.g. https://app.civora.example */
  appOrigin: string;
  /** Issuer of the citizens realm as the browser and the tokens see it. */
  issuer: string;
  /** Where this server reaches Keycloak (token, keys, logout), when not at the issuer's origin. */
  issuerInternal: string;
  /** Confidential client: private_key_jwt, PAR required, DPoP-bound tokens (the realm's civora-web client). */
  clientId: string;
  /** This app's private signing key (PKCS #8 PEM, EC P-256), from OIDC_CLIENT_KEY_FILE; its public half is on the client. */
  clientKeyPem: string;
  /** Key id of that key in the client's key set (OIDC_CLIENT_KEY_ID). */
  clientKeyId: string;
  /** civora-core as this server reaches it ('' in clinic mode, which never calls the core: P7-C8). */
  coreUrl: string;
  /**
   * The health bridge (Phase 7) as this server reaches it (HEALTH_URL), or null when this deployment has no health
   * pages. Required in clinic mode. The core is never given this address (P7-C8).
   */
  healthUrl: string | null;
  /** The health client of the citizens realm (HEALTH_CLIENT_ID, default civora-health-web): tokens for the bridge only. */
  healthClientId: string;
  /**
   * Phase 10 work package 8: guide-ai as this server reaches it inside the cell (GUIDE_URL), or null when this deployment
   * has no Guide page. The browser never calls guide-ai: this server does, with the conversation's token from an HttpOnly
   * cookie. Not in clinic mode, which talks to the health bridge only (P7-C8). Reaching the page from the internet needs
   * its own route on the edge gateway, which the founder decides with `/v1/guide/*` (Q10-4).
   */
  guideUrl: string | null;
  /**
   * Phase 10 work package 8b: the staff realm's Guide console client in the Workspace (GUIDE_CLIENT_ID, default
   * civora-guide-web), whose tokens are for guide-ai only (audience civora-guide, bound to their own DPoP key). The
   * Workspace signs for it with its own key (the same as civora-staff-web), as the citizen app does for its health client.
   * 10b (P10-D8, doc phase-10/13): in the citizen app, the client of the same id in the citizens realm (a pairwise
   * subject), for a person's history.
   */
  guideClientId: string;
  /** Where the sign-in comes back to; set on the derived configuration of the health client (/auth/health/callback). */
  redirectPath?: string;
  /** Cookies marked Secure (https, or localhost, which browsers treat as a secure context). */
  secureCookies: boolean;
  /** __Host- prefix on cookie names (https only). */
  hostPrefix: boolean;
  sessionIdleSeconds: number;
  sessionMaxSeconds: number;
  /**
   * `citizen` (default): the citizen web app. `verifier`: the same backend-for-frontend deployed for an institution's
   * staff (staff realm, its own client) with the verifier pages (P4-D3; doc phase-4/09). `editor`: deployed for the
   * cell operator's staff (staff realm) with the editors' screens of the services directory (P5-D2; doc phase-5/07).
   * `workspace`: deployed for an institution's officers and supervisors (staff realm) with the Workspace: queues, cases,
   * dashboards and alerts (P6-D1; doc phase-6/07). `clinic`: the clinic demo app of the health prototype (P7-D6,
   * staff realm, client civora-clinic, synthetic data only): access requests, the record view, emergency access and
   * supervision; it talks to the health bridge only, never to the core (P7-C8).
   */
  appMode: 'citizen' | 'verifier' | 'editor' | 'workspace' | 'clinic';
  /** The institution's registered verifier (VERIFIER_CLIENT_ID); required in verifier mode. */
  verifierClientId: string | null;
  /** Issuers whose credentials citizens can add to their wallet from this app (WALLET_ISSUERS, slugs, comma separated). */
  walletIssuers: string[];
  /**
   * Phase 8 week 4: the issuer of the payment receipt credential (WALLET_RECEIPT_ISSUER, a slug; empty: no "add to my
   * wallet" on receipts). Kept apart from WALLET_ISSUERS: a receipt is offered from its own page, for that receipt only.
   */
  walletReceiptIssuer: string | null;
  /**
   * Phase 8: origins of the payment provider's pages the citizen may be sent to (PAYMENT_PAGE_ORIGINS, space or comma
   * separated; https, http only for localhost in dev and test). Empty: no provider page is linked. An address the core
   * answers is followed only when its origin is in this list (no open redirect).
   */
  paymentPageOrigins: string[];
}

const devOrTest = (env: NodeJS.ProcessEnv): boolean => ['dev', 'test'].includes(env.CIVORA_ENV ?? 'dev');
const isLocal = (u: URL): boolean => u.hostname === 'localhost' || u.hostname === '127.0.0.1';

function intIn(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const v = Number(env[name] ?? fallback);
  if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${name} must be an integer ${min}..${max}`);
  return v;
}

/** Reads the client key file (mounted from the cell's secret store); replaceable in tests, which never write a key to disk. */
export type KeyFileReader = (path: string) => string;
const readKeyFile: KeyFileReader = (path) => readFileSync(path, 'utf8');

export function loadConfig(env: NodeJS.ProcessEnv = process.env, readKey: KeyFileReader = readKeyFile): WebConfig {
  const keyFile = env.OIDC_CLIENT_KEY_FILE;
  if (!keyFile) throw new Error('OIDC_CLIENT_KEY_FILE is not set (the client signs its requests with private_key_jwt)');
  const clientKeyPem = readKey(keyFile);
  if (!/-----BEGIN PRIVATE KEY-----/.test(clientKeyPem)) throw new Error('OIDC_CLIENT_KEY_FILE: a PKCS #8 PEM private key');
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set`);
    return v.replace(/\/$/, '');
  };
  const appOrigin = need('APP_ORIGIN');
  const issuer = need('OIDC_ISSUER');
  const clinic = env.APP_MODE === 'clinic';
  if (clinic && env.CORE_URL) throw new Error('CORE_URL must not be set when APP_MODE=clinic (the clinic app has no route to the core, P7-C8)');
  const coreUrl = clinic ? '' : need('CORE_URL');
  const healthUrl = env.HEALTH_URL ? env.HEALTH_URL.replace(/\/$/, '') : null;
  if (clinic && !healthUrl) throw new Error('HEALTH_URL is required when APP_MODE=clinic');
  if (healthUrl) {
    const u = new URL(healthUrl);
    if (u.origin !== healthUrl) throw new Error('HEALTH_URL must be an origin (scheme, host, optional port), no path');
    if (u.protocol !== 'https:' && !(devOrTest(env) && u.protocol === 'http:')) throw new Error('HEALTH_URL must use https (http only in dev and test)');
  }
  const guideUrl = env.GUIDE_URL ? env.GUIDE_URL.replace(/\/$/, '') : null;
  if (clinic && guideUrl) throw new Error('GUIDE_URL must not be set when APP_MODE=clinic (the clinic app talks to the health bridge only, P7-C8)');
  if (guideUrl) {
    const u = new URL(guideUrl);
    if (u.origin !== guideUrl) throw new Error('GUIDE_URL must be an origin (scheme, host, optional port), no path');
    if (u.protocol !== 'https:' && !(devOrTest(env) && u.protocol === 'http:')) throw new Error('GUIDE_URL must use https (http only in dev and test)');
  }
  const guideClientId = env.GUIDE_CLIENT_ID ?? 'civora-guide-web';
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(guideClientId)) throw new Error('GUIDE_CLIENT_ID: a client id');
  const healthClientId = env.HEALTH_CLIENT_ID ?? 'civora-health-web';
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/.test(healthClientId)) throw new Error('HEALTH_CLIENT_ID: a client id');
  const app = new URL(appOrigin);
  if (app.origin !== appOrigin) throw new Error('APP_ORIGIN must be an origin (scheme, host, optional port), no path');
  for (const [name, value] of [['APP_ORIGIN', appOrigin], ['OIDC_ISSUER', issuer]] as const) {
    const u = new URL(value);
    if (u.protocol !== 'https:' && !(devOrTest(env) && isLocal(u))) throw new Error(`${name} must use https (http only for localhost in dev and test)`);
  }
  const idle = intIn(env, 'SESSION_IDLE_SECONDS', 1800, 60, 7200);
  return {
    appOrigin,
    issuer,
    issuerInternal: env.OIDC_INTERNAL_URL ? env.OIDC_INTERNAL_URL.replace(/\/$/, '') + new URL(issuer).pathname : issuer,
    clientId: env.OIDC_CLIENT_ID ?? 'civora-web',
    clientKeyPem,
    clientKeyId: env.OIDC_CLIENT_KEY_ID ?? 'civora-web-1',
    coreUrl,
    healthUrl,
    healthClientId,
    guideUrl,
    guideClientId,
    secureCookies: app.protocol === 'https:' || isLocal(app),
    hostPrefix: app.protocol === 'https:',
    sessionIdleSeconds: idle,
    sessionMaxSeconds: intIn(env, 'SESSION_MAX_SECONDS', 28_800, idle, 86_400),
    ...walletSettings(env),
    paymentPageOrigins: paymentPageOrigins(env),
  };
}

/** PAYMENT_PAGE_ORIGINS: each an origin (no path), https; http only for localhost in dev and test. */
export function paymentPageOrigins(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const raw of (env.PAYMENT_PAGE_ORIGINS ?? '').split(/[\s,]+/).filter(Boolean)) {
    let u: URL;
    try { u = new URL(raw); } catch { throw new Error(`PAYMENT_PAGE_ORIGINS: ${raw} is not a URL`); }
    if (u.origin !== raw.replace(/\/$/, '')) throw new Error('PAYMENT_PAGE_ORIGINS: origins only (scheme, host, optional port), no path');
    if (u.protocol !== 'https:' && !(devOrTest(env) && u.protocol === 'http:' && isLocal(u))) throw new Error('PAYMENT_PAGE_ORIGINS must use https (http only for localhost in dev and test)');
    out.push(u.origin);
  }
  return out;
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
function walletSettings(env: NodeJS.ProcessEnv): Pick<WebConfig, 'appMode' | 'verifierClientId' | 'walletIssuers' | 'walletReceiptIssuer'> {
  const mode = env.APP_MODE ?? 'citizen';
  if (mode !== 'citizen' && mode !== 'verifier' && mode !== 'editor' && mode !== 'workspace' && mode !== 'clinic') throw new Error('APP_MODE: citizen, verifier, editor, workspace or clinic');
  const verifierClientId = (env.VERIFIER_CLIENT_ID ?? '').trim() || null;
  if (mode === 'verifier' && !verifierClientId) throw new Error('VERIFIER_CLIENT_ID is required when APP_MODE=verifier');
  if (verifierClientId && !/^[a-z0-9][a-z0-9.-]{2,252}$/.test(verifierClientId)) throw new Error('VERIFIER_CLIENT_ID: a registered verifier client identifier');
  const walletIssuers = (env.WALLET_ISSUERS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const w of walletIssuers) if (!SLUG.test(w)) throw new Error(`WALLET_ISSUERS: ${w} is not an issuer slug`);
  const walletReceiptIssuer = (env.WALLET_RECEIPT_ISSUER ?? '').trim() || null;
  if (walletReceiptIssuer && !SLUG.test(walletReceiptIssuer)) throw new Error('WALLET_RECEIPT_ISSUER: an issuer slug');
  return { appMode: mode, verifierClientId, walletIssuers, walletReceiptIssuer };
}
