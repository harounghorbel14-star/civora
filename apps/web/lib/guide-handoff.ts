/**
 * The hand-off to a person (Phase 10 work package 11a, P10-D11; doc phase-10/15). A person who asked the Guide something
 * asks for a person instead; an agent of the operator's call centre (role guide-agent) reads the conversation as guide-ai
 * stores it (redacted), takes it, and answers in writing. These check what guide-ai answers before a page shows it, for
 * the person's page and for the Workspace console.
 */
import { UUID } from './guide-admin';

export const HANDOFF_STATES = ['waiting', 'claimed', 'answered', 'withdrawn'] as const;
export type HandoffState = (typeof HANDOFF_STATES)[number];
/** PROPOSED (P10-PV20): what the person may add, and an agent's answer; guide-ai holds the same limits. */
export const HANDOFF_NOTE_MAX = 500;
export const HANDOFF_ANSWER_MAX = 2000;

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const count = (v: unknown, max: number): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null);
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | null => (typeof v === 'string' && (all as readonly string[]).includes(v) ? v as T : null);
const LANGS = ['ar', 'fr', 'en'] as const;
const CODE = /^TN-[A-Z]{3}-[0-9]{3}$/;
const AFTER = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The person's note from the form: none when empty, else trimmed and within the limit; null when too long. */
export function handoffNote(raw: unknown): { note: string | null } | null {
  const t = typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').trim() : '';
  if (!t) return { note: null };
  return t.length <= HANDOFF_NOTE_MAX ? { note: t } : null;
}

/** A hand-off as the person sees it: its state and, once given, the agent's answer; never who answered. */
export interface PersonHandoff {
  id: string; state: HandoffState; uiLanguage: 'ar' | 'fr' | 'en'; requestedAt: string; answeredAt: string | null; withdrawnAt: string | null; answer: string | null;
}

export function personHandoffOf(body: unknown): PersonHandoff | null {
  const b = obj(body);
  if (!b || typeof b.handoff_id !== 'string' || !UUID.test(b.handoff_id)) return null;
  const state = oneOf(b.state, HANDOFF_STATES);
  const uiLanguage = oneOf(b.ui_language, LANGS);
  const requestedAt = iso(b.requested_at);
  const answeredAt = b.answered_at === null ? null : iso(b.answered_at);
  const withdrawnAt = b.withdrawn_at === null ? null : iso(b.withdrawn_at);
  const answer = b.answer === null ? null : text(b.answer, HANDOFF_ANSWER_MAX);
  if (!state || !uiLanguage || !requestedAt || (b.answered_at !== null && !answeredAt) || (b.withdrawn_at !== null && !withdrawnAt) || (b.answer !== null && answer === null)) return null;
  // What the state says must be there, is; an answer only when answered.
  if ((state === 'answered') !== (answer !== null && answeredAt !== null) || (state === 'withdrawn') !== (withdrawnAt !== null)) return null;
  return { id: b.handoff_id, state, uiLanguage, requestedAt, answeredAt, withdrawnAt, answer };
}

// ---- The Workspace console (role guide-agent) -------------------------------------------------------------------

/** A hand-off as an agent sees it: whether it is taken, and by them; never another agent's identifier. */
export interface HandoffRow {
  id: string; state: HandoffState; uiLanguage: 'ar' | 'fr' | 'en'; note: string | null; requestedAt: string; taken: boolean; takenByMe: boolean;
  claimedAt: string | null; answer: string | null; answeredAt: string | null; withdrawnAt: string | null; messages: number; firstQuestion: string | null;
}

function rowOf(v: unknown): HandoffRow | null {
  const h = obj(v);
  if (!h || typeof h.handoff_id !== 'string' || !UUID.test(h.handoff_id)) return null;
  const state = oneOf(h.state, HANDOFF_STATES);
  const uiLanguage = oneOf(h.ui_language, LANGS);
  const nul = (x: unknown, f: (y: unknown) => string | null) => (x === null ? null : f(x));
  const note = nul(h.note, (x) => text(x, 600));
  const requestedAt = iso(h.requested_at);
  const claimedAt = nul(h.claimed_at, iso), answeredAt = nul(h.answered_at, iso), withdrawnAt = nul(h.withdrawn_at, iso);
  const answer = nul(h.answer, (x) => text(x, HANDOFF_ANSWER_MAX));
  const firstQuestion = nul(h.first_question, (x) => text(x, 200));
  const messages = count(h.messages, 1000);
  if (!state || !uiLanguage || !requestedAt || typeof h.taken !== 'boolean' || typeof h.taken_by_me !== 'boolean' || messages === null
    || (h.note !== null && note === null) || (h.claimed_at !== null && !claimedAt) || (h.answered_at !== null && !answeredAt)
    || (h.withdrawn_at !== null && !withdrawnAt) || (h.answer !== null && answer === null) || (h.first_question !== null && firstQuestion === null)
    || (h.taken_by_me && !h.taken)) return null;
  return { id: h.handoff_id, state, uiLanguage, note, requestedAt, taken: h.taken, takenByMe: h.taken_by_me, claimedAt, answer, answeredAt, withdrawnAt, messages, firstQuestion };
}

export interface HandoffPage { counts: Record<HandoffState, number>; items: HandoffRow[]; next: string | null }

/** GET /v1/admin/handoffs: the queue, its counts by state, and where the next page starts. */
export function handoffsOf(body: unknown): HandoffPage | null {
  const b = obj(body);
  const c = b ? obj(b.counts) : null;
  if (!b || !c || !Array.isArray(b.items) || b.items.length > 50 || HANDOFF_STATES.some((s) => count(c[s], 10_000_000) === null)) return null;
  const items = b.items.map(rowOf);
  if (!items.every((i): i is HandoffRow => i !== null)) return null;
  const next = b.next === null ? null : text(b.next, 80);
  if (b.next !== null && (!next || !AFTER.test(next))) return null;
  return { counts: { waiting: c.waiting as number, claimed: c.claimed as number, answered: c.answered as number, withdrawn: c.withdrawn as number }, items, next };
}

export interface HandoffExchange {
  id: string; position: number; kind: 'question' | 'notice'; question: string; answered: boolean; refusal: string | null; answer: string | null;
  procedures: string[]; draft: boolean; createdAt: string;
}
export interface HandoffStep { action: 'requested' | 'claimed' | 'released' | 'viewed' | 'answered' | 'withdrawn'; at: string; by: 'person' | 'you' | 'agent' }
export interface HandoffDetail { handoff: HandoffRow; steps: HandoffStep[]; exchanges: HandoffExchange[] }

/** GET /v1/admin/handoffs/{id}: the hand-off, its steps, and the conversation as stored (redacted). */
export function handoffDetailOf(body: unknown): HandoffDetail | null {
  const b = obj(body);
  const handoff = b ? rowOf(b.handoff) : null;
  if (!b || !handoff || !Array.isArray(b.events) || b.events.length > 1000 || !Array.isArray(b.messages) || b.messages.length > 1000) return null;
  const steps: HandoffStep[] = [];
  for (const v of b.events) {
    const e = obj(v);
    const action = e ? oneOf(e.action, ['requested', 'claimed', 'released', 'viewed', 'answered', 'withdrawn'] as const) : null;
    const by = e ? oneOf(e.by, ['person', 'you', 'agent'] as const) : null;
    const at = e ? iso(e.at) : null;
    if (!action || !by || !at) return null;
    steps.push({ action, at, by });
  }
  const exchanges: HandoffExchange[] = [];
  for (const v of b.messages) {
    const m = obj(v);
    if (!m || typeof m.message_id !== 'string' || !UUID.test(m.message_id)) return null;
    const position = count(m.position, 1000);
    const kind = oneOf(m.kind, ['question', 'notice'] as const);
    const question = text(m.question, kind === 'notice' ? 6000 : 1200);
    const createdAt = iso(m.created_at);
    const answered = m.outcome === 'answered';
    const refusal = m.refusal === null ? null : text(m.refusal, 40);
    const answer = m.answer === null ? null : text(m.answer, 20_000);
    if (position === null || !kind || question === null || !createdAt || (!answered && m.outcome !== 'refused') || (m.refusal !== null && refusal === null)
      || (m.answer !== null && answer === null) || !Array.isArray(m.procedures) || !m.procedures.every((p) => typeof p === 'string' && CODE.test(p))
      || typeof m.draft !== 'boolean') return null;
    exchanges.push({ id: m.message_id, position, kind, question, answered, refusal, answer, procedures: m.procedures as string[], draft: m.draft, createdAt });
  }
  return { handoff, steps, exchanges };
}

/** The queue's filter from the page's query: anything unexpected falls back to the open queue. */
export function handoffQuery(sp: Record<string, string | string[] | undefined>): { state: HandoffState | 'open'; after: string | null } {
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);
  const state = oneOf(one(sp.state), [...HANDOFF_STATES, 'open'] as const) ?? 'open';
  const a = one(sp.after);
  return { state, after: a && AFTER.test(a) ? a : null };
}

/** An agent's answer from the form: trimmed, 1 to 2,000 characters (guide-ai refuses one that looks like personal data). */
export function handoffAnswer(raw: unknown): string | null {
  const t = typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').trim() : '';
  return t.length >= 1 && t.length <= HANDOFF_ANSWER_MAX ? t : null;
}
