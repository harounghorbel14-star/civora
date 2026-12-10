import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';

/**
 * The bridge as a relying party of the national eID (finding PR-1, open question Q7-11). A citizen proves who they are
 * at the eID, and the bridge links their account to the record the record source holds for that national identifier.
 *
 * Only the SIMULATED eID exists (register entry I-01 is class 3, not authorised; the scheme itself is open question
 * Q3-2): a Keycloak realm with synthetic identities (infra/keycloak/simulators). The bridge is a client of its own there
 * (civora-health-eid), with its own secret: it never asks the core, and the core never learns that a link was made
 * (founder condition P7-C8). The flow is the core's (Phase 3 doc 06): authorization code with PKCE S256, a fresh
 * authentication at the eID (prompt=login), a nonce, and the signed ID token checked here (issuer, audience, nonce,
 * authentication time, assurance level). Whatever the cell, an identifier outside the synthetic range is refused: a
 * simulated eID never vouches for a real-looking identifier.
 */
export type EidLoa = 'substantial' | 'high';

export interface EidSettings {
  /** The eID's issuer as the browser and the ID token name it. */
  issuer: string;
  /** Where the bridge reaches the eID when not at the issuer's origin (inside a cell); null: at the issuer. */
  internalUrl: string | null;
  clientId: string;
  clientSecret: string;
  /** The web app's callback for health links, registered at the eID. */
  redirectUri: string;
  /** An authentication at the eID older than this is refused. */
  maxAuthAgeSeconds: number;
}

export interface EidIdentity {
  /** The national identifier the eID asserted. The bridge keeps only a keyed digest of it, never the value. */
  nationalId: string;
  loa: EidLoa;
  authenticatedAt: Date;
}

/** The eID refused, or its answer failed verification. */
export class EidRejected extends Error {}
/** The eID could not be reached, or answered with a server error. */
export class EidUnavailable extends Error {}

export interface NationalEid {
  readonly clientId: string;
  authorizationUrl(req: { state: string; nonce: string; codeChallenge: string; locale?: string }): string;
  complete(c: { code: string; codeVerifier: string; nonce: string }): Promise<EidIdentity>;
}

/** The country pack's synthetic national identifiers (CIN 99xxxxxx in Tunisia): the only ones the bridge accepts. */
export const SYNTHETIC_NATIONAL_ID = /^99[0-9]{6}$/;
const LOAS: readonly EidLoa[] = ['substantial', 'high'];

export class SimulatedEid implements NationalEid {
  readonly clientId: string;
  private readonly keys: JWTVerifyGetKey;
  private readonly backchannel: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly s: EidSettings, opts: { keys?: JWTVerifyGetKey; fetch?: typeof fetch; now?: () => number } = {}) {
    this.clientId = s.clientId;
    this.backchannel = s.internalUrl ? s.internalUrl + new URL(s.issuer).pathname : s.issuer;
    this.keys = opts.keys ?? createRemoteJWKSet(new URL(`${this.backchannel}/protocol/openid-connect/certs`), { timeoutDuration: 5000 });
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  authorizationUrl(req: { state: string; nonce: string; codeChallenge: string; locale?: string }): string {
    const q = new URLSearchParams({
      client_id: this.s.clientId, redirect_uri: this.s.redirectUri, response_type: 'code', scope: 'openid', state: req.state, nonce: req.nonce,
      code_challenge: req.codeChallenge, code_challenge_method: 'S256', prompt: 'login', ...(req.locale ? { ui_locales: req.locale } : {}),
    });
    return `${this.s.issuer}/protocol/openid-connect/auth?${q}`;
  }

  async complete(c: { code: string; codeVerifier: string; nonce: string }): Promise<EidIdentity> {
    try {
      return await this.verify(c);
    } catch (e) {
      if (e instanceof EidRejected || e instanceof EidUnavailable) throw e;
      if (e instanceof errors.JWKSTimeout) throw new EidUnavailable('eID keys unreachable');
      if (e instanceof errors.JOSEError) throw new EidRejected(`ID token refused (${e.code})`);
      throw new EidUnavailable('eID unreachable');
    }
  }

  private async verify(c: { code: string; codeVerifier: string; nonce: string }): Promise<EidIdentity> {
    const res = await this.fetchFn(`${this.backchannel}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(this.s.clientId)}:${encodeURIComponent(this.s.clientSecret)}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: c.code, redirect_uri: this.s.redirectUri, code_verifier: c.codeVerifier }),
      redirect: 'error', // a token endpoint never redirects (ASVS V15.3.2)
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status >= 500) throw new EidUnavailable(`eID token endpoint answered ${res.status}`);
    if (!res.ok) throw new EidRejected(`eID refused the code (${res.status})`);
    const idToken = ((await res.json().catch(() => ({}))) as { id_token?: unknown }).id_token;
    if (typeof idToken !== 'string') throw new EidRejected('eID answer without an ID token');
    const { payload } = await jwtVerify(idToken, this.keys, {
      issuer: this.s.issuer, audience: this.s.clientId, algorithms: ['RS256', 'PS256', 'ES256'], clockTolerance: 30, currentDate: new Date(this.now()),
    });
    if (payload.typ !== undefined && payload.typ !== 'ID') throw new EidRejected('not an ID token');
    if (payload.azp !== undefined && payload.azp !== this.s.clientId) throw new EidRejected('ID token issued to another client');
    if (payload.nonce !== c.nonce) throw new EidRejected('nonce does not match this link attempt');
    const authTime = payload.auth_time;
    if (typeof authTime !== 'number' || this.now() / 1000 - authTime > this.s.maxAuthAgeSeconds || authTime * 1000 > this.now() + 30_000) {
      throw new EidRejected('authentication at the eID missing or too old');
    }
    const loa = payload.loa;
    if (typeof loa !== 'string' || !LOAS.includes(loa as EidLoa)) throw new EidRejected('no acceptable assurance level');
    const nationalId = payload.national_id;
    if (typeof nationalId !== 'string' || !SYNTHETIC_NATIONAL_ID.test(nationalId)) {
      throw new EidRejected('identifier outside the synthetic range: the simulated eID vouches for synthetic identities only');
    }
    return { nationalId, loa: loa as EidLoa, authenticatedAt: new Date(authTime * 1000) };
  }
}
