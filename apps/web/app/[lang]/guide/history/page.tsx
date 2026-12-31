import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { guideLoginUrl, hasGuideHistory } from '@/lib/guide-admin';
import { historyListOf, historyStatusOf } from '@/lib/guide-history';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { config, currentSession, loginUrl } from '@/server/context';
import { guideHistory } from '@/server/guide-history';
import { deleteGuideConversation, setGuideHistory } from './actions';

/**
 * A signed-in person's history with the Guide (10b, P10-D8, P10-DB6; doc phase-10/13). Off unless the person turns it
 * on; turning it off deletes it. Only in the citizen app with a guide-ai. guide-ai keeps it under the Guide client's
 * pairwise subject and checks ownership on every call; this page shows what it returns, after checking its shape.
 */
export default async function GuideHistoryPage({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang) || !hasGuideHistory(config())) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const here = `/${lang}/guide/history`;
  const session = await currentSession();
  const head = (
    <>
      <h1>{t.t('gh.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <p>{t.t('gh.intro')}</p>
      <p className="hint">{t.t('gh.what')}</p>
    </>
  );
  if (!session) {
    return (
      <section className="stack" data-testid="gh-page">
        {head}
        <p data-testid="gh-sign-in">{t.t('gh.signIn')} <a href={loginUrl(here)}>{t.t('gh.signInLink')}</a></p>
      </section>
    );
  }
  const me = session.guide ? await guideHistory(session, '/v1/guide/me') : { status: 401, body: undefined };
  const status = me.status === 200 ? historyStatusOf(me.body) : null;
  if (!status) {
    // After a Guide sign-in that failed, the link stays a link: no new attempt by itself (another account at Keycloak
    // would answer it the same way, page after page).
    return (
      <section className="stack" data-testid="gh-page">
        {head}
        {me.status === 401
          ? <p data-testid="gh-connect">{t.t('gh.connect')} <a href={guideLoginUrl(here)} data-testid="gh-connect-link">{t.t('gh.connectLink')}</a></p>
          : <p className="notice notice-warning" role="status" data-testid="gh-unavailable">{t.t('gh.unavailable')}</p>}
      </section>
    );
  }
  const list = status.on ? await guideHistory(session, '/v1/guide/me/conversations') : null;
  const items = list?.status === 200 ? historyListOf(list.body) : status.on ? null : [];
  return (
    <section className="stack" data-testid="gh-page" data-history={status.on ? 'on' : 'off'}>
      {head}
      {status.on ? (
        <>
          <p data-testid="gh-status">{t.t('gh.on', { date: dateOf(status.since, lang), days: status.retentionDays })}</p>
          <form action={setGuideHistory} className="stack" data-testid="gh-off-form">
            <input type="hidden" name="lang" value={lang} />
            <input type="hidden" name="turn" value="off" />
            <label className="check"><input type="checkbox" name="confirm" value="yes" required data-testid="gh-confirm" /> {t.t('gh.confirmOff')}</label>
            <button type="submit" className="danger" data-testid="gh-turn-off">{t.t('gh.turnOff')}</button>
          </form>
          <h2>{t.t('gh.list')}</h2>
          {items === null ? <p className="notice notice-warning" role="status" data-testid="gh-unavailable">{t.t('gh.unavailable')}</p>
            : items.length === 0 ? <p data-testid="gh-empty">{t.t('gh.empty')}</p> : (
              <ul className="stack" data-testid="gh-list">
                {items.map((c) => (
                  <li key={c.id} className="card" data-testid="gh-item">
                    {c.kind === 'notice' && <p><span className="badge" data-testid="gh-kind-notice">{t.t('gh.notice')}</span></p>}
                    <p dir="auto"><a href={`/${lang}/guide/history/${c.id}`} data-testid="gh-open">{c.firstQuestion ?? t.t('gh.noQuestion')}</a></p>
                    <p className="hint">{t.t('gh.started', { date: dateOf(c.createdAt, lang, true) })} · {t.t('gh.messages', { n: c.messages })} · {t.t('gh.expires', { date: dateOf(c.expiresAt, lang) })}</p>
                    <form action={deleteGuideConversation}>
                      <input type="hidden" name="lang" value={lang} />
                      <input type="hidden" name="id" value={c.id} />
                      <button type="submit" className="secondary" data-testid="gh-delete">{t.t('gh.delete')}</button>
                    </form>
                  </li>
                ))}
              </ul>
            )}
        </>
      ) : (
        <>
          <p data-testid="gh-status">{t.t('gh.off')}</p>
          <form action={setGuideHistory} data-testid="gh-on-form">
            <input type="hidden" name="lang" value={lang} />
            <input type="hidden" name="turn" value="on" />
            <button type="submit" data-testid="gh-turn-on">{t.t('gh.turnOn')}</button>
          </form>
        </>
      )}
      <p><a href={`/${lang}/guide`}>{t.t('gh.askLink')}</a></p>
    </section>
  );
}
