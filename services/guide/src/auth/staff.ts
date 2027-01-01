import { readFileSync } from 'node:fs';
import { createLocalJWKSet, createRemoteJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

/**
 * Staff access tokens for the Guide's admin routes (P10-API3, API4): staff realm only, audience civora-guide, the cell
 * operator's tenant, a role per task. The same checks as the core's and the health bridge's verifiers, written again here:
 * the guide shares no code or credentials with them (ADR-001).
 */
export const AUDIENCE = 'civora-guide';
export const ROLES = { editor: 'guide-editor', evaluator: 'guide-evaluator', agent: 'guide-agent' } as const;

export interface Staff {
  subject: string;
  tenantId: string;
  roles: string[];
  /** The key the token is bound to (DPoP, RFC 9449 cnf.jkt), or null for a bearer token. */
  jkt: string | null;
  /** The client the token was issued to (azp), when given. */
  clientId: string | null;
}

export class TokenError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export class StaffVerifier {
  private readonly getKey: JWTVerifyGetKey;

  constructor(private readonly issuer: string, jwksUrl: string, localJwksFile: string | null) {
    this.getKey = localJwksFile
      ? createLocalJWKSet(JSON.parse(readFileSync(localJwksFile, 'utf8')) as JSONWebKeySet)
      : createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 3000, cooldownDuration: 30_000 });
  }

  async verify(token: string): Promise<Staff> {
    try {
      if (decodeJwt(token).iss !== this.issuer) throw new TokenError('unknown issuer');
    } catch (e) {
      throw e instanceof TokenError ? e : new TokenError('malformed token');
    }
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.getKey, { issuer: this.issuer, audience: AUDIENCE, algorithms: ['RS256', 'PS256', 'ES256'], clockTolerance: 30, requiredClaims: ['sub', 'exp', 'iat'] }));
    } catch {
      throw new TokenError('invalid token');
    }
    // A bound token (typ DPoP) names its key; a bearer token names none (work package 8b).
    const cnf = payload.cnf as { jkt?: unknown } | undefined;
    const jkt = typeof cnf?.jkt === 'string' && /^[A-Za-z0-9_-]{43}$/.test(cnf.jkt) ? cnf.jkt : null;
    if (cnf !== undefined && !jkt) throw new TokenError('unsupported confirmation');
    if (payload.typ === 'DPoP' ? !jkt : payload.typ !== 'Bearer' || jkt) throw new TokenError('not an access token');
    const tenant = payload.tenant_id;
    if (typeof tenant !== 'string' || !UUID.test(tenant)) throw new TokenError('staff token without a valid tenant');
    const access = payload.realm_access as { roles?: unknown } | undefined;
    const roles = Array.isArray(access?.roles) ? access.roles.filter((r): r is string => typeof r === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(r)).slice(0, 50) : [];
    const azp = typeof payload.azp === 'string' && /^[A-Za-z0-9._-]{1,255}$/.test(payload.azp) ? payload.azp : null;
    return { subject: payload.sub as string, tenantId: tenant, roles, jkt, clientId: azp };
  }
}
