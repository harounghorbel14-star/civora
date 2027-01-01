import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { EVAL_LANGUAGES, runsOf } from '@/lib/guide-admin';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { guideAdmin, guideConsoleSession, guideMe } from '@/server/guide-console';
import { startGuideRun } from '../actions';
import { ConsoleNav, NoConsole } from '../ConsoleNav';

/**
 * Evaluation runs (Phase 10 work package 8b; P10-API4): the latest first, and a form to start one (evaluators). On draft
 * sets a run's figures are estimates, never acceptance (P10-AC1 to AC4); the page says so on every run.
 */
export default async function GuideRuns({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const here = `/${lang}/workspace/guide/runs`;
  const session = await guideConsoleSession(here);
  const { me, status } = await guideMe(session, here, sp.notice);
  const r = me ? await guideAdmin(session, '/v1/admin/eval/runs', here) : null;
  const runs = r?.status === 200 ? runsOf(r.body) : null;
  const evaluator = me?.roles.includes('guide-evaluator') ?? false;
  return (
    <section data-testid="gc-runs-page">
      <h1>{t.t('gc.runs.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <ConsoleNav t={t} lang={lang} here="runs" me={me} />
      <p className="notice notice-warning" data-testid="gc-estimates">{t.t('gc.runs.estimates')}</p>
      {!me ? <NoConsole t={t} status={status} here={here} /> : r?.status === 403 ? <NoConsole t={t} status={403} here={here} /> : (
        <>
          {evaluator ? (
            <form action={startGuideRun} className="stack" data-testid="gc-start-run">
              <input type="hidden" name="lang" value={lang} />
              <fieldset>
                <legend>{t.t('gc.runs.start')}</legend>
                <fieldset>
                  <legend>{t.t('gc.runs.sets')}</legend>
                  <p className="row">
                    {(['golden', 'red-team'] as const).map((s) => (
                      <label key={s}><input type="checkbox" name="sets" value={s} defaultChecked data-testid={`gc-set-${s}`} /> {t.t(`gc.set.${s}`)}</label>
                    ))}
                  </p>
                </fieldset>
                <fieldset>
                  <legend>{t.t('gc.runs.languages')}</legend>
                  <p className="row">
                    {EVAL_LANGUAGES.map((l) => (
                      <label key={l}><input type="checkbox" name="languages" value={l} defaultChecked data-testid={`gc-lang-${l}`} /> {t.t(`gc.lang.${l}`)}</label>
                    ))}
                  </p>
                </fieldset>
                <label>{t.t('gc.runs.sample')} <input type="number" name="sample" min={1} max={1000} step={1} inputMode="numeric" dir="ltr" data-testid="gc-sample" /></label>
                <p><button type="submit" data-testid="gc-start">{t.t('gc.runs.submit')}</button></p>
              </fieldset>
            </form>
          ) : <p data-testid="gc-evaluators-only">{t.t('gc.runs.evaluatorsOnly')}</p>}
          {!runs ? <p role="status" data-testid="gc-unavailable">{t.t('gc.unavailable')}</p>
            : runs.length === 0 ? <p data-testid="gc-runs-empty">{t.t('gc.runs.empty')}</p> : (
              <table className="worklist" data-testid="gc-runs">
                <caption className="visually-hidden">{t.t('gc.runs.caption')}</caption>
                <thead><tr>
                  <th scope="col">{t.t('gc.runs.col.started')}</th><th scope="col">{t.t('gc.runs.col.status')}</th><th scope="col">{t.t('gc.runs.col.by')}</th>
                  <th scope="col">{t.t('gc.runs.col.corpus')}</th><th scope="col">{t.t('gc.runs.col.progress')}</th><th scope="col">{t.t('gc.runs.col.gates')}</th>
                </tr></thead>
                <tbody>
                  {runs.map((run) => (
                    <tr key={run.id} data-testid="gc-run" data-id={run.id} data-status={run.status}>
                      <th scope="row"><a href={`${here}/${run.id}`} aria-label={t.t('gc.runs.open', { at: dateOf(run.startedAt, lang, true) })}>{dateOf(run.startedAt, lang, true)}</a></th>
                      <td>{t.t(`gc.run.status.${run.status}`)}</td>
                      <td dir="ltr">{run.requestedBy}</td>
                      <td>{run.corpusVersion}</td>
                      <td dir="ltr">{run.progress} / {run.total}</td>
                      <td>{t.t(run.gates === null ? 'gc.gates.none' : run.gates.passed ? 'gc.gates.passed' : 'gc.gates.failed')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
        </>
      )}
    </section>
  );
}
