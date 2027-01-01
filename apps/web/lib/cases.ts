import type { Lang } from './locales';

/**
 * Requests (cases) as the core returns them (Phase 6 weeks 7-8): the citizen request flow (P6-D2) and the officers'
 * Workspace (P6-D1). The core decides everything; this module only shapes what it answers for the pages, and turns the
 * intake form into the object the case type's schema checks (the core checks it again).
 */
export type Label = { ar: string; fr: string; en: string };
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CODE = /^[a-z][a-z0-9-]{1,39}$/;
export const CASE_TYPE = /^CT-[A-Z0-9-]{3,60}$/;
export const JURISDICTION = /^[A-Z]{2}-[A-Z0-9]{1,6}(-[A-Z0-9]{1,6}){0,2}$/;

/** A label in the page's language; English, then the first one there is, when it is missing. */
export function localised(l: unknown, lang: Lang): string {
  if (!l || typeof l !== 'object') return '';
  const o = l as Record<string, unknown>;
  const v = o[lang] ?? o.en ?? Object.values(o).find((x) => typeof x === 'string');
  return typeof v === 'string' ? v : '';
}

export interface FormFieldDef { label: Label; hint?: Label; options?: Record<string, Label> }
export interface CaseTypeDef {
  code: string;
  version: string;
  status: string;
  title: Label;
  intake: { required?: string[]; properties?: Record<string, Record<string, unknown>> };
  documents: { code: string; label: Label; required: boolean }[];
  reasonCodes: { code: string; kind: 'correction' | 'rejection'; label: Label }[];
  transitions: { code: string; label: Label; actor: string; reason?: 'correction' | 'rejection' }[];
  states: { code: string; label: Label; kind: string; publicStatus: string }[];
  form?: { fields: Record<string, FormFieldDef> };
}

export function caseTypesOf(body: unknown): CaseTypeDef[] {
  return Array.isArray(body) ? (body as CaseTypeDef[]).filter((c) => c && typeof c.code === 'string' && CASE_TYPE.test(c.code)) : [];
}

/** One field of the intake form, ready to render: what control, its constraints, its options in the language. */
export interface FieldView {
  name: string;
  label: string;
  hint: string | null;
  control: 'text' | 'textarea' | 'date' | 'number' | 'select' | 'checkbox';
  required: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  pattern?: string;
  options?: { value: string; label: string }[];
}

const DATE = '^\\d{4}-\\d{2}-\\d{2}$';

/** The case type's intake schema as form fields, labelled from its `form` section (the field name when there is none). */
export function formFields(ct: CaseTypeDef, lang: Lang): FieldView[] {
  const props = ct.intake.properties ?? {};
  const required = new Set(ct.intake.required ?? []);
  return Object.entries(props).map(([name, p]) => {
    const f = ct.form?.fields[name];
    const base = { name, label: f ? localised(f.label, lang) : name, hint: f?.hint ? localised(f.hint, lang) : null, required: required.has(name) };
    if (Array.isArray(p.enum)) {
      return { ...base, control: 'select' as const, options: p.enum.map((v) => ({ value: String(v), label: f?.options?.[String(v)] ? localised(f.options[String(v)], lang) : String(v) })) };
    }
    if (p.type === 'boolean') return { ...base, control: 'checkbox' as const, required: false };
    if (p.type === 'integer' || p.type === 'number') {
      return { ...base, control: 'number' as const, ...(typeof p.minimum === 'number' ? { min: p.minimum } : {}), ...(typeof p.maximum === 'number' ? { max: p.maximum } : {}) };
    }
    if (p.pattern === DATE) return { ...base, control: 'date' as const };
    const maxLength = typeof p.maxLength === 'number' ? p.maxLength : undefined;
    return {
      ...base, control: maxLength !== undefined && maxLength > 160 ? 'textarea' as const : 'text' as const,
      ...(typeof p.minLength === 'number' ? { minLength: p.minLength } : {}), ...(maxLength !== undefined ? { maxLength } : {}),
      ...(typeof p.pattern === 'string' ? { pattern: p.pattern.replace(/^\^/, '').replace(/\$$/, '') } : {}),
    };
  });
}

/**
 * The submitted form as the intake object: text trimmed, empty optional fields left out, numbers as numbers, a checkbox
 * as true or false, an option only from the list. Fields the case type does not have are ignored. Returns the names of
 * the fields that are missing or not acceptable, for the page to point at; the core validates the result again.
 */
export function intakeFromForm(ct: CaseTypeDef, get: (name: string) => string | null): { intake: Record<string, unknown>; invalid: string[] } {
  const intake: Record<string, unknown> = {};
  const invalid: string[] = [];
  for (const f of formFields(ct, 'en')) {
    const raw = get(`intake.${f.name}`);
    if (f.control === 'checkbox') { intake[f.name] = raw === 'on' || raw === 'true'; continue; }
    const v = (raw ?? '').trim();
    if (v === '') { if (f.required) invalid.push(f.name); continue; }
    if (f.control === 'select') { if (f.options!.some((o) => o.value === v)) intake[f.name] = v; else invalid.push(f.name); continue; }
    if (f.control === 'number') {
      const n = Number(v);
      if (!Number.isInteger(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) invalid.push(f.name); else intake[f.name] = n;
      continue;
    }
    if (f.control === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) { invalid.push(f.name); continue; }
    if ((f.minLength !== undefined && v.length < f.minLength) || (f.maxLength !== undefined && v.length > f.maxLength)
      || (f.pattern !== undefined && !new RegExp(`^(?:${f.pattern})$`).test(v))) { invalid.push(f.name); continue; }
    intake[f.name] = v;
  }
  return { intake, invalid };
}

/** The intake field a schema error of the core names: "/<field> must ..." or "/ must have required property '<field>'". */
export function fieldOfSchemaError(e: string): string | null {
  const m = /^\/([A-Za-z][A-Za-z0-9]{0,39})\b/.exec(e) ?? /required property '([A-Za-z][A-Za-z0-9]{0,39})'/.exec(e);
  return m ? m[1]! : null;
}

/** The intake as label and value lines for a reader (the Workspace's case page, the citizen's request page). */
export function intakeLines(ct: CaseTypeDef | undefined, intake: Record<string, unknown>, lang: Lang, yes: string, no: string): { label: string; value: string }[] {
  if (!ct) return Object.entries(intake).map(([k, v]) => ({ label: k, value: String(v) }));
  const fields = formFields(ct, lang);
  return fields.filter((f) => intake[f.name] !== undefined).map((f) => {
    const v = intake[f.name];
    const value = f.control === 'checkbox' ? (v === true ? yes : no) : f.control === 'select' ? f.options!.find((o) => o.value === String(v))?.label ?? String(v) : String(v);
    return { label: f.label, value };
  });
}

/** The reason codes a transition takes (correction or rejection), with their labels. */
export function reasonsFor(ct: CaseTypeDef | undefined, transition: string, lang: Lang): { code: string; label: string }[] | null {
  const t = ct?.transitions.find((x) => x.code === transition);
  if (!t?.reason) return null;
  return ct!.reasonCodes.filter((r) => r.kind === t.reason).map((r) => ({ code: r.code, label: localised(r.label, lang) }));
}

export interface Sla { dueAt: string | null; pausedSince: string | null; overdue: boolean; escalatedAt: string | null; calendarVerified: boolean; deadline: number | null; unit: string | null }
export interface QueueItem {
  id: string; reference: string; caseType: string; title: Label | null; state: string; stateLabel: Label | null; publicStatus: string; version: number;
  submittedAt: string; waitingSince: string; officeId: string; assignee: string | null; mine: boolean; sla: Sla; missingDocuments: string[];
}

export function queueOf(body: unknown): QueueItem[] | null {
  if (!Array.isArray(body)) return null;
  return (body as QueueItem[]).filter((x) => x && typeof x.id === 'string' && UUID.test(x.id) && typeof x.reference === 'string');
}

/** A short, stable label for a colleague the core knows only by id (it holds no staff names): the id's first 8 characters. */
export const shortId = (id: string): string => id.slice(0, 8);

/** A history event of a case as the core gives it to the institution's staff. */
export interface HistoryEvent {
  seq: number; at: string; actorKind: 'applicant' | 'officer' | 'supervisor' | 'system'; actorId: string | null; transition: string;
  from: string | null; to: string; reasonCode: string | null; reason: Label | null; note: string | null; data: Record<string, unknown> | null;
}
export interface CaseDocument { id: string; documentCode: string; mediaType: string; sizeBytes: number; uploadedAt: string; fileName?: string; sha256?: string; scanner?: string }
export interface Checklist { items: { code: string; label: Label; required: boolean; provided: number; lastProvidedAt: string | null }[]; missingRequired: string[]; complete: boolean }
export interface StepView { code: string; label: Label; reason: 'correction' | 'rejection' | null }

/** The case as the institution's staff see it (GET /v1/cases/:id with a staff token). */
export interface StaffCase {
  id: string; reference: string; caseType: string; title: Label | null; publicStatus: string; version: number; submittedAt: string; updatedAt: string;
  closedAt: string | null; state: string; stateLabel: Label | null; caseTypeVersion: string; caseTypeCurrent: boolean; packDigest: string;
  intake: Record<string, unknown>; officeId: string | null; jurisdiction: string | null; assignee: string | null; chainIntact: boolean;
  transitions: StepView[]; canClaim: boolean; canAssign: boolean; documents: CaseDocument[]; checklist: Checklist; sla: Sla & { metAt?: boolean | null };
  history: HistoryEvent[];
}
export function staffCaseOf(body: unknown): StaffCase | null {
  const c = body as StaffCase | null;
  return c && typeof c.id === 'string' && UUID.test(c.id) && typeof c.state === 'string' && Array.isArray(c.history) && Array.isArray(c.transitions) ? c : null;
}

/** The case as the applicant sees it: public statuses and the reasons given, never internal states, notes or officers. */
export interface ApplicantCase {
  id: string; reference: string; caseType: string; title: Label | null; publicStatus: string; version: number; submittedAt: string; updatedAt: string;
  closedAt: string | null; intake: Record<string, unknown>; transitions: StepView[];
  /** Where it was sent (the core adds these for the appointment section; older answers may lack them). */
  tenantId?: string; officeId?: string | null; jurisdiction?: string;
  history: { at: string; publicStatus: string | null; byApplicant: boolean; reasonCode: string | null; reason: Label | null }[];
  documents: CaseDocument[]; checklist: Checklist; canAddDocuments: boolean;
}
export function applicantCaseOf(body: unknown): ApplicantCase | null {
  const c = body as ApplicantCase | null;
  return c && typeof c.id === 'string' && UUID.test(c.id) && Array.isArray(c.history) && c.checklist && Array.isArray(c.documents) ? c : null;
}

/** What staff were given of a request (GET /v1/cases/:id/reads, S11-3). readerId only for a supervisor of the office. */
export interface RequestRead { at: string; firstAt: string; times: number; reader: number | null; readerId?: string; what: string; documentCode: string | null; purpose: string }
export interface RequestReadLog { intact: boolean; more: boolean; entries: RequestRead[] }
export interface LabelledDocument { code: string; label: Label }
export function readsOf(body: unknown): RequestReadLog | null {
  const b = body as RequestReadLog | null;
  const ok = (e: RequestRead) => e && typeof e.at === 'string' && typeof e.firstAt === 'string' && Number.isInteger(e.times) && (e.reader === null || Number.isInteger(e.reader));
  return b && typeof b.intact === 'boolean' && Array.isArray(b.entries) && b.entries.every(ok) ? { intact: b.intact, more: b.more === true, entries: b.entries } : null;
}
const READ_WHATS = ['request', 'document', 'draft'];
const READ_PURPOSES = ['handling', 'supervision', 'queue', 'colleague', 'assistant'];
/** Who, what and why as message keys; a kind or a reason this version does not know is said to be unknown, never left out. */
export function readLine(e: RequestRead, me: string | null, document: (code: string) => string):
  { who: [string, Record<string, string | number>]; what: [string, Record<string, string>]; why: string } {
  const who: [string, Record<string, string | number>] = e.purpose === 'assistant' ? ['reads.who.assistant', {}]
    : e.readerId ? (e.readerId === me ? ['ws.handler.you', {}] : ['ws.handler.colleague', { id: shortId(e.readerId) }]) : ['reads.who.staff', { number: e.reader ?? 0 }];
  return { who, what: [`reads.what.${READ_WHATS.includes(e.what) ? e.what : 'unknown'}`, e.what === 'document' ? { document: document(e.documentCode ?? '') } : {}],
    why: `reads.why.${READ_PURPOSES.includes(e.purpose) ? e.purpose : 'unknown'}` };
}

export interface MyCase { id: string; reference: string; caseType: string; title: Label | null; publicStatus: string; submittedAt: string; updatedAt: string; closedAt: string | null }
export function myCasesOf(body: unknown): MyCase[] | null {
  return Array.isArray(body) ? (body as MyCase[]).filter((c) => c && typeof c.id === 'string' && UUID.test(c.id)) : null;
}

export const PUBLIC_STATUSES = ['received', 'in-analysis', 'information-requested', 'decided'] as const;
/** The message key of a public status; an unknown one shows as received rather than as raw text. */
export const statusKey = (s: string | null): string => `req.status.${(PUBLIC_STATUSES as readonly string[]).includes(s ?? '') ? s : 'received'}`;

/** Who did a step and what it was, as message keys and values, for the staff history (labels from the pack). */
export function historyLine(e: HistoryEvent, ct: CaseTypeDef | undefined, me: string | null, lang: Lang, documents: CaseDocument[] = []): { who: [string, Record<string, string>]; what: [string, Record<string, string>] } {
  // What the Workspace assistant did is recorded as the system's act, naming the agent (P10-WAI): it is not "automatic".
  const who: [string, Record<string, string>] = e.actorKind === 'system' ? [e.transition.startsWith('draft-') ? 'ws.actor.assistant' : 'ws.actor.system', {}]
    : e.actorKind === 'applicant' ? ['ws.actor.applicant', {}]
      : e.actorId && e.actorId === me ? ['ws.actor.you', {}]
        : [`ws.actor.${e.actorKind}`, { id: shortId(e.actorId ?? '') }];
  const doc = (code: unknown) => {
    const d = ct?.documents.find((x) => x.code === code);
    return d ? localised(d.label, lang) : String(code ?? '');
  };
  const state = (code: string) => {
    const s = ct?.states.find((x) => x.code === code);
    return s ? localised(s.label, lang) : code;
  };
  switch (e.transition) {
    case 'open': return { who, what: ['ws.event.open', {}] };
    case 'claim': return { who, what: ['ws.event.claim', {}] };
    case 'assign': return { who, what: ['ws.event.assign', { id: shortId(String(e.data?.assignee ?? '')) }] };
    case 'document-added': return { who, what: ['ws.event.document-added', { document: doc(e.data?.documentCode) }] };
    case 'document-refused': return { who, what: ['ws.event.document-refused', { document: doc(e.data?.documentCode) }] };
    case 'draft-requested': case 'draft-document-read': case 'draft-proposed': case 'draft-failed': case 'draft-reviewed':
      return { who, what: [`ws.event.${e.transition}`, { document: doc(documents.find((d) => d.id === e.data?.documentId)?.documentCode) }] };
    case 'sla-escalated': return { who, what: ['ws.event.sla-escalated', {}] };
    case 'sla-extended': return { who, what: ['ws.event.sla-extended', {}] };
    default: {
      const t = ct?.transitions.find((x) => x.code === e.transition);
      return { who, what: ['ws.event.step', { step: t ? localised(t.label, lang) : e.transition, state: state(e.to) }] };
    }
  }
}

/** The core's answer to a step as a notice of the allow-list (lib/notices.ts). */
export function stepNotice(status: number, done: string, prefix: 'ws' | 'request'): string {
  if (status >= 200 && status < 300) return done;
  if (status === 409) return `${prefix}Conflict`;
  if (status === 403) return `${prefix}Refused`;
  if (status === 404) return `${prefix}NotFound`;
  if (status === 503) return `${prefix}Unavailable`;
  return `${prefix}Invalid`;
}

/** The core's answer to a document upload as a notice. */
export function uploadNotice(status: number): string {
  return status === 201 || status === 200 ? 'documentAdded'
    : status === 422 ? 'documentRefused'
      : status === 415 ? 'documentType'
        : status === 413 ? 'documentTooLarge'
          : status === 409 ? 'documentNotNow'
            : status === 503 ? 'documentUnavailable'
              : status === 404 ? 'requestNotFound'
                : 'documentInvalid';
}

/** A file size for a reader: bytes, kB or MB (decimal, as the 10 MB limit is stated). */
export function fileSize(bytes: number, locale: string): string {
  const n = (v: number, d: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: d }).format(v);
  if (bytes < 1000) return `${n(bytes, 0)} B`;
  if (bytes < 1_000_000) return `${n(bytes / 1000, 0)} kB`;
  return `${n(bytes / 1_000_000, 1)} MB`;
}

export const MEDIA_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/**
 * The headers for a case document passed on to the browser: only the three accepted types, always as an attachment, with
 * a plain file name (ASCII, no quotes or separators), never cached, and sandboxed should a browser render it anyway.
 */
export function documentHeaders(mediaType: string | null, fileName: string | null, length: string | null): Record<string, string> | null {
  if (!mediaType || !(MEDIA_TYPES as readonly string[]).includes(mediaType)) return null;
  const ext = mediaType === 'application/pdf' ? 'pdf' : mediaType === 'image/png' ? 'png' : 'jpg';
  const base = (fileName ?? '').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 80) || 'document';
  return {
    'content-type': mediaType,
    'content-disposition': `attachment; filename="${base}.${ext}"`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; sandbox",
    ...(length && /^\d{1,9}$/.test(length) ? { 'content-length': length } : {}),
  };
}

/** The file name from a core Content-Disposition (`attachment; filename="..."`), or null. */
export function fileNameOf(disposition: string | null): string | null {
  const m = /filename="([^"]{1,200})"/.exec(disposition ?? '');
  return m ? m[1]! : null;
}

export interface Offering { tenantId: string; caseType: string; institution: Label; jurisdictions: string[] }
export interface Office { unitId: string; tenantId: string; name: Label; jurisdictions: string[] }
export interface Destination { value: string; tenantId: string; jurisdiction: string; institution: string; office: string }

/**
 * Where a request of this case type can go: every (institution, area) pair an institution offering it serves, labelled
 * with the office that serves the area. The value is `tenantId|jurisdiction`; the core routes and checks it again.
 */
export function destinations(caseType: string, offerings: unknown, offices: unknown, lang: Lang): Destination[] {
  const os = Array.isArray(offerings) ? (offerings as Offering[]).filter((o) => o && o.caseType === caseType && UUID.test(o.tenantId ?? '')) : [];
  const fs = Array.isArray(offices) ? (offices as Office[]).filter((f) => f && UUID.test(f.unitId ?? '') && Array.isArray(f.jurisdictions)) : [];
  const out: Destination[] = [];
  for (const o of os) {
    for (const f of fs.filter((x) => x.tenantId === o.tenantId)) {
      for (const j of f.jurisdictions.filter((x) => JURISDICTION.test(x))) {
        out.push({ value: `${o.tenantId}|${j}`, tenantId: o.tenantId, jurisdiction: j, institution: localised(o.institution, lang), office: localised(f.name, lang) });
      }
    }
  }
  return out.sort((a, b) => a.institution.localeCompare(b.institution) || a.jurisdiction.localeCompare(b.jurisdiction));
}
export function destinationOf(value: string): { tenantId: string; jurisdiction: string } | null {
  const [tenantId, jurisdiction, ...rest] = value.split('|');
  return rest.length === 0 && tenantId && jurisdiction && UUID.test(tenantId) && JURISDICTION.test(jurisdiction) ? { tenantId, jurisdiction } : null;
}

export interface OfficeFigures {
  officeId: string; name: Label | null; active: boolean;
  open: { total: number; unassigned: number; overdue: number; escalated: number; waitingApplicant: number;
    byState: { caseType: string; title: Label | null; state: string; label: Label | null; kind: string | null; count: number }[] };
  received: number;
  closed: { total: number; byOffice: number; withdrawn: number; outcomes: { caseType: string; title: Label | null; state: string; label: Label | null; count: number }[] };
  processing: { decided: number; medianDays: number | null; p90Days: number | null };
  deadlines: { met: number; missed: number; none: number; metShare: number | null };
  reasons: { caseType: string; code: string; kind: 'correction' | 'rejection' | null; label: Label | null; count: number }[];
  workload: { assignee: string; open: number; overdue: number; closed: number }[] | null;
}
export interface Dashboard { from: string; to: string; days: number; mine: { open: number; overdue: number }; offices: OfficeFigures[] }
export function dashboardOf(body: unknown): Dashboard | null {
  const d = body as Dashboard | null;
  return d && Array.isArray(d.offices) && typeof d.days === 'number' && d.mine && typeof d.mine.open === 'number' ? d : null;
}
export const DASHBOARD_DAYS = [7, 30, 90, 365] as const;

export interface InboxItem { id: string; at: string; about: { kind: string; id: string }; event: string; template?: string; title: string | null; text: string; read: boolean; delivery: Record<string, string> }
export function inboxOf(body: unknown): { unread: number; items: InboxItem[] } | null {
  const b = body as { unread?: unknown; items?: unknown } | null;
  if (!b || typeof b.unread !== 'number' || !Array.isArray(b.items)) return null;
  return { unread: b.unread, items: (b.items as InboxItem[]).filter((i) => i && typeof i.id === 'string' && UUID.test(i.id)) };
}
export interface AlertItem { id: string; officeId: string; at: string; about: { kind: string; id: string }; event: string; template?: string; title: string | null; text: string }
export function alertsOf(body: unknown): AlertItem[] | null {
  const b = body as { items?: unknown } | null;
  return b && Array.isArray(b.items) ? (b.items as AlertItem[]).filter((i) => i && typeof i.id === 'string' && UUID.test(i.id)) : null;
}
/** The channels an inbox message also went out on (those the dispatcher reports as sent). */
export const sentChannels = (delivery: Record<string, string>): ('email' | 'sms')[] =>
  (['email', 'sms'] as const).filter((c) => delivery?.[c] === 'sent');
