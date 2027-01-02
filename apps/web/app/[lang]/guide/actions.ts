'use server';

import { randomUUID } from 'node:crypto';
import { cookies, headers } from 'next/headers';
import { guideCookie } from '@/lib/cookies';
import {
  clientAddress, conversationOf, conversationValue, feedbackInput, GUIDE_START_MS, guideAnswer, guidePost, guideQuestion, newConversation,
  type GuideConversation, type GuideView,
} from '@/lib/guide';
import { type GuideAdminResult, guideHistoryCall, hasGuideHistory } from '@/lib/guide-admin';
import { config, correlationId, currentSession, store } from '@/server/context';

/**
 * The Guide's server actions (Phase 10 work package 8; doc phase-10/08). The browser posts its question here; this
 * server asks guide-ai inside the cell. The conversation's token stays in an HttpOnly cookie and never reaches a script.
 */
export interface Exchange { question: string; answer: GuideView }

/**
 * What one action returns: the exchange it made, or why it could not. Earlier exchanges are kept in the page (with
 * scripts) and never sent back: the action trusts nothing the browser held.
 */
export type GuideState = { latest?: Exchange; error?: 'invalid' | 'busy' | 'unavailable'; question?: string; reset?: string; kept?: boolean };

async function context(): Promise<{ client: string | null; correlationId: string }> {
  return { client: clientAddress((await headers()).get('x-forwarded-for')), correlationId: await correlationId() };
}

async function start(ctx: { client: string | null; correlationId: string }): Promise<GuideConversation | 'busy' | null> {
  const cfg = config();
  // 10b (P10-D8): a signed-in person connected to the Guide starts it with their Guide token; guide-ai keeps it in their
  // history if they turned it on. A token guide-ai refuses is dropped (lib/guide-admin.ts) and the conversation starts
  // anonymous: the person still gets an answer, and the page does not say it is kept.
  const session = hasGuideHistory(cfg) ? await currentSession() : null;
  // A guide-ai that does not answer at all is not asked a second time (S11-22): the page says so at once.
  let owned: GuideAdminResult<unknown> | null = null;
  if (session?.guide) {
    try {
      owned = await guideHistoryCall(cfg, store(), session, '/v1/guide/conversations', { method: 'POST', body: {}, correlationId: ctx.correlationId, client: ctx.client, timeoutMs: GUIDE_START_MS });
    } catch (e) {
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'TypeError')) return null;
    }
  }
  const r = owned && owned.status !== 401 ? owned : await guidePost(cfg, '/v1/guide/conversations', {}, ctx).catch(() => null);
  if (r?.status === 429) return 'busy';
  const c = r?.status === 201 ? newConversation(r.body) : null;
  if (!c) return null;
  const spec = guideCookie(cfg, (c.expiresAt - Date.now()) / 1000);
  (await cookies()).set(spec.name, conversationValue(c), spec.options);
  return c;
}

export async function ask(_prev: GuideState, form: FormData): Promise<GuideState> {
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) return { error: 'unavailable' };
  const jar = await cookies();
  const spec = guideCookie(cfg, 0);
  if (form.get('intent') === 'new') {
    jar.set(spec.name, '', spec.options);
    return { reset: randomUUID() };
  }
  const raw = form.get('question');
  const kept = typeof raw === 'string' ? raw.slice(0, 1000) : '';
  const question = guideQuestion(raw);
  if (!question) return { error: 'invalid', question: kept };
  const ctx = await context();
  let conversation: GuideConversation | 'busy' | null = conversationOf(jar.get(spec.name)?.value);
  // A conversation guide-ai no longer knows (ended, or its store was reset) is replaced once by a new one.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!conversation) conversation = await start(ctx);
    if (conversation === 'busy') return { error: 'busy', question: kept };
    if (!conversation) return { error: 'unavailable', question: kept };
    const r = await guidePost(cfg, `/v1/guide/conversations/${conversation.id}/messages`, { text: question }, { ...ctx, token: conversation.token })
      .catch(() => null);
    if (r?.status === 200) {
      const answer = guideAnswer(r.body);
      return answer ? { latest: { question, answer }, ...(conversation.kept ? { kept: true } : {}) } : { error: 'unavailable', question: kept };
    }
    if (r?.status === 404 || r?.status === 401) { conversation = null; continue; }
    if (r?.status === 429) return { error: 'busy', question: kept };
    if (r?.status === 400) return { error: 'invalid', question: kept };
    return { error: 'unavailable', question: kept };
  }
  return { error: 'unavailable', question: kept };
}

export type FeedbackState = { step: 'ask' | 'sent'; error?: boolean };

/** Up or down, with a reason from the list, for one of this conversation's answers (P10-F5): into the review queue. */
export async function sendFeedback(_prev: FeedbackState, form: FormData): Promise<FeedbackState> {
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) return { step: 'ask', error: true };
  const input = feedbackInput(form.get('message'), form.get('rating'), form.get('reason'));
  const conversation = conversationOf((await cookies()).get(guideCookie(cfg, 0).name)?.value);
  if (!input || !conversation) return { step: 'ask', error: true };
  const r = await guidePost(cfg, '/v1/guide/feedback', {
    conversation_id: conversation.id, message_id: input.messageId, rating: input.rating, ...(input.reason ? { reason: input.reason } : {}),
  }, { ...(await context()), token: conversation.token }).catch(() => null);
  return r?.status === 201 ? { step: 'sent' } : { step: 'ask', error: true };
}
