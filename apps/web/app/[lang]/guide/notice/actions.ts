'use server';

import { headers } from 'next/headers';
import { clientAddress, guidePost, noticeExplanation, noticeText, type NoticeView } from '@/lib/guide';
import { hasGuideHistory } from '@/lib/guide-admin';
import { config, correlationId, currentSession } from '@/server/context';
import { guideHistory } from '@/server/guide-history';

/**
 * The notice page's server action (Phase 10, work package 10b, P10-D9; doc phase-10/14). The browser posts the pasted
 * text here; this server sends it to guide-ai inside the cell, which redacts it before anything reads it. Anonymous by
 * default; with "keep" ticked, signed in and connected to the Guide, with the person's Guide token, so that guide-ai can
 * keep it in their history if it is on. The pasted text goes back to the browser only when it was not sent (to correct
 * it); after an explanation, the page shows the redacted text guide-ai returns, never the pasted one.
 */
export type NoticeState = { result?: NoticeView; error?: 'invalid' | 'busy' | 'unavailable' | 'connect'; text?: string };

export async function explainNotice(_prev: NoticeState, form: FormData): Promise<NoticeState> {
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) return { error: 'unavailable' };
  const raw = form.get('notice');
  const kept = typeof raw === 'string' ? raw.slice(0, 6000) : '';
  const text = noticeText(raw);
  if (!text) return { error: 'invalid', text: kept };
  const keep = form.get('keep') === 'yes';
  let r: { status: number; body: unknown } | null;
  if (keep) {
    // Kept only with the person's own Guide token: without one, nothing is sent, and the page offers to connect it.
    const session = hasGuideHistory(cfg) ? await currentSession() : null;
    if (!session?.guide) return { error: 'connect', text: kept };
    r = await guideHistory(session, '/v1/guide/notices:explain', { method: 'POST', body: { text, keep: true }, timeoutMs: 90_000 });
    if (r.status === 401) return { error: 'connect', text: kept };
  } else {
    r = await guidePost(cfg, '/v1/guide/notices:explain', { text }, {
      client: clientAddress((await headers()).get('x-forwarded-for')), correlationId: await correlationId(),
    }).catch(() => null);
  }
  if (r?.status === 200) {
    const result = noticeExplanation(r.body);
    return result ? { result } : { error: 'unavailable', text: kept };
  }
  if (r?.status === 429) return { error: 'busy', text: kept };
  if (r?.status === 400) return { error: 'invalid', text: kept };
  return { error: 'unavailable', text: kept };
}
