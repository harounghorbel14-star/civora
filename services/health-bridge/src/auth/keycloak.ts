import { readFileSync } from 'node:fs';
import { createLocalJWKSet, createRemoteJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

/**
 * Keycloak access tokens meant for the bridge (audience civora-health). The same rules as the core's verifier
 * (services/core/.../token-verifier.ts), applied separately: the bridge shares no code or credentials with the core.
 *   - citizens realm: a patient, identified by (issuer, subject); never a tenant.
 *   - staff realm: a clinician or a supervisor of an institution (tenant_id); clinicians carry their licence number
 *     (practitioner_id, a user attribute of the clinic's staff, mapped into the token by the clinic client).
 */
export type Realm = 'citizens' | 'staff';
export interface Caller {
  realm: Realm;
  issuer: string;
  subject: string;
  tenantId: string | null;
  roles: string[];
  practitionerId: string | null;
  authTime: number | null;
  acr: string | null;
  jkt: string | null;
  clientId: string | null;
}

export class TokenError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ALGORITHMS = ['RS256', 'PS256', 'ES256'];

export class KeycloakVerifier {
  private readonly keys = new Map<string, { realm: Realm; getKey: JWTVerifyGetKey }>();

  constructor(issuers: Partial<Record<Realm, string>>, jwksUrls: Partial<Record<Realm, string>>, private readonly audience: string, localJwksFile: string | null) {
    const local = localJwksFile ? (JSON.parse(readFileSync(localJwksFile, 'utf8')) as JSONWebKeySet) : null;
    for (const [realm, issuer] of Object.entries(issuers) as [Realm, string][]) {
      const getKey = local
        ? createLocalJWKSet(local)
        : createRemoteJWKSet(new URL(jwksUrls[realm] ?? `${issuer}/protocol/openid-connect/certs`), { timeoutDuration: 3000, cooldownDuration: 30_000 });
      this.keys.set(issuer, { realm, getKey });
    }
  }

  async verify(token: string): Promise<Caller> {
    let issuer: string | undefined;
    try {
      issuer = decodeJwt(token).iss;
    } catch {
      throw new TokenError('malformed token');
    }
    const entry = issuer ? this.keys.get(issuer) : undefined;
    if (!entry || !issuer) throw new TokenError('unknown issuer');
    let payload;
    try {
      ({ payload } = await jwtVerify(token, entry.getKey, { issuer, audience: this.audience, algorithms: ALGORITHMS, clockTolerance: 30, requiredClaims: ['sub', 'exp', 'iat'] }));
    } catch {
      throw new TokenError('invalid token');
    }
    const cnf = payload.cnf as { jkt?: unknown } | undefined;
    const jkt = typeof cnf?.jkt === 'string' && /^[A-Za-z0-9_-]{43}$/.test(cnf.jkt) ? cnf.jkt : null;
    if (cnf !== undefined && !jkt) throw new TokenError('unsupported confirmation');
    if (payload.typ === 'DPoP' ? !jkt : payload.typ !== 'Bearer' || jkt) throw new TokenError('not an access token');
    const tenant = typeof payload.tenant_id === 'string' ? payload.tenant_id : null;
    if (entry.realm === 'staff' && (!tenant || !UUID.test(tenant))) throw new TokenError('staff token without a valid tenant');
    if (entry.realm === 'citizens' && payload.tenant_id !== undefined) throw new TokenError('citizen token with a tenant');
    const access = payload.realm_access as { roles?: unknown } | undefined;
    const roles = Array.isArray(access?.roles) ? access.roles.filter((r): r is string => typeof r === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(r)).slice(0, 50) : [];
    const pid = payload.practitioner_id;
    return {
      realm: entry.realm,
      issuer,
      subject: payload.sub as string,
      tenantId: tenant,
      roles,
      practitionerId: entry.realm === 'staff' && typeof pid === 'string' && /^PR-[0-9]{8}$/.test(pid) ? pid : null,
      authTime: typeof payload.auth_time === 'number' && Number.isFinite(payload.auth_time) ? payload.auth_time : null,
      acr: typeof payload.acr === 'string' && payload.acr.length <= 64 ? payload.acr : null,
      jkt,
      clientId: typeof payload.azp === 'string' && payload.azp.length <= 255 ? payload.azp : null,
    };
  }
}

/** A sign-in with credentials within maxAge seconds (step-up, RFC 9470), as the core checks it. */
export function recentlyAuthenticated(c: Pick<Caller, 'authTime' | 'acr'>, maxAge: number, now = Date.now()): boolean {
  return c.acr === '1' && c.authTime !== null && now / 1000 - c.authTime <= maxAge;
}
