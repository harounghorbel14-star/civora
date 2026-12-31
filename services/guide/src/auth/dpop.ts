import { createHash } from 'node:crypto';
import { calculateJwkThumbprint, decodeProtectedHeader, EmbeddedJWK, type JWK, jwtVerify } from 'jose';

/**
 * DPoP (RFC 9449) for the admin routes (work package 8b): a staff token bound to a key is accepted only with a fresh,
 * single-use proof signed by that key, made for this method and URL and naming this token. The same checks as the core's
 * and the health bridge's, written again here: guide-ai shares no code with them (ADR-001).
 */
export class DpopError extends Error {}

const ALGORITHMS = ['ES256', 'ES384', 'PS256', 'RS256', 'EdDSA'];
export const PROOF_MAX_AGE_SECONDS = 60;
const b64sha256 = (s: string): string => createHash('sha256').update(s, 'ascii').digest('base64url');

export interface ProofCheck {
  proof: string;
  method: string;
  /** The URLs this request may have been made for (each public base URL followed by the path). */
  urls: string[];
  accessToken: string;
  jkt: string;
  /** Records the proof's identifier (a SHA-256) for ttlSeconds; false when it was already recorded. */
  claimJti(digest: Buffer, ttlSeconds: number): Promise<boolean>;
  now?: number;
}

export async function verifyDpopProof(c: ProofCheck): Promise<void> {
  if (!/^[A-Za-z0-9._-]{20,4096}$/.test(c.proof)) throw new DpopError('malformed proof');
  let header;
  try {
    header = decodeProtectedHeader(c.proof);
  } catch {
    throw new DpopError('malformed proof');
  }
  const jwk = header.jwk as JWK | undefined;
  if (!jwk || 'd' in jwk || 'p' in jwk || 'k' in jwk) throw new DpopError('the proof must carry a public key');
  let payload;
  try {
    ({ payload } = await jwtVerify(c.proof, EmbeddedJWK, { typ: 'dpop+jwt', algorithms: ALGORITHMS }));
  } catch {
    throw new DpopError('invalid proof signature');
  }
  if ((await calculateJwkThumbprint(jwk, 'sha256')) !== c.jkt) throw new DpopError('the proof key is not the key the token is bound to');
  if (payload.htm !== c.method) throw new DpopError('proof made for another method');
  const htu = typeof payload.htu === 'string' ? payload.htu.split(/[?#]/)[0] : '';
  if (!htu || !c.urls.includes(htu)) throw new DpopError('proof made for another URL');
  const now = Math.floor((c.now ?? Date.now()) / 1000);
  if (typeof payload.iat !== 'number' || Math.abs(now - payload.iat) > PROOF_MAX_AGE_SECONDS) throw new DpopError('proof too old or from the future');
  if (payload.ath !== b64sha256(c.accessToken)) throw new DpopError('proof made for another token');
  if (typeof payload.jti !== 'string' || payload.jti.length < 8 || payload.jti.length > 256) throw new DpopError('proof without a valid identifier');
  const digest = createHash('sha256').update(`dpop\0${c.jkt}\0${payload.jti}`, 'utf8').digest();
  if (!(await c.claimJti(digest, 2 * PROOF_MAX_AGE_SECONDS))) throw new DpopError('proof already used');
}
