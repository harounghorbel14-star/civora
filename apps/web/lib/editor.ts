import type { Lang } from './locales';

/**
 * The editors' screens of the Government Services Directory (P5-D2; doc phase-5/07), in the web app deployed for the
 * cell operator's staff (APP_MODE=editor). The core decides everything (roles, four-eyes, the content QA, signatures);
 * this file only checks what the core answers before it is shown, and what an editor typed before it is sent.
 */

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CODE = /^TN-[A-Z]{3}-[0-9]{3}$/;
export const SLUG = /^[a-z0-9][a-z0-9-]{2,80}$/;
export const CATEGORY = /^[a-z][a-z-]{2,40}$/;
export const STATES = ['draft', 'in-review', 'approved', 'published', 'superseded', 'withdrawn'] as const;
export type State = (typeof STATES)[number];
/** The largest draft an editor may send (characters of JSON); the core and the database check the rest. */
export const MAX_DRAFT = 64_000;

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const str = (x: unknown, max = 2000): string | null => (typeof x === 'string' && x.length <= max ? x : null);
const state = (x: unknown): State | null => ((STATES as readonly string[]).includes(x as string) ? (x as State) : null);
const version = (x: unknown): number | null => (Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 9999 ? (x as number) : null);

/** A text in the page's language: the language asked for, else French (the catalogue's required pair is ar + fr). */
export function localised(x: unknown, lang: Lang): string {
  if (!isObj(x)) return '';
  const pick = (l: string) => (typeof x[l] === 'string' ? (x[l] as string) : null);
  return pick(lang) ?? pick('fr') ?? pick('ar') ?? '';
}

export interface WorkItem {
  serviceId: string;
  code: string;
  slug: string;
  version: number;
  state: State;
  title: unknown;
  publishedVersion: number | null;
  lastDecision: string | null;
  lastComment: string | null;
}

/** The worklist (GET /v1/admin/services): rows that do not check out are left out, never shown half-read. */
export function worklistOf(body: unknown): WorkItem[] {
  if (!Array.isArray(body)) return [];
  return body.slice(0, 500).flatMap((r) => {
    if (!isObj(r)) return [];
    const serviceId = str(r.service_id), code = str(r.code), slug = str(r.slug), v = version(r.version), st = state(r.state);
    if (!serviceId || !UUID.test(serviceId) || !code || !CODE.test(code) || !slug || !SLUG.test(slug) || v === null || st === null) return [];
    return [{ serviceId, code, slug, version: v, state: st, title: r.title, publishedVersion: version(r.published_version),
      lastDecision: str(r.last_decision, 40), lastComment: str(r.last_comment) }];
  });
}

export interface Review { decision: string; reviewer: string; comment: string | null; at: string }

export interface EditorVersion {
  serviceId: string;
  code: string;
  slug: string;
  version: number;
  latestVersion: number;
  publishedVersion: number | null;
  state: State;
  author: string;
  approvedBy: string | null;
  draft: Record<string, unknown>;
  missing: string[];
  reviews: Review[];
}

/** One version (GET /v1/admin/services/{id}/versions/{v}); null when the answer does not check out. */
export function editorVersionOf(body: unknown): EditorVersion | null {
  if (!isObj(body) || !isObj(body.draft)) return null;
  const serviceId = str(body.service_id), code = str(body.code), slug = str(body.slug), v = version(body.version), st = state(body.state);
  const author = str(body.author);
  if (!serviceId || !UUID.test(serviceId) || !code || !CODE.test(code) || !slug || !SLUG.test(slug) || v === null || st === null || !author || !UUID.test(author)) return null;
  const approvedBy = str(body.approved_by);
  const reviews = Array.isArray(body.reviews) ? body.reviews.flatMap((r): Review[] => {
    if (!isObj(r)) return [];
    const decision = str(r.decision, 40), reviewer = str(r.reviewer), at = str(r.at, 64);
    return decision && reviewer && at ? [{ decision, reviewer, comment: str(r.comment), at }] : [];
  }) : [];
  return {
    serviceId, code, slug, version: v, latestVersion: version(body.latest_version) ?? v, publishedVersion: version(body.published_version), state: st,
    author, approvedBy: approvedBy && UUID.test(approvedBy) ? approvedBy : null, draft: body.draft,
    missing: Array.isArray(body.missing) ? body.missing.filter((m): m is string => typeof m === 'string').slice(0, 20) : [],
    reviews,
  };
}

export interface Finding { rule: string; severity: 'block' | 'review'; where: string }
export interface Qa { findings: Finding[]; checklist: { rule: string; severity: 'block' | 'review'; text: string }[] }

/** The content QA (GET …/qa, P5-T1): what blocks the approval, what the reviewers confirm by eye. */
export function qaOf(body: unknown): Qa | null {
  if (!isObj(body) || !Array.isArray(body.findings) || !Array.isArray(body.checklist)) return null;
  const sev = (x: unknown): 'block' | 'review' | null => (x === 'block' || x === 'review' ? x : null);
  const findings = body.findings.flatMap((f): Finding[] => {
    if (!isObj(f)) return [];
    const rule = str(f.rule, 8), severity = sev(f.severity), where = str(f.where, 200);
    return rule && /^Q[0-9]{2}$/.test(rule) && severity && where !== null ? [{ rule, severity, where }] : [];
  });
  const checklist = body.checklist.flatMap((c): Qa['checklist'] => {
    if (!isObj(c)) return [];
    const rule = str(c.rule, 8), severity = sev(c.severity), text = str(c.check, 500);
    return rule && /^Q[0-9]{2}$/.test(rule) && severity && text ? [{ rule, severity, text }] : [];
  });
  return { findings, checklist };
}

export interface Source { id: string; title: string; publisher: string; url: string; jortReference: string | null; accessedOn: string }

export function sourcesOf(body: unknown): Source[] {
  if (!Array.isArray(body)) return [];
  return body.slice(0, 500).flatMap((s) => {
    if (!isObj(s)) return [];
    const id = str(s.id), title = str(s.title, 300), publisher = str(s.publisher, 300), url = str(s.url, 2000), accessedOn = str(s.accessedOn ?? s.accessed_on, 10);
    if (!id || !UUID.test(id) || !title || !publisher || !url || !/^https:\/\//.test(url) || !accessedOn) return [];
    const jort = str(s.jortReference ?? s.jort_reference, 200);
    return [{ id, title, publisher, url, jortReference: jort, accessedOn }];
  });
}

export interface ErrorReport { id: string; code: string; slug: string; version: number; message: string; status: string; createdAt: string; note: string | null }

export function errorReportsOf(body: unknown): ErrorReport[] {
  if (!Array.isArray(body)) return [];
  return body.slice(0, 200).flatMap((r) => {
    if (!isObj(r)) return [];
    const id = str(r.id), code = str(r.code), slug = str(r.slug), v = version(r.version), message = str(r.message), status = str(r.status, 20), createdAt = str(r.created_at, 64);
    if (!id || !UUID.test(id) || !code || !CODE.test(code) || !slug || !SLUG.test(slug) || v === null || !message || !status || !createdAt) return [];
    return [{ id, code, slug, version: v, message, status, createdAt, note: str(r.note) }];
  });
}

/**
 * The draft an editor typed (JSON, the shape PUT takes): one object, within the size limit, with the parts every
 * version has. Returns the object, or the reason it is refused (a message key).
 */
export function parseDraft(text: unknown): { draft: Record<string, unknown> } | { error: 'editor.draft.tooLarge' | 'editor.draft.notJson' | 'editor.draft.shape' } {
  if (typeof text !== 'string' || text.length > MAX_DRAFT) return { error: 'editor.draft.tooLarge' };
  let draft: unknown;
  try { draft = JSON.parse(text); } catch { return { error: 'editor.draft.notJson' }; }
  if (!isObj(draft)) return { error: 'editor.draft.shape' };
  for (const k of ['title', 'summary', 'institution']) if (!isObj(draft[k])) return { error: 'editor.draft.shape' };
  if (typeof draft.change_note !== 'string' || !Array.isArray(draft.requirements ?? [])) return { error: 'editor.draft.shape' };
  return { draft };
}

/** A new draft's starting point: the required parts, empty, for the editor to fill in. */
export function draftTemplate(today: string): Record<string, unknown> {
  return {
    title: { ar: '', fr: '', en: '' }, summary: { ar: '', fr: '', en: '' }, institution: { ar: '', fr: '' },
    online_url: null, processing_time: null, change_note: '', last_verified_on: today,
    requirements: [{ kind: 'step', position: 1, text: { ar: '', fr: '' }, source_ids: [] }], office_ids: [],
  };
}

export type Action = 'save' | 'submit' | 'approve' | 'request-changes' | 'publish' | 'new-version';

/**
 * What can be done to a version in its state. The core checks the roles and four-eyes; the screen offers the next steps
 * only: approval is not offered to the version's author (the core would refuse it).
 */
export function actionsFor(v: Pick<EditorVersion, 'state' | 'author' | 'version' | 'latestVersion'>, me: string | null): Action[] {
  switch (v.state) {
    case 'draft': return ['save', 'submit'];
    case 'in-review': return me && me === v.author ? ['request-changes'] : ['approve', 'request-changes'];
    case 'approved': return ['publish'];
    case 'published': return v.latestVersion === v.version ? ['new-version'] : [];
    default: return [];
  }
}
