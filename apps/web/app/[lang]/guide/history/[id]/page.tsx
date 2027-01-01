import { notFound, redirect } from 'next/navigation';
import { guideLoginUrl, hasGuideHistory, UUID } from '@/lib/guide-admin';
import { historyConversationOf } from '@/lib/guide-history';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { config, requireSession } from '@/server/context';
import { guideHistory } from '@/server/guide-history';
import { deleteGuideConversation } from '../actions';

/**
 * One conversation of a person's history (10b, P10-D8), read-only: a past conversation is shown, never continued.
 * Another person's conversation, or one that has ended, is "not found" (guide-ai answers 404 either way).
 */
export default async function GuideHistoryConversation({ params }: { params: Promise<{ lang: string; id: string }> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id) || !hasGuideHistory(config())) notFound();
  const t = translator(lang);
  const list = `/${lang}/guide/history`;
  const here = `${list}/${id}`;
  const session = await requireSession(here);
  const r = session.guide ? await guideHistory(session, `/v1/guide/me/conversations/${id}`) : { status: 401, body: undefined };
  if (r.status === 401) redirect(guideLoginUrl(here));
  if (r.status === 404) redirect(`${list}?notice=guideHistoryNotFound`);
  const c = r.status === 200 ? historyConversationOf(r.body) : null;
  if (!c) redirect(`${list}?notice=guideHistoryUnavailable`);
  return (
    <section className="stack" data-testid="gh-conversation">
      <h1>{t.t('gh.conversation', { date: dateOf(c.item.createdAt, lang, true) })}</h1>
      <p className="hint">{t.t('gh.expires', { date: dateOf(c.item.expiresAt, lang) })}</p>
      <p className="notice notice-info">{t.t('gh.readOnly')}</p>
      <ol className="stack" data-testid="gh-exchanges">
        {c.exchanges.map((e) => (
          <li key={e.id} className="card" data-testid="gh-exchange">
            <p><strong>{e.kind === 'notice' ? t.t('gh.notice') : t.t('gh.you')}</strong></p>
            <p dir="auto" style={e.kind === 'notice' ? { whiteSpace: 'pre-wrap' } : undefined} data-testid="gh-question">{e.question}</p>
            <p><strong>{t.t('gh.answer')}</strong></p>
            {e.answered
              ? <p dir="auto" style={{ whiteSpace: 'pre-wrap' }} data-testid="gh-answer">{e.answer}</p>
              : <p data-testid="gh-refused">{t.t('gh.refused')}</p>}
            {e.procedures.length > 0 && <p className="hint">{t.t('gh.procedures', { codes: e.procedures.join(', ') })}</p>}
            {e.draft && <p className="hint">{t.t('gh.draft')}</p>}
          </li>
        ))}
      </ol>
      {c.handoff && (
        <section className="card" aria-labelledby="gh-handoff-title" data-testid="gh-handoff" data-state={c.handoff.state}>
          <h2 id="gh-handoff-title">{t.t('ho.history')}</h2>
          {c.handoff.state === 'answered' && c.handoff.answer ? (
            <>
              <p><strong>{t.t('ho.state.answered')}</strong></p>
              <p dir="auto" style={{ whiteSpace: 'pre-wrap' }} data-testid="gh-handoff-answer">{c.handoff.answer}</p>
              <p className="hint">{t.t('ho.answerNote')}</p>
            </>
          ) : <p>{t.t(`ho.state.${c.handoff.state}`)}</p>}
        </section>
      )}
      <form action={deleteGuideConversation}>
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="id" value={id} />
        <button type="submit" className="secondary" data-testid="gh-delete">{t.t('gh.delete')}</button>
      </form>
      <p><a href={list} data-testid="gh-back">{t.t('gh.back')}</a></p>
    </section>
  );
}
