import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { UUID } from '@/lib/guide-admin';
import { HANDOFF_ANSWER_MAX, handoffDetailOf } from '@/lib/guide-handoff';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { guideAdmin, guideConsoleSession, guideMe } from '@/server/guide-console';
import { answerGuideHandoff, claimGuideHandoff, releaseGuideHandoff } from '../../actions';
import { ConsoleNav, NoConsole } from '../../ConsoleNav';

/**
 * One hand-off to a person (Phase 10 work package 11a, P10-D11): the conversation as guide-ai stores it (redacted), the
 * person's note, and its steps. A waiting hand-off can be taken; the agent who took it answers it in writing or gives it
 * back. guide-ai logs this reading, and refuses an answer that looks like personal data.
 */
export default async function GuideHandoff({ params, searchParams }: {
  params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const queue = `/${lang}/workspace/guide/handoffs`;
  const here = `${queue}/${id}`;
  const session = await guideConsoleSession(here);
  const { me, status } = await guideMe(session, here, sp.notice);
  const r = me ? await guideAdmin(session, `/v1/admin/handoffs/${id}`, here) : null;
  const d = r?.status === 200 ? handoffDetailOf(r.body) : null;
  const h = d?.handoff;
  const language = h ? t.t(`gc.ho.lang.${h.uiLanguage}`) : '';
  return (
    <section data-testid="gc-handoff-page">
      <h1>{h ? t.t('gc.ho.detail', { at: dateOf(h.requestedAt, lang, true) }) : t.t('gc.ho.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <ConsoleNav t={t} lang={lang} here="handoffs" me={me} />
      <p><a href={queue} data-testid="gc-ho-back">{t.t('gc.ho.back')}</a></p>
      {!me ? <NoConsole t={t} status={status} here={here} /> : r?.status === 403 ? <NoConsole t={t} status={403} here={here} />
        : r?.status === 404 ? <p role="status" data-testid="gc-ho-not-found">{t.t('gc.notice.notFound')}</p>
        : !d || !h ? <p role="status" data-testid="gc-unavailable">{t.t('gc.unavailable')}</p> : (
          <div className="stack" data-testid="gc-ho-detail" data-state={h.state} data-mine={h.takenByMe ? 'true' : 'false'}>
            <p>
              {t.t(`gc.ho.state.${h.state}`)} · {t.t('gc.ho.language', { language })}
              {h.taken && <> · {t.t(h.takenByMe ? 'gc.ho.takenByYou' : 'gc.ho.takenByOther')}</>}
            </p>
            {h.note && <><h2>{t.t('gc.ho.note')}</h2><p dir="auto" style={{ whiteSpace: 'pre-wrap' }} data-testid="gc-ho-note">{h.note}</p></>}
            <h2>{t.t('gc.ho.conversation')}</h2>
            <ol className="stack" data-testid="gc-ho-exchanges">
              {d.exchanges.map((m) => (
                <li key={m.id} data-testid="gc-ho-exchange">
                  <h3>{t.t(m.kind === 'notice' ? 'gc.ho.noticeKind' : 'gc.ho.question')} · <small>{dateOf(m.createdAt, lang, true)}</small></h3>
                  <p dir="auto" style={{ whiteSpace: 'pre-wrap' }} data-testid="gc-ho-question">{m.question}</p>
                  {m.answered && m.answer ? (
                    <><h4>{t.t('gc.ho.guideAnswer')}</h4><p dir="auto" style={{ whiteSpace: 'pre-wrap' }}>{m.answer}</p></>
                  ) : (
                    <p data-testid="gc-ho-refused">{t.t('gc.ho.refused', { reason: m.refusal ?? '' })}</p>
                  )}
                  {m.draft && <p><small>{t.t('gc.ho.draft')}</small></p>}
                </li>
              ))}
            </ol>
            {h.state === 'waiting' && (
              <form action={claimGuideHandoff}>
                <input type="hidden" name="lang" value={lang} />
                <input type="hidden" name="id" value={h.id} />
                <button type="submit" data-testid="gc-ho-claim">{t.t('gc.ho.claim')}</button>
              </form>
            )}
            {h.state === 'claimed' && h.takenByMe && (
              <>
                <form action={answerGuideHandoff} className="stack" data-testid="gc-ho-answer-form">
                  <input type="hidden" name="lang" value={lang} />
                  <input type="hidden" name="id" value={h.id} />
                  <p>
                    <label htmlFor="gc-ho-text">{t.t('gc.ho.answer')}</label><br />
                    <textarea id="gc-ho-text" name="text" rows={8} required maxLength={HANDOFF_ANSWER_MAX} dir="auto" aria-describedby="gc-ho-hint" data-testid="gc-ho-text" />
                    <br /><small id="gc-ho-hint">{t.t('gc.ho.answerHint', { language })}</small>
                  </p>
                  <p><button type="submit" data-testid="gc-ho-send">{t.t('gc.ho.send')}</button></p>
                </form>
                <form action={releaseGuideHandoff}>
                  <input type="hidden" name="lang" value={lang} />
                  <input type="hidden" name="id" value={h.id} />
                  <button type="submit" data-testid="gc-ho-release">{t.t('gc.ho.release')}</button>
                </form>
              </>
            )}
            {h.state === 'answered' && h.answer && (
              <><h2>{t.t('gc.ho.given')}</h2><p dir="auto" style={{ whiteSpace: 'pre-wrap' }} data-testid="gc-ho-given">{h.answer}</p></>
            )}
            {(h.state === 'answered' || h.state === 'withdrawn') && <p data-testid="gc-ho-closed">{t.t('gc.ho.closed')}</p>}
            <h2>{t.t('gc.ho.steps')}</h2>
            <ol data-testid="gc-ho-steps">
              {d.steps.map((s, i) => (
                <li key={i} data-testid="gc-ho-step" data-action={s.action} data-by={s.by}>
                  {t.t('gc.ho.stepLine', { at: dateOf(s.at, lang, true), action: t.t(`gc.ho.step.${s.action}`), by: t.t(`gc.ho.by.${s.by}`) })}
                </li>
              ))}
            </ol>
          </div>
        )}
    </section>
  );
}
