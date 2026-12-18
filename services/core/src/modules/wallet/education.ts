import { EDUCATION_ROLES } from '@civora/policies';
import type { JWK } from 'jose';

/**
 * Education issuers (Phase 9 week 5, P9-A2, P9-DB2, P9-SEC2; docs/phase-9/08). A SIMULATED university only: no real
 * university is connected (E-01) and who accredits one is open (Q9-2). Synthetic data only.
 *
 * The diploma's claims and the checks on each of them are PROPOSED (PV-23) until Q9-2 says what a real diploma must
 * state. Week 6's batch checks every row with `diplomaProblems` before anything is signed.
 */
export const DIPLOMA_VCT = 'urn:civora:tn:synthetic:diploma:1';
export const DIPLOMA_CLAIMS = ['given_name', 'family_name', 'birth_date', 'degree_level', 'degree_title', 'field_of_study', 'award_date', 'diploma_number', 'honours'] as const;
export type DiplomaClaim = typeof DIPLOMA_CLAIMS[number];
/** PROPOSED (PV-23): the levels of the Tunisian LMD system and the engineering degree, as codes. */
export const DEGREE_LEVELS = ['licence', 'master', 'ingenieur', 'doctorat'] as const;
/** PROPOSED (PV-23): the usual honours, as codes; absent when none. */
export const HONOURS = ['passable', 'assez-bien', 'bien', 'tres-bien'] as const;
/** PROPOSED (PV-23): the youngest age at which a diploma is awarded, a sanity check on the two dates. */
export const MIN_AGE_AT_AWARD = 16;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Letters of any script, spaces, apostrophes, hyphens and dots: a name, never markup or a number.
const NAME = /^[\p{L}\p{M}][\p{L}\p{M} '’.-]{0,99}$/u;
const TITLE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} '’.,()&/-]{0,199}$/u;
const NUMBER = /^[A-Z0-9][A-Z0-9/-]{3,39}$/;

function validDate(s: unknown): s is string {
  return typeof s === 'string' && DATE.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}

/** Every problem of one diploma row, by claim name; empty when the row may be signed. `today` is Tunisia's date. */
export function diplomaProblems(row: Record<string, unknown>, today: string): string[] {
  const p: string[] = [];
  const known = new Set<string>(DIPLOMA_CLAIMS);
  for (const k of Object.keys(row)) if (!known.has(k)) p.push(`${k}: not a diploma claim`);
  for (const k of ['given_name', 'family_name'] as const) {
    if (typeof row[k] !== 'string' || !NAME.test((row[k] as string).trim())) p.push(`${k}: 1 to 100 letters`);
  }
  for (const k of ['degree_title', 'field_of_study'] as const) {
    if (typeof row[k] !== 'string' || !TITLE.test((row[k] as string).trim())) p.push(`${k}: 1 to 200 characters, starting with a letter or digit`);
  }
  if (!(DEGREE_LEVELS as readonly unknown[]).includes(row.degree_level)) p.push(`degree_level: one of ${DEGREE_LEVELS.join(', ')}`);
  if (row.honours !== undefined && row.honours !== null && !(HONOURS as readonly unknown[]).includes(row.honours)) p.push(`honours: one of ${HONOURS.join(', ')}, or absent`);
  if (typeof row.diploma_number !== 'string' || !NUMBER.test(row.diploma_number)) p.push('diploma_number: 4 to 40 capital letters, digits, / or -');
  const birth = validDate(row.birth_date) ? row.birth_date : null;
  const award = validDate(row.award_date) ? row.award_date : null;
  if (!birth) p.push('birth_date: a date (YYYY-MM-DD)');
  if (!award) p.push('award_date: a date (YYYY-MM-DD)');
  if (award && award > today) p.push('award_date: cannot be in the future');
  if (birth && award) {
    const [y, m, d] = birth.split('-').map(Number);
    const youngest = new Date(Date.UTC(y! + MIN_AGE_AT_AWARD, m! - 1, d!)).toISOString().slice(0, 10);
    if (award < youngest) p.push(`award_date: at least ${MIN_AGE_AT_AWARD} years after birth_date`);
  }
  return p;
}

/** The claims as signed: trimmed strings; `honours` left out when absent. */
export function diplomaClaims(row: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of DIPLOMA_CLAIMS) {
    const v = row[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out;
}

/** A member of staff's actors for an education issuer, from their realm roles (PROPOSED, Q9-3). */
export function educationActors(roles: string[]): string[] {
  return EDUCATION_ROLES.filter((r) => roles.includes(r));
}

export interface IssuerProfileRow {
  issuerId: string;
  slug: string;
  issuerUrl: string;
  display: Record<'ar' | 'fr' | 'en', string>;
  status: string;
  kid: string;
  publicJwk: JWK;
  tenantId: string;
  simulated: boolean;
  accreditationRef: string | null;
  ceremonyAt: Date;
  ceremonyWitnesses: number;
  keyThumbprint: string;
  batchApproval: 'second-person';
  maxBatchRows: number;
  types: { vct: string; display: Record<'ar' | 'fr' | 'en', string>; claims: string[]; validityDays: number }[];
}

/**
 * What anyone may read about an education issuer (published, no personal data): who it is, that it is SIMULATED, that
 * no accreditation can be shown yet (Q9-2), its key with the ceremony's facts, its credential types and the PROPOSED
 * issuance rules. A verifier uses it to know the issuer's key; week 7 adds the signed list for offline checks.
 */
export function issuerProfileView(r: IssuerProfileRow): Record<string, unknown> {
  return {
    id: r.slug,
    issuer: r.issuerUrl,
    kind: 'education',
    name: r.display,
    status: r.status,
    simulated: r.simulated,
    accreditation: r.accreditationRef === null
      ? { reference: null, note: 'No accreditation can be shown: who accredits universities and keeps the list of trusted issuers is an open question (Q9-2). This issuer is SIMULATED.' }
      : { reference: r.accreditationRef },
    keys: [{ kid: r.kid, jwk: { ...r.publicJwk, kid: r.kid, alg: 'ES256', use: 'sig' }, thumbprint: r.keyThumbprint, ceremony: { at: r.ceremonyAt.toISOString(), witnesses: r.ceremonyWitnesses } }],
    credentialTypes: r.types.map((t) => ({ vct: t.vct, name: t.display, claims: t.claims, validityDays: t.validityDays })),
    issuance: { batchApproval: r.batchApproval, maxBatchRows: r.maxBatchRows, proposed: true },
  };
}
