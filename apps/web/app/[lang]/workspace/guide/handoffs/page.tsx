import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { HANDOFF_STATES, handoffQuery, handoffsOf } from '@/lib/guide-handoff';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { guideAdmin, guideConsoleSession, guideMe } from '@/server/guide-console';
import { ConsoleNav, NoConsole } from '../ConsoleNav';

/**
 * Hand-offs to a person (Phase 10 work package 11a, P10-D11; doc phase-10/15): the call centre's queue. People who asked
 * the Guide for a person, oldest first; an agent (role guide-agent) opens one to read the conversation as stored
 * (redacted) and take it. Nothing here names the person: the guide store has no account, name or address. guide-ai
 * decides who may (the operator's tenant, the role) and logs every opening.
 */
export default async function GuideHandoffs({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const q = handoffQuery(sp);
  const page = `/${lang}/workspace/guide/handoffs`;
  const here = `${page}?${new URLSearchParams({ state: q.state })}`;
  const session = await guideConsoleSession(here);
  const { me, status } = await guideMe(session, here, sp.notice);
  const r = me ? await guideAdmin(session, `/v1/admin/handoffs?${new URLSearchParams({ state: q.state, ...(q.after ? { after: q.after } : {}) })}`, here) : null;
  const list = r?.status === 200 ? handoffsOf(r.body) : null;
  return (
    <section data-testid="gc-handoffs-page">
      <h1>{t.t('gc.ho.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <ConsoleNav t={t} lang={lang} here="handoffs" me={me} />
      <p>{t.t('gc.ho.intro')}</p>
      {!me ? <NoConsole t={t} status={status} here={here} /> : r?.status === 403 ? <NoConsole t={t} status={403} here={here} /> : (
        <>
          <form method="get" action={page} data-testid="gc-ho-filter">
            <fieldset>
              <legend>{t.t('gc.ho.filter')}</legend>
              <p className="row">
                <label>{t.t('gc.ho.filter.state')} <select name="state" defaultValue={q.state} data-testid="gc-ho-state">
                  {['open', ...HANDOFF_STATES].map((v) => <option key={v} value={v}>{t.t(`gc.ho.state.${v}`)}</option>)}
                </select></label>
                <button type="submit" data-testid="gc-ho-show">{t.t('gc.ho.filter.show')}</button>
              </p>
            </fieldset>
          </form>
          {!list ? <p role="status" data-testid="gc-unavailable">{t.t('gc.unavailable')}</p> : (
            <>
              <p data-testid="gc-ho-counts" data-waiting={list.counts.waiting} data-claimed={list.counts.claimed}>{t.t('gc.ho.counts', list.counts)}</p>
              {list.items.length === 0 ? <p data-testid="gc-ho-empty">{t.t('gc.ho.empty')}</p> : (
                <ol className="stack" data-testid="gc-ho-items" style={{ listStyle: 'none', padding: 0 }}>
                  {list.items.map((h) => (
                    <li key={h.id}>
                      <article aria-labelledby={`ho-${h.id}`} data-testid="gc-ho-item" data-id={h.id} data-state={h.state} data-mine={h.takenByMe ? 'true' : 'false'}>
                        <h2 id={`ho-${h.id}`}>{t.t('gc.ho.item', { at: dateOf(h.requestedAt, lang, true) })}</h2>
                        <p>
                          {t.t(`gc.ho.state.${h.state}`)} · {t.t('gc.ho.language', { language: t.t(`gc.ho.lang.${h.uiLanguage}`) })} · {t.t('gc.ho.exchanges', { n: h.messages })}
                          {h.taken && <> · {t.t(h.takenByMe ? 'gc.ho.takenByYou' : 'gc.ho.takenByOther')}</>}
                        </p>
                        {h.firstQuestion && <p dir="auto" data-testid="gc-ho-first">{h.firstQuestion}</p>}
                        <p><a href={`${page}/${h.id}`} data-testid="gc-ho-open">{t.t('gc.ho.open')}</a></p>
                      </article>
                    </li>
                  ))}
                </ol>
              )}
              {list.next && <p><a href={`${page}?${new URLSearchParams({ state: q.state, after: list.next })}`} data-testid="gc-ho-next">{t.t('gc.ho.next')}</a></p>}
            </>
          )}
        </>
      )}
    </section>
  );
}
