import { importJWK, type JWK, type JWSHeaderParameters, jwtVerify } from 'jose';
import type { KeyService } from '../keys/key-service';
import { KeyServiceError } from '../keys/openbao';

/**
 * The bridge's own signed objects, with the health signing key (ES256):
 *   - scoped FHIR tokens for a clinic (SMART-on-FHIR style, P7-A3): one patient, some resource types, one purpose, a
 *     short life; bound to the clinic's DPoP key when the clinic's own token was;
 *   - consent receipts (J6 step 1: "a signed receipt");
 *   - access-log checkpoints (P7-C5).
 * Its public keys are published at /.well-known/jwks.json so that a patient or an auditor can check them. The key
 * itself stays in the health key service (S7-3): this class builds the JWS and asks the service for the signature.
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

const b64u = (v: unknown): string => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');

export class OwnTokens {
  private readonly imported = new Map<string, Promise<Awaited<ReturnType<typeof importJWK>>>>();
  constructor(private readonly keys: KeyService, private readonly issuer: string) {}

  async jwks(): Promise<{ keys: JWK[] }> {
    return { keys: (await this.keys.signingKeys()).jwks };
  }

  /** The FHIR base the scoped tokens are for (their audience). */
  get fhirBase(): string {
    return `${this.issuer}/fhir/R4`;
  }

  /** A compact JWS (ES256) signed by the key service with its current key. */
  private async compact(typ: string, payload: Record<string, unknown>): Promise<string> {
    const { current } = await this.keys.signingKeys();
    const input = `${b64u({ alg: 'ES256', kid: current, typ })}.${b64u(payload)}`;
    const signature = await this.keys.sign(current, Buffer.from(input, 'ascii'));
    return `${input}.${signature.toString('base64url')}`;
  }

  /** The verification key for a token's key id; an unknown id refreshes the key list once (after a rotation). */
  private readonly keyFor = async (header: JWSHeaderParameters): Promise<Awaited<ReturnType<typeof importJWK>>> => {
    const kid = header.kid;
    if (typeof kid !== 'string' || header.alg !== 'ES256') throw new TokenRefused('invalid token');
    let jwk = (await this.keys.signingKeys()).jwks.find((k) => k.kid === kid);
    if (!jwk) jwk = (await this.keys.signingKeys(true)).jwks.find((k) => k.kid === kid);
    if (!jwk) throw new TokenRefused('invalid token');
    const key = JSON.stringify(jwk);
    if (!this.imported.has(key)) this.imported.set(key, importJWK(jwk, 'ES256'));
    return this.imported.get(key)!;
  };

  async issueScoped(c: ScopedClaims, now = new Date()): Promise<string> {
    const scope = c.resourceTypes.map((t) => `patient/${t}.rs`).join(' ');
    return this.compact('at+jwt', {
      iss: this.issuer, aud: this.fhirBase, sub: c.practitionerId, jti: c.jti, iat: Math.floor(now.getTime() / 1000), exp: Math.floor(c.expiresAt.getTime() / 1000),
      scope, patient: c.patient, purpose: c.purpose, client_id: c.clientId, ...(c.jkt ? { cnf: { jkt: c.jkt } } : {}),
    });
  }

  async verifyScoped(token: string, now = new Date()): Promise<ScopedClaims> {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.keyFor, { issuer: this.issuer, audience: this.fhirBase, typ: 'at+jwt', algorithms: ['ES256'], currentDate: now, requiredClaims: ['jti', 'sub', 'exp'] }));
    } catch (e) {
      // S11-19: without the key service the token cannot be checked; that does not make it invalid. Refused either way
      // (503, not 401), but a clinic does not drop an access that is still open.
      if (e instanceof KeyServiceError) throw e;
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
    return this.compact(typ, { ...body, iss: this.issuer, iat: Math.floor(now.getTime() / 1000) });
  }

  async verifySigned(typ: string, jws: string): Promise<Record<string, unknown>> {
    const { payload } = await jwtVerify(jws, this.keyFor, { issuer: this.issuer, typ, algorithms: ['ES256'] });
    return payload as Record<string, unknown>;
  }
}
