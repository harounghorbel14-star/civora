import { cookies, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { guideCookie } from '@/lib/cookies';
import { clientAddress, conversationOf, guideGet } from '@/lib/guide';
import { HANDOFF_NOTE_MAX, type PersonHandoff, personHandoffOf } from '@/lib/guide-handoff';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { config, correlationId } from '@/server/context';
import { requestHandoff, withdrawHandoff } from './actions';

/**
 * Talk to a person (Phase 10, work package 11a, P10-D11; doc phase-10/15): a person who asked the Guide something asks
 * for an agent of the operator's call centre to read that conversation (as guide-ai stores it, redacted) and answer in
 * writing; the answer is read here, with the conversation's secret from its HttpOnly cookie, for as long as the
 * conversation is kept. In the citizen app with a guide-ai only; from the internet it needs the Guide's own route on
 * the edge gateway, which is not opened without the founder (Q10-4).
 */
export default async function HandoffPage({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.guideUrl) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  let conversation = conversationOf((await cookies()).get(guideCookie(cfg, 0).name)?.value);
  let handoff: PersonHandoff | null = null;
  let unavailable = false;
  if (conversation) {
    const r = await guideGet(cfg, `/v1/guide/conversations/${conversation.id}/handoff`, {
      token: conversation.token, client: clientAddress((await headers()).get('x-forwarded-for')), correlationId: await correlationId(),
    }).catch(() => null);
    const detail = (r?.body as { detail?: unknown } | undefined)?.detail;
    if (r?.status === 200) {
      handoff = personHandoffOf(r.body);
      unavailable = handoff === null;
    } else if (r?.status === 404 || r?.status === 401) {
      // No hand-off yet; or a conversation guide-ai no longer knows (ended, or its store was reset): none to hand off.
      if (detail !== 'no such hand-off') conversation = null;
    } else {
      unavailable = true;
    }
  }
  const open = handoff?.state === 'waiting' || handoff?.state === 'claimed';
  return (
    <section className="stack" data-testid="ho-page">
      <h1>{t.t('ho.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <p>{t.t('ho.intro')}</p>
      <p className="notice notice-info" data-testid="ho-privacy">{t.t('ho.privacy')}</p>
      {!conversation ? (
        <p data-testid="ho-none">{t.t('ho.none')} <a href={`/${lang}/guide`}>{t.t('ho.askLink')}</a></p>
      ) : unavailable ? (
        <p role="status" data-testid="ho-unavailable">{t.t('ho.notice.unavailable')}</p>
      ) : !handoff ? (
        <form action={requestHandoff} className="stack" data-testid="ho-form">
          <input type="hidden" name="lang" value={lang} />
          <p>
            <label htmlFor="ho-note">{t.t('ho.note')}</label><br />
            <textarea id="ho-note" name="note" rows={4} maxLength={HANDOFF_NOTE_MAX} dir="auto" aria-describedby="ho-note-hint" data-testid="ho-note" />
            <br /><small id="ho-note-hint">{t.t('ho.noteHint')}</small>
          </p>
          <p>
            <input type="checkbox" id="ho-consent" name="consent" value="yes" required data-testid="ho-consent" />{' '}
            <label htmlFor="ho-consent">{t.t('ho.consent')}</label>
          </p>
          <p><button type="submit" data-testid="ho-submit">{t.t('ho.submit')}</button></p>
        </form>
      ) : (
        <div className="stack" data-testid="ho-status" data-state={handoff.state}>
          {handoff.state === 'answered' ? (
            <article aria-labelledby="ho-answer-title" data-testid="ho-answer">
              <h2 id="ho-answer-title">{t.t('ho.state.answered')}</h2>
              <p dir="auto" style={{ whiteSpace: 'pre-wrap' }} data-testid="ho-answer-text">{handoff.answer}</p>
              <p><small>{t.t('ho.answeredAt', { at: dateOf(handoff.answeredAt, lang, true) })}</small></p>
              <p className="notice notice-info" data-testid="ho-answer-note">{t.t('ho.answerNote')}</p>
            </article>
          ) : (
            <p role="status" data-testid="ho-state">{t.t(`ho.state.${handoff.state}`)}</p>
          )}
          <p><small>{t.t('ho.requestedAt', { at: dateOf(handoff.requestedAt, lang, true) })}</small></p>
          {open ? (
            <>
              <p data-testid="ho-come-back">{t.t('ho.comeBack')}</p>
              <form action={withdrawHandoff}>
                <input type="hidden" name="lang" value={lang} />
                <button type="submit" data-testid="ho-withdraw">{t.t('ho.withdraw')}</button>
              </form>
            </>
          ) : (
            <p data-testid="ho-new">{t.t('ho.newConversation')} <a href={`/${lang}/guide`}>{t.t('ho.askLink')}</a></p>
          )}
        </div>
      )}
    </section>
  );
}
