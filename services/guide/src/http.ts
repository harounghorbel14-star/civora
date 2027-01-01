import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse, STATUS_CODES } from 'node:http';
import type { Citizen, CitizenVerifier } from './auth/citizen';
import { DpopError, verifyDpopProof } from './auth/dpop';
import { ROLES, type Staff, type StaffVerifier, TokenError } from './auth/staff';
import { CatalogueUnavailable } from './corpus/catalogue-client';
import { ContentError } from './corpus/content';
import { DraftsRefused } from './corpus/drafts';
import { type CorpusPipeline, NotFound } from './corpus/pipeline';
import { type CorpusStore, SourceNotActive, type SourceRecord } from './corpus/store';
import { type Guide, type GuideAnswer } from './answer/guide';
import { NOTICES, type NoticeExplainer, type NoticeExplanation } from './answer/notice';
import { EvalRunning, type EvalRunner, parseRunRequest } from './eval/runs';
import type { Gateway } from './gateway/gateway';
import { ClientKey, Limiter, PUBLIC_LIMITS } from './guard/rate-limit';
import { redact } from './guard/redact';
import { redactNotice } from './guard/notice-redact';
import { DISCLAIMER, NOTICE_KEPT, NOTICE_NOT_KEPT } from './guard/texts';
import type { LimitName, Metrics } from './metrics';
import { ConversationFull, ConversationNotFound, FeedbackExists, FeedbackNotFound, type GuideStore, HISTORY_DAYS, type HistoryItem, MessageNotFound, type QueueItem,
  type Review } from './store/guide-store';
import type { Retrieval, Retriever } from './retrieval/retriever';
import { ALL_TENANTS, AlreadyStopped, type AgentStop, type AgentStops, NotStopped, type StopEvent } from './store/agent-stops';
import { type Handoff, HandoffConflict, type HandoffEvent, HandoffExists, HandoffNotFound, HANDOFF_STATES, HANDOFFS, type HandoffState, type Handoffs,
  NothingToHandOff } from './store/handoffs';

/**
 * guide-ai's HTTP interface. Plain node:http, as the health bridge: a small surface to review.
 *   GET  /healthz/live, /healthz/ready
 *   GET  /v1/admin/corpus/sources                     the corpus, for the admin console (P10-D7)
 *   POST /v1/admin/corpus/sources                     register a source (P10-API3)
 *   POST /v1/admin/corpus/sources/{id}:reindex        fetch, chunk and index it again (P10-API3)
 *   POST /v1/admin/corpus/sources/{id}:withdraw       take it out of answers: {reason} (work package 8b, P10-D7)
 *   GET  /v1/admin/me                                 who is calling and which Guide roles they hold (the console)
 *   GET  /v1/admin/feedback[?review=&rating=&limit=&after=] the review queue, newest first (P10-D7, P10-F5)
 *   POST /v1/admin/feedback/{id}:review               {review: reviewed|corrected, note?} (P10-D7)
 *   POST /v1/admin/retrieval/search                   what retrieval finds for a question, for evaluators and editors
 *                                                     (P10-D7; no model is called)
 *   GET  /v1/admin/gateway                            the model routes, templates, limits, the operator's switches, the
 *                                                     stops and their history, the usage of the last two days (P10-D3, P10-D7)
 *   POST /v1/admin/agents/{agent}:stop                stop an agent's model calls now, for one tenant or the whole cell:
 *                                                     {reason, tenant?} (no tenant: the cell); any Guide role (work package 9b)
 *   POST /v1/admin/agents/{agent}:resume              lift that stop: back to the pack's switch and the overrides file;
 *                                                     {reason, tenant?}; editors only
 *   GET  /v1/admin/eval/runs                          evaluation runs, latest first (P10-API4)
 *   POST /v1/admin/eval/runs                          start one: {sets?, languages?}; one at a time; evaluators only
 *   GET  /v1/admin/eval/runs/{id}[?results=failed|all] one run, with its results
 *   POST /v1/guide/conversations                      anonymous: a conversation and its secret (P10-API1)
 *   POST /v1/guide/conversations/{id}/messages        a question; the answer, cited, or a refusal (P10-API1)
 *   POST /v1/guide/feedback                           thumbs up or down on one answer (P10-API2, P10-F5)
 *   POST /v1/guide/notices:explain                    {text, keep?}: a pasted notice, redacted in the cell, explained from the
 *                                                     procedure it is about; nothing of it stored unless a signed-in person
 *                                                     with the history on sends keep (P10-D9, work package 10b)
 *   GET  /v1/guide/conversations/{id}/handoff        the conversation's hand-off to a person, with the agent's answer once
 *                                                     given (P10-D11, work package 11a)
 *   POST /v1/guide/conversations/{id}/handoff        {ui_language, note?}: ask for a person; one per conversation
 *   POST /v1/guide/conversations/{id}/handoff:withdraw  withdraw it while it waits or is taken
 *   GET  /v1/admin/handoffs[?state=&after=]           the call centre's queue: open (waiting or taken) by default; guide-agent
 *   GET  /v1/admin/handoffs/{id}                      one hand-off and its conversation as stored (redacted); the reading is logged
 *   POST /v1/admin/handoffs/{id}:claim                take it (one agent at a time)
 *   POST /v1/admin/handoffs/{id}:release              give it back to the queue (the agent who took it)
 *   POST /v1/admin/handoffs/{id}:answer               {text}: answer it in writing (the agent who took it); closes it
 * The /v1/guide routes are public in design, but not opened on the edge gateway without the founder (Q10-4); they take
 * the conversation's secret as a bearer token, and are rate-limited per client and per conversation (P10-SEC3).
 * Admin routes: staff realm, the cell operator's tenant, role guide-editor, guide-evaluator or guide-agent as each route says; a staff
 * token bound to a key (DPoP) needs its proof, and the console's client may not send a bearer token (work package 8b). Errors are RFC 9457 problem details with a
 * fixed title; request input is never echoed. Logs carry the route, status and request id, never a body.
 */
const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const MAX_BODY = 4 * 1024;
/** A notice: NOTICES.maxLength characters, three bytes each in UTF-8, or six when a client escapes them in JSON. */
const NOTICE_BODY = 40 * 1024;

export interface Deps {
  store: CorpusStore;
  pipeline: CorpusPipeline;
  retriever: Retriever;
  gateway: Gateway;
  guide: Guide;
  guideStore: GuideStore;
  evals: EvalRunner;
  /** Behind the edge gateway: the client's address is the last X-Forwarded-For entry. */
  trustProxy?: boolean;
  verifier: StaffVerifier;
  operatorTenant: string;
  /** The operator's stops (work package 9b). Without them the stop routes answer 503 (tests of other routes only). */
  stops?: AgentStops;
  /** The base URLs guide-ai is reached at, for DPoP proofs; empty: the request's Host (dev and test). */
  publicUrls?: string[];
  /** Clients whose staff tokens must be DPoP-bound. */
  dpopRequiredClients?: Set<string>;
  ready: () => Promise<boolean>;
  log?: (line: Record<string, unknown>) => void;
  /** Counters for abuse monitoring (P10-SEC4), served on their own port by main.ts. */
  metrics?: Metrics;
  /** 10b (P10-D8): signed-in people's tokens, for the opt-in history. Absent: no history in this cell. */
  citizens?: CitizenVerifier;
  /** 10b (P10-D9): the notice explainer. Absent: the route answers 404 (tests of other routes only). */
  notices?: NoticeExplainer;
  /** 11a (P10-D11): hand-offs to a person. Absent: their routes answer 404 (tests of other routes only). */
  handoffs?: Handoffs;
}

class Problem extends Error {
  constructor(readonly status: number, readonly detail: string) { super(detail); }
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json'): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function problem(res: ServerResponse, status: number, detail: string): void {
  send(res, status, { type: 'about:blank', title: STATUS_CODES[status] ?? 'Error', status, detail }, 'application/problem+json');
}

async function body(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  if (!/^application\/json(;|$)/.test(req.headers['content-type'] ?? '')) throw new Problem(415, 'a JSON body is required');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const p of req as AsyncIterable<Buffer>) {
    size += p.length;
    if (size > max) throw new Problem(413, 'the body is too large');
    parts.push(p);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    throw new Problem(400, 'the body is not JSON');
  }
}

export function view(s: SourceRecord): Record<string, unknown> {
  return {
    id: s.id, kind: s.kind, procedure_code: s.procedureCode, procedure_version: s.procedureVersion, review_status: s.reviewStatus,
    served_in: s.servedIn, status: s.status, checksum: s.checksum, last_verified_on: s.lastVerifiedOn, indexed_at: s.indexedAt,
    indexed_corpus_version: s.indexedCorpusVersion, chunks: s.chunks,
    withdrawal: s.withdrawal ? { by: s.withdrawal.by, at: s.withdrawal.at, reason: s.withdrawal.reason } : null,
  };
}

const REVIEWS = ['new', 'reviewed', 'corrected', 'all'] as const;

/** The queue's query: review state (default new), rating (default all), page size (default 20, at most 50), paging. */
export function queueFilter(url: string): { review: Review | 'all'; rating: 'up' | 'down' | 'all'; limit: number; after: { createdAt: Date; id: string } | null } {
  let q: URLSearchParams;
  try { q = new URL(url, 'http://guide').searchParams; } catch { q = new URLSearchParams(); }
  for (const k of q.keys()) if (!['review', 'rating', 'limit', 'after'].includes(k)) throw new Problem(400, 'unknown query parameter');
  const review = q.get('review') ?? 'new';
  if (!(REVIEWS as readonly string[]).includes(review)) throw new Problem(400, 'review is new, reviewed, corrected or all');
  const rating = q.get('rating') ?? 'all';
  if (rating !== 'up' && rating !== 'down' && rating !== 'all') throw new Problem(400, 'rating is up, down or all');
  const limit = Number(q.get('limit') ?? '20');
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Problem(400, 'limit is 1 to 50');
  // The previous page's "next": the last item's time (ISO 8601, UTC) and id.
  const a = q.get('after');
  let after: { createdAt: Date; id: string } | null = null;
  if (a !== null) {
    const m = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)_${UUID}$`).exec(a);
    const t = m ? new Date(m[1]!) : null;
    if (!m || !t || Number.isNaN(t.getTime())) throw new Problem(400, 'after is the previous page\'s next');
    after = { createdAt: t, id: m[2]! };
  }
  return { review: review as Review | 'all', rating, limit, after };
}

/** The queue's filter from the query string: a state or open (waiting or taken), and where the last page ended. */
export function handoffFilter(url: string): { state: HandoffState | 'open'; after: { requestedAt: Date; id: string } | null } {
  let q: URLSearchParams;
  try { q = new URL(url, 'http://guide').searchParams; } catch { throw new Problem(400, 'the query is not valid'); }
  const state = q.get('state') ?? 'open';
  if (state !== 'open' && !(HANDOFF_STATES as readonly string[]).includes(state)) throw new Problem(400, `state is open or one of ${HANDOFF_STATES.join(', ')}`);
  const a = q.get('after');
  let after: { requestedAt: Date; id: string } | null = null;
  if (a !== null) {
    const m = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z)_${UUID}$`).exec(a);
    const at = m ? new Date(m[1]!) : null;
    if (!m || !at || Number.isNaN(at.getTime())) throw new Problem(400, 'after is the next value of the last page');
    after = { requestedAt: at, id: m[2]! };
  }
  return { state: state as HandoffState | 'open', after };
}

export function queueView(i: QueueItem): Record<string, unknown> {
  const m = i.message;
  return {
    id: i.id, rating: i.rating, reason: i.reason, comment: i.comment, review: i.review, reviewed_by: i.reviewedBy, reviewed_at: i.reviewedAt,
    review_note: i.reviewNote, created_at: i.createdAt, expires_at: i.expiresAt,
    message: {
      id: m.id, question: m.question, redacted: m.redacted, language: m.language, outcome: m.outcome, refusal: m.refusal, mode: m.mode,
      answer: m.answer, procedures: m.procedures, citations: m.citations, confidence: Math.round(m.confidence * 1000) / 1000, draft: m.draft,
      corpus_version: m.corpusVersion, model_sha256: m.modelSha256, template: m.template, check_failures: m.checkFailures, created_at: m.createdAt,
    },
  };
}

export function stopView(s: AgentStop): Record<string, unknown> {
  return { agent: s.agent, tenant: s.tenant, stopped_at: s.stoppedAt, stopped_by: s.stoppedBy, reason: s.reason };
}

export function eventView(e: StopEvent): Record<string, unknown> {
  return { id: e.id, agent: e.agent, tenant: e.tenant, action: e.action, at: e.at, actor: e.actor, reason: e.reason };
}

export function retrievalView(r: Retrieval): Record<string, unknown> {
  return {
    language: r.analysis.detected.language, language_confidence: r.analysis.detected.confidence, intents: r.analysis.intents,
    terms: r.analysis.terms.map((t) => ({ term: t.term, weight: Math.round(t.weight * 1000) / 1000, via: t.via })),
    mode: r.mode, corpus_version: r.corpusVersion, coverage: r.coverage, margin: r.margin, confidence: r.confidence,
    procedures: r.procedures.map((p) => ({ code: p.code, source_id: p.sourceId, review_status: p.reviewStatus, title: p.title, score: p.score })),
    passages: r.passages.map((p) => ({ chunk_id: p.chunkId, procedure_code: p.procedureCode, language: p.language, section: p.section,
      position: p.position, text: p.text, source_urls: p.sourceUrls, score: p.score })),
  };
}

/** What a person sees of an answer: never the store's record. */
export function answerView(messageId: string, a: GuideAnswer): Record<string, unknown> {
  return {
    message_id: messageId, outcome: a.outcome, refusal: a.refusal, mode: a.mode, language: a.language, ui_language: a.ui_language,
    text: a.text, citations: a.citations, procedure: a.procedure, suggestions: a.suggestions, walkthrough: a.walkthrough,
    confidence: Math.round(a.confidence * 1000) / 1000, draft: a.draft, notices: a.notices, disclaimer: a.disclaimer,
  };
}

/**
 * What a person sees of an explained notice: the notice as the Guide read it (redacted), the sentences quoted from it,
 * the explanation and its sources, and whether anything was kept. Never the store's record.
 */
export function noticeView(a: NoticeExplanation, kept: { conversationId: string } | null, keepAsked: boolean): Record<string, unknown> {
  return {
    outcome: a.outcome, refusal: a.refusal, mode: a.mode, language: a.language, ui_language: a.ui_language, redacted_notice: a.redacted_notice,
    points: a.points, text: a.text, citations: a.citations, procedure: a.procedure, suggestions: a.suggestions,
    confidence: Math.round(a.confidence * 1000) / 1000, draft: a.draft,
    notices: [...a.notices, kept ? NOTICE_KEPT[a.ui_language] : NOTICE_NOT_KEPT[a.ui_language]], disclaimer: a.disclaimer,
    kept: kept !== null, conversation_id: kept?.conversationId ?? null,
    // Asked to keep it, with the history off: nothing was written, and the person can turn the history on first.
    ...(keepAsked && !kept ? { not_kept: 'history-off' } : {}),
  };
}

/**
 * The route a request was for, from its method and path, for the log line and the metrics: also when it failed (a 401,
 * a 429), so errors are counted against their route and not as `unknown` (S10-2). Only names from a fixed list.
 */
/** A hand-off as the person sees it: its state and, once given, the agent's answer; never who the agent is. */
export function handoffPersonView(h: Handoff): Record<string, unknown> {
  return { handoff_id: h.id, state: h.state, ui_language: h.uiLanguage, requested_at: h.requestedAt.toISOString(),
    answered_at: h.answeredAt?.toISOString() ?? null, withdrawn_at: h.withdrawnAt?.toISOString() ?? null, answer: h.state === 'answered' ? h.answer : null };
}

/** A hand-off as an agent sees it: whether it is taken and by them, never another agent's identifier. */
export function handoffStaffView(h: Handoff, subject: string): Record<string, unknown> {
  return { handoff_id: h.id, state: h.state, ui_language: h.uiLanguage, note: h.note, requested_at: h.requestedAt.toISOString(),
    taken: h.claimedBy !== null, taken_by_me: h.claimedBy === `staff:${subject}`, claimed_at: h.claimedAt?.toISOString() ?? null,
    answer: h.answer, answered_at: h.answeredAt?.toISOString() ?? null, withdrawn_at: h.withdrawnAt?.toISOString() ?? null,
    messages: h.messages, first_question: h.firstQuestion };
}

/** One step of a hand-off for an agent: who as the person, this agent, or another agent. */
export function handoffEventView(e: HandoffEvent, subject: string): Record<string, unknown> {
  return { action: e.action, at: e.at.toISOString(), by: e.actor === 'person' ? 'person' : e.actor === `staff:${subject}` ? 'you' : 'agent' };
}

const UI_LANGUAGES = ['ar', 'fr', 'en'];

export function routeName(method: string, path: string): string {
  const id = (re: string) => new RegExp(`^${re.replace('{id}', UUID)}$`).test(path);
  if (path === '/healthz/live') return 'live';
  if (path === '/healthz/ready') return 'ready';
  if (path === '/v1/admin/corpus/sources') return method === 'POST' ? 'corpus-register' : 'corpus-list';
  if (path === '/v1/admin/retrieval/search') return 'retrieval-search';
  if (path === '/v1/admin/gateway') return 'gateway';
  const ag = /^\/v1\/admin\/agents\/(?:guide|workspace-assistant):(stop|resume)$/.exec(path);
  if (ag) return `agent-${ag[1]}`;
  if (path === '/v1/admin/eval/runs') return method === 'POST' ? 'eval-start' : 'eval-runs';
  if (id('/v1/admin/eval/runs/{id}')) return 'eval-run';
  if (path === '/v1/guide/conversations') return 'guide-conversation';
  if (id('/v1/guide/conversations/{id}/messages')) return 'guide-message';
  if (path === '/v1/guide/feedback') return 'guide-feedback';
  if (path === '/v1/guide/notices:explain') return 'guide-notice';
  if (id('/v1/guide/conversations/{id}/handoff')) return method === 'POST' ? 'handoff-request' : 'handoff-read';
  if (id('/v1/guide/conversations/{id}/handoff:withdraw')) return 'handoff-withdraw';
  if (path === '/v1/admin/handoffs') return 'handoff-queue';
  if (id('/v1/admin/handoffs/{id}')) return 'handoff-open';
  const ho = new RegExp(`^/v1/admin/handoffs/${UUID}:(claim|release|answer)$`).exec(path);
  if (ho) return `handoff-${ho[2]}`;
  if (path === '/v1/guide/me') return 'me';
  if (path === '/v1/guide/me/history:on') return 'history-on';
  if (path === '/v1/guide/me/history:off') return 'history-off';
  if (path === '/v1/guide/me/conversations') return 'history-list';
  if (id('/v1/guide/me/conversations/{id}')) return method === 'DELETE' ? 'history-delete' : 'history-read';
  if (path === '/v1/admin/me') return 'admin-me';
  if (path === '/v1/admin/feedback') return 'feedback-queue';
  if (id('/v1/admin/feedback/{id}:review')) return 'feedback-review';
  if (id('/v1/admin/corpus/sources/{id}:withdraw')) return 'corpus-withdraw';
  if (id('/v1/admin/corpus/sources/{id}:reindex')) return 'corpus-reindex';
  return 'unknown';
}

/** A conversation of a person's history as the API shows it. */
function historyView(h: HistoryItem): Record<string, unknown> {
  return { conversation_id: h.id, created_at: h.createdAt.toISOString(), expires_at: h.expiresAt.toISOString(), messages: h.messages, first_question: h.firstQuestion, kind: h.kind };
}

const TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/;
const FEEDBACK_REASONS = ['wrong', 'incomplete', 'unclear', 'not-cited', 'out-of-date', 'other'];

class TooMany extends Error {
  constructor(readonly retryAfter: number, readonly limit: LimitName) { super('too many requests'); }
}

export function createGuideServer(d: Deps): Server {
  const log = d.log ?? ((l) => process.stdout.write(`${JSON.stringify(l)}\n`));
  const clients = new ClientKey(d.trustProxy ?? false);
  const limits = {
    conversations: new Limiter(PUBLIC_LIMITS.conversationsPerClientPerHour, 3_600_000),
    messages: new Limiter(PUBLIC_LIMITS.messagesPerClientPer10Minutes, 600_000),
    perConversation: new Limiter(PUBLIC_LIMITS.messagesPerConversationPer10Minutes, 600_000),
    feedback: new Limiter(PUBLIC_LIMITS.feedbackPerClientPer10Minutes, 600_000),
    history: new Limiter(PUBLIC_LIMITS.historyPerPersonPer10Minutes, 600_000),
    notices: new Limiter(PUBLIC_LIMITS.noticesPerClientPer10Minutes, 600_000),
    handoffs: new Limiter(PUBLIC_LIMITS.handoffsPerClientPer10Minutes, 600_000),
  };
  const limit = (name: LimitName, l: Limiter, key: string) => { const wait = l.take(key); if (wait) throw new TooMany(wait, name); };
  const secret = (req: IncomingMessage) => {
    const m = TOKEN.exec(req.headers.authorization ?? '');
    if (!m?.[1]) throw new Problem(401, 'the conversation\'s token is required');
    return m[1];
  };

  const publicUrls = d.publicUrls ?? [];
  const dpopRequired = d.dpopRequiredClients ?? new Set(['civora-guide-web']);
  const baseUrls = (req: IncomingMessage): string[] => {
    if (publicUrls.length) return publicUrls;
    const host = req.headers.host ?? '';
    return /^[A-Za-z0-9.:[\]-]{1,255}$/.test(host) ? [`http://${host}`, `https://${host}`] : [];
  };

  /** A fresh DPoP proof for this method and URL, signed with the token's key, its identifier used once (RFC 9449). */
  async function proven(req: IncomingMessage, accessToken: string, jkt: string): Promise<void> {
    const proof = req.headers.dpop;
    if (typeof proof !== 'string') throw new Problem(401, 'a DPoP proof is required');
    let path = '/';
    try { path = new URL(req.url ?? '/', 'http://guide').pathname; } catch { /* checked by the route */ }
    try {
      await verifyDpopProof({ proof, method: req.method ?? 'GET', urls: baseUrls(req).map((b) => b + path), accessToken, jkt,
        claimJti: (digest, ttl) => d.guideStore.claimDpopJti(digest, ttl) });
    } catch (e) {
      if (e instanceof DpopError) throw new Problem(401, 'the DPoP proof is not valid');
      throw e;
    }
  }

  /**
   * 10b (P10-D8): a signed-in person's token, checked: the citizens realm, audience civora-guide, a known client, always
   * bound to a key and sent with the DPoP scheme and a fresh proof. A staff token is refused (it names another issuer).
   */
  async function citizen(req: IncomingMessage): Promise<Citizen> {
    if (!d.citizens) throw new Problem(404, 'this cell keeps no history');
    const m = /^DPoP ([A-Za-z0-9._~+/-]{20,8192}=*)$/.exec(req.headers.authorization ?? '');
    if (!m?.[1]) throw new Problem(401, 'a signed-in person\'s token, bound to a key (DPoP), is required');
    let c: Citizen;
    try {
      c = await d.citizens.verify(m[1]);
    } catch (e) {
      if (e instanceof TokenError) throw new Problem(401, 'the access token is not valid');
      throw e;
    }
    await proven(req, m[1], c.jkt);
    limit('history', limits.history, c.subject);
    return c;
  }

  /**
   * The caller's staff token, checked: a bearer token, or a token bound to a key with the DPoP scheme and a fresh proof
   * made for this method and URL (RFC 9449; work package 8b). Then the operator's tenant and one of the roles.
   */
  async function staff(req: IncomingMessage, role: string | string[]): Promise<Staff> {
    const roles = Array.isArray(role) ? role : [role];
    const h = req.headers.authorization ?? '';
    const m = /^(Bearer|DPoP) ([A-Za-z0-9._~+/-]{20,8192}=*)$/.exec(h);
    if (!m?.[2]) throw new Problem(401, 'a staff access token is required');
    const scheme = m[1];
    let s: Staff;
    try {
      s = await d.verifier.verify(m[2]);
    } catch (e) {
      if (e instanceof TokenError) throw new Problem(401, 'the access token is not valid');
      throw e;
    }
    if (!s.jkt) {
      if (scheme === 'DPoP' || (s.clientId && dpopRequired.has(s.clientId))) throw new Problem(401, 'this token must be bound to a key (DPoP)');
    } else {
      if (scheme !== 'DPoP') throw new Problem(401, 'a token bound to a key is sent with the DPoP scheme');
      await proven(req, m[2], s.jkt);
    }
    if (s.tenantId !== d.operatorTenant || !roles.some((r) => s.roles.includes(r))) throw new Problem(403, 'this needs the cell operator\'s guide role');
    return s;
  }

  async function route(req: IncomingMessage, res: ServerResponse, path: string): Promise<string> {
    const method = req.method ?? 'GET';
    if (path === '/healthz/live' && method === 'GET') { send(res, 200, { status: 'ok' }); return 'live'; }
    if (path === '/healthz/ready' && method === 'GET') {
      const ok = await d.ready().catch(() => false);
      send(res, ok ? 200 : 503, { status: ok ? 'ok' : 'unavailable' });
      return 'ready';
    }
    if (path === '/v1/admin/corpus/sources') {
      if (method === 'GET') {
        await staff(req, ROLES.editor);
        send(res, 200, { corpus_version: await d.store.corpusVersion(), sources: (await d.store.list()).map(view) });
        return 'corpus-list';
      }
      if (method === 'POST') {
        const s = await staff(req, ROLES.editor);
        const b = (await body(req)) as Record<string, unknown> | null;
        if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).sort().join() !== 'code,kind') throw new Problem(400, 'the body is {kind, code}');
        if (b.kind !== 'curation-draft' && b.kind !== 'catalogue-published') throw new Problem(400, 'kind is curation-draft or catalogue-published');
        if (typeof b.code !== 'string' || !/^[A-Z]{2}-[A-Z]{2,6}-[0-9]{3}$/.test(b.code)) throw new Problem(400, 'code is a procedure code');
        const r = await d.pipeline.register(b.kind, b.code, `staff:${s.subject}`);
        send(res, r.changed ? 201 : 200, { source: view(r.source), changed: r.changed });
        return 'corpus-register';
      }
      throw new Problem(405, 'method not allowed');
    }
    if (path === '/v1/admin/retrieval/search') {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      await staff(req, [ROLES.evaluator, ROLES.editor]);
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).join() !== 'question') throw new Problem(400, 'the body is {question}');
      if (typeof b.question !== 'string' || !b.question.trim() || b.question.length > 1000) throw new Problem(400, 'question is 1 to 1000 characters');
      send(res, 200, retrievalView(await d.retriever.search(b.question)));
      return 'retrieval-search';
    }
    if (path === '/v1/admin/gateway') {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      await staff(req, [ROLES.evaluator, ROLES.editor]);
      // The stops are read afresh; if they cannot be, the console says so rather than show none (the agents count as stopped).
      const stops = d.stops ? await Promise.all([d.stops.list(), d.stops.history()]).catch(() => null) : null;
      send(res, 200, { ...d.gateway.describe(), switches: await d.gateway.switches(d.operatorTenant), usage: d.gateway.usage(),
        stops: stops ? stops[0].map(stopView) : null, stop_history: stops ? stops[1].map(eventView) : null });
      return 'gateway';
    }
    const ag = /^\/v1\/admin\/agents\/(guide|workspace-assistant):(stop|resume)$/.exec(path);
    if (ag?.[1] && ag[2]) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const agent = ag[1] as AgentStop['agent'];
      // Stopping is any Guide role's; resuming is an editor's: it is easier to stop the model than to start it again.
      const s = await staff(req, ag[2] === 'stop' ? [ROLES.editor, ROLES.evaluator] : ROLES.editor);
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || !('reason' in b) || Object.keys(b).some((k) => k !== 'reason' && k !== 'tenant')) throw new Problem(400, 'the body is {reason, tenant?}');
      if (typeof b.reason !== 'string' || b.reason.trim().length < 3 || b.reason.length > 300) throw new Problem(400, 'reason is 3 to 300 characters');
      if (b.tenant !== undefined && (typeof b.tenant !== 'string' || !new RegExp(`^${UUID}$`).test(b.tenant))) throw new Problem(400, 'tenant is a tenant\'s id; without it, the whole cell');
      const tenant = (b.tenant as string | undefined) ?? ALL_TENANTS;
      if (!d.stops) throw new Problem(503, 'stops are not available here');
      // A staff note is redacted like a person's comment (P10-SEC2).
      const reason = redact(b.reason.trim()).text.slice(0, 300);
      try {
        if (ag[2] === 'stop') {
          const st = await d.stops.stop(agent, tenant, `staff:${s.subject}`, reason);
          log({ level: 'warn', msg: 'agent stopped by the operator', agent, scope: tenant === ALL_TENANTS ? 'cell' : 'tenant' });
          send(res, 200, { stopped: true, stop: stopView(st) });
          return 'agent-stop';
        }
        await d.stops.resume(agent, tenant, `staff:${s.subject}`, reason);
        log({ level: 'warn', msg: 'agent resumed by the operator', agent, scope: tenant === ALL_TENANTS ? 'cell' : 'tenant' });
        send(res, 200, { stopped: false, agent, tenant });
        return 'agent-resume';
      } catch (e) {
        if (e instanceof AlreadyStopped) throw new Problem(409, 'this agent is already stopped there');
        if (e instanceof NotStopped) throw new Problem(409, 'this agent has no such stop');
        throw e;
      }
    }
    if (path === '/v1/admin/eval/runs') {
      if (method === 'GET') {
        await staff(req, [ROLES.evaluator, ROLES.editor]);
        send(res, 200, { runs: await d.evals.list() });
        return 'eval-runs';
      }
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const s = await staff(req, ROLES.evaluator);
      let request;
      try {
        request = parseRunRequest(await body(req));
      } catch (e) {
        if (e instanceof Problem) throw e;
        throw new Problem(400, e instanceof Error ? e.message : 'bad request');
      }
      const run = await d.evals.start(s.subject, request);
      void run.done;
      send(res, 202, { run_id: run.id, status: 'running', total: run.total });
      return 'eval-start';
    }
    const evalRun = new RegExp(`^/v1/admin/eval/runs/${UUID}$`).exec(path);
    if (evalRun?.[1]) {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      await staff(req, [ROLES.evaluator, ROLES.editor]);
      const run = await d.evals.get(evalRun[1]);
      if (!run) throw new Problem(404, 'no such evaluation run');
      const which = new URL(req.url ?? '/', 'http://guide').searchParams.get('results');
      if (which !== null && which !== 'failed' && which !== 'all') throw new Problem(400, 'results is failed or all');
      send(res, 200, which ? { ...run, results: await d.evals.results(run.id, which) } : run);
      return 'eval-run';
    }
    if (path === '/v1/guide/conversations') {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      limit('conversations', limits.conversations, clients.of(req));
      // 10b: with a signed-in person's token, the conversation goes to their history if they have it on. Without one, or
      // with the history off, it is anonymous (10a). A token that fails its checks is refused, never ignored.
      const owner = req.headers.authorization !== undefined ? (await citizen(req)).subject : null;
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length) throw new Problem(400, 'the body is {}');
      const c = await d.guideStore.createConversation(owner);
      send(res, 201, { conversation_id: c.id, token: c.token, expires_at: c.expiresAt.toISOString(), disclaimer: DISCLAIMER, in_history: c.kept });
      return 'guide-conversation';
    }
    const msg = new RegExp(`^/v1/guide/conversations/${UUID}/messages$`).exec(path);
    if (msg?.[1]) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const token = secret(req);
      limit('messages', limits.messages, clients.of(req));
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).join() !== 'text') throw new Problem(400, 'the body is {text}');
      if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 1000) throw new Problem(400, 'text is 1 to 1000 characters');
      const conv = await d.guideStore.open(msg[1], token);
      limit('per-conversation', limits.perConversation, conv.id);
      // Refused before the answer is made: a full conversation costs no retrieval and no model call (S10-4).
      if (conv.messages >= d.guideStore.maxMessages) throw new ConversationFull('the conversation is full');
      const a = await d.guide.ask(b.text);
      const stored = await d.guideStore.addMessage(conv.id, a.record);
      log({ level: 'info', msg: 'guide answer', outcome: a.outcome, refusal: a.refusal, mode: a.mode, language: a.language,
        redacted: a.record.redacted, injection_suspected: a.record.injectionSuspected, gateway_refusal: a.record.gatewayRefusal,
        check_failures: a.record.checkFailures, confidence: Math.round(a.confidence * 1000) / 1000 });
      d.metrics?.answer({ refusal: a.refusal, redacted: a.record.redacted, injectionSuspected: a.record.injectionSuspected, gatewayRefusal: a.record.gatewayRefusal });
      send(res, 200, answerView(stored.id, a));
      return 'guide-message';
    }
    if (path === '/v1/guide/me') {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      const c = await citizen(req);
      const p = await d.guideStore.person(c.subject);
      send(res, 200, { history: p !== null, since: p?.since.toISOString() ?? null, retention_days: HISTORY_DAYS });
      return 'me';
    }
    const toggle = /^\/v1\/guide\/me\/history:(on|off)$/.exec(path);
    if (toggle) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const c = await citizen(req);
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length) throw new Problem(400, 'the body is {}');
      if (toggle[1] === 'on') {
        const p = await d.guideStore.historyOn(c.subject);
        send(res, 200, { history: true, since: p.since.toISOString(), retention_days: HISTORY_DAYS });
        return 'history-on';
      }
      const gone = await d.guideStore.historyOff(c.subject);
      send(res, 200, { history: false, deleted_conversations: gone.conversations });
      return 'history-off';
    }
    if (path === '/v1/guide/me/conversations') {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      const c = await citizen(req);
      send(res, 200, { retention_days: HISTORY_DAYS, conversations: (await d.guideStore.history(c.subject)).map(historyView) });
      return 'history-list';
    }
    const own = new RegExp(`^/v1/guide/me/conversations/${UUID}$`).exec(path);
    if (own?.[1]) {
      if (method === 'GET') {
        const c = await citizen(req);
        const h = await d.guideStore.historyConversation(c.subject, own[1]);
        // 11a: the conversation's hand-off to a person, with the agent's answer once given (their own conversation only).
        const handoff = d.handoffs ? await d.handoffs.ofConversation(own[1]) : null;
        send(res, 200, { conversation: historyView(h.item), messages: h.messages.map((m) => ({
          message_id: m.id, position: m.position, kind: m.kind, question: m.question, outcome: m.outcome, refusal: m.refusal, answer: m.answer,
          procedures: m.procedures, citations: m.citations, draft: m.draft, created_at: m.createdAt.toISOString() })), handoff: handoff ? handoffPersonView(handoff) : null });
        return 'history-read';
      }
      if (method === 'DELETE') {
        const c = await citizen(req);
        if (!(await d.guideStore.deleteHistoryConversation(c.subject, own[1]))) throw new ConversationNotFound('no such conversation in this history');
        res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end();
        return 'history-delete';
      }
      throw new Problem(405, 'method not allowed');
    }
    const ho = new RegExp(`^/v1/guide/conversations/${UUID}/handoff(:withdraw)?$`).exec(path);
    if (ho?.[1]) {
      if (!d.handoffs) throw new Problem(404, 'this cell hands off to no one');
      const token = secret(req);
      limit('handoffs', limits.handoffs, clients.of(req));
      if (ho[2]) {
        if (method !== 'POST') throw new Problem(405, 'method not allowed');
        const b = (await body(req)) as Record<string, unknown> | null;
        if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length) throw new Problem(400, 'the body is {}');
        const conv = await d.guideStore.open(ho[1], token);
        const h = await d.handoffs.withdraw(conv.id);
        log({ level: 'info', msg: 'guide handoff', action: 'withdrawn' });
        d.metrics?.handoff('withdrawn');
        send(res, 200, handoffPersonView(h));
        return 'handoff-withdraw';
      }
      if (method === 'GET') {
        const conv = await d.guideStore.open(ho[1], token);
        const h = await d.handoffs.ofConversation(conv.id);
        if (!h) throw new HandoffNotFound('no hand-off in this conversation');
        send(res, 200, handoffPersonView(h));
        return 'handoff-read';
      }
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const b = (await body(req)) as Record<string, unknown> | null;
      const keys = b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : null;
      if (!keys || !keys.includes('ui_language') || keys.some((k) => k !== 'ui_language' && k !== 'note')) throw new Problem(400, 'the body is {ui_language, note?}');
      const r = b as Record<string, unknown>;
      if (typeof r.ui_language !== 'string' || !UI_LANGUAGES.includes(r.ui_language)) throw new Problem(400, 'ui_language is ar, fr or en');
      if (r.note !== undefined && (typeof r.note !== 'string' || !r.note.trim() || r.note.length > HANDOFFS.noteMax)) throw new Problem(400, `note is 1 to ${HANDOFFS.noteMax} characters`);
      const conv = await d.guideStore.open(ho[1], token);
      // The person's note is their words: redacted like a question before it is stored or shown to anyone (P10-SEC2).
      const note = typeof r.note === 'string' ? redact(r.note.trim()) : null;
      const h = await d.handoffs.request(conv.id, { uiLanguage: r.ui_language as 'ar' | 'fr' | 'en', note: note ? note.text.slice(0, 600) : null });
      log({ level: 'info', msg: 'guide handoff', action: 'requested', redacted: note?.found ?? {} });
      d.metrics?.handoff('requested');
      send(res, 201, handoffPersonView(h));
      return 'handoff-request';
    }
    if (path === '/v1/guide/notices:explain') {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      if (!d.notices) throw new Problem(404, 'this cell explains no notices');
      limit('notices', limits.notices, clients.of(req));
      const b = (await body(req, NOTICE_BODY)) as Record<string, unknown> | null;
      const keys = b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : null;
      if (!keys || !keys.includes('text') || keys.some((k) => k !== 'text' && k !== 'keep')) throw new Problem(400, 'the body is {text, keep?}');
      const n = b as Record<string, unknown>;
      if (typeof n.text !== 'string' || !n.text.trim() || n.text.length > NOTICES.maxLength) throw new Problem(400, `text is 1 to ${NOTICES.maxLength} characters`);
      if (n.keep !== undefined && typeof n.keep !== 'boolean') throw new Problem(400, 'keep is true or false');
      // Kept only for a signed-in person who asks, with the history on (P10-D9). A token is checked before the notice is
      // read, and one that fails its checks is refused, never ignored; keep without a token is a 401.
      const keep = n.keep === true;
      const person = keep || req.headers.authorization !== undefined ? await citizen(req) : null;
      const a = await d.notices.explain(n.text);
      const kept = keep && person ? await d.guideStore.keepNotice(person.subject, a.record) : null;
      log({ level: 'info', msg: 'guide notice', outcome: a.outcome, refusal: a.refusal, mode: a.mode, language: a.language,
        redacted: a.record.redacted, points: a.points.length, injection_suspected: a.record.injectionSuspected, gateway_refusal: a.record.gatewayRefusal,
        check_failures: a.record.checkFailures, confidence: Math.round(a.confidence * 1000) / 1000, kept: kept !== null });
      d.metrics?.notice({ refusal: a.refusal, redacted: a.record.redacted, injectionSuspected: a.record.injectionSuspected, gatewayRefusal: a.record.gatewayRefusal, kept: kept !== null });
      send(res, 200, noticeView(a, kept, keep));
      return 'guide-notice';
    }
    if (path === '/v1/guide/feedback') {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const token = secret(req);
      limit('feedback', limits.feedback, clients.of(req));
      const b = (await body(req)) as Record<string, unknown> | null;
      const keys = b && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b) : null;
      if (!keys || !['conversation_id', 'message_id', 'rating'].every((k) => keys.includes(k)) || keys.some((k) => !['conversation_id', 'message_id', 'rating', 'reason', 'comment'].includes(k))) {
        throw new Problem(400, 'the body is {conversation_id, message_id, rating, reason?, comment?}');
      }
      const f = b as Record<string, unknown>;
      const uuid = new RegExp(`^${UUID}$`);
      if (typeof f.conversation_id !== 'string' || !uuid.test(f.conversation_id) || typeof f.message_id !== 'string' || !uuid.test(f.message_id)) throw new Problem(400, 'conversation_id and message_id are ids');
      if (f.rating !== 'up' && f.rating !== 'down') throw new Problem(400, 'rating is up or down');
      if (f.reason !== undefined && (typeof f.reason !== 'string' || !FEEDBACK_REASONS.includes(f.reason))) throw new Problem(400, `reason is one of ${FEEDBACK_REASONS.join(', ')}`);
      if (f.comment !== undefined && (typeof f.comment !== 'string' || !f.comment.trim() || f.comment.length > 500)) throw new Problem(400, 'comment is 1 to 500 characters');
      const conv = await d.guideStore.open(f.conversation_id, token);
      // A comment is a person's words too: redacted before it is stored (P10-SEC2).
      const comment = typeof f.comment === 'string' ? redact(f.comment).text.slice(0, 600) : null;
      const r = await d.guideStore.addFeedback(conv.id, f.message_id, { rating: f.rating, reason: (f.reason as string | undefined) ?? null, comment });
      send(res, 201, { feedback_id: r.id });
      return 'guide-feedback';
    }
    if (path === '/v1/admin/me') {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      const s = await staff(req, [ROLES.editor, ROLES.evaluator, ROLES.agent]);
      send(res, 200, { subject: s.subject, roles: [ROLES.editor, ROLES.evaluator, ROLES.agent].filter((r) => s.roles.includes(r)), bound: s.jkt !== null });
      return 'admin-me';
    }
    if (path === '/v1/admin/handoffs') {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      if (!d.handoffs) throw new Problem(404, 'this cell hands off to no one');
      const s = await staff(req, ROLES.agent);
      const f = handoffFilter(req.url ?? '');
      const items = await d.handoffs.list(f);
      send(res, 200, { counts: await d.handoffs.counts(), items: items.map((h) => handoffStaffView(h, s.subject)),
        next: items.length === HANDOFFS.pageSize ? `${items[items.length - 1]!.requestedAt.toISOString()}_${items[items.length - 1]!.id}` : null });
      return 'handoff-queue';
    }
    const hopen = new RegExp(`^/v1/admin/handoffs/${UUID}$`).exec(path);
    if (hopen?.[1]) {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      if (!d.handoffs) throw new Problem(404, 'this cell hands off to no one');
      const s = await staff(req, ROLES.agent);
      const r = await d.handoffs.read(hopen[1], s.subject);
      log({ level: 'info', msg: 'guide handoff', action: 'viewed' });
      send(res, 200, { handoff: handoffStaffView(r.handoff, s.subject), events: r.events.map((e) => handoffEventView(e, s.subject)),
        messages: r.messages.map((m) => ({ message_id: m.id, position: m.position, kind: m.kind, question: m.question, outcome: m.outcome, refusal: m.refusal,
          answer: m.answer, procedures: m.procedures, citations: m.citations, draft: m.draft, created_at: m.createdAt.toISOString() })) });
      return 'handoff-open';
    }
    const hstep = new RegExp(`^/v1/admin/handoffs/${UUID}:(claim|release|answer)$`).exec(path);
    if (hstep?.[1] && hstep[2]) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      if (!d.handoffs) throw new Problem(404, 'this cell hands off to no one');
      const s = await staff(req, ROLES.agent);
      const b = (await body(req)) as Record<string, unknown> | null;
      const step = hstep[2] as 'claim' | 'release' | 'answer';
      let h: Handoff;
      if (step === 'answer') {
        if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).join() !== 'text') throw new Problem(400, 'the body is {text}');
        if (typeof b.text !== 'string' || !b.text.trim() || b.text.trim().length > HANDOFFS.answerMax) throw new Problem(400, `text is 1 to ${HANDOFFS.answerMax} characters`);
        // An answer goes to the person as written: one that holds what the notice redactor would remove (a phone number,
        // an identity number, a name after a civility, an address) is refused, never silently changed (P10-SEC2).
        const found = Object.keys(redactNotice(b.text.trim()).found).sort();
        if (found.length) throw new Problem(422, `the answer holds what looks like personal data (${found.join(', ')}): remove it and point to the office in the directory`);
        h = await d.handoffs.answer(hstep[1], s.subject, b.text.trim());
      } else {
        if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length) throw new Problem(400, 'the body is {}');
        h = step === 'claim' ? await d.handoffs.claim(hstep[1], s.subject) : await d.handoffs.release(hstep[1], s.subject);
      }
      const action = step === 'claim' ? 'claimed' : step === 'release' ? 'released' : 'answered';
      log({ level: 'info', msg: 'guide handoff', action });
      d.metrics?.handoff(action);
      send(res, 200, handoffStaffView(h, s.subject));
      return `handoff-${step}`;
    }
    if (path === '/v1/admin/feedback') {
      if (method !== 'GET') throw new Problem(405, 'method not allowed');
      await staff(req, [ROLES.editor, ROLES.evaluator]);
      const q = queueFilter(req.url ?? '');
      const items = await d.guideStore.queue(q);
      send(res, 200, { counts: await d.guideStore.queueCounts(), items: items.map(queueView),
        next: items.length === q.limit ? `${items[items.length - 1]!.createdAt}_${items[items.length - 1]!.id}` : null });
      return 'feedback-queue';
    }
    const fr = new RegExp(`^/v1/admin/feedback/${UUID}:review$`).exec(path);
    if (fr?.[1]) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const s = await staff(req, [ROLES.editor, ROLES.evaluator]);
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => k !== 'review' && k !== 'note')) throw new Problem(400, 'the body is {review, note?}');
      if (b.review !== 'reviewed' && b.review !== 'corrected') throw new Problem(400, 'review is reviewed or corrected');
      // Corrected means the corpus was corrected: an editor's word (P10-D7, §8.6 step 6).
      if (b.review === 'corrected' && !s.roles.includes(ROLES.editor)) throw new Problem(403, 'only an editor marks feedback as corrected');
      if (b.note !== undefined && (typeof b.note !== 'string' || !b.note.trim() || b.note.length > 600)) throw new Problem(400, 'note is 1 to 600 characters');
      // A staff note is redacted like a person's comment: it must not carry what the redaction removed (P10-SEC2).
      const note = typeof b.note === 'string' ? redact(b.note.trim()).text.slice(0, 600) : null;
      await d.guideStore.review(fr[1], b.review, `staff:${s.subject}`, note);
      send(res, 200, { feedback_id: fr[1], review: b.review });
      return 'feedback-review';
    }
    const w = new RegExp(`^/v1/admin/corpus/sources/${UUID}:withdraw$`).exec(path);
    if (w?.[1]) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const s = await staff(req, ROLES.editor);
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).join() !== 'reason') throw new Problem(400, 'the body is {reason}');
      if (typeof b.reason !== 'string' || b.reason.trim().length < 3 || b.reason.length > 300) throw new Problem(400, 'reason is 3 to 300 characters');
      const source = await d.store.withdraw(w[1], `staff:${s.subject}`, redact(b.reason.trim()).text.slice(0, 300));
      send(res, 200, { source: view(source), corpus_version: await d.store.corpusVersion() });
      return 'corpus-withdraw';
    }
    const m = new RegExp(`^/v1/admin/corpus/sources/${UUID}:reindex$`).exec(path);
    if (m?.[1]) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const s = await staff(req, ROLES.editor);
      const r = await d.pipeline.reindex(m[1], `staff:${s.subject}`);
      send(res, 200, { source: view(r.source), changed: r.changed });
      return 'corpus-reindex';
    }
    throw new Problem(404, 'no such route');
  }

  const server = createServer((req, res) => {
    const requestId = randomUUID();
    const start = Date.now();
    let name = 'unknown';
    let path = '/';
    try {
      path = new URL(req.url ?? '/', 'http://guide').pathname;
    } catch { /* a malformed target answers 404 below */ }
    route(req, res, path)
      .then((n) => { name = n; })
      .catch((e: unknown) => {
        if (e instanceof Problem) return problem(res, e.status, e.detail);
        if (e instanceof TooMany) {
          d.metrics?.rateLimited(e.limit);
          res.setHeader('retry-after', String(e.retryAfter));
          return problem(res, 429, 'too many requests: wait and try again');
        }
        if (e instanceof ConversationNotFound) return problem(res, 404, 'no such conversation');
        if (e instanceof ConversationFull) return problem(res, 409, 'the conversation is full: start a new one');
        if (e instanceof MessageNotFound) return problem(res, 404, 'no such answer in this conversation');
        if (e instanceof FeedbackExists) return problem(res, 409, 'this answer already has feedback');
        if (e instanceof HandoffNotFound) return problem(res, 404, 'no such hand-off');
        if (e instanceof HandoffExists) return problem(res, 409, 'this conversation already has a hand-off');
        if (e instanceof NothingToHandOff) return problem(res, 409, 'nothing was asked in this conversation yet');
        if (e instanceof HandoffConflict) {
          return problem(res, 409, e.state === 'answered' || e.state === 'withdrawn' ? `this hand-off is ${e.state}`
            : e.state === 'claimed' && !e.mine ? 'another agent has taken this hand-off' : 'take this hand-off first');
        }
        if (e instanceof EvalRunning) return problem(res, 409, 'an evaluation is already running');
        if (e instanceof NotFound) return problem(res, 404, 'no such source');
        if (e instanceof SourceNotActive) return problem(res, 409, 'this source is not active');
        if (e instanceof FeedbackNotFound) return problem(res, 404, 'no such feedback');
        if (e instanceof DraftsRefused) return problem(res, 403, 'Phase 5 drafts are refused in this environment');
        if (e instanceof ContentError) return problem(res, 422, 'the source\'s content was refused');
        if (e instanceof CatalogueUnavailable) return problem(res, 503, 'the directory is not available');
        // PostgreSQL's answer to text it cannot hold (a zero byte, or not UTF-8): only a request brings one, so it is the
        // sender's error (found by the dynamic scan, doc phase-11/05).
        const state = (e as { code?: unknown } | null)?.code;
        if (state === '22021' || state === '22P05') return problem(res, 400, 'the text holds a character that cannot be stored');
        log({ level: 'error', msg: 'unhandled', requestId, error: e instanceof Error ? e.name : 'unknown', ...(typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state) ? { sqlstate: state } : {}) });
        return problem(res, 500, 'internal error');
      })
      .finally(() => {
        if (name === 'unknown') name = routeName(req.method ?? 'GET', path);
        d.metrics?.request(name, res.statusCode);
        log({ level: 'info', route: name, status: res.statusCode, requestId, ms: Date.now() - start });
      });
  });
  // A slow client may not hold a connection for Node's default five minutes (S10-5): 10 s for the headers, 20 s for the
  // whole request (at most 4 KiB). The time to answer is not counted: a model on CPU takes longer.
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  return server;
}
