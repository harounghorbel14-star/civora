import { createLocalJWKSet, createRemoteJWKSet, decodeJwt, type JSONWebKeySet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AUDIENCE, TokenError } from './staff';

/**
 * A signed-in person's access token, for the opt-in history (10b, P10-D8; doc phase-10/13). Citizens realm only,
 * audience civora-guide only (the realm checker refuses the core's audience on that client), issued to a known client
 * (the citizen web app's Guide client), and always bound to a key (DPoP): a bearer token is refused, so a token taken
 * from a log or a proxy is of no use without the web app's server key.
 *
 * The subject is the Guide client's pairwise subject: Keycloak derives it from the person and the client's sector with
 * a salt only Keycloak holds, so guide-ai's store cannot be joined with the core's identifiers. guide-ai keeps it as
 * given and never sends it anywhere.
 */
export interface Citizen {
  subject: string;
  /** The key the token is bound to (DPoP, RFC 9449 cnf.jkt): the proof must be signed with it. */
  jkt: string;
  clientId: string;
}

const SUBJECT = /^[A-Za-z0-9._:@-]{1,255}$/;

export class CitizenVerifier {
  private readonly getKey: JWTVerifyGetKey;

  constructor(private readonly issuer: string, jwksUrl: string, private readonly clients: Set<string>, localJwks: JSONWebKeySet | null = null) {
    this.getKey = localJwks ? createLocalJWKSet(localJwks) : createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 3000, cooldownDuration: 30_000 });
  }

  /** Whether a token names this realm, read before any key is fetched (a staff token goes to the staff verifier). */
  claims(token: string): boolean {
    try { return decodeJwt(token).iss === this.issuer; } catch { return false; }
  }

  async verify(token: string): Promise<Citizen> {
    if (!this.claims(token)) throw new TokenError('unknown issuer');
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.getKey, { issuer: this.issuer, audience: AUDIENCE, algorithms: ['RS256', 'PS256', 'ES256'], clockTolerance: 30, requiredClaims: ['sub', 'exp', 'iat'] }));
    } catch {
      throw new TokenError('invalid token');
    }
    const cnf = payload.cnf as { jkt?: unknown } | undefined;
    const jkt = typeof cnf?.jkt === 'string' && /^[A-Za-z0-9_-]{43}$/.test(cnf.jkt) ? cnf.jkt : null;
    if (payload.typ !== 'DPoP' || !jkt) throw new TokenError('a signed-in person\'s token must be bound to a key (DPoP)');
    const azp = typeof payload.azp === 'string' ? payload.azp : '';
    if (!this.clients.has(azp)) throw new TokenError('a token of another client');
    // A citizen token never names a tenant (the realm checker refuses one); one that does is not from this realm's clients.
    if (payload.tenant_id !== undefined) throw new TokenError('a citizen token with a tenant');
    const sub = payload.sub as string;
    if (!SUBJECT.test(sub)) throw new TokenError('a subject guide-ai cannot keep');
    return { subject: sub, jkt, clientId: azp };
  }
}
