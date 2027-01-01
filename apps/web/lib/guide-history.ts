/**
 * A signed-in person's history with the Guide (Phase 10, 10b, P10-D8, P10-DB6; doc phase-10/13). Off by default; on,
 * new conversations are kept for the retention guide-ai gives (90 days, PROPOSED P10-PV17), then deleted. Read-only:
 * a past conversation is shown, never continued. These check what guide-ai answers before a page shows it.
 */
import { UUID } from './guide-admin';
import { type PersonHandoff, personHandoffOf } from './guide-handoff';

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
const iso = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
const count = (v: unknown, max = 100_000): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : null);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v : null);
const CODE = /^TN-[A-Z]{3}-[0-9]{3}$/;

export interface HistoryStatus { on: boolean; since: string | null; retentionDays: number }
/** kind: a conversation of questions, or a notice the person asked the Guide to keep with its explanation (P10-D9). */
export interface HistoryItem { id: string; createdAt: string; expiresAt: string; messages: number; firstQuestion: string | null; kind: 'question' | 'notice' }
export interface HistoryExchange {
  id: string; position: number; kind: 'question' | 'notice'; question: string; answered: boolean; answer: string | null; procedures: string[]; draft: boolean; createdAt: string;
}

/** GET /v1/guide/me: whether the history is on, since when, and how long it keeps a conversation. */
export function historyStatusOf(body: unknown): HistoryStatus | null {
  const b = obj(body);
  if (!b || typeof b.history !== 'boolean') return null;
  const retentionDays = count(b.retention_days, 3650);
  const since = b.since === null ? null : iso(b.since);
  if (retentionDays === null || retentionDays < 1 || (b.history && since === null) || (!b.history && b.since !== null)) return null;
  return { on: b.history, since, retentionDays };
}

function itemOf(v: unknown): HistoryItem | null {
  const x = obj(v);
  if (!x || typeof x.conversation_id !== 'string' || !UUID.test(x.conversation_id)) return null;
  const createdAt = iso(x.created_at);
  const expiresAt = iso(x.expires_at);
  const messages = count(x.messages, 1000);
  const firstQuestion = x.first_question === null ? null : text(x.first_question, 200);
  // guide-ai before work package 10b sent no kind: a conversation of questions.
  const kind = x.kind === undefined || x.kind === 'question' ? 'question' : x.kind === 'notice' ? 'notice' : null;
  if (!createdAt || !expiresAt || messages === null || kind === null || (x.first_question !== null && firstQuestion === null)) return null;
  return { id: x.conversation_id, createdAt, expiresAt, messages, firstQuestion, kind };
}

/** GET /v1/guide/me/conversations: the person's conversations, newest first. */
export function historyListOf(body: unknown): HistoryItem[] | null {
  const b = obj(body);
  if (!b || !Array.isArray(b.conversations) || b.conversations.length > 200) return null;
  const items = b.conversations.map(itemOf);
  return items.every((i): i is HistoryItem => i !== null) ? items : null;
}

/**
 * GET /v1/guide/me/conversations/{id}: one conversation and its exchanges, in order, with its hand-off to a person and the
 * agent's answer when there is one (work package 11a; guide-ai before it sent none).
 */
export function historyConversationOf(body: unknown): { item: HistoryItem; exchanges: HistoryExchange[]; handoff: PersonHandoff | null } | null {
  const b = obj(body);
  const item = b ? itemOf(b.conversation) : null;
  if (!b || !item || !Array.isArray(b.messages) || b.messages.length > 1000) return null;
  const handoff = b.handoff === undefined || b.handoff === null ? null : personHandoffOf(b.handoff);
  if (b.handoff !== undefined && b.handoff !== null && !handoff) return null;
  const exchanges: HistoryExchange[] = [];
  for (const v of b.messages) {
    const m = obj(v);
    if (!m || typeof m.message_id !== 'string' || !UUID.test(m.message_id)) return null;
    const position = count(m.position, 1000);
    const kind = m.kind === undefined || m.kind === 'question' ? 'question' : m.kind === 'notice' ? 'notice' : null;
    if (kind === null) return null;
    // A kept notice is longer than a question: guide-ai's limits, 6,000 and 1,200 characters.
    const question = text(m.question, kind === 'notice' ? 6000 : 1200);
    const createdAt = iso(m.created_at);
    const answered = m.outcome === 'answered';
    if (position === null || question === null || !createdAt || (!answered && m.outcome !== 'refused')) return null;
    const answer = m.answer === null ? null : text(m.answer, 20_000);
    if ((m.answer !== null && answer === null) || (answered && answer === null)) return null;
    if (!Array.isArray(m.procedures) || !m.procedures.every((p) => typeof p === 'string' && CODE.test(p)) || typeof m.draft !== 'boolean') return null;
    exchanges.push({ id: m.message_id, position, kind, question, answered, answer: answered ? answer : null, procedures: m.procedures as string[], draft: m.draft, createdAt });
  }
  return { item, exchanges, handoff };
}

/** Whether the start of a conversation went into the person's history (POST /v1/guide/conversations, in_history). */
export const keptInHistory = (body: unknown): boolean => obj(body)?.in_history === true;
