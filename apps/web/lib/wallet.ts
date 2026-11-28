import { qrSvg } from '@civora/qr';
import type { Lang } from './locales';

/**
 * The wallet pages of the web app (Phase 4; doc phase-4/09): what the core answers, checked before it is shown, and
 * the QR codes, drawn on the server (no script). Nothing here holds a credential: the wallet is the holder's phone.
 */

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const CONFIG_ID = /^[a-z0-9][a-z0-9-]{1,80}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const nameIn = (display: unknown, lang: Lang): string | null => {
  if (!Array.isArray(display)) return null;
  const pick = (l: string) => display.find((d) => isObj(d) && d.locale === l && typeof d.name === 'string') as { name: string } | undefined;
  return (pick(lang) ?? pick('en') ?? null)?.name ?? null;
};

/** A credential a citizen can add to their wallet: from the issuer's OpenID4VCI metadata (public). */
export interface Offerable { slug: string; configId: string; name: string; issuer: string }

export function offerables(slug: string, meta: unknown, lang: Lang): Offerable[] {
  if (!SLUG.test(slug) || !isObj(meta) || !isObj(meta.credential_configurations_supported)) return [];
  const issuer = nameIn(meta.display, lang) ?? slug;
  return Object.entries(meta.credential_configurations_supported).flatMap(([configId, c]) => {
    if (!CONFIG_ID.test(configId) || !isObj(c) || c.format !== 'dc+sd-jwt') return [];
    const name = nameIn(isObj(c.credential_metadata) ? c.credential_metadata.display : undefined, lang);
    return name ? [{ slug, configId, name, issuer }] : [];
  });
}

/** The offer the core made (P4-F1): the URI for the QR code and the transaction code, which never goes in the QR. */
export interface Offer { offerUri: string; txCode: string; expiresAt: string }

export function offerOf(body: unknown): Offer | null {
  if (!isObj(body)) return null;
  const { offer_uri: offerUri, tx_code: txCode, expires_at: expiresAt } = body;
  if (typeof offerUri !== 'string' || !offerUri.startsWith('openid-credential-offer://?credential_offer=') || offerUri.length > 2000) return null;
  if (typeof txCode !== 'string' || !/^[0-9]{6}$/.test(txCode)) return null;
  let offer: unknown;
  try { offer = JSON.parse(decodeURIComponent(offerUri.slice('openid-credential-offer://?credential_offer='.length))); } catch { return null; }
  if (!isObj(offer) || JSON.stringify(offer).includes(`"${txCode}"`)) return null; // the transaction code never travels with the offer
  if (typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) return null;
  return { offerUri, txCode, expiresAt };
}

/** QR code of a credential offer; anything else is refused (only offers and presentation requests become QR codes). */
export function offerQr(offerUri: string, label: string): string {
  if (!offerUri.startsWith('openid-credential-offer://')) throw new Error('not a credential offer');
  return qrSvg(offerUri, { label, ecc: 'M' });
}

/** A credential issued to the person (GET /v1/wallet/issued): no claim value. */
export interface Issued { id: string; vct: string; issuer: string; status: 'valid' | 'suspended' | 'revoked'; reason: string | null; issuedAt: string; expiresAt: string }

export function issuedOf(body: unknown): Issued[] {
  if (!Array.isArray(body)) return [];
  return body.flatMap((e) => {
    if (!isObj(e) || typeof e.id !== 'string' || !UUID.test(e.id) || typeof e.vct !== 'string' || typeof e.issuer !== 'string') return [];
    if (e.status !== 'valid' && e.status !== 'suspended' && e.status !== 'revoked') return [];
    if (typeof e.issued_at !== 'string' || typeof e.expires_at !== 'string') return [];
    return [{ id: e.id, vct: e.vct, issuer: e.issuer, status: e.status, reason: typeof e.status_reason === 'string' ? e.status_reason : null, issuedAt: e.issued_at, expiresAt: e.expires_at }];
  });
}

/** Reasons a holder may give to revoke (the core accepts these two only). */
export const HOLDER_REASONS = ['lost-device', 'holder-request'] as const;

/** QR code of a presentation request (P4-F3): only openid4vp:// with a client_id and a request_uri, nothing else. */
export function requestQr(authorizationRequest: string, label: string): string {
  let u: URL;
  try { u = new URL(authorizationRequest); } catch { throw new Error('not a presentation request'); }
  if (u.protocol !== 'openid4vp:' || !u.searchParams.get('client_id') || !/^https:\/\//.test(u.searchParams.get('request_uri') ?? '')) throw new Error('not a presentation request');
  if ([...u.searchParams.keys()].some((k) => k !== 'client_id' && k !== 'request_uri')) throw new Error('a presentation request QR holds client_id and request_uri only (P4-SEC4)');
  return qrSvg(authorizationRequest, { label, ecc: 'M' });
}

/** The verifier's outcome (GET /v1/oid4vp/requests/{id}, POST /v1/verify). Claims come once. */
export type Outcome =
  | { status: 'pending' } | { status: 'expired' }
  | { status: 'rejected'; reason: string }
  | { status: 'accepted'; claims: [string, string][] | null };

const REASONS = new Set(['revoked', 'suspended', 'expired', 'not-yet-valid', 'signature', 'malformed', 'key-binding', 'wrong-type', 'issuer-untrusted', 'missing-claims', 'status-unavailable']);

/** Claims as rows (`address/locality`, value), one level deep, as the verifier asked them. */
function rows(claims: unknown): [string, string][] | null {
  if (!isObj(claims)) return null;
  const out: [string, string][] = [];
  for (const [k, v] of Object.entries(claims)) {
    if (isObj(v)) for (const [k2, v2] of Object.entries(v)) out.push([`${k}/${k2}`, String(v2)]);
    else out.push([k, String(v)]);
  }
  return out;
}

export function outcomeOf(body: unknown): Outcome | null {
  if (!isObj(body)) return null;
  switch (body.status) {
    case 'pending': return { status: 'pending' };
    case 'expired': return { status: 'expired' };
    case 'rejected': return { status: 'rejected', reason: typeof body.reason === 'string' && REASONS.has(body.reason) ? body.reason : 'malformed' };
    case 'accepted': return { status: 'accepted', claims: rows(body.claims) };
    default: return null;
  }
}

/**
 * What a QR scanner typed into the form (P4-F3): a presentation, as text. Whitespace a scanner adds is dropped; anything
 * that is not an SD-JWT presentation's alphabet is refused before it reaches the core.
 */
export function scannedPresentation(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.replace(/\s+/g, '');
  if (s.length < 20 || s.length > 32_768 || !/^[A-Za-z0-9_\-.~]+$/.test(s) || !s.includes('~')) return null;
  return s;
}

/** A presentation request created by this staff member (kept in the session, never in a URL). */
export function requestOf(body: unknown): { id: string; authorizationRequest: string; expiresAt: string } | null {
  if (!isObj(body) || typeof body.request_id !== 'string' || !UUID.test(body.request_id)) return null;
  if (typeof body.authorization_request !== 'string' || !body.authorization_request.startsWith('openid4vp://')) return null;
  return { id: body.request_id, authorizationRequest: body.authorization_request, expiresAt: typeof body.expires_at === 'string' ? body.expires_at : '' };
}

/** What the verifier may ask (its registry entry): types and claim paths. */
export function verifierAllowed(body: unknown): { vct: string[]; claims: string[] } | null {
  if (!isObj(body) || !isObj(body.allowed)) return null;
  const { vct, claims } = body.allowed;
  if (!Array.isArray(vct) || !Array.isArray(claims)) return null;
  return { vct: vct.filter((x): x is string => typeof x === 'string'), claims: claims.filter((x): x is string => typeof x === 'string' && /^[a-z][a-z0-9_]*(\/[a-z][a-z0-9_]*)?$/.test(x)) };
}
