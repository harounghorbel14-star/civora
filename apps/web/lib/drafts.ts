import { UUID } from './cases';

/**
 * The Workspace assistant's drafts as the officer sees them (Phase 10 work package 12d, P10-WAI; doc phase-10/16 §10).
 * A draft is a proposal to check against the document, never a decision: nothing is ticked beforehand, and every field
 * needs the officer's own verdict. Codes from the core are shown only through the lists below; an unknown one shows as
 * "to check", never as raw text.
 */
export interface DraftField { name: string; value: string | null; level: 'agreed' | 'check'; candidates: string[]; reasons: string[] }
export interface Draft {
  id: string; documentId: string; state: 'requested' | 'proposed' | 'failed' | 'accepted' | 'rejected'; requestedAt: string; expiresAt: string;
  failure: string | null; proposal: { type: string; typeLevel: 'agreed' | 'check'; fields: DraftField[]; instructionsSuspected: boolean; dropped: number } | null;
}
export interface Drafts { available: boolean; canRequest: boolean; canReview: boolean; drafts: Draft[] }

export const DRAFT_TYPES = ['identity-card', 'proof-of-address', 'birth-certificate', 'student-card', 'membership-card', 'other'] as const;
export const DRAFT_FIELDS = ['document_number', 'family_name', 'given_name', 'birth_date', 'full_name', 'address', 'issue_date', 'certificate_number', 'birth_place', 'father_name',
  'mother_name', 'student_number', 'academic_year', 'member_number'] as const;
export const DRAFT_REASONS = ['rules-only', 'model-only', 'differ', 'ambiguous', 'not-found', 'type-not-agreed', 'instructions-suspected', 'not-shown'] as const;
export const DRAFT_FAILURES = ['image', 'no-text', 'too-many-pages', 'too-long', 'unreadable', 'timeout', 'health', 'disabled', 'expired'] as const;
export const VERDICTS = ['accepted', 'corrected', 'rejected'] as const;
export type Verdict = (typeof VERDICTS)[number];

const within = (list: readonly string[], code: string | null | undefined, other: string) => (code && list.includes(code) ? code : other);
export const typeKey = (code: string): string => `ws.draft.type.${within(DRAFT_TYPES, code, 'other')}`;
export const fieldKey = (code: string): string => `ws.draft.field.${within(DRAFT_FIELDS, code, 'unknown')}`;
export const reasonKey = (code: string): string => `ws.draft.reason.${within(DRAFT_REASONS, code, 'unknown')}`;
/**
 * What to look at on one detail. A doubt about the whole document (its kind, orders found in it) is said once, above the
 * details, so that it does not bury what is particular to this one; it stays here when there is nothing else to say.
 */
export function detailReasons(p: Pick<NonNullable<Draft['proposal']>, 'typeLevel' | 'instructionsSuspected'>, f: Pick<DraftField, 'reasons'>): string[] {
  const own = f.reasons.filter((r) => !(r === 'type-not-agreed' && p.typeLevel === 'check') && !(r === 'instructions-suspected' && p.instructionsSuspected));
  return own.length ? own : f.reasons.length ? [...f.reasons] : ['unknown'];
}
export const failureKey = (code: string | null): string => `ws.draft.failure.${within(DRAFT_FAILURES, code, 'internal')}`;

const STATES = ['requested', 'proposed', 'failed', 'accepted', 'rejected'];
const NAME = /^[a-z][a-z0-9_]{1,39}$/;
const isField = (f: unknown): f is DraftField => {
  const x = f as DraftField | null;
  return !!x && typeof x.name === 'string' && NAME.test(x.name) && (x.value === null || typeof x.value === 'string') && (x.level === 'agreed' || x.level === 'check')
    && Array.isArray(x.candidates) && x.candidates.every((c) => typeof c === 'string') && Array.isArray(x.reasons) && x.reasons.every((c) => typeof c === 'string');
};

/** The core's answer, or null when it is not one. A proposal that cannot be read whole is not shown in part. */
export function draftsOf(body: unknown): Drafts | null {
  const b = body as Drafts | null;
  if (!b || typeof b !== 'object' || !Array.isArray(b.drafts)) return null;
  const drafts = b.drafts.filter((d) => d && UUID.test(d.id) && UUID.test(d.documentId) && STATES.includes(d.state)
    && (d.state !== 'proposed' || (!!d.proposal && typeof d.proposal.type === 'string' && Array.isArray(d.proposal.fields) && d.proposal.fields.every(isField))));
  return { available: b.available === true, canRequest: b.canRequest === true, canReview: b.canReview === true, drafts };
}

/** The newest draft of each document: an earlier one says nothing the history does not. */
export function latestDrafts(d: Drafts): Map<string, Draft> {
  const out = new Map<string, Draft>();
  for (const x of d.drafts) if (!out.has(x.documentId) || Date.parse(x.requestedAt) > Date.parse(out.get(x.documentId)!.requestedAt)) out.set(x.documentId, x);
  return out;
}

/** What can be said of a field: a value the assistant did not find cannot be "right". */
export const verdictsFor = (f: DraftField): readonly Verdict[] => (f.value === null ? ['corrected', 'rejected'] : VERDICTS);

/**
 * The review the core wants, from the form. Null when a field has no verdict: none is assumed, and the officer is asked
 * again. Setting the draft aside rejects every field. A draft in which every field is rejected is a rejected draft.
 */
export function reviewFrom(names: string[], get: (name: string) => string | null, aside: boolean): { outcome: 'accepted' | 'rejected'; fields: Record<string, Verdict> } | null {
  if (names.some((n) => !NAME.test(n)) || new Set(names).size !== names.length || names.length > 8) return null;
  const fields: Record<string, Verdict> = {};
  for (const n of names) {
    const v = aside ? 'rejected' : get(`verdict-${n}`);
    if (!(VERDICTS as readonly (string | null)[]).includes(v)) return null;
    fields[n] = v as Verdict;
  }
  const used = Object.values(fields).some((v) => v !== 'rejected');
  return { outcome: aside || (names.length > 0 && !used) ? 'rejected' : 'accepted', fields };
}

/** The core's answer as a notice of the allow-list (lib/notices.ts). */
export function draftNotice(status: number, done: string): string {
  if (status >= 200 && status < 300) return done;
  if (status === 409) return 'wsDraftConflict';
  if (status === 429) return 'wsDraftTooMany';
  if (status === 503) return 'wsDraftUnavailable';
  return status === 403 ? 'wsRefused' : status === 404 ? 'wsNotFound' : 'wsInvalid';
}
