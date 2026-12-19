/**
 * Checks a diploma offline (Phase 9 week 7, P9-AC2, P9-F5; docs/phase-9/10): an SD-JWT VC presented without key
 * binding (the QR code the graduate shows), against a trust list the verifier fetched beforehand: the trusted issuers'
 * keys and credential types, and their status lists, each signed by its issuer.
 *
 * The checks follow `@civora/credentials` (RFC 9901 and SD-JWT VC; the Token Status List draft), restricted to the
 * diploma's profile: ES256 only, flat claims (no nested or array disclosures), a status reference always present, no
 * holder key (`cnf`): a credential bound to a key is checked online, through a wallet presentation. Nothing here
 * uses the network or Node: Web Crypto (`crypto.subtle`), `DecompressionStream`, `TextDecoder` and `atob` only, so the
 * employer's page runs this very code. The core's tests run it against diplomas signed in the HSM and compare it with
 * the core's own verification.
 */

export const TRUST_LIST_TYPE = 'civora-trust-list';
export const VC_TYP = 'dc+sd-jwt';
export const STATUS_LIST_TYP = 'statuslist+jwt';
/** Seconds of clock difference tolerated on exp and nbf, as the core does. */
export const CLOCK_SKEW = 60;
/** Larger inputs are refused before any work: a QR code holds at most 2,953 bytes. */
export const MAX_PRESENTATION = 8_192;
const MAX_STATUS_BYTES = 1 << 24;

export interface PublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
}

export interface TrustedIssuer {
  id: string;
  issuer: string;
  name: { ar: string; fr: string; en: string };
  simulated: boolean;
  keys: PublicJwk[];
  vct: string[];
}

export interface TrustList {
  type: typeof TRUST_LIST_TYPE;
  version: 1;
  /** Seconds since 1970, when the cell made the list. */
  issued_at: number;
  issuers: TrustedIssuer[];
  /** Status list URI → its signed token (typ statuslist+jwt). */
  status_lists: Record<string, string>;
}

export type Outcome = 'valid' | 'revoked' | 'suspended' | 'expired' | 'status-unavailable' | 'not-trusted' | 'invalid';

export interface OfflineResult {
  outcome: Outcome;
  /** Why, for invalid, not-trusted and status-unavailable (a code, not text). */
  reason?: string;
  /** Present once the issuer's signature is verified. */
  issuer?: { id: string; name: TrustedIssuer['name']; simulated: boolean };
  vct?: string;
  /** The disclosed claims only; present once the issuer's signature is verified. */
  claims?: Record<string, unknown>;
  expiresAt?: number;
  /** When the status list used was made, and until when it may be used. */
  statusAsOf?: number;
  statusUntil?: number;
  checkedAt: number;
}

class Refusal extends Error {
  constructor(readonly outcome: Outcome, readonly reason: string) {
    super(reason);
  }
}

const B64U = /^[A-Za-z0-9_-]*$/;
const NEVER_DISCLOSABLE = new Set(['iss', 'nbf', 'exp', 'iat', 'cnf', 'vct', 'vct#integrity', 'status', '_sd', '_sd_alg', '...']);

function fromB64u(s: string): Uint8Array<ArrayBuffer> {
  if (!B64U.test(s) || s.length % 4 === 1) throw new Refusal('invalid', 'malformed');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  if (toB64u(out) !== s) throw new Refusal('invalid', 'malformed'); // one encoding per value, as the core requires
  return out;
}

function toB64u(b: Uint8Array): string {
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const utf8 = (b: Uint8Array): string => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    throw new Refusal('invalid', 'malformed');
  }
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function jsonObject(b64: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(utf8(fromB64u(b64)));
  } catch (e) {
    if (e instanceof Refusal) throw e;
    throw new Refusal('invalid', 'malformed');
  }
  if (!isObject(v)) throw new Refusal('invalid', 'malformed');
  return v;
}

async function sha256b64u(ascii: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ascii));
  return toB64u(new Uint8Array(d));
}

/** A compact JWS signed with ES256 by this key: header and payload, or a refusal. */
async function verifyJws(jws: string, key: PublicJwk, typ: string): Promise<{ header: Record<string, unknown>; payload: Record<string, unknown> }> {
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Refusal('invalid', 'malformed');
  const header = jsonObject(parts[0]!);
  const payload = jsonObject(parts[1]!);
  if (header.alg !== 'ES256') throw new Refusal('invalid', 'algorithm');
  if (header.typ !== typ) throw new Refusal('invalid', 'malformed');
  const sig = fromB64u(parts[2]!);
  if (sig.length !== 64) throw new Refusal('invalid', 'signature');
  let k: CryptoKey;
  try {
    k = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: key.x, y: key.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch {
    throw new Refusal('not-trusted', 'issuer-key');
  }
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, sig, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Refusal('invalid', 'signature');
  return { header, payload };
}

/** The header without verifying it (to find the issuer and key first). */
function peekHeader(jws: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Refusal('invalid', 'malformed');
  return { header: jsonObject(parts[0]!), payload: jsonObject(parts[1]!) };
}

/** ZLIB data (RFC 1950), inflated within a size limit. */
async function inflate(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_STATUS_BYTES) throw new Error('too large');
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    throw new Refusal('status-unavailable', 'status-list-malformed');
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/** The status at idx in a verified status list token (index 0 in the least significant bits of the first byte). */
async function statusAt(payload: Record<string, unknown>, idx: number): Promise<number> {
  const sl = payload.status_list;
  if (!isObject(sl) || ![1, 2, 4, 8].includes(sl.bits as number) || typeof sl.lst !== 'string') throw new Refusal('status-unavailable', 'status-list-malformed');
  let raw: Uint8Array;
  try {
    raw = await inflate(fromB64u(sl.lst));
  } catch {
    throw new Refusal('status-unavailable', 'status-list-malformed');
  }
  const bits = sl.bits as number;
  const bit = idx * bits;
  if (bit >> 3 >= raw.length) throw new Refusal('status-unavailable', 'status-index');
  return (raw[bit >> 3]! >> (bit & 7)) & ((1 << bits) - 1);
}

/** A trust list as fetched (JSON), checked for its shape; null when it is not one. */
export function parseTrustList(v: unknown): TrustList | null {
  if (!isObject(v) || v.type !== TRUST_LIST_TYPE || v.version !== 1 || typeof v.issued_at !== 'number') return null;
  if (!Array.isArray(v.issuers) || v.issuers.length > 500 || !isObject(v.status_lists)) return null;
  const issuers: TrustedIssuer[] = [];
  for (const i of v.issuers) {
    if (!isObject(i) || typeof i.id !== 'string' || typeof i.issuer !== 'string' || !/^https:\/\//.test(i.issuer) || typeof i.simulated !== 'boolean') return null;
    const n = i.name;
    if (!isObject(n) || typeof n.ar !== 'string' || typeof n.fr !== 'string' || typeof n.en !== 'string') return null;
    if (!Array.isArray(i.vct) || !i.vct.every((x) => typeof x === 'string')) return null;
    if (!Array.isArray(i.keys) || i.keys.length < 1 || i.keys.length > 10) return null;
    const keys: PublicJwk[] = [];
    for (const k of i.keys) {
      if (!isObject(k) || k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string' || typeof k.kid !== 'string' || 'd' in k) return null;
      keys.push({ kty: 'EC', crv: 'P-256', x: k.x, y: k.y, kid: k.kid });
    }
    issuers.push({ id: i.id, issuer: i.issuer, name: { ar: n.ar, fr: n.fr, en: n.en }, simulated: i.simulated, keys, vct: [...(i.vct as string[])] });
  }
  const lists: Record<string, string> = {};
  for (const [uri, tok] of Object.entries(v.status_lists)) {
    if (!/^https:\/\//.test(uri) || typeof tok !== 'string' || tok.length > 4_000_000) return null;
    lists[uri] = tok;
  }
  return { type: TRUST_LIST_TYPE, version: 1, issued_at: v.issued_at, issuers, status_lists: lists };
}

/**
 * When the trust list's status information stops being usable: the earliest `exp` of its status lists (the time after
 * which an offline check says "status unavailable", Q9-7). Unsigned reading, for the page's notice only; every check
 * verifies the list it uses.
 */
export function statusUsableUntil(trust: TrustList): number | null {
  let min: number | null = null;
  for (const tok of Object.values(trust.status_lists)) {
    try {
      const exp = peekHeader(tok).payload.exp;
      if (typeof exp === 'number') min = min === null ? exp : Math.min(min, exp);
    } catch { /* a malformed list is refused when used */ }
  }
  return min;
}

/** Checks a presented diploma against the trust list, at `now` (seconds). Never throws. */
export async function verifyOffline(presentation: string, trust: TrustList, now: number = Math.floor(Date.now() / 1000)): Promise<OfflineResult> {
  const result: OfflineResult = { outcome: 'invalid', checkedAt: now };
  try {
    await check(typeof presentation === 'string' ? presentation.trim() : '', trust, now, result);
  } catch (e) {
    if (e instanceof Refusal) {
      result.outcome = e.outcome;
      result.reason = e.reason;
    } else {
      result.outcome = 'invalid';
      result.reason = 'malformed';
    }
  }
  return result;
}

async function check(text: string, trust: TrustList, now: number, out: OfflineResult): Promise<void> {
  if (text.length === 0 || text.length > MAX_PRESENTATION || !text.includes('~')) throw new Refusal('invalid', 'malformed');
  const parts = text.split('~');
  if (parts[parts.length - 1] !== '') throw new Refusal('invalid', 'key-binding'); // a key-bound presentation is checked online
  const jwt = parts[0]!;
  const disclosures = parts.slice(1, -1);
  if (disclosures.some((d) => d === '')) throw new Refusal('invalid', 'malformed');

  // 1. The issuer: trusted by the list, for this type, with this key.
  const peek = peekHeader(jwt);
  const issuer = trust.issuers.find((i) => i.issuer === peek.payload.iss);
  if (!issuer) throw new Refusal('not-trusted', 'issuer');
  if (typeof peek.payload.vct !== 'string' || !issuer.vct.includes(peek.payload.vct)) throw new Refusal('not-trusted', 'type');
  const key = issuer.keys.find((k) => k.kid === peek.header.kid);
  if (!key) throw new Refusal('not-trusted', 'issuer-key');

  // 2. The issuer's signature.
  const { payload } = await verifyJws(jwt, key, VC_TYP);
  if (payload._sd_alg !== undefined && payload._sd_alg !== 'sha-256') throw new Refusal('invalid', 'malformed');
  if ('cnf' in payload) throw new Refusal('invalid', 'key-binding');

  // 3. The disclosures: each once, each referenced by the signed digests, none for a claim that may not be disclosed.
  const digests = payload._sd;
  if (digests !== undefined && (!Array.isArray(digests) || !digests.every((d) => typeof d === 'string'))) throw new Refusal('invalid', 'malformed');
  const signed = new Set(digests as string[] | undefined ?? []);
  if (signed.size !== ((digests as string[] | undefined)?.length ?? 0)) throw new Refusal('invalid', 'malformed');
  const claims: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k === '_sd' || k === '_sd_alg') continue;
    if (isObject(v) && '_sd' in v && k !== 'status') throw new Refusal('invalid', 'malformed'); // nested disclosures: not the diploma profile
    claims[k] = v;
  }
  const seen = new Set<string>();
  const disclosed: Record<string, unknown> = {};
  for (const enc of disclosures) {
    const digest = await sha256b64u(enc);
    if (seen.has(digest) || !signed.has(digest)) throw new Refusal('invalid', 'disclosure');
    seen.add(digest);
    let arr: unknown;
    try {
      arr = JSON.parse(utf8(fromB64u(enc)));
    } catch {
      throw new Refusal('invalid', 'disclosure');
    }
    if (!Array.isArray(arr) || arr.length !== 3 || typeof arr[0] !== 'string' || typeof arr[1] !== 'string') throw new Refusal('invalid', 'disclosure');
    const name = arr[1];
    if (NEVER_DISCLOSABLE.has(name) || name in claims || name in disclosed) throw new Refusal('invalid', 'disclosure');
    disclosed[name] = arr[2];
  }

  // 4. Expiry.
  const exp = payload.exp;
  if (typeof exp !== 'number' || typeof payload.iss !== 'string') throw new Refusal('invalid', 'malformed');
  if (typeof payload.nbf === 'number' && now + CLOCK_SKEW < payload.nbf) throw new Refusal('invalid', 'not-yet-valid');
  out.issuer = { id: issuer.id, name: issuer.name, simulated: issuer.simulated };
  out.vct = payload.vct as string;
  out.claims = disclosed;
  out.expiresAt = exp;
  if (now > exp + CLOCK_SKEW) throw new Refusal('expired', 'expired');

  // 5. The status, from the list kept beforehand (signed by the same issuer, for this URI, still within its exp).
  const st = payload.status;
  const ref = isObject(st) ? st.status_list : undefined;
  if (!isObject(ref) || !Number.isInteger(ref.idx) || (ref.idx as number) < 0 || typeof ref.uri !== 'string') throw new Refusal('invalid', 'malformed');
  const token = trust.status_lists[ref.uri];
  if (!token) throw new Refusal('status-unavailable', 'status-list-missing');
  const listKey = issuer.keys.find((k) => k.kid === peekHeader(token).header.kid);
  if (!listKey) throw new Refusal('status-unavailable', 'status-list-key');
  let list: Record<string, unknown>;
  try {
    list = (await verifyJws(token, listKey, STATUS_LIST_TYP)).payload;
  } catch {
    throw new Refusal('status-unavailable', 'status-list-signature');
  }
  if (list.sub !== ref.uri) throw new Refusal('status-unavailable', 'status-list-uri');
  if (typeof list.iat === 'number') out.statusAsOf = list.iat;
  if (typeof list.exp === 'number') out.statusUntil = list.exp;
  if (typeof list.exp !== 'number' || now > list.exp) throw new Refusal('status-unavailable', 'status-list-expired');
  const status = await statusAt(list, ref.idx as number);
  if (status === 1) throw new Refusal('revoked', 'revoked');
  if (status === 2) throw new Refusal('suspended', 'suspended');
  if (status !== 0) throw new Refusal('revoked', 'not-valid');
  out.outcome = 'valid';
}
