import { createPublicKey } from 'node:crypto';
import { exportJWK, type JWK } from 'jose';
import type { KeyService, SigningKeys } from './key-service';

/**
 * The health key service on the health OpenBao's Transit engine (finding S7-3). The bridge signs in with AppRole and
 * holds only a short-lived token; its policy allows these operations on these three keys and nothing else (no export,
 * no key read beyond the public half, no other mount). The keys are generated inside OpenBao and are not exportable.
 *   health-signing  ecdsa-p256   receipts, scoped tokens, checkpoints; key id `health-signing-v<version>`
 *   health-field    aes256-gcm96 with key derivation: the context (table.column:row id) derives the key, so a value
 *                   moved to another row or column does not decrypt
 *   health-code     hmac         the patient code's lookup hash, at a pinned key version (rotation: see docs/phase-7/08)
 * After a rotation of health-field, the rewrap tool (src/tools/rewrap-fields.ts) rewraps the sealed columns with an
 * AppRole of its own (policy health-rewrap: transit/rewrap/health-field only).
 * Sealed field format: version byte 2, then the Transit ciphertext (`vault:v<n>:...`, UTF-8).
 */
export interface OpenBaoSettings {
  addr: string;
  roleId: string;
  secretId: string;
  mount: string;
  signingKey: string;
  fieldKey: string;
  codeKey: string;
  codeKeyVersion: number;
}

/** The key service refused, or (status 0) did not answer: unreachable, or not within the time limit. */
export class KeyServiceError extends Error {
  constructor(readonly status: number, what: string, cause?: string) {
    super(status ? `key service: ${what} answered ${status}` : `key service: ${what} had no answer (${cause ?? 'unreachable'})`);
  }
}

const SEALED_TRANSIT = 2;
const KEYS_TTL_MS = 60_000;
/** How long a call may take. */
const LIMIT_MS = 5_000;
/**
 * After a call that got no answer and was slow to fail, the next ones are refused at once for this long (S11-19): one
 * request asks several times, and each person would wait LIMIT_MS for each. A quick refusal costs nothing: asked again.
 */
const SLOW_MS = 1_000;
const PAUSE_MS = 5_000;
const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64');

/** `vault:v<n>:<payload>` → [n, payload]. */
function parseTransit(value: unknown, what: string): [number, string] {
  const m = typeof value === 'string' ? /^vault:v([1-9][0-9]{0,5}):([A-Za-z0-9+/=_-]+)$/.exec(value) : null;
  if (!m) throw new Error(`key service: unexpected ${what}`);
  return [Number(m[1]), m[2]!];
}

export class OpenBaoKeys implements KeyService {
  readonly kind = 'openbao-transit' as const;
  private token: { value: string; renewAt: number } | null = null;
  private loggingIn: Promise<string> | null = null;
  private keys: { at: number; value: SigningKeys } | null = null;
  private awayUntil = 0;

  constructor(private readonly s: OpenBaoSettings, private readonly fetchImpl: typeof fetch = fetch, private readonly clock: () => number = Date.now) {
    this.s = { ...s, addr: s.addr.replace(/\/+$/, '') };
  }

  private async raw(method: string, path: string, body: unknown, token: string | null): Promise<Record<string, any>> {
    // No answer is the key service's own error too (finding S11-19): the API then answers 503 and counts the dependency,
    // and nobody takes "cannot be checked now" for "not valid".
    const from = this.clock();
    if (from < this.awayUntil) throw new KeyServiceError(0, `${method} ${path}`, 'not asked: no answer a moment ago');
    const away = (e: unknown): never => {
      const now = this.clock();
      if (now - from >= SLOW_MS) this.awayUntil = now + PAUSE_MS;
      throw new KeyServiceError(0, `${method} ${path}`, e instanceof Error && e.name === 'TimeoutError' ? 'time limit' : 'unreachable');
    };
    const res = await this.fetchImpl(`${this.s.addr}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { 'x-vault-token': token } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(LIMIT_MS),
    }).catch(away);
    // The path names the operation and the key, never a value; the body of an error is not kept.
    if (!res.ok) throw new KeyServiceError(res.status, `${method} ${path}`);
    return (await res.json().catch(away)) as Record<string, any>;
  }

  private async tokenValue(): Promise<string> {
    if (this.token && this.clock() < this.token.renewAt) return this.token.value;
    this.loggingIn ??= (async () => {
      const r = await this.raw('POST', '/v1/auth/approle/login', { role_id: this.s.roleId, secret_id: this.s.secretId }, null);
      const value = r.auth?.client_token;
      const lease = Number(r.auth?.lease_duration ?? 0);
      if (typeof value !== 'string' || !value) throw new Error('key service: no token from the AppRole login');
      // Sign in again at three quarters of the token's life (at least 30 s), before it expires.
      this.token = { value, renewAt: this.clock() + Math.max(30, Math.floor(lease * 0.75)) * 1000 };
      return value;
    })().finally(() => {
      this.loggingIn = null;
    });
    return this.loggingIn;
  }

  /** One call with the bridge's token; a 403 (token expired or revoked) signs in again once. */
  private async call(method: string, path: string, body?: unknown): Promise<Record<string, any>> {
    try {
      return await this.raw(method, path, body, await this.tokenValue());
    } catch (e) {
      if (!(e instanceof KeyServiceError) || e.status !== 403) throw e;
      this.token = null;
      return this.raw(method, path, body, await this.tokenValue());
    }
  }

  private kid(version: number): string {
    return `${this.s.signingKey}-v${version}`;
  }

  async signingKeys(refresh = false): Promise<SigningKeys> {
    if (!refresh && this.keys && this.clock() - this.keys.at < KEYS_TTL_MS) return this.keys.value;
    const d = (await this.call('GET', `/v1/${this.s.mount}/keys/${this.s.signingKey}`)).data ?? {};
    // Refuse a key that could leave the key service: a bridge never runs on an exportable signing key.
    if (d.type !== 'ecdsa-p256' || d.exportable !== false || d.allow_plaintext_backup !== false) throw new Error('key service: the signing key must be ecdsa-p256 and not exportable');
    const latest = Number(d.latest_version);
    const min = Math.max(1, Number(d.min_decryption_version ?? 1), Number(d.min_available_version ?? 0));
    const jwks: JWK[] = [];
    for (const [v, k] of Object.entries((d.keys ?? {}) as Record<string, { public_key?: string }>)) {
      const version = Number(v);
      if (!Number.isInteger(version) || version < min || typeof k.public_key !== 'string') continue;
      jwks.push({ ...(await exportJWK(createPublicKey(k.public_key))), kid: this.kid(version), alg: 'ES256', use: 'sig' });
    }
    if (!Number.isInteger(latest) || !jwks.some((j) => j.kid === this.kid(latest))) throw new Error('key service: no current signing key');
    const value = { current: this.kid(latest), jwks: jwks.sort((a, b) => String(a.kid).localeCompare(String(b.kid))) };
    this.keys = { at: this.clock(), value };
    return value;
  }

  async sign(kid: string, data: Buffer): Promise<Buffer> {
    const m = new RegExp(`^${this.s.signingKey}-v([1-9][0-9]*)$`).exec(kid);
    if (!m) throw new Error(`unknown signing key ${kid}`);
    const version = Number(m[1]);
    const d = (await this.call('POST', `/v1/${this.s.mount}/sign/${this.s.signingKey}`, {
      input: b64(data), hash_algorithm: 'sha2-256', marshaling_algorithm: 'jws', key_version: version,
    })).data ?? {};
    const [v, sig] = parseTransit(d.signature, 'signature');
    const raw = Buffer.from(sig, 'base64url');
    if (v !== version || raw.length !== 64) throw new Error('key service: unexpected signature');
    return raw;
  }

  async seal(plain: string, context: string): Promise<Buffer> {
    const d = (await this.call('POST', `/v1/${this.s.mount}/encrypt/${this.s.fieldKey}`, { plaintext: b64(plain), context: b64(context) })).data ?? {};
    parseTransit(d.ciphertext, 'ciphertext');
    return Buffer.concat([Buffer.from([SEALED_TRANSIT]), Buffer.from(d.ciphertext as string, 'utf8')]);
  }

  async open(sealed: Buffer, context: string): Promise<string> {
    if (sealed.length < 12 || sealed[0] !== SEALED_TRANSIT) throw new Error('sealed field: unknown format');
    const ciphertext = sealed.subarray(1).toString('utf8');
    parseTransit(ciphertext, 'ciphertext');
    const d = (await this.call('POST', `/v1/${this.s.mount}/decrypt/${this.s.fieldKey}`, { ciphertext, context: b64(context) })).data ?? {};
    if (typeof d.plaintext !== 'string') throw new Error('key service: unexpected plaintext');
    return Buffer.from(d.plaintext, 'base64').toString('utf8');
  }

  /**
   * Transit `rewrap`: the ciphertext is decrypted and encrypted again with the latest key version inside OpenBao. The
   * bridge's own policy does not allow it: the rewrap tool runs with an AppRole that may rewrap and do nothing else.
   */
  async rewrap(sealed: Buffer, context: string): Promise<{ sealed: Buffer; from: string; to: string } | null> {
    if (sealed.length < 12 || sealed[0] !== SEALED_TRANSIT) throw new Error('sealed field: unknown format');
    const ciphertext = sealed.subarray(1).toString('utf8');
    const [from] = parseTransit(ciphertext, 'ciphertext');
    const d = (await this.call('POST', `/v1/${this.s.mount}/rewrap/${this.s.fieldKey}`, { ciphertext, context: b64(context) })).data ?? {};
    const [to] = parseTransit(d.ciphertext, 'ciphertext');
    if (to < from) throw new Error('key service: unexpected rewrap');
    if (to === from) return null;
    return { sealed: Buffer.concat([Buffer.from([SEALED_TRANSIT]), Buffer.from(d.ciphertext as string, 'utf8')]), from: `transit:v${from}`, to: `transit:v${to}` };
  }

  get codeKeyVersion(): number {
    return this.s.codeKeyVersion;
  }

  async codeHash(code: string): Promise<string> {
    const d = (await this.call('POST', `/v1/${this.s.mount}/hmac/${this.s.codeKey}`, { input: b64(code), algorithm: 'sha2-256', key_version: this.s.codeKeyVersion })).data ?? {};
    const [v, mac] = parseTransit(d.hmac, 'hmac');
    const raw = Buffer.from(mac, 'base64');
    if (v !== this.s.codeKeyVersion || raw.length !== 32) throw new Error('key service: unexpected hmac');
    return raw.toString('hex');
  }

  async check(): Promise<void> {
    await this.signingKeys();
  }
}
