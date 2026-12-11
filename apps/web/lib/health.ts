import type { WebConfig } from './config';
import { dpopProof, refreshTokens } from './oidc';
import type { ClinicAccess, ClinicIdentityCheck, DpopKey, MemorySessionStore, Session, Tokens } from './session';

/**
 * Calls from this backend-for-frontend to the health bridge (Phase 7; synthetic data only, decision P7-DEC1).
 *
 * The citizen app holds two sets of tokens: the core's (civora-web) and the bridge's (civora-health-web, audience
 * civora-health only), each bound to its own DPoP key; the bridge refuses the core's tokens and the core the bridge's
 * (P7-C8). The clinic app (APP_MODE=clinic) signs in with civora-clinic, whose tokens are for the bridge only; it has
 * no route to the core at all. Clinical content is shown and never kept: the scoped token of an access is kept on
 * the server for its life (15 minutes, 30 for an emergency), the records are fetched for each page view.
 */
export const healthCallbackPath = '/auth/health/callback';
export const MANDATE_HEADER = 'x-civora-acting-under-mandate';
const REFRESH_MARGIN_MS = 30_000;

/** No health tokens in this session, or the bridge refused them: sign in to the health client (silently if possible). */
export class HealthSignInRequired extends Error {}
/** The bridge wants a recent sign-in for this action (consent given or withdrawn): re-authenticate, then repeat it. */
export class HealthStepUpRequired extends Error {}
/** This deployment has no health bridge (HEALTH_URL not set). */
export class HealthUnavailable extends Error {}

export interface HealthResult<T = unknown> {
  status: number;
  body: T;
}

/** The OIDC settings of the health client: in the citizen app, the same key, client civora-health-web, its own callback. */
export function healthOidcConfig(cfg: WebConfig): WebConfig {
  if (cfg.appMode === 'clinic') return cfg;
  return { ...cfg, clientId: cfg.healthClientId, redirectPath: healthCallbackPath };
}

/** Where to sign in for the health bridge: the health client's own sign-in in the citizen app, the app's in the clinic. */
export function healthLoginUrl(cfg: WebConfig, returnTo: string, extra: Record<string, string> = {}): string {
  return `${cfg.appMode === 'clinic' ? '/auth/login' : '/auth/health/login'}?${new URLSearchParams({ returnTo, ...extra })}`;
}

function credentials(cfg: WebConfig, session: Session): { tokens: Tokens; dpop: DpopKey } | null {
  return cfg.appMode === 'clinic' ? { tokens: session.tokens, dpop: session.dpop } : session.health ?? null;
}

function forget(cfg: WebConfig, store: MemorySessionStore, session: Session): void {
  if (cfg.appMode === 'clinic') {
    store.destroy(session.id);
  } else {
    store.update(session.id, { health: undefined });
    session.health = undefined;
  }
}

async function parsed(res: Response): Promise<unknown> {
  const text = await res.text();
  try { return text ? JSON.parse(text) : undefined; } catch { return undefined; }
}

/** Calls the bridge's API (/v1/...) with this session's health token and a fresh DPoP proof; refreshes it first if due. */
export async function healthCall<T = unknown>(
  cfg: WebConfig,
  store: MemorySessionStore,
  session: Session,
  path: string,
  init: { method?: string; body?: unknown; correlationId?: string } = {},
  fetchFn: typeof fetch = fetch,
  now = Date.now(),
): Promise<HealthResult<T>> {
  if (!cfg.healthUrl) throw new HealthUnavailable('no health bridge in this deployment');
  const cred = credentials(cfg, session);
  if (!cred) throw new HealthSignInRequired('no health token');
  let tokens = cred.tokens;
  if (tokens.accessExpiresAt - REFRESH_MARGIN_MS <= now) {
    try {
      tokens = await refreshTokens(healthOidcConfig(cfg), tokens, cred.dpop, fetchFn, now);
    } catch {
      forget(cfg, store, session);
      throw new HealthSignInRequired('refresh refused');
    }
    if (cfg.appMode === 'clinic') {
      store.update(session.id, { tokens });
      session.tokens = tokens;
    } else {
      const health = { tokens, dpop: cred.dpop };
      store.update(session.id, { health });
      session.health = health;
    }
  }
  const method = init.method ?? 'GET';
  const url = cfg.healthUrl + path;
  const res = await fetchFn(url, {
    method,
    headers: {
      authorization: `DPoP ${tokens.accessToken}`,
      dpop: await dpopProof(cred.dpop, method, url, tokens.accessToken),
      accept: 'application/json',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.correlationId ? { 'x-request-id': init.correlationId } : {}),
      // Acting on behalf of someone (P3-F6) is said to the bridge, whose policy refuses it for health (FHC1).
      ...(session.acting ? { [MANDATE_HEADER]: session.acting.mandateId } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15_000),
    cache: 'no-store',
  });
  if (res.status === 401) {
    if (/insufficient_user_authentication/.test(res.headers.get('www-authenticate') ?? '')) throw new HealthStepUpRequired();
    forget(cfg, store, session);
    throw new HealthSignInRequired('token refused');
  }
  return { status: res.status, body: (await parsed(res)) as T };
}

/** The access has ended (its scoped token expired) or the bridge refused its token: the clinician asks again. */
export class AccessEnded extends Error {}

/** A FHIR read through the bridge with the access's scoped token, bound to the clinic session's DPoP key. */
export async function fhirCall<T = unknown>(cfg: WebConfig, session: Session, access: ClinicAccess, path: string, correlationId?: string,
  fetchFn: typeof fetch = fetch, now = Date.now()): Promise<HealthResult<T>> {
  if (!cfg.healthUrl) throw new HealthUnavailable('no health bridge in this deployment');
  if (access.expiresAt <= now) throw new AccessEnded('expired');
  const url = `${cfg.healthUrl}/fhir/R4${path}`;
  const res = await fetchFn(url, {
    headers: {
      authorization: `DPoP ${access.token}`,
      dpop: await dpopProof(session.dpop, 'GET', url, access.token),
      accept: 'application/fhir+json',
      ...(correlationId ? { 'x-request-id': correlationId } : {}),
    },
    signal: AbortSignal.timeout(15_000),
    cache: 'no-store',
  });
  if (res.status === 401) throw new AccessEnded('token refused');
  const body = await parsed(res);
  // The consent was withdrawn or has expired, or the emergency access ended: the access is over (the page says so).
  if (res.status === 403 && ENDED.has(outcomeText(body) ?? '')) throw new AccessEnded(outcomeText(body)!);
  return { status: res.status, body: body as T };
}

/** The bridge's reasons that end an access, in the OperationOutcome of a refused FHIR read. */
const ENDED = new Set(['consent-revoked', 'consent-expired', 'emergency-access-ended']);
const outcomeText = (body: unknown): string | null => {
  const b = obj(body);
  if (b.resourceType !== 'OperationOutcome' || !Array.isArray(b.issue)) return null;
  return str(obj(obj(b.issue[0]).details).text);
};

// ---------------------------------------------------------------- answers of the bridge, checked before display

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PRACTITIONER_ID = /^PR-[0-9]{8}$/;
export const SYNTHETIC_NATIONAL_ID = /^99[0-9]{6}$/;
export const PATIENT_CODE = /^[A-HJ-NP-Z2-9]{10}$/;
export const RESOURCE_TYPES = ['AllergyIntolerance', 'MedicationRequest', 'MedicationStatement', 'Condition'] as const;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** How the account is linked: through the national eID (simulated) or, in dev and test only, a synthetic number. */
/**
 * `reconfirm` (finding R-2): the key that keeps the national number's digest has changed since this eID link was made,
 * so the patient confirms through the eID again; the link and the consents stay meanwhile.
 */
export interface HealthLink { method: 'eid-simulated' | 'synthetic'; loa: 'substantial' | 'high' | null; authenticatedAt: string | null; linkedAt: string; reconfirm: boolean }
export interface HealthMe { linked: boolean; syntheticLinks: boolean; eidLinks: boolean; link: HealthLink | null }
export function meOf(body: unknown): HealthMe | null {
  const b = obj(body);
  if (typeof b.linked !== 'boolean') return null;
  const l = obj(b.link);
  const method: HealthLink['method'] | null = l.method === 'eid-simulated' || l.method === 'synthetic' ? l.method : null;
  const loa: HealthLink['loa'] = l.loa === 'substantial' || l.loa === 'high' ? l.loa : null;
  const link = method && str(l.linkedAt) ? { method, loa, authenticatedAt: str(l.authenticatedAt), linkedAt: l.linkedAt as string, reconfirm: l.reconfirm === true } : null;
  return { linked: b.linked, syntheticLinks: b.syntheticLinks === true, eidLinks: b.eidLinks === true, link };
}

/**
 * The start of a link through the national eID (finding PR-1): the attempt and where to send the browser. Only an
 * http(s) address with the attempt's state is taken; the bridge built it from its own eID settings.
 */
export function eidStartOf(body: unknown): { id: string; authorizationUrl: string } | null {
  const b = obj(body);
  const u = str(b.authorizationUrl);
  if (!isUuid(b.id) || !u) return null;
  try {
    const url = new URL(u);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || !/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('state') ?? '')) return null;
    return { id: b.id, authorizationUrl: url.toString() };
  } catch {
    return null;
  }
}

/** The patient a clinician looked up before an emergency access (finding PR-2): name and year of birth, for confirmation. */
export function identityCheckOf(body: unknown): ClinicIdentityCheck | null {
  const b = obj(body);
  const name = str(b.name), expiresAt = Date.parse(str(b.expiresAt) ?? '');
  const birthYear = typeof b.birthYear === 'number' && Number.isInteger(b.birthYear) && b.birthYear > 1850 && b.birthYear < 2200 ? b.birthYear : null;
  if (!isUuid(b.identityCheckId) || !name || name.length > 200 || !Number.isFinite(expiresAt)) return null;
  return { id: b.identityCheckId, name, birthYear, expiresAt };
}

export interface ConsentView {
  id: string;
  practitionerId: string;
  resourceTypes: string[];
  validFrom: string;
  validUntil: string;
  revokedAt: string | null;
  status: 'active' | 'expired' | 'revoked' | 'pending';
}
export function consentsOf(body: unknown): ConsentView[] | null {
  const list = obj(body).consents;
  if (!Array.isArray(list)) return null;
  const out: ConsentView[] = [];
  for (const x of list) {
    const c = obj(x);
    const status = str(c.status);
    if (!isUuid(c.id) || !str(c.practitionerId) || !str(c.validFrom) || !str(c.validUntil)) continue;
    if (status !== 'active' && status !== 'expired' && status !== 'revoked' && status !== 'pending') continue;
    out.push({ id: c.id, practitionerId: c.practitionerId as string, resourceTypes: arr(c.resourceTypes).filter((t): t is string => typeof t === 'string'),
      validFrom: c.validFrom as string, validUntil: c.validUntil as string, revokedAt: str(c.revokedAt), status });
  }
  return out;
}

export interface LogEntry {
  seq: number;
  at: string;
  actorKind: string;
  actorId: string;
  actorName: string | null;
  action: string;
  resourceType: string | null;
  count: number | null;
  purpose: string | null;
  outcome: string;
  reason: string | null;
}
export function accessLogOf(body: unknown): { chainVerified: boolean; entries: LogEntry[] } | null {
  const b = obj(body);
  if (!Array.isArray(b.entries)) return null;
  const entries: LogEntry[] = [];
  for (const x of b.entries) {
    const e = obj(x);
    const actor = obj(e.actor);
    if (typeof e.seq !== 'number' || !str(e.at) || !str(e.actorKind) || !str(e.action) || !str(e.outcome)) continue;
    entries.push({ seq: e.seq, at: e.at as string, actorKind: e.actorKind as string, actorId: str(actor.id) ?? '', actorName: str(actor.name),
      action: e.action as string, resourceType: str(e.resourceType), count: typeof e.count === 'number' ? e.count : null, purpose: str(e.purpose),
      outcome: e.outcome as string, reason: str(e.reason) });
  }
  return { chainVerified: b.chainVerified === true, entries };
}

export interface NoticeView { id: string; kind: string; refId: string | null; createdAt: string; read: boolean }
export function noticesOf(body: unknown, key = 'notices'): NoticeView[] {
  return arr(obj(body)[key]).map(obj).filter((n) => isUuid(n.id) && str(n.kind) && str(n.createdAt))
    .map((n) => ({ id: n.id as string, kind: n.kind as string, refId: str(n.refId), createdAt: n.createdAt as string, read: n.read === true }));
}

export interface EmergencyView {
  id: string;
  practitionerId: string;
  patient: string | null;
  startedAt: string;
  expiresAt: string;
  reviewDueAt: string;
  overdue: boolean;
  reviewedAt: string | null;
  reviewOutcome: string | null;
  justification: string | null;
  reviewNote: string | null;
}
export function emergenciesOf(body: unknown): EmergencyView[] | null {
  const list = obj(body).emergencyAccesses;
  if (!Array.isArray(list)) return null;
  return list.map(obj).filter((b) => isUuid(b.id) && str(b.practitionerId) && str(b.startedAt) && str(b.expiresAt) && str(b.reviewDueAt))
    .map((b) => ({ id: b.id as string, practitionerId: b.practitionerId as string, patient: str(b.patient), startedAt: b.startedAt as string, expiresAt: b.expiresAt as string,
      reviewDueAt: b.reviewDueAt as string, overdue: b.overdue === true, reviewedAt: str(b.reviewedAt), reviewOutcome: str(b.reviewOutcome),
      justification: str(b.justification), reviewNote: str(b.reviewNote) }));
}

export interface AnomalyView { id: string; rule: string; practitionerId: string | null; observedAt: string }
export function anomaliesOf(body: unknown): AnomalyView[] {
  return arr(obj(body).anomalies).map(obj).filter((a) => isUuid(a.id) && str(a.rule) && str(a.observedAt))
    .map((a) => ({ id: a.id as string, rule: a.rule as string, practitionerId: str(a.practitionerId), observedAt: a.observedAt as string }));
}

/**
 * The check of the access log (P7-C5). `firstBad` is the first entry that does not follow from the one before it;
 * `declaredBreaks` counts the breaks the owner declared and signed after an incident (finding R-5), which the check
 * passes over and the screen still shows.
 */
export interface IntegrityView { chain: boolean; entries: number; checkpoints: number; checkpointsValid: boolean; firstBad: number | null; declaredBreaks: number }
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
export function integrityOf(body: unknown): IntegrityView | null {
  const b = obj(body);
  return typeof b.chain === 'boolean' && typeof b.entries === 'number' && typeof b.checkpoints === 'number'
    ? { chain: b.chain, entries: b.entries, checkpoints: b.checkpoints, checkpointsValid: b.checkpointsValid === true,
      firstBad: count(b.firstBad), declaredBreaks: count(b.declaredBreaks) ?? 0 } : null;
}

/** Finding R-3: the reasons the supervising authority can give for removing a link between an account and a record. */
export const LINK_REMOVAL_REASONS = ['wrong-person', 'account-compromised', 'other'] as const;
export type LinkRemovalReason = (typeof LINK_REMOVAL_REASONS)[number];
export const isLinkRemovalReason = (v: unknown): v is LinkRemovalReason => (LINK_REMOVAL_REASONS as readonly unknown[]).includes(v);
/** A record the source system names (the same form the bridge takes). */
export const SOURCE_PATIENT = /^[A-Za-z0-9.-]{1,64}$/;
export interface LinkRemovalView { id: string; patient: string; method: string | null; linkedAt: string; removedAt: string; reason: LinkRemovalReason; note: string | null; consentsRevoked: number }
export function linkRemovalsOf(body: unknown): LinkRemovalView[] | null {
  const list = obj(body).linkRemovals;
  if (!Array.isArray(list)) return null;
  return list.map(obj).filter((r) => isUuid(r.id) && str(r.patient) && str(r.linkedAt) && str(r.removedAt) && isLinkRemovalReason(r.reason))
    .map((r) => ({ id: r.id as string, patient: r.patient as string, method: str(r.method), linkedAt: r.linkedAt as string, removedAt: r.removedAt as string,
      reason: r.reason as LinkRemovalReason, note: str(r.note), consentsRevoked: count(r.consentsRevoked) ?? 0 }));
}

/** The scoped token of an access, as the bridge answered it (access request or emergency access). */
export function accessOf(body: unknown, now = Date.now()): ClinicAccess | null {
  const b = obj(body);
  const token = str(b.access_token), patient = str(b.patient), scope = str(b.scope), purpose = str(b.purpose);
  if (!token || !patient || !/^[A-Za-z0-9.-]{1,64}$/.test(patient) || !scope || (purpose !== 'TREAT' && purpose !== 'ETREAT')) return null;
  if (typeof b.expires_in !== 'number' || b.expires_in <= 0 || b.expires_in > 3600) return null;
  const resourceTypes = scope.split(' ').map((s) => /^patient\/([A-Za-z]+)\.rs$/.exec(s)?.[1]).filter((t): t is string => !!t && (RESOURCE_TYPES as readonly string[]).includes(t));
  if (!resourceTypes.length) return null;
  return { token, patient, resourceTypes, purpose, expiresAt: now + b.expires_in * 1000,
    ...(purpose === 'ETREAT' && isUuid(b.id) && str(b.reviewDueAt) ? { emergency: { id: b.id, reviewDueAt: b.reviewDueAt as string } } : {}) };
}

/** One line of the record view: the resource type, its text, a medicine's dosage (`detail`), its status, an allergy's criticality (`risk`). */
export interface RecordLine { type: string; id: string; text: string; detail: string | null; status: string | null; risk: string | null }
const codeText = (v: unknown): string => {
  const c = obj(v);
  return str(c.text) ?? str(obj(arr(c.coding)[0]).display) ?? str(obj(arr(c.coding)[0]).code) ?? '';
};
const firstCode = (v: unknown): string | null => str(obj(arr(obj(v).coding)[0]).code);
export function recordLinesOf(bundle: unknown): RecordLine[] | null {
  const b = obj(bundle);
  if (b.resourceType !== 'Bundle' || !Array.isArray(b.entry)) return null;
  const out: RecordLine[] = [];
  for (const e of b.entry) {
    const r = obj(obj(e).resource);
    const type = str(r.resourceType), id = str(r.id);
    if (!type || !id || !(RESOURCE_TYPES as readonly string[]).includes(type)) continue;
    if (type === 'AllergyIntolerance') out.push({ type, id, text: codeText(r.code), detail: null, status: firstCode(r.clinicalStatus), risk: str(r.criticality) });
    else if (type === 'Condition') out.push({ type, id, text: codeText(r.code), detail: null, status: firstCode(r.clinicalStatus), risk: null });
    else if (type === 'MedicationRequest') out.push({ type, id, text: codeText(r.medicationCodeableConcept), detail: str(obj(arr(r.dosageInstruction)[0]).text), status: str(r.status), risk: null });
    else out.push({ type, id, text: codeText(r.medicationCodeableConcept), detail: str(obj(arr(r.dosage)[0]).text), status: str(r.status), risk: null });
  }
  return out;
}

export const problemCode = (body: unknown): string | null => str(obj(body).code);

/**
 * The notice to show after a call to the bridge: `success` when it worked, else one named after the bridge's refusal
 * (an allow-list in notices.ts; never text from the answer).
 */
export function healthNotice(status: number, body: unknown, success: string): string {
  if (status >= 200 && status < 300) return success;
  const code = problemCode(body);
  const known: Record<string, string> = {
    'no-linked-record': 'healthNotLinked',
    'already-linked': 'healthAlreadyLinked',
    'no-synthetic-record': 'healthNoRecord',
    'synthetic-national-id-required': 'healthSyntheticOnly',
    'invalid-practitioner-id': 'healthInvalidLicence',
    'practitioner-not-found': 'healthUnknownPractitioner',
    'licence-not-active': 'healthLicenceInactive',
    'invalid-resource-types': 'healthChooseTypes',
    'invalid-duration': 'healthInvalidDuration',
    'already-revoked': 'healthAlreadyRevoked',
    'no-mandate-for-health': 'healthNoMandate',
    'invalid-patient-code': 'clinicInvalidCode',
    'unknown-patient': 'clinicUnknownPatient',
    'no-consent': 'clinicNoConsent',
    'types-not-granted': 'clinicTypesNotGranted',
    licence: 'clinicLicence',
    policy: 'clinicPolicy',
    'not-a-clinician': 'clinicNotClinician',
    'justification-required': 'clinicJustification',
    'justification-too-long': 'clinicJustification',
    'supervisors-only': 'clinicSupervisorsOnly',
    'already-reviewed': 'clinicAlreadyReviewed',
    'note-required': 'clinicNoteRequired',
    'note-too-long': 'clinicNoteRequired',
    'invalid-outcome': 'invalid',
    // Finding R-3: the supervising authority removes a link.
    'not-linked': 'clinicNotLinked',
    'invalid-reason': 'invalid',
    'patient-required': 'invalid',
    // Finding PR-1: a link through the national eID (simulated).
    'no-record': 'healthEidNoRecord',
    'record-linked-elsewhere': 'healthLinkedElsewhere',
    'eid-rejected': 'healthEidRejected',
    'eid-unavailable': 'healthEidUnavailable',
    'no-such-link-attempt': 'healthEidRejected',
    'code-and-state-required': 'healthEidRejected',
    'too-many-link-attempts': 'healthTooMany',
    // Finding PR-2: the patient's identity confirmed before an emergency access.
    'identity-check-required': 'clinicIdentityCheckEnded',
    'identity-check-not-found': 'clinicIdentityCheckEnded',
    'identity-check-used': 'clinicIdentityCheckEnded',
    // ASVS V2.4.2: an emergency access sent too soon after the look-up.
    'too-fast': 'clinicTooFast',
    'not-found': 'healthNotFound',
  };
  if (code && known[code]) return known[code];
  if (status === 429) return 'healthTooMany';
  if (status >= 500) return 'healthUnavailable';
  return 'error';
}
