import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse, STATUS_CODES } from 'node:http';
import { ROLES, type Staff, type StaffVerifier, TokenError } from './auth/staff';
import { CatalogueUnavailable } from './corpus/catalogue-client';
import { ContentError } from './corpus/content';
import { DraftsRefused } from './corpus/drafts';
import { type CorpusPipeline, NotFound } from './corpus/pipeline';
import type { CorpusStore, SourceRecord } from './corpus/store';
import { type Guide, type GuideAnswer } from './answer/guide';
import { EvalRunning, type EvalRunner, parseRunRequest } from './eval/runs';
import type { Gateway } from './gateway/gateway';
import { ClientKey, Limiter, PUBLIC_LIMITS } from './guard/rate-limit';
import { redact } from './guard/redact';
import { DISCLAIMER } from './guard/texts';
import { ConversationFull, ConversationNotFound, FeedbackExists, type GuideStore, MessageNotFound } from './store/guide-store';
import type { Retrieval, Retriever } from './retrieval/retriever';

/**
 * guide-ai's HTTP interface. Plain node:http, as the health bridge: a small surface to review.
 *   GET  /healthz/live, /healthz/ready
 *   GET  /v1/admin/corpus/sources                     the corpus, for the admin console (P10-D7)
 *   POST /v1/admin/corpus/sources                     register a source (P10-API3)
 *   POST /v1/admin/corpus/sources/{id}:reindex        fetch, chunk and index it again (P10-API3)
 *   POST /v1/admin/retrieval/search                   what retrieval finds for a question, for evaluators and editors
 *                                                     (P10-D7; no model is called)
 *   GET  /v1/admin/gateway                            the model routes, templates, limits, the operator's switches and
 *                                                     the usage of the last two days (P10-D3, P10-D7)
 *   GET  /v1/admin/eval/runs                          evaluation runs, latest first (P10-API4)
 *   POST /v1/admin/eval/runs                          start one: {sets?, languages?}; one at a time; evaluators only
 *   GET  /v1/admin/eval/runs/{id}[?results=failed|all] one run, with its results
 *   POST /v1/guide/conversations                      anonymous: a conversation and its secret (P10-API1)
 *   POST /v1/guide/conversations/{id}/messages        a question; the answer, cited, or a refusal (P10-API1)
 *   POST /v1/guide/feedback                           thumbs up or down on one answer (P10-API2, P10-F5)
 * The /v1/guide routes are public in design, but not opened on the edge gateway without the founder (Q10-4); they take
 * the conversation's secret as a bearer token, and are rate-limited per client and per conversation (P10-SEC3).
 * Admin routes: staff realm, the cell operator's tenant, role guide-editor. Errors are RFC 9457 problem details with a
 * fixed title; request input is never echoed. Logs carry the route, status and request id, never a body.
 */
const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const MAX_BODY = 4 * 1024;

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
  ready: () => Promise<boolean>;
  log?: (line: Record<string, unknown>) => void;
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

async function body(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(;|$)/.test(req.headers['content-type'] ?? '')) throw new Problem(415, 'a JSON body is required');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const p of req as AsyncIterable<Buffer>) {
    size += p.length;
    if (size > MAX_BODY) throw new Problem(413, 'the body is too large');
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
  };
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

const TOKEN = /^Bearer ([A-Za-z0-9_-]{43})$/;
const FEEDBACK_REASONS = ['wrong', 'incomplete', 'unclear', 'not-cited', 'out-of-date', 'other'];

class TooMany extends Error {
  constructor(readonly retryAfter: number) { super('too many requests'); }
}

export function createGuideServer(d: Deps): Server {
  const log = d.log ?? ((l) => process.stdout.write(`${JSON.stringify(l)}\n`));
  const clients = new ClientKey(d.trustProxy ?? false);
  const limits = {
    conversations: new Limiter(PUBLIC_LIMITS.conversationsPerClientPerHour, 3_600_000),
    messages: new Limiter(PUBLIC_LIMITS.messagesPerClientPer10Minutes, 600_000),
    perConversation: new Limiter(PUBLIC_LIMITS.messagesPerConversationPer10Minutes, 600_000),
    feedback: new Limiter(PUBLIC_LIMITS.feedbackPerClientPer10Minutes, 600_000),
  };
  const limit = (l: Limiter, key: string) => { const wait = l.take(key); if (wait) throw new TooMany(wait); };
  const secret = (req: IncomingMessage) => {
    const m = TOKEN.exec(req.headers.authorization ?? '');
    if (!m?.[1]) throw new Problem(401, 'the conversation\'s token is required');
    return m[1];
  };

  async function staff(req: IncomingMessage, role: string | string[]): Promise<Staff> {
    const roles = Array.isArray(role) ? role : [role];
    const h = req.headers.authorization ?? '';
    const m = /^Bearer ([A-Za-z0-9._~+/=-]{20,8192})$/.exec(h);
    if (!m?.[1]) throw new Problem(401, 'a staff access token is required');
    let s: Staff;
    try {
      s = await d.verifier.verify(m[1]);
    } catch (e) {
      if (e instanceof TokenError) throw new Problem(401, 'the access token is not valid');
      throw e;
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
      send(res, 200, { ...d.gateway.describe(), switches: await d.gateway.switches(d.operatorTenant), usage: d.gateway.usage() });
      return 'gateway';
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
      limit(limits.conversations, clients.of(req));
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length) throw new Problem(400, 'the body is {}');
      const c = await d.guideStore.createConversation();
      send(res, 201, { conversation_id: c.id, token: c.token, expires_at: c.expiresAt.toISOString(), disclaimer: DISCLAIMER });
      return 'guide-conversation';
    }
    const msg = new RegExp(`^/v1/guide/conversations/${UUID}/messages$`).exec(path);
    if (msg?.[1]) {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const token = secret(req);
      limit(limits.messages, clients.of(req));
      const b = (await body(req)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).join() !== 'text') throw new Problem(400, 'the body is {text}');
      if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 1000) throw new Problem(400, 'text is 1 to 1000 characters');
      const conv = await d.guideStore.open(msg[1], token);
      limit(limits.perConversation, conv.id);
      const a = await d.guide.ask(b.text);
      const stored = await d.guideStore.addMessage(conv.id, a.record);
      log({ level: 'info', msg: 'guide answer', outcome: a.outcome, refusal: a.refusal, mode: a.mode, language: a.language,
        redacted: a.record.redacted, injection_suspected: a.record.injectionSuspected, gateway_refusal: a.record.gatewayRefusal,
        check_failures: a.record.checkFailures, confidence: Math.round(a.confidence * 1000) / 1000 });
      send(res, 200, answerView(stored.id, a));
      return 'guide-message';
    }
    if (path === '/v1/guide/feedback') {
      if (method !== 'POST') throw new Problem(405, 'method not allowed');
      const token = secret(req);
      limit(limits.feedback, clients.of(req));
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

  return createServer((req, res) => {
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
        if (e instanceof TooMany) { res.setHeader('retry-after', String(e.retryAfter)); return problem(res, 429, 'too many requests: wait and try again'); }
        if (e instanceof ConversationNotFound) return problem(res, 404, 'no such conversation');
        if (e instanceof ConversationFull) return problem(res, 409, 'the conversation is full: start a new one');
        if (e instanceof MessageNotFound) return problem(res, 404, 'no such answer in this conversation');
        if (e instanceof FeedbackExists) return problem(res, 409, 'this answer already has feedback');
        if (e instanceof EvalRunning) return problem(res, 409, 'an evaluation is already running');
        if (e instanceof NotFound) return problem(res, 404, 'no such source');
        if (e instanceof DraftsRefused) return problem(res, 403, 'Phase 5 drafts are refused in this environment');
        if (e instanceof ContentError) return problem(res, 422, 'the source\'s content was refused');
        if (e instanceof CatalogueUnavailable) return problem(res, 503, 'the directory is not available');
        log({ level: 'error', msg: 'unhandled', requestId, error: e instanceof Error ? e.name : 'unknown' });
        return problem(res, 500, 'internal error');
      })
      .finally(() => log({ level: 'info', route: name, status: res.statusCode, requestId, ms: Date.now() - start }));
  });
}
