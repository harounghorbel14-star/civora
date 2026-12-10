import { createHmac, createPublicKey, hkdfSync, type KeyObject, sign as signData } from 'node:crypto';
import { exportJWK, type JWK } from 'jose';
import { openField, sealField } from '../field-crypto';

/**
 * The health key service (finding S7-3; ADR-012: health keys are separate from the core's). The bridge never needs the
 * key material itself, only these operations:
 *   - ES256 signatures: consent receipts, scoped FHIR tokens, access-log checkpoints (P7-C5);
 *   - field encryption bound to a row and column: the emergency justification and the review note;
 *   - a keyed hash of the patient code (finding PR-6): the code is never stored in clear.
 * In the health cluster the operations run in the health OpenBao's Transit engine (OpenBaoKeys): the keys are generated
 * there, are not exportable, and every use is in its audit log. LocalKeys (key files) exists for unit and database tests
 * and for a developer without the cluster; the configuration refuses it outside dev and test.
 */
export interface SigningKeys {
  /** The key id that signs now. */
  current: string;
  /** Every public key still accepted, with its key id (published at /.well-known/jwks.json). */
  jwks: JWK[];
}

export interface KeyService {
  readonly kind: 'local-files' | 'openbao-transit';
  /** The signing keys; `refresh` skips a cache (a token names a key id not seen yet, after a rotation). */
  signingKeys(refresh?: boolean): Promise<SigningKeys>;
  /** ES256 over `data` with the key `kid`: the raw 64-byte r||s signature (JWS form). */
  sign(kid: string, data: Buffer): Promise<Buffer>;
  /** Encrypts `plain`; `context` (table.column:row id) binds the result to its place: elsewhere it does not decrypt. */
  seal(plain: string, context: string): Promise<Buffer>;
  open(sealed: Buffer, context: string): Promise<string>;
  /** HMAC-SHA-256 of a patient code, 64 hex characters: deterministic, so it is the lookup key. */
  codeHash(code: string): Promise<string>;
  /** Throws when the service cannot be used (readiness). */
  check(): Promise<void>;
}

export class LocalKeys implements KeyService {
  readonly kind = 'local-files' as const;
  private readonly codeKey: Buffer;
  private readonly jwk: Promise<JWK>;

  constructor(private readonly signingKey: KeyObject, private readonly kid: string, private readonly fieldKey: Buffer) {
    if (fieldKey.length !== 32) throw new Error('field key: 32 bytes');
    // The code key is derived, so that the field key itself is never used as an HMAC key.
    this.codeKey = Buffer.from(hkdfSync('sha256', fieldKey, Buffer.alloc(0), 'civora-health patient-code', 32));
    this.jwk = exportJWK(createPublicKey(signingKey)).then((j) => ({ ...j, kid, alg: 'ES256', use: 'sig' }));
  }

  async signingKeys(): Promise<SigningKeys> {
    return { current: this.kid, jwks: [await this.jwk] };
  }

  async sign(kid: string, data: Buffer): Promise<Buffer> {
    if (kid !== this.kid) throw new Error(`unknown signing key ${kid}`);
    return signData('sha256', data, { key: this.signingKey, dsaEncoding: 'ieee-p1363' });
  }

  async seal(plain: string, context: string): Promise<Buffer> {
    return sealField(this.fieldKey, plain, context);
  }

  async open(sealed: Buffer, context: string): Promise<string> {
    return openField(this.fieldKey, sealed, context);
  }

  async codeHash(code: string): Promise<string> {
    return createHmac('sha256', this.codeKey).update(code, 'utf8').digest('hex');
  }

  async check(): Promise<void> {}
}
