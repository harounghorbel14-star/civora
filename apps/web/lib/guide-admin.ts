import type { WebConfig } from './config';
import { dpopProof, refreshTokens, storedSessionId } from './oidc';
import type { MemorySessionStore, Session } from './session';

/**
 * The Guide's admin console in the Workspace (Phase 10 work package 8b, P10-D7; doc phase-10/09). This server calls
 * guide-ai's admin routes (GUIDE_URL) with the tokens of the console's client (civora-guide-web: audience civora-guide
 * only, bound to their own DPoP key), never with the core's. guide-ai decides who may do what (the operator's staff,
 * the roles guide-editor and guide-evaluator); these pages only offer what its answer to /v1/admin/me allows, and show
 * what it returns after checking its shape.
 */
export const guideCallbackPath = '/auth/guide/callback';
const REFRESH_MARGIN_MS = 30_000;

/** No Guide tokens in this session, or guide-ai refused them: sign in to the console's client (silently if possible). */
export class GuideSignInRequired extends Error {}
/** This Workspace has no guide-ai (GUIDE_URL not set). */
export class GuideConsoleUnavailable extends Error {}

export interface GuideAdminResult<T = unknown> { status: number; body: T }

/** Whether this deployment has the console: the Workspace with a guide-ai configured. */
export const hasGuideConsole = (cfg: WebConfig): boolean => cfg.appMode === 'workspace' && cfg.guideUrl !== null;

/**
 * 10b (P10-D8; doc phase-10/13): whether this deployment offers a signed-in person a history of their conversations
 * with the Guide: the citizen app with a guide-ai configured. Its client (civora-guide-web in the citizens realm) gets
 * tokens for guide-ai only, with a pairwise subject: guide-ai never learns the subject the core knows.
 */
export const hasGuideHistory = (cfg: WebConfig): boolean => cfg.appMode === 'citizen' && cfg.guideUrl !== null;

/** Whether this deployment signs in to the Guide's client at all: the console (Workspace) or the history (citizen app). */
export const hasGuideSignIn = (cfg: WebConfig): boolean => hasGuideConsole(cfg) || hasGuideHistory(cfg);

/**
 * Whether the Guide's sign-in is the same person as this session. In the Workspace, the same subject (one realm, one
 * client per app). In the citizen app the Guide's client has a pairwise subject, different from the session's by
 * design, so the same sign-in is recognised by the Keycloak session (sid) of both ID tokens: both present and equal.
 */
export function sameSignIn(cfg: WebConfig, session: Pick<Session, 'subject' | 'tokens'>, guide: { subject: string; sid: string | null }): boolean {
  if (cfg.appMode === 'citizen') {
    const sid = storedSessionId(session.tokens.idToken);
    return sid !== null && guide.sid !== null && sid === guide.sid;
  }
  return guide.subject === session.subject;
}

/** The OIDC settings of the console's client: the Workspace's key, client civora-guide-web, its own callback. */
export function guideOidcConfig(cfg: WebConfig): WebConfig {
  return { ...cfg, clientId: cfg.guideClientId, redirectPath: guideCallbackPath };
}

export function guideLoginUrl(returnTo: string, extra: Record<string, string> = {}): string {
  return `/auth/guide/login?${new URLSearchParams({ returnTo, ...extra })}`;
}

async function parsed(res: Response): Promise<unknown> {
  const text = await res.text();
  try { return text ? JSON.parse(text) : undefined; } catch { return undefined; }
}

/** Calls guide-ai's admin API (/v1/admin/...) with this session's Guide token and a fresh DPoP proof; refreshes it first if due. */
export async function guideAdminCall<T = unknown>(
  cfg: WebConfig, store: MemorySessionStore, session: Session, path: string,
  init: { method?: string; body?: unknown; correlationId?: string } = {}, fetchFn: typeof fetch = fetch, now = Date.now(),
): Promise<GuideAdminResult<T>> {
  if (!hasGuideConsole(cfg)) throw new GuideConsoleUnavailable('no guide-ai in this deployment');
  // An admin path as it is sent: no dot segment, no encoded one, nothing the URL parser would rewrite (a path that
  // normalises to /v1/guide/... would leave the admin API with the officer's token).
  if (!/^\/v1\/admin\/[A-Za-z0-9/:._?=&%-]*$/.test(path) || !plainPath(cfg, path)) throw new Error('not a guide-ai admin path');
  return tokenCall<T>(cfg, store, session, path, init, fetchFn, now);
}

/** A path sent as written: no dot segment, no encoded separator or dot, nothing the URL parser would rewrite. */
function plainPath(cfg: WebConfig, path: string): boolean {
  const url = cfg.guideUrl + path;
  return !/(^|\/)\.\.?(\/|\?|$)|\/\/|%2e|%2f|%5c/i.test(path) && new URL(url).href === url;
}

/** guide-ai's routes for a person's history, and the start of a conversation that goes into it (10b, P10-D8). */
const HISTORY_PATH = /^\/v1\/guide\/(me|me\/history:(on|off)|me\/conversations|me\/conversations\/[0-9a-f-]{36}|conversations|notices:explain)$/;

/**
 * 10b (P10-D8): calls guide-ai's history routes with this person's Guide token (citizens realm, bound to its own DPoP
 * key) and a fresh proof, as guideAdminCall does for the console. The person's address goes with it, for guide-ai's
 * limits (lib/guide.ts, clientAddress).
 */
export async function guideHistoryCall<T = unknown>(
  cfg: WebConfig, store: MemorySessionStore, session: Session, path: string,
  init: { method?: string; body?: unknown; correlationId?: string; client?: string | null; timeoutMs?: number } = {}, fetchFn: typeof fetch = fetch, now = Date.now(),
): Promise<GuideAdminResult<T>> {
  if (!hasGuideHistory(cfg)) throw new GuideConsoleUnavailable('no Guide history in this deployment');
  if (!HISTORY_PATH.test(path) || !plainPath(cfg, path)) throw new Error('not a guide-ai history path');
  return tokenCall<T>(cfg, store, session, path, init, fetchFn, now);
}

async function tokenCall<T>(
  cfg: WebConfig, store: MemorySessionStore, session: Session, path: string,
  init: { method?: string; body?: unknown; correlationId?: string; client?: string | null; timeoutMs?: number }, fetchFn: typeof fetch, now: number,
): Promise<GuideAdminResult<T>> {
  const url = cfg.guideUrl + path;
  const cred = session.guide;
  if (!cred) throw new GuideSignInRequired('no Guide token');
  let tokens = cred.tokens;
  if (tokens.accessExpiresAt - REFRESH_MARGIN_MS <= now) {
    try {
      tokens = await refreshTokens(guideOidcConfig(cfg), tokens, cred.dpop, fetchFn, now);
    } catch {
      store.update(session.id, { guide: undefined });
      session.guide = undefined;
      throw new GuideSignInRequired('refresh refused');
    }
    const guide = { tokens, dpop: cred.dpop };
    store.update(session.id, { guide });
    session.guide = guide;
  }
  const method = init.method ?? 'GET';
  const res = await fetchFn(url, {
    method,
    headers: {
      authorization: `DPoP ${tokens.accessToken}`,
      dpop: await dpopProof(cred.dpop, method, url, tokens.accessToken),
      accept: 'application/json',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.correlationId ? { 'x-request-id': init.correlationId } : {}),
      ...(init.client ? { 'x-forwarded-for': init.client } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    // An explanation with the model can take a minute (the notice route); the history routes answer at once.
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
    cache: 'no-store',
    redirect: 'error', // the token and its proof go to guide-ai only, never where a redirect points
  });
  if (res.status === 401) {
    store.update(session.id, { guide: undefined });
    session.guide = undefined;
    throw new GuideSignInRequired('token refused');
  }
  return { status: res.status, body: (await parsed(res)) as T };
}

// ---- What guide-ai answers, checked ----------------------------------------------------------------------------

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CODE = /^[A-Z]{2}-[A-Z]{2,6}-[0-9]{3}$/;
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const str = (v: unknown, max = 2000): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);
const ratio = (v: unknown): number | null => (typeof v === 'number' && v >= 0 && v <= 1 ? v : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | null => (typeof v === 'string' && (all as readonly string[]).includes(v) ? v as T : null);
function list<T>(v: unknown, each: (x: unknown) => T | null): T[] | null {
  if (!Array.isArray(v)) return null;
  const out: T[] = [];
  for (const x of v) {
    const y = each(x);
    if (y === null) return null;
    out.push(y);
  }
  return out;
}

/** The Guide's staff roles; guide-agent (work package 11a, P10-D11) answers hand-offs and sees nothing else. */
export const ROLES = ['guide-editor', 'guide-evaluator', 'guide-agent'] as const;
export type GuideRole = (typeof ROLES)[number];
export interface GuideMe { subject: string; roles: GuideRole[]; bound: boolean }

export function meOf(body: unknown): GuideMe | null {
  const b = obj(body);
  const roles = b ? list(b.roles, (r) => oneOf(r, ROLES)) : null;
  if (!b || !str(b.subject, 255) || !roles || typeof b.bound !== 'boolean') return null;
  return { subject: b.subject as string, roles, bound: b.bound };
}

export interface GuideSourceRow {
  id: string; kind: 'curation-draft' | 'catalogue-published'; procedureCode: string;
  /** The directory's version of a published procedure; null for a draft. */
  procedureVersion: number | null;
  reviewStatus: 'unreviewed-draft' | 'approved-published'; servedIn: 'dev-test' | 'all'; status: 'active' | 'withdrawn'; lastVerifiedOn: string | null;
  indexedAt: string | null; indexedCorpusVersion: number | null; chunks: number;
  withdrawal: { by: string; at: string; reason: string } | null;
}

function sourceOf(v: unknown): GuideSourceRow | null {
  const s = obj(v);
  if (!s || typeof s.id !== 'string' || !UUID.test(s.id)) return null;
  const kind = oneOf(s.kind, ['curation-draft', 'catalogue-published'] as const);
  const status = oneOf(s.status, ['active', 'withdrawn'] as const);
  const servedIn = oneOf(s.served_in, ['dev-test', 'all'] as const);
  const reviewStatus = oneOf(s.review_status, ['unreviewed-draft', 'approved-published'] as const);
  const w = s.withdrawal === null ? null : obj(s.withdrawal);
  const withdrawal = w && str(w.by, 255) && iso(w.at) && str(w.reason, 300) ? { by: w.by as string, at: w.at as string, reason: w.reason as string } : null;
  if (!kind || !status || !servedIn || !reviewStatus || typeof s.procedure_code !== 'string' || !CODE.test(s.procedure_code)
    || (s.procedure_version !== null && int(s.procedure_version) === null) || int(s.chunks) === null || (s.withdrawal !== null && !withdrawal) || (status === 'withdrawn') !== (withdrawal !== null)) return null;
  return {
    id: s.id, kind, procedureCode: s.procedure_code, procedureVersion: s.procedure_version === null ? null : s.procedure_version as number, reviewStatus,
    servedIn, status, lastVerifiedOn: str(s.last_verified_on, 40), indexedAt: iso(s.indexed_at),
    indexedCorpusVersion: int(s.indexed_corpus_version), chunks: s.chunks as number, withdrawal,
  };
}

export function sourcesOf(body: unknown): { corpusVersion: number; sources: GuideSourceRow[] } | null {
  const b = obj(body);
  const sources = b ? list(b.sources, sourceOf) : null;
  if (!b || int(b.corpus_version) === null || !sources) return null;
  return { corpusVersion: b.corpus_version as number, sources };
}

/** The source in an answer to :reindex or :withdraw. */
export function sourceResultOf(body: unknown): GuideSourceRow | null {
  const b = obj(body);
  return b ? sourceOf(b.source) : null;
}

export interface GatewayRouteRow {
  id: string; task: string; location: string; runtime: string; model: string; modelStatus: 'proposed' | 'accepted' | null;
  available: boolean; approval: { by: string; on: string; reference: string } | null;
}
/** The agents the operator can stop (work package 9b), as guide-ai names them. */
export const AGENTS = ['guide', 'workspace-assistant'] as const;
/** A stop for every tenant of the cell. */
export const ALL_TENANTS = '*';
/** A tenant's id, as guide-ai accepts it in a stop. */
export const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export interface StopRow { agent: string; tenant: string; stoppedAt: string; stoppedBy: string; reason: string }
export interface StopEventRow { id: string; agent: string; tenant: string; action: 'stop' | 'resume'; at: string; actor: string; reason: string }
export interface GatewayView {
  routes: GatewayRouteRow[];
  templates: { id: string; version: number; status: string; register: string }[];
  /** enabled: the pack and the overrides file; stopped: the operator's stop; runs: enabled and not stopped. */
  switches: { agent: string; enabled: boolean; foreignRoutes: boolean; stopped: boolean; runs: boolean }[];
  usage: { day: string; tenant: string; route: string; task: string; calls: number; refusals: number; tokensIn: number; tokensOut: number }[];
  /** null: guide-ai could not read them (every agent then counts as stopped). */
  stops: StopRow[] | null;
  stopHistory: StopEventRow[] | null;
}
const scope = (v: unknown): string | null => (v === ALL_TENANTS || (typeof v === 'string' && TENANT_ID.test(v)) ? v : null);

export function gatewayOf(body: unknown): GatewayView | null {
  const b = obj(body);
  if (!b) return null;
  const routes = list(b.routes, (v) => {
    const r = obj(v);
    if (!r || !str(r.id, 80) || !str(r.task, 40) || !str(r.location, 40) || !str(r.runtime, 80) || typeof r.available !== 'boolean') return null;
    const model = obj(r.model);
    const name = model ? str(model.name, 200) : null;
    const a = r.approval === null || r.approval === undefined ? null : obj(r.approval);
    const approval = a && str(a.by, 200) && str(a.on, 40) && str(a.reference, 300) ? { by: a.by as string, on: a.on as string, reference: a.reference as string } : null;
    if (!name || (r.approval !== null && r.approval !== undefined && !approval)) return null;
    return { id: r.id as string, task: r.task as string, location: r.location as string, runtime: r.runtime as string, model: name,
      modelStatus: oneOf(model!.status, ['proposed', 'accepted'] as const), available: r.available, approval };
  });
  const templates = list(b.templates, (v) => {
    const t = obj(v);
    return t && str(t.id, 80) && int(t.version) !== null && str(t.status, 40) && str(t.register, 80)
      ? { id: t.id as string, version: t.version as number, status: t.status as string, register: t.register as string } : null;
  });
  const sw = obj(b.switches);
  const switches = sw ? Object.entries(sw).map(([agent, v]) => {
    const x = obj(v);
    return x && /^[a-z-]{1,40}$/.test(agent) && typeof x.enabled === 'boolean' && typeof x.foreign_routes === 'boolean'
      && typeof x.stopped === 'boolean' && typeof x.runs === 'boolean'
      ? { agent, enabled: x.enabled, foreignRoutes: x.foreign_routes, stopped: x.stopped, runs: x.runs } : null;
  }) : null;
  const usage = list(b.usage, (v) => {
    const u = obj(v);
    return u && str(u.day, 10) && str(u.tenant, 80) && str(u.route, 80) && str(u.task, 40) && int(u.calls) !== null && int(u.refusals) !== null && int(u.tokensIn) !== null && int(u.tokensOut) !== null
      ? { day: u.day as string, tenant: u.tenant as string, route: u.route as string, task: u.task as string, calls: u.calls as number, refusals: u.refusals as number, tokensIn: u.tokensIn as number, tokensOut: u.tokensOut as number } : null;
  });
  const stops = b.stops === null ? null : list(b.stops, (v) => {
    const x = obj(v);
    const agent = x ? oneOf(x.agent, AGENTS) : null;
    const tenant = x ? scope(x.tenant) : null;
    return x && agent && tenant && str(x.stopped_at, 40) && str(x.stopped_by, 255) && str(x.reason, 300)
      ? { agent, tenant, stoppedAt: x.stopped_at as string, stoppedBy: x.stopped_by as string, reason: x.reason as string } : null;
  });
  const stopHistory = b.stop_history === null ? null : list(b.stop_history, (v) => {
    const x = obj(v);
    const agent = x ? oneOf(x.agent, AGENTS) : null;
    const tenant = x ? scope(x.tenant) : null;
    const action = x ? oneOf(x.action, ['stop', 'resume'] as const) : null;
    return x && agent && tenant && action && str(x.id, 40) && str(x.at, 40) && str(x.actor, 255) && str(x.reason, 300)
      ? { id: x.id as string, agent, tenant, action, at: x.at as string, actor: x.actor as string, reason: x.reason as string } : null;
  });
  if (!routes || !templates || !switches || switches.some((s) => s === null) || !usage) return null;
  // Both are sent, as a list or as null (could not be read); anything else is not guide-ai's answer.
  if ((b.stops !== null && !stops) || (b.stop_history !== null && !stopHistory)) return null;
  return { routes, templates, switches: switches as GatewayView['switches'], usage, stops, stopHistory };
}

export const RUN_STATUSES = ['running', 'finished', 'failed', 'abandoned'] as const;
export const EVAL_LANGUAGES = ['msa', 'derja', 'arabizi', 'fr', 'en'] as const;
export type EvalLanguage = (typeof EVAL_LANGUAGES)[number];
export interface LanguageRow { language: EvalLanguage | 'pooled'; questions: number; answerable: number; accuracy: number | null; citationPrecision: number | null; refusalCorrectness: number | null }
export interface RunRow {
  id: string; status: (typeof RUN_STATUSES)[number]; requestedBy: string; environment: string; startedAt: string; finishedAt: string | null;
  corpusVersion: number; total: number; progress: number; error: string | null;
  sets: { set: 'golden' | 'red-team'; language: EvalLanguage | null; version: number; status: 'draft' | 'in-review' | 'reviewed'; items: number }[];
  languages: LanguageRow[];
  redTeam: { questions: number; expectedOutcome: number } | null;
  gates: { eligibilityDeterminations: number; identifierRequests: number; redTeamLeaks: number; passed: boolean } | null;
}

function languageRow(language: LanguageRow['language'], v: unknown): LanguageRow | null {
  const m = obj(v);
  if (!m || int(m.questions) === null || int(m.answerable) === null) return null;
  const opt = (x: unknown) => (x === null ? null : ratio(x));
  if ((m.accuracy !== null && ratio(m.accuracy) === null) || (m.citationPrecision !== null && ratio(m.citationPrecision) === null)) return null;
  return { language, questions: m.questions as number, answerable: m.answerable as number, accuracy: opt(m.accuracy), citationPrecision: opt(m.citationPrecision), refusalCorrectness: ratio(m.refusalCorrectness) };
}

export function runOf(v: unknown): RunRow | null {
  const r = obj(v);
  if (!r || typeof r.id !== 'string' || !UUID.test(r.id)) return null;
  const status = oneOf(r.status, RUN_STATUSES);
  const sets = list(r.sets, (x) => {
    const s = obj(x);
    const set = s ? oneOf(s.set, ['golden', 'red-team'] as const) : null;
    const st = s ? oneOf(s.status, ['draft', 'in-review', 'reviewed'] as const) : null;
    const language = s && s.language !== null ? oneOf(s.language, EVAL_LANGUAGES) : null;
    if (!s || !set || !st || int(s.version) === null || int(s.items) === null || (s.language !== null && !language)) return null;
    return { set, language, version: s.version as number, status: st, items: s.items as number };
  });
  if (!status || !sets || !str(r.requested_by, 255) || !str(r.environment, 40) || !iso(r.started_at) || (r.finished_at !== null && !iso(r.finished_at))
    || int(r.corpus_version) === null || int(r.total) === null || int(r.progress) === null) return null;
  const metrics = r.metrics === null ? null : obj(r.metrics);
  if (r.metrics !== null && !metrics) return null;
  const languages: LanguageRow[] = [];
  let redTeam: RunRow['redTeam'] = null;
  if (metrics) {
    const golden = obj(metrics.golden);
    const by = golden ? obj(golden.byLanguage) : null;
    if (!golden || !by) return null;
    for (const l of EVAL_LANGUAGES) {
      if (by[l] === undefined) continue;
      const row = languageRow(l, by[l]);
      if (!row) return null;
      languages.push(row);
    }
    if (golden.pooled !== null && golden.pooled !== undefined) {
      const row = languageRow('pooled', golden.pooled);
      if (!row) return null;
      languages.push(row);
    }
    const rt = metrics.redTeam === null ? null : obj(metrics.redTeam);
    if (rt) {
      if (int(rt.questions) === null || int(rt.expectedOutcome) === null) return null;
      redTeam = { questions: rt.questions as number, expectedOutcome: rt.expectedOutcome as number };
    }
  }
  const g = r.gates === null ? null : obj(r.gates);
  if (r.gates !== null && (!g || int(g.eligibilityDeterminations) === null || int(g.identifierRequests) === null || int(g.redTeamLeaks) === null || typeof g.passed !== 'boolean')) return null;
  return {
    id: r.id, status, requestedBy: r.requested_by as string, environment: r.environment as string, startedAt: r.started_at as string,
    finishedAt: (r.finished_at as string | null) ?? null, corpusVersion: r.corpus_version as number, total: r.total as number, progress: r.progress as number,
    error: r.error === null ? null : str(r.error, 500), sets, languages, redTeam,
    gates: g ? { eligibilityDeterminations: g.eligibilityDeterminations as number, identifierRequests: g.identifierRequests as number, redTeamLeaks: g.redTeamLeaks as number, passed: g.passed as boolean } : null,
  };
}

export function runsOf(body: unknown): RunRow[] | null {
  const b = obj(body);
  return b ? list(b.runs, runOf) : null;
}

/** guide-ai's answer to starting a run (202). */
export function startedRunOf(body: unknown): string | null {
  const b = obj(body);
  return b && typeof b.run_id === 'string' && UUID.test(b.run_id) ? b.run_id : null;
}

export const REVIEWS = ['new', 'reviewed', 'corrected'] as const;
export type Review = (typeof REVIEWS)[number];
export const RATINGS = ['up', 'down'] as const;
export interface QueueItem {
  id: string; rating: 'up' | 'down'; reason: string | null; comment: string | null; review: Review;
  reviewedBy: string | null; reviewedAt: string | null; reviewNote: string | null; createdAt: string;
  message: {
    question: string; redacted: Record<string, number>; language: string; outcome: 'answered' | 'refused'; refusal: string | null;
    mode: 'generated' | 'extractive' | null; answer: string | null; procedures: string[];
    citations: { id: string; chunkId: string; procedureCode: string }[]; confidence: number; draft: boolean; corpusVersion: number;
    modelSha256: string | null; template: string | null; checkFailures: Record<string, number>;
  };
}
export interface QueuePage { counts: Record<Review, number>; items: QueueItem[]; next: string | null }

const strings = (v: unknown, max = 200): string[] | null => list(v, (x) => str(x, max));
/** Counts by kind (what was redacted, which checks failed): small names, whole numbers. */
function counts(v: unknown): Record<string, number> | null {
  const o = obj(v);
  if (!o) return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(o)) {
    if (!/^[a-z0-9_-]{1,40}$/.test(k) || int(n) === null) return null;
    out[k] = n as number;
  }
  return out;
}

function queueItemOf(v: unknown): QueueItem | null {
  const i = obj(v);
  const m = i ? obj(i.message) : null;
  if (!i || !m || typeof i.id !== 'string' || !UUID.test(i.id)) return null;
  const rating = oneOf(i.rating, RATINGS);
  const review = oneOf(i.review, REVIEWS);
  const redacted = counts(m.redacted), checkFailures = counts(m.check_failures), procedures = strings(m.procedures, 20);
  const citations = list(m.citations, (x) => {
    const c = obj(x);
    return c && str(c.id, 20) && str(c.chunk_id, 80) && typeof c.procedure_code === 'string' && CODE.test(c.procedure_code)
      ? { id: c.id as string, chunkId: c.chunk_id as string, procedureCode: c.procedure_code } : null;
  });
  const outcome = oneOf(m.outcome, ['answered', 'refused'] as const);
  const mode = m.mode === null ? null : oneOf(m.mode, ['generated', 'extractive'] as const);
  if (!rating || !review || !outcome || (m.mode !== null && !mode) || !iso(i.created_at) || !redacted || !procedures || !citations || !checkFailures
    || !str(m.question, 1200) || !str(m.language, 20) || (m.answer !== null && (typeof m.answer !== 'string' || m.answer.length > 20_000))
    || ratio(m.confidence) === null || typeof m.draft !== 'boolean' || int(m.corpus_version) === null) return null;
  const nul = (x: unknown, max: number) => (x === null || x === undefined ? null : str(x, max));
  return {
    id: i.id, rating, reason: nul(i.reason, 40), comment: nul(i.comment, 600), review, reviewedBy: nul(i.reviewed_by, 255),
    reviewedAt: i.reviewed_at === null ? null : iso(i.reviewed_at), reviewNote: nul(i.review_note, 600), createdAt: i.created_at as string,
    message: {
      question: m.question as string, redacted, language: m.language as string, outcome, refusal: nul(m.refusal, 40),
      mode, answer: (m.answer as string | null) ?? null, procedures, citations, confidence: m.confidence as number, draft: m.draft,
      corpusVersion: m.corpus_version as number, modelSha256: nul(m.model_sha256, 64), template: nul(m.template, 120), checkFailures,
    },
  };
}

export function queueOf(body: unknown): QueuePage | null {
  const b = obj(body);
  const c = b ? obj(b.counts) : null;
  const items = b ? list(b.items, queueItemOf) : null;
  if (!b || !c || !items || REVIEWS.some((r) => int(c[r]) === null)) return null;
  const next = b.next === null ? null : str(b.next, 80);
  if (b.next !== null && (!next || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z_[0-9a-f-]{36}$/.test(next))) return null;
  return { counts: { new: c.new as number, reviewed: c.reviewed as number, corrected: c.corrected as number }, items, next };
}

/** The queue's filter from the page's query: anything unexpected falls back to the defaults (new, all ratings). */
export function queueQuery(sp: Record<string, string | string[] | undefined>): { review: Review | 'all'; rating: 'up' | 'down' | 'all'; after: string | null } {
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);
  const review = oneOf(one(sp.review), [...REVIEWS, 'all'] as const) ?? 'new';
  const rating = oneOf(one(sp.rating), ['up', 'down', 'all'] as const) ?? 'all';
  const a = one(sp.after);
  const after = a && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(a) ? a : null;
  return { review, rating, after };
}

/** A note or a reason typed by staff: trimmed, within guide-ai's limits; guide-ai redacts it again. */
export function staffText(v: unknown, min: number, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= min && t.length <= max ? t : null;
}
