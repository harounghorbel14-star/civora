import { createHash, createHmac, createPublicKey, hkdfSync, type KeyObject, sign as signData } from 'node:crypto';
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
  /**
   * Re-encrypts a sealed value with the current version of the field key, after a rotation (runbook R-2): the new
   * value, or null when it is already sealed with the current version. The plaintext never leaves the key service.
   */
  rewrap(sealed: Buffer, context: string): Promise<{ sealed: Buffer; from: string; to: string } | null>;
  /** HMAC-SHA-256 of a patient code, 64 hex characters: deterministic, so it is the lookup key. */
  codeHash(code: string): Promise<string>;
  /** The version of the code key that codeHash uses (a stored digest records it, so that a rotation is noticed). */
  readonly codeKeyVersion: number;
  /** Throws when the service cannot be used (readiness). */
  check(): Promise<void>;
}

export interface LocalKeyOptions {
  /** Field keys of earlier versions: still opened, and rewrapped to the current key (dev and test rotation). */
  previousFieldKeys?: Buffer[];
  /** The code key's version; each version derives a different key from the field key. */
  codeKeyVersion?: number;
}

/** A local field key's label: `local:` and the start of its SHA-256 (never the key). */
const localLabel = (key: Buffer): string => `local:${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;

export class LocalKeys implements KeyService {
  readonly kind = 'local-files' as const;
  readonly codeKeyVersion: number;
  private readonly codeKey: Buffer;
  private readonly jwk: Promise<JWK>;
  private readonly previous: Buffer[];

  constructor(private readonly signingKey: KeyObject, private readonly kid: string, private readonly fieldKey: Buffer, o: LocalKeyOptions = {}) {
    if (fieldKey.length !== 32 || (o.previousFieldKeys ?? []).some((k) => k.length !== 32)) throw new Error('field key: 32 bytes');
    this.previous = o.previousFieldKeys ?? [];
    this.codeKeyVersion = o.codeKeyVersion ?? 1;
    // The code key is derived, so that the field key itself is never used as an HMAC key. Version 1 keeps the info
    // string it always had; each later version derives another key.
    const info = this.codeKeyVersion === 1 ? 'civora-health patient-code' : `civora-health patient-code v${this.codeKeyVersion}`;
    this.codeKey = Buffer.from(hkdfSync('sha256', fieldKey, Buffer.alloc(0), info, 32));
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

  /** The key that opens `sealed` (the current one first) and the plaintext; throws when none does. */
  private openWith(sealed: Buffer, context: string): { key: Buffer; plain: string } {
    let last: unknown;
    for (const key of [this.fieldKey, ...this.previous]) {
      try {
        return { key, plain: openField(key, sealed, context) };
      } catch (e) {
        last = e;
      }
    }
    throw last;
  }

  async open(sealed: Buffer, context: string): Promise<string> {
    return this.openWith(sealed, context).plain;
  }

  async rewrap(sealed: Buffer, context: string): Promise<{ sealed: Buffer; from: string; to: string } | null> {
    const { key, plain } = this.openWith(sealed, context);
    if (key === this.fieldKey) return null;
    return { sealed: sealField(this.fieldKey, plain, context), from: localLabel(key), to: localLabel(this.fieldKey) };
  }

  async codeHash(code: string): Promise<string> {
    return createHmac('sha256', this.codeKey).update(code, 'utf8').digest('hex');
  }

  async check(): Promise<void> {}
}
