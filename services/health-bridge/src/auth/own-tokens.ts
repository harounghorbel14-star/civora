import type { KeyObject } from 'node:crypto';
import { createPublicKey } from 'node:crypto';
import { exportJWK, type JWK, jwtVerify, SignJWT } from 'jose';

/**
 * The bridge's own signed objects, with the health signing key (ES256):
 *   - scoped FHIR tokens for a clinic (SMART-on-FHIR style, P7-A3): one patient, some resource types, one purpose, a
 *     short life; bound to the clinic's DPoP key when the clinic's own token was;
 *   - consent receipts (J6 step 1: "a signed receipt");
 *   - access-log checkpoints (P7-C5).
 * Its public key is published at /.well-known/jwks.json so that a patient or an auditor can check them.
 */
export interface ScopedClaims {
  jti: string;
  practitionerId: string;
  clientId: string;
  patient: string;
  resourceTypes: string[];
  purpose: 'TREAT' | 'ETREAT';
  expiresAt: Date;
  jkt: string | null;
}

export class TokenRefused extends Error {}

export class OwnTokens {
  private readonly publicJwk: Promise<JWK>;
  /** Verification uses the public half only (jose refuses a private key for verification). */
  private readonly publicKey: KeyObject;
  constructor(private readonly key: KeyObject, private readonly kid: string, private readonly issuer: string) {
    this.publicKey = createPublicKey(key);
    this.publicJwk = exportJWK(this.publicKey).then((j) => ({ ...j, kid, alg: 'ES256', use: 'sig' }));
  }

  async jwks(): Promise<{ keys: JWK[] }> {
    return { keys: [await this.publicJwk] };
  }

  /** The FHIR base the scoped tokens are for (their audience). */
  get fhirBase(): string {
    return `${this.issuer}/fhir/R4`;
  }

  async issueScoped(c: ScopedClaims, now = new Date()): Promise<string> {
    const scope = c.resourceTypes.map((t) => `patient/${t}.rs`).join(' ');
    return new SignJWT({ scope, patient: c.patient, purpose: c.purpose, client_id: c.clientId, ...(c.jkt ? { cnf: { jkt: c.jkt } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: this.kid, typ: 'at+jwt' })
      .setIssuer(this.issuer).setAudience(this.fhirBase).setSubject(c.practitionerId).setJti(c.jti)
      .setIssuedAt(Math.floor(now.getTime() / 1000)).setExpirationTime(Math.floor(c.expiresAt.getTime() / 1000))
      .sign(this.key);
  }

  async verifyScoped(token: string, now = new Date()): Promise<ScopedClaims> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.publicKey, { issuer: this.issuer, audience: this.fhirBase, typ: 'at+jwt', algorithms: ['ES256'], currentDate: now, requiredClaims: ['jti', 'sub', 'exp'] }));
    } catch {
      throw new TokenRefused('invalid token');
    }
    const scope = typeof payload.scope === 'string' ? payload.scope : '';
    const resourceTypes = scope.split(' ').map((s) => /^patient\/([A-Za-z]+)\.rs$/.exec(s)?.[1]).filter((t): t is string => !!t);
    const cnf = payload.cnf as { jkt?: unknown } | undefined;
    if (payload.purpose !== 'TREAT' && payload.purpose !== 'ETREAT') throw new TokenRefused('invalid token');
    return {
      jti: payload.jti as string,
      practitionerId: payload.sub as string,
      clientId: String(payload.client_id ?? ''),
      patient: String(payload.patient ?? ''),
      resourceTypes,
      purpose: payload.purpose,
      expiresAt: new Date((payload.exp as number) * 1000),
      jkt: typeof cnf?.jkt === 'string' ? cnf.jkt : null,
    };
  }

  /** A compact JWS over a JSON object (consent receipt, checkpoint): anyone with the public key can verify it. */
  async sign(typ: string, body: Record<string, unknown>, now = new Date()): Promise<string> {
    return new SignJWT(body).setProtectedHeader({ alg: 'ES256', kid: this.kid, typ }).setIssuer(this.issuer).setIssuedAt(Math.floor(now.getTime() / 1000)).sign(this.key);
  }

  async verifySigned(typ: string, jws: string): Promise<Record<string, unknown>> {
    const { payload } = await jwtVerify(jws, this.publicKey, { issuer: this.issuer, typ, algorithms: ['ES256'] });
    return payload as Record<string, unknown>;
  }
}
