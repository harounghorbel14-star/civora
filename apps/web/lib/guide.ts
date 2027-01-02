import { isIP } from 'node:net';
import type { WebConfig } from './config';

/**
 * The Guide in the citizen web app (Phase 10 work package 8, P10-D6; doc phase-10/08). This server calls guide-ai inside
 * the cell (GUIDE_URL); the browser never does, and never sees the conversation's token outside an HttpOnly cookie. These
 * helpers check what the browser sends and what guide-ai answers before anything is forwarded or shown.
 */

/** guide-ai's own limit on a question (P10-PV10, PROPOSED). */
export const QUESTION_MAX = 1000;
export const FEEDBACK_REASONS = ['wrong', 'incomplete', 'unclear', 'not-cited', 'out-of-date', 'other'] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];
export const SECTIONS = ['overview', 'step', 'document', 'condition', 'fee', 'processing-time', 'online'] as const;
export type Section = (typeof SECTIONS)[number];
export const REFUSALS = ['low-confidence', 'no-content', 'eligibility', 'legal-advice', 'medical', 'political', 'religious'] as const;
export type GuideRefusal = (typeof REFUSALS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^TN-[A-Z]{3}-[0-9]{3}$/;
const PASSAGE = /^p[0-9]{1,2}$/;

/** A question: trimmed, 2 to 1,000 characters; anything else is refused before guide-ai is called. */
export function guideQuestion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const q = raw.trim();
  return q.length >= 2 && q.length <= QUESTION_MAX ? q : null;
}

// ---- The conversation in this browser ----------------------------------------------------------------------------

/** kept: the conversation goes into the signed-in person's history (10b, P10-D8). */
export interface GuideConversation { id: string; token: string; expiresAt: number; kept?: boolean }

/** The cookie's value: the conversation's id, its token, when guide-ai ends it (seconds), and ".h" if it is kept. */
export function conversationValue(c: GuideConversation): string {
  return `${c.id}.${c.token}.${Math.floor(c.expiresAt / 1000)}${c.kept ? '.h' : ''}`;
}

/** The conversation the cookie names, if it is well formed and not over; otherwise null (a new one is started). */
export function conversationOf(value: string | undefined, now = Date.now()): GuideConversation | null {
  const m = /^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})\.([0-9]{10})(\.h)?$/.exec(value ?? '');
  if (!m || !UUID.test(m[1]) || !TOKEN.test(m[2])) return null;
  const expiresAt = Number(m[3]) * 1000;
  return expiresAt > now + 30_000 ? { id: m[1], token: m[2], expiresAt, ...(m[4] ? { kept: true } : {}) } : null;
}

/** guide-ai's answer to POST /v1/guide/conversations, or null when it is not what that route returns. */
export function newConversation(body: unknown, now = Date.now()): GuideConversation | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b.conversation_id !== 'string' || !UUID.test(b.conversation_id) || typeof b.token !== 'string' || !TOKEN.test(b.token)) return null;
  const expiresAt = typeof b.expires_at === 'string' ? Date.parse(b.expires_at) : NaN;
  return Number.isFinite(expiresAt) && expiresAt > now ? { id: b.conversation_id, token: b.token, expiresAt, ...(b.in_history === true ? { kept: true } : {}) } : null;
}

// ---- The person's address, for guide-ai's limits ------------------------------------------------------------------

/**
 * The address guide-ai should count a question against (its limits are per client, P10-PV10). Every call comes from this
 * server, so without it every person would share one allowance. It is the last entry of X-Forwarded-For, which the
 * proxy in front of this app (the edge gateway) appends; guide-ai is then run with GUIDE_TRUST_PROXY=true and reached
 * only from inside the cell. Null when the header holds no address.
 */
export function clientAddress(forwardedFor: string | null): string | null {
  const last = (forwardedFor ?? '').split(',').map((s) => s.trim()).filter(Boolean).pop() ?? '';
  const bare = last.replace(/^\[(.+)\]$/, '$1');
  return isIP(bare) ? bare : null;
}

// ---- Calling guide-ai ---------------------------------------------------------------------------------------------

export class NoGuide extends Error {}
export interface GuideResult<T> { status: number; body: T }

/**
 * A POST to guide-ai. An answer with the model can take a minute (the gateway's deadline is 60 s, after at most 15 s in
 * its queue: P10-PV7), so the call waits up to 90 s.
 */
export async function guidePost<T = unknown>(cfg: WebConfig, path: string, body: unknown, o: { token?: string; client?: string | null; correlationId?: string } = {}, fetchFn: typeof fetch = fetch): Promise<GuideResult<T>> {
  return guideRequest<T>(cfg, 'POST', path, body, o, fetchFn);
}

/** A read of guide-ai's public routes with the conversation's secret (work package 11a: the hand-off's state). */
export async function guideGet<T = unknown>(cfg: WebConfig, path: string, o: { token?: string; client?: string | null; correlationId?: string } = {}, fetchFn: typeof fetch = fetch): Promise<GuideResult<T>> {
  return guideRequest<T>(cfg, 'GET', path, undefined, o, fetchFn);
}

/** An answer or an explanation may take the model a minute; everything else guide-ai answers at once (S11-22). */
const SLOW = /^\/v1\/guide\/(conversations\/[^/]+\/messages|notices:explain)$/;
export const GUIDE_START_MS = 10_000;

async function guideRequest<T>(cfg: WebConfig, method: 'GET' | 'POST', path: string, body: unknown, o: { token?: string; client?: string | null; correlationId?: string }, fetchFn: typeof fetch): Promise<GuideResult<T>> {
  if (!cfg.guideUrl) throw new NoGuide('no GUIDE_URL');
  const res = await fetchFn(cfg.guideUrl + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      accept: 'application/json',
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.client ? { 'x-forwarded-for': o.client } : {}),
      ...(o.correlationId ? { 'x-request-id': o.correlationId } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(SLOW.test(path) ? 90_000 : path === '/v1/guide/conversations' ? GUIDE_START_MS : 15_000),
    cache: 'no-store',
    redirect: 'error',
  });
  const text = await res.text();
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  return { status: res.status, body: parsed as T };
}

// ---- guide-ai's answer, as the page shows it ----------------------------------------------------------------------

export type UiLang = 'ar' | 'fr' | 'en';
/** An official source: its title and publisher in its own language, when the catalogue gives it (null: unknown). */
export interface GuideSource { url: string; title: string; publisher: string; language: 'ar' | 'fr' | null }
/** A passage's sources: the procedure's official source at that address when there is one, else the address alone. */
export interface GuideCitation { id: string; procedureCode: string; section: Section; language: 'ar' | 'fr'; text: string; sources: { url: string; source: GuideSource | null }[] }
export interface GuideCard {
  code: string; title: string; institution: string | null; onlineUrl: string | null; directoryUrl: string | null;
  officialSources: GuideSource[]; draft: boolean;
}
export interface GuideView {
  messageId: string;
  outcome: 'answered' | 'refused';
  refusal: GuideRefusal | null;
  mode: 'generated' | 'extractive' | null;
  uiLanguage: UiLang;
  /** The language the answer's text is in: the passages' (Arabic or French) for an answer, the question's for a refusal. */
  textLanguage: UiLang;
  /** The language of the procedures' titles: the official texts exist in Arabic and French only, French for English. */
  cardLanguage: 'ar' | 'fr';
  text: string;
  /** The text as paragraphs with its citations as pieces (answerParagraphs), made here so the page only renders. */
  paragraphs: Piece[][];
  citations: GuideCitation[];
  procedure: GuideCard | null;
  suggestions: GuideCard[];
  walkthrough: { id: string; text: string }[];
  draft: boolean;
  notices: string[];
  disclaimer: string;
}

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const lang = (v: unknown): UiLang | null => (v === 'ar' || v === 'fr' || v === 'en' ? v : null);

/** A link the page may show: http(s) only (never `javascript:` or `data:`), at most 2,000 characters. */
export function safeUrl(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 2000) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function card(v: unknown): GuideCard | null {
  const c = v as Record<string, unknown> | null;
  if (!c || typeof c !== 'object' || typeof c.code !== 'string' || !CODE.test(c.code)) return null;
  const title = str(c.title, 500);
  if (!title) return null;
  const sources = Array.isArray(c.official_sources) ? c.official_sources : [];
  return {
    code: c.code, title, institution: str(c.institution, 500), onlineUrl: safeUrl(c.online_url), directoryUrl: safeUrl(c.directory_url),
    officialSources: sources.slice(0, 10).flatMap((s: Record<string, unknown>) => {
      const url = safeUrl(s?.url);
      const t = str(s?.title, 500);
      return url && t ? [{ url, title: t, publisher: str(s.publisher, 300) ?? '', language: s.language === 'ar' || s.language === 'fr' ? s.language : null }] : [];
    }),
    draft: c.review_status !== 'approved-published',
  };
}

/**
 * guide-ai's answer (POST …/messages), keeping only what is well formed: an answer that is not is not shown at all (the
 * page says the Guide is unavailable), and a malformed citation, card or link is left out.
 */
export function guideAnswer(body: unknown): GuideView | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || typeof b.message_id !== 'string' || !UUID.test(b.message_id)) return null;
  if (b.outcome !== 'answered' && b.outcome !== 'refused') return null;
  const ui = lang(b.ui_language);
  const text = str(b.text, 20_000);
  const disclaimer = str(b.disclaimer, 1000);
  if (!ui || text === null || !text.trim() || !disclaimer) return null;
  const refusal = b.outcome === 'refused' ? ((REFUSALS as readonly unknown[]).includes(b.refusal) ? (b.refusal as GuideRefusal) : null) : null;
  if (b.outcome === 'refused' && !refusal) return null;
  const procedure = card(b.procedure);
  const citations = citationsOf(b.citations, procedure);
  const textLanguage = b.outcome === 'answered' ? (citations[0]?.language ?? ui) : ui;
  return {
    messageId: b.message_id,
    outcome: b.outcome,
    refusal,
    mode: b.mode === 'generated' || b.mode === 'extractive' ? b.mode : null,
    uiLanguage: ui,
    textLanguage,
    cardLanguage: ui === 'ar' ? 'ar' : 'fr',
    text,
    paragraphs: answerParagraphs(text, citations),
    citations,
    procedure,
    suggestions: (Array.isArray(b.suggestions) ? b.suggestions : []).slice(0, 5).map(card).filter((c): c is GuideCard => c !== null),
    walkthrough: (Array.isArray(b.walkthrough) ? b.walkthrough : []).slice(0, 16).flatMap((w: Record<string, unknown>) =>
      w && typeof w.id === 'string' && PASSAGE.test(w.id) && str(w.text, 4000) ? [{ id: w.id, text: w.text as string }] : []),
    draft: b.draft === true,
    notices: (Array.isArray(b.notices) ? b.notices : []).slice(0, 5).map((n) => str(n, 500)).filter((n): n is string => !!n),
    disclaimer,
  };
}

/** The passages an answer or an explanation cites, well formed, each with its sources (the procedure's, when known). */
function citationsOf(raw: unknown, procedure: GuideCard | null): GuideCitation[] {
  const known = new Map((procedure?.officialSources ?? []).map((s) => [s.url, s]));
  return (Array.isArray(raw) ? raw : []).slice(0, 16).flatMap((c: Record<string, unknown>) => {
    if (!c || typeof c.id !== 'string' || !PASSAGE.test(c.id) || typeof c.procedure_code !== 'string' || !CODE.test(c.procedure_code)) return [];
    if (!(SECTIONS as readonly unknown[]).includes(c.section) || (c.language !== 'ar' && c.language !== 'fr')) return [];
    const t = str(c.text, 4000);
    if (!t) return [];
    const urls = (Array.isArray(c.source_urls) ? c.source_urls : []).slice(0, 5).map(safeUrl).filter((u): u is string => u !== null);
    const sources = [...new Set(urls)].map((url) => ({ url, source: known.get(url) ?? null }));
    return [{ id: c.id, procedureCode: c.procedure_code, section: c.section as Section, language: c.language as 'ar' | 'fr', text: t, sources }];
  });
}

// ---- A notice, explained (work package 10b, P10-D9; doc phase-10/14) -------------------------------------------------

/** guide-ai's own limit on a notice (PROPOSED): about two pages. */
export const NOTICE_MAX = 6000;
export const POINT_KINDS = ['request', 'deadline', 'amount', 'reference', 'decision'] as const;
export type PointKind = (typeof POINT_KINDS)[number];

/** A pasted notice: trimmed, 20 to 6,000 characters; anything else is refused before guide-ai is called. */
export function noticeText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.replace(/\r\n?/g, '\n').trim();
  return t.length >= 20 && t.length <= NOTICE_MAX ? t : null;
}

export interface NoticeView {
  outcome: 'answered' | 'refused';
  refusal: GuideRefusal | null;
  mode: 'generated' | 'extractive' | null;
  uiLanguage: UiLang;
  textLanguage: UiLang;
  cardLanguage: 'ar' | 'fr';
  /** The notice as the Guide read it, after guide-ai's notice redactor: what the person can check was removed. */
  redactedNotice: string;
  /** Sentences quoted from that text, with what each holds (a request, a deadline, an amount, a text cited, a decision). */
  points: { text: string; kinds: PointKind[] }[];
  text: string;
  paragraphs: Piece[][];
  citations: GuideCitation[];
  procedure: GuideCard | null;
  suggestions: GuideCard[];
  draft: boolean;
  notices: string[];
  disclaimer: string;
  kept: boolean;
  /** Asked to keep it with the history off: nothing was kept. */
  notKept: 'history-off' | null;
}

/** guide-ai's explanation of a notice (POST /v1/guide/notices:explain), or null when it is not well formed. */
export function noticeExplanation(body: unknown): NoticeView | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || (b.outcome !== 'answered' && b.outcome !== 'refused')) return null;
  const ui = lang(b.ui_language);
  const text = str(b.text, 20_000);
  const disclaimer = str(b.disclaimer, 1000);
  const redactedNotice = str(b.redacted_notice, 20_000);
  if (!ui || text === null || !text.trim() || !disclaimer || !redactedNotice || typeof b.kept !== 'boolean') return null;
  const refusal = b.outcome === 'refused' ? ((REFUSALS as readonly unknown[]).includes(b.refusal) ? (b.refusal as GuideRefusal) : null) : null;
  if (b.outcome === 'refused' && !refusal) return null;
  const procedure = card(b.procedure);
  const citations = citationsOf(b.citations, procedure);
  const points = (Array.isArray(b.points) ? b.points : []).slice(0, 6).flatMap((p: Record<string, unknown>) => {
    const t = p && str(p.text, 600);
    const kinds = Array.isArray(p?.kinds) ? p.kinds.filter((k): k is PointKind => (POINT_KINDS as readonly unknown[]).includes(k)) : [];
    return t && kinds.length ? [{ text: t, kinds }] : [];
  });
  return {
    outcome: b.outcome,
    refusal,
    mode: b.mode === 'generated' || b.mode === 'extractive' ? b.mode : null,
    uiLanguage: ui,
    textLanguage: b.outcome === 'answered' ? (citations[0]?.language ?? ui) : ui,
    cardLanguage: ui === 'ar' ? 'ar' : 'fr',
    redactedNotice,
    points,
    text,
    paragraphs: answerParagraphs(text, citations),
    citations,
    procedure,
    suggestions: (Array.isArray(b.suggestions) ? b.suggestions : []).slice(0, 5).map(card).filter((c): c is GuideCard => c !== null),
    draft: b.draft === true,
    notices: (Array.isArray(b.notices) ? b.notices : []).slice(0, 6).map((n) => str(n, 500)).filter((n): n is string => !!n),
    disclaimer,
    kept: b.kept,
    notKept: b.not_kept === 'history-off' ? 'history-off' : null,
  };
}

/** A piece of a paragraph of the answer: words, or a citation of one of the answer's passages. */
export type Piece = { kind: 'text'; text: string } | { kind: 'cite'; id: string; n: number };

/**
 * The answer as paragraphs (one per line) with its citations ("… [p3]") as pieces, so the page can link each to its
 * passage in the sources below. A marker for a passage the answer does not cite stays as text: nothing links nowhere.
 */
export function answerParagraphs(text: string, citations: { id: string }[]): Piece[][] {
  const order = new Map(citations.map((c, i) => [c.id, i + 1]));
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const pieces: Piece[] = [];
    let at = 0;
    for (const m of line.matchAll(/\s*\[(p[0-9]{1,2})\]/g)) {
      const n = order.get(m[1]);
      if (!n) continue;
      if (m.index! > at) pieces.push({ kind: 'text', text: line.slice(at, m.index) });
      pieces.push({ kind: 'cite', id: m[1], n });
      at = m.index! + m[0].length;
    }
    if (at < line.length) pieces.push({ kind: 'text', text: line.slice(at) });
    return pieces;
  });
}

/** What a feedback form sends: the answer it is about, up or down, and a reason from the list, or null. */
export function feedbackInput(messageId: unknown, rating: unknown, reason: unknown): { messageId: string; rating: 'up' | 'down'; reason?: FeedbackReason } | null {
  if (typeof messageId !== 'string' || !UUID.test(messageId) || (rating !== 'up' && rating !== 'down')) return null;
  if (reason === null || reason === undefined || reason === '') return { messageId, rating };
  return (FEEDBACK_REASONS as readonly unknown[]).includes(reason) ? { messageId, rating, reason: reason as FeedbackReason } : null;
}
