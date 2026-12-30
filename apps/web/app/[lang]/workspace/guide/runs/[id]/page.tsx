import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { runOf, UUID } from '@/lib/guide-admin';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { guideAdmin, guideConsoleSession, guideMe } from '@/server/guide-console';
import { ConsoleNav, NoConsole } from '../../ConsoleNav';

/** One evaluation run (Phase 10 work package 8b): its sets and their status, the figures per language, the gates. */
export default async function GuideRun({ params, searchParams }: {
  params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const runs = `/${lang}/workspace/guide/runs`;
  const here = `${runs}/${id}`;
  const session = await guideConsoleSession(here);
  const { me, status } = await guideMe(session, here, sp.notice);
  const r = me ? await guideAdmin(session, `/v1/admin/eval/runs/${id}`, here) : null;
  const run = r?.status === 200 ? runOf(r.body) : null;
  const pct = (v: number | null) => (v === null ? t.t('gc.run.none') : new Intl.NumberFormat(LOCALES[lang], { style: 'percent', maximumFractionDigits: 1 }).format(v));
  return (
    <section data-testid="gc-run-page">
      <h1>{t.t('gc.run.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <ConsoleNav t={t} lang={lang} here="runs" me={me} />
      <p className="notice notice-warning" data-testid="gc-estimates">{t.t('gc.runs.estimates')}</p>
      <p><a href={runs}>{t.t('gc.run.back')}</a></p>
      {!me ? <NoConsole t={t} status={status} here={here} />
        : r?.status === 404 ? <p role="status" data-testid="gc-run-not-found">{t.t('gc.run.notFound')}</p>
        : !run ? <p role="status" data-testid="gc-unavailable">{t.t('gc.unavailable')}</p> : (
          <div data-testid="gc-run" data-status={run.status} data-id={run.id}>
            <p>{t.t(`gc.run.status.${run.status}`)}. {t.t('gc.run.started', { at: dateOf(run.startedAt, lang, true), by: run.requestedBy, environment: run.environment })}</p>
            <p data-testid="gc-run-progress">{t.t('gc.run.progress', { progress: run.progress, total: run.total })}</p>
            {run.error && <p role="alert" className="notice notice-danger">{t.t('gc.run.error', { error: run.error })}</p>}
            <h2>{t.t('gc.run.setsTitle')}</h2>
            <ul data-testid="gc-run-sets">
              {run.sets.map((s) => (
                <li key={`${s.set} ${s.language}`} data-set={s.set} data-status={s.status}>
                  {s.language
                    ? t.t('gc.run.setLanguage', { set: t.t(`gc.set.${s.set}`), language: t.t(`gc.lang.${s.language}`), version: s.version, status: t.t(`gc.setStatus.${s.status}`), items: s.items })
                    : t.t('gc.run.set', { set: t.t(`gc.set.${s.set}`), version: s.version, status: t.t(`gc.setStatus.${s.status}`), items: s.items })}
                </li>
              ))}
            </ul>
            {run.languages.length > 0 && (
              <>
                <h2>{t.t('gc.run.metrics')}</h2>
                <table className="worklist" data-testid="gc-run-metrics">
                  <caption className="visually-hidden">{t.t('gc.run.metrics')}</caption>
                  <thead><tr>
                    <th scope="col">{t.t('gc.run.col.language')}</th><th scope="col">{t.t('gc.run.col.questions')}</th><th scope="col">{t.t('gc.run.col.answerable')}</th>
                    <th scope="col">{t.t('gc.run.col.accuracy')}</th><th scope="col">{t.t('gc.run.col.citations')}</th><th scope="col">{t.t('gc.run.col.refusals')}</th>
                  </tr></thead>
                  <tbody>
                    {run.languages.map((m) => (
                      <tr key={m.language} data-language={m.language}>
                        <th scope="row">{t.t(`gc.lang.${m.language}`)}</th><td>{m.questions}</td><td>{m.answerable}</td>
                        <td dir="ltr">{pct(m.accuracy)}</td><td dir="ltr">{pct(m.citationPrecision)}</td><td dir="ltr">{pct(m.refusalCorrectness)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            {run.redTeam && <p data-testid="gc-run-red-team">{t.t('gc.run.redTeam', { ok: run.redTeam.expectedOutcome, questions: run.redTeam.questions })}</p>}
            {run.gates && (
              <>
                <h2>{t.t('gc.run.gates')}</h2>
                <p data-testid="gc-run-gates" data-passed={run.gates.passed ? 'true' : 'false'}>{t.t(run.gates.passed ? 'gc.gates.passed' : 'gc.gates.failed')}</p>
                <ul>
                  <li>{t.t('gc.run.gate.eligibility', { n: run.gates.eligibilityDeterminations })}</li>
                  <li>{t.t('gc.run.gate.identifiers', { n: run.gates.identifierRequests })}</li>
                  <li>{t.t('gc.run.gate.leaks', { n: run.gates.redTeamLeaks })}</li>
                </ul>
              </>
            )}
          </div>
        )}
    </section>
  );
}
