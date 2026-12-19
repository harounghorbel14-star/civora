import { CAPACITY, qrSvg } from '@civora/qr';
import { DIPLOMA_COLUMNS, UUID } from './diplomas';

/**
 * Phase 9 week 7 (P9-F5, P9-D4; docs/phase-9/10): what the graduate's diploma page and the public check page read from
 * the core, and what they show. Every value is read defensively: an answer that does not fit is treated as no answer.
 */
export const LINK_DAYS = [1, 7, 30, 90] as const;
export const DEFAULT_LINK_DAYS = 30;
/** The claims a graduate may show; the order of the form. */
export const SHAREABLE = DIPLOMA_COLUMNS;
/** What a link shows unless the graduate changes it: the degree, not the person's birth date or the diploma's number. */
export const DEFAULT_SHOWN = ['given_name', 'family_name', 'degree_level', 'degree_title', 'field_of_study', 'award_date'] as const;
/** The 43-character token of a link (256 bits, base64url). */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** The longest presentation the QR code holds at error correction L (version 40, byte mode). */
export const QR_MAX = CAPACITY.L;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const iso = (v: unknown): string | null => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
const claimList = (v: unknown): string[] | null =>
  Array.isArray(v) && v.length <= 9 && v.every((c) => typeof c === 'string' && (SHAREABLE as readonly string[]).includes(c)) ? (v as string[]) : null;

/** The claims chosen in the share form, in the form's order; null when none or one that is not a diploma claim. */
export function chosenClaims(values: unknown[]): string[] | null {
  const picked = new Set(values.filter((v): v is string => typeof v === 'string'));
  if (picked.size === 0 || [...picked].some((c) => !(SHAREABLE as readonly string[]).includes(c))) return null;
  return SHAREABLE.filter((c) => picked.has(c));
}

export function daysOf(v: unknown): number | null {
  const n = typeof v === 'string' && /^[0-9]{1,2}$/.test(v) ? Number(v) : NaN;
  return (LINK_DAYS as readonly number[]).includes(n) ? n : null;
}

/** The core's answer to a new link: the token (shown once) and the link's id, claims and end. */
export function sharedOf(body: unknown): { id: string; token: string; claims: string[]; expiresAt: string } | null {
  if (!isObj(body) || !isObj(body.link) || typeof body.token !== 'string' || !LINK_TOKEN.test(body.token)) return null;
  const id = typeof body.link.id === 'string' && UUID.test(body.link.id) ? body.link.id : null;
  const claims = claimList(body.link.claims);
  const expiresAt = iso(body.link.expiresAt);
  return id && claims && expiresAt ? { id, token: body.token, claims, expiresAt } : null;
}

/** The address of a link's page on this site (the token is in the path; the page sends no referrer). */
export function verifyUrl(origin: string, lang: string, token: string): string {
  if (!LINK_TOKEN.test(token)) throw new Error('not a link token');
  return `${origin.replace(/\/+$/, '')}/${lang}/verify/${token}`;
}

export interface DiplomaLink { id: string; claims: string[]; state: 'open' | 'stopped' | 'expired'; createdAt: string; expiresAt: string; checks: number; lastCheck: string | null }
export function linksOf(body: unknown): DiplomaLink[] {
  if (!isObj(body) || !Array.isArray(body.links)) return [];
  return body.links.flatMap((l): DiplomaLink[] => {
    if (!isObj(l) || typeof l.id !== 'string' || !UUID.test(l.id)) return [];
    const claims = claimList(l.claims), createdAt = iso(l.createdAt), expiresAt = iso(l.expiresAt);
    if (!claims || !createdAt || !expiresAt || !['open', 'stopped', 'expired'].includes(l.state as string)) return [];
    return [{ id: l.id, claims, state: l.state as DiplomaLink['state'], createdAt, expiresAt, checks: Number.isInteger(l.checks) ? (l.checks as number) : 0, lastCheck: iso(l.lastCheck) }];
  });
}

export type CheckOutcome = 'valid' | 'suspended' | 'revoked' | 'expired';
export interface DiplomaCheck { at: string; channel: 'link' | 'wallet'; outcome: CheckOutcome; verifier: { id: string; name: Record<string, string> } | null }
export function checksOf(body: unknown): DiplomaCheck[] {
  if (!isObj(body) || !Array.isArray(body.checks)) return [];
  return body.checks.flatMap((c): DiplomaCheck[] => {
    if (!isObj(c)) return [];
    const at = iso(c.at);
    if (!at || (c.channel !== 'link' && c.channel !== 'wallet') || !['valid', 'suspended', 'revoked', 'expired'].includes(c.outcome as string)) return [];
    let verifier: DiplomaCheck['verifier'] = null;
    if (isObj(c.verifier) && typeof c.verifier.id === 'string') {
      const name: Record<string, string> = {};
      if (isObj(c.verifier.name)) for (const l of ['ar', 'fr', 'en']) if (typeof c.verifier.name[l] === 'string') name[l] = c.verifier.name[l] as string;
      verifier = { id: c.verifier.id, name };
    }
    return [{ at, channel: c.channel, outcome: c.outcome as CheckOutcome, verifier }];
  });
}

/** The core's presentation for the offline QR code: an SD-JWT without key binding, nothing else. */
export function presentationOf(body: unknown): string | null {
  if (!isObj(body) || typeof body.presentation !== 'string') return null;
  const p = body.presentation;
  return p.length <= 8192 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+~([A-Za-z0-9_-]+~)*$/.test(p) ? p : null;
}

/** The QR code of an offline presentation (error correction L), or null when it is too long for one code. */
export function presentationQr(presentation: string, label: string): string | null {
  if (!/~$/.test(presentation) || Buffer.byteLength(presentation, 'utf8') > QR_MAX) return null;
  return qrSvg(presentation, { label, ecc: 'L' });
}

/** What the public check page shows: the result, and for a diploma whose signature held, its issuer and chosen claims. */
export interface LinkResult {
  result: CheckOutcome | 'invalid';
  checkedAt: string;
  linkExpiresAt: string | null;
  issuer: { id: string; name: Record<string, string>; simulated: boolean } | null;
  claims: Record<string, string>;
  expiresAt: string | null;
}
export function linkResultOf(body: unknown): LinkResult | null {
  if (!isObj(body) || !['valid', 'suspended', 'revoked', 'expired', 'invalid'].includes(body.result as string)) return null;
  const checkedAt = iso(body.checkedAt);
  if (!checkedAt) return null;
  let issuer: LinkResult['issuer'] = null;
  if (isObj(body.issuer) && typeof body.issuer.id === 'string' && isObj(body.issuer.name)) {
    const name: Record<string, string> = {};
    for (const l of ['ar', 'fr', 'en']) if (typeof body.issuer.name[l] === 'string') name[l] = body.issuer.name[l] as string;
    issuer = { id: body.issuer.id, name, simulated: body.issuer.simulated !== false };
  }
  const claims: Record<string, string> = {};
  if (isObj(body.claims)) for (const c of SHAREABLE) if (typeof body.claims[c] === 'string') claims[c] = body.claims[c] as string;
  return { result: body.result as LinkResult['result'], checkedAt, linkExpiresAt: iso(body.linkExpiresAt), issuer, claims, expiresAt: iso(body.expiresAt) };
}

/** The notice after asking for a link, a QR code or a copy, from the core's answer. */
export function shareNotice(status: number, code: string | null): string {
  if (status === 201 || status === 200) return 'diplomaShared';
  if (status === 429 && code === 'too-many-links') return 'diplomaTooManyLinks';
  if (status === 429) return 'diplomaTooManyOffers';
  if (status === 409) return 'diplomaNotShareable';
  if (status === 400) return 'diplomaInvalid';
  if (status === 403 || status === 404) return 'diplomaNotAllowed';
  return 'diplomaUnavailable';
}

/** The offline check's outcomes (`@civora/offline-verify`), each with its text on the employer's page. */
export const EMPLOYER_OUTCOMES = ['valid', 'revoked', 'suspended', 'expired', 'status-unavailable', 'not-trusted', 'invalid'] as const;
/** The employer page's client texts and their keys (the client gets them translated). */
export const EMPLOYER_TEXTS = {
  trustTitle: 'employer.trustTitle', trustKept: 'employer.trustKept', trustUntil: 'employer.trustUntil', trustStale: 'employer.trustStale',
  trustNone: 'employer.trustNone', trustSimulated: 'employer.trustSimulated', refresh: 'employer.refresh', updated: 'employer.updated',
  updateFailed: 'employer.updateFailed', noTrustList: 'employer.noTrustList', checkTitle: 'employer.checkTitle', photo: 'employer.photo',
  photoUnreadable: 'employer.photoUnreadable', paste: 'employer.paste', check: 'employer.check', issuer: 'employer.issuer',
  simulated: 'employer.simulated.mark', statusAsOf: 'employer.statusAsOf',
} as const;
