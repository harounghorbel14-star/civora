import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse, STATUS_CODES } from 'node:http';
import { ROLES, type Staff, type StaffVerifier, TokenError } from './auth/staff';
import { CatalogueUnavailable } from './corpus/catalogue-client';
import { ContentError } from './corpus/content';
import { DraftsRefused } from './corpus/drafts';
import { type CorpusPipeline, NotFound } from './corpus/pipeline';
import type { CorpusStore, SourceRecord } from './corpus/store';
import type { Gateway } from './gateway/gateway';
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

export function createGuideServer(d: Deps): Server {
  const log = d.log ?? ((l) => process.stdout.write(`${JSON.stringify(l)}\n`));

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
