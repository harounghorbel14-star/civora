'use server';

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { guideCookie } from '@/lib/cookies';
import { clientAddress, conversationOf, guidePost } from '@/lib/guide';
import { handoffNote } from '@/lib/guide-handoff';
import { isLang, type Lang } from '@/lib/locales';
import { config, correlationId } from '@/server/context';

/**
 * The person's side of the hand-off (Phase 10 work package 11a, P10-D11): ask for a person in the current conversation,
 * or withdraw the request. POST from this site only (server actions), post/redirect/get; it works without scripts. The
 * conversation's secret stays in its HttpOnly cookie; guide-ai checks everything again and redacts the note.
 */
const langOf = (f: FormData): Lang => (isLang(f.get('lang')) ? f.get('lang') as Lang : 'ar');

async function current() {
  const cfg = config();
  const conversation = conversationOf((await cookies()).get(guideCookie(cfg, 0).name)?.value);
  const ctx = { client: clientAddress((await headers()).get('x-forwarded-for')), correlationId: await correlationId() };
  return { cfg, conversation, ctx };
}

function notice(status: number | undefined, detail: unknown, ok: string): string {
  if (status === 200 || status === 201) return ok;
  if (status === 409 && typeof detail === 'string') return detail.includes('already has') ? 'handoffExists' : detail.includes('nothing was asked') ? 'handoffNothing' : 'handoffClosed';
  if (status === 404) return 'handoffNothing';
  if (status === 429) return 'handoffBusy';
  if (status === 400) return 'handoffInvalid';
  return 'handoffUnavailable';
}

export async function requestHandoff(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/guide/handoff`;
  const { cfg, conversation, ctx } = await current();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) redirect(`/${lang}`);
  const note = handoffNote(form.get('note'));
  // Consent is asked each time: an agent, a person, will read the conversation.
  if (form.get('consent') !== 'yes' || !note) redirect(`${page}?notice=handoffInvalid`);
  if (!conversation) redirect(`${page}?notice=handoffNothing`);
  const r = await guidePost(cfg, `/v1/guide/conversations/${conversation.id}/handoff`, { ui_language: lang, ...(note.note ? { note: note.note } : {}) },
    { ...ctx, token: conversation.token }).catch(() => null);
  redirect(`${page}?notice=${notice(r?.status, (r?.body as { detail?: unknown } | undefined)?.detail, 'handoffRequested')}`);
}

export async function withdrawHandoff(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/guide/handoff`;
  const { cfg, conversation, ctx } = await current();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) redirect(`/${lang}`);
  if (!conversation) redirect(`${page}?notice=handoffNothing`);
  const r = await guidePost(cfg, `/v1/guide/conversations/${conversation.id}/handoff:withdraw`, {}, { ...ctx, token: conversation.token }).catch(() => null);
  redirect(`${page}?notice=${notice(r?.status, (r?.body as { detail?: unknown } | undefined)?.detail, 'handoffWithdrawn')}`);
}
