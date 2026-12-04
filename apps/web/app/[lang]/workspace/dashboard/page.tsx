import { notFound } from 'next/navigation';
import { DASHBOARD_DAYS, dashboardOf, localised, shortId, type OfficeFigures } from '@/lib/cases';
import { isLang, LOCALES, type Lang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { formatNumber, type Translator } from '@civora/i18n';
import { core } from '@/server/context';
import { dateOf, workspaceSession } from '@/server/cases';

/**
 * The offices' figures (P6-D6, P6-F9) over a chosen period: what is open now, what came in and was closed, how long
 * decisions took, deadlines met and missed, the reasons given, and, for an office's supervisors only, the work of each
 * officer (Cedar figures:workload). Tables, not charts: every number is read out by a screen reader as it is.
 */
export default async function Dashboard({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const days = DASHBOARD_DAYS.find((d) => String(d) === sp.days) ?? 30;
  const here = `/${lang}/workspace/dashboard`;
  const session = await workspaceSession(lang, sp.days ? `${here}?days=${days}` : here);
  const r = await core(session, `/v1/workspace/dashboard?days=${days}`, here);
  const d = r.status === 200 ? dashboardOf(r.body) : null;
  return (
    <section data-testid="ws-dashboard">
      <h1>{t.t('ws.dash.title')}</h1>
      <p>{t.t('ws.dash.intro')}</p>
      <nav aria-label={t.t('ws.dash.period')}>
        <p className="row"><span>{t.t('ws.dash.period')}</span>
          {DASHBOARD_DAYS.map((n) => <a key={n} href={`${here}?days=${n}`} aria-current={n === days ? 'page' : undefined} data-testid={`ws-days-${n}`}>{t.t('ws.dash.days', { count: n })}</a>)}
        </p>
      </nav>
      {!d ? <p role="status" data-testid="ws-unavailable">{t.t(r.status === 403 ? 'ws.notAllowed' : 'ws.unavailable')}</p> : (
        <>
          <p data-testid="ws-dash-range">{t.t('ws.dash.range', { from: dateOf(d.from, lang), to: dateOf(d.to, lang) })}</p>
          <p data-testid="ws-dash-mine">{t.t('ws.dash.mine', { open: d.mine.open, overdue: d.mine.overdue })}</p>
          {d.offices.length === 0 ? <p data-testid="ws-dash-none">{t.t('ws.dash.noOffice')}</p> : d.offices.map((o) => <Office key={o.officeId} o={o} t={t} lang={lang} />)}
        </>
      )}
    </section>
  );
}

function Office({ o, t, lang }: { o: OfficeFigures; t: Translator; lang: Lang }) {
  const name = localised(o.name, lang) || shortId(o.officeId);
  const daysOf = (v: number | null) => (v === null ? t.t('ws.dash.none') : t.t('ws.dash.dayValue', { count: Math.round(v * 10) / 10 }));
  const rows = (caption: string, testid: string, items: [string, string | number][]) => (
    <table className="worklist" data-testid={testid}>
      <caption>{caption}</caption>
      <tbody>{items.map(([k, v]) => <tr key={k} data-figure={k}><th scope="row">{t.t(`ws.dash.n.${k}`)}</th><td>{typeof v === 'number' ? formatNumber(v, LOCALES[lang]) : v}</td></tr>)}</tbody>
    </table>
  );
  return (
    <section aria-labelledby={`office-${o.officeId}`} data-testid={`ws-office-${o.officeId}`}>
      <h2 id={`office-${o.officeId}`}>{name}</h2>
      {!o.active ? <p className="hint">{t.t('ws.dash.inactive')}</p> : null}
      <div className="figures">
        {rows(t.t('ws.dash.now'), 'ws-fig-now', [['open', o.open.total], ['unassigned', o.open.unassigned], ['overdue', o.open.overdue], ['escalated', o.open.escalated], ['waiting', o.open.waitingApplicant]])}
        {rows(t.t('ws.dash.during'), 'ws-fig-period', [
          ['received', o.received], ['closed', o.closed.total], ['decided', o.closed.byOffice], ['withdrawn', o.closed.withdrawn],
          ['median', daysOf(o.processing.medianDays)], ['p90', daysOf(o.processing.p90Days)],
          ['met', o.deadlines.met], ['missed', o.deadlines.missed], ['noDeadline', o.deadlines.none],
          ['metShare', o.deadlines.metShare === null ? t.t('ws.dash.none') : t.t('ws.dash.share', { n: Math.round(o.deadlines.metShare * 100) })],
        ])}
      </div>
      {o.open.byState.length ? (
        <table className="worklist" data-testid="ws-fig-states">
          <caption>{t.t('ws.dash.byState')}</caption>
          <thead><tr><th scope="col">{t.t('ws.col.caseType')}</th><th scope="col">{t.t('ws.col.state')}</th><th scope="col">{t.t('ws.col.count')}</th></tr></thead>
          <tbody>{o.open.byState.map((s) => <tr key={`${s.caseType}/${s.state}`}><td>{localised(s.title, lang) || s.caseType}</td><td>{localised(s.label, lang) || s.state}</td><td>{s.count}</td></tr>)}</tbody>
        </table>
      ) : null}
      {o.closed.outcomes.length ? (
        <table className="worklist" data-testid="ws-fig-outcomes">
          <caption>{t.t('ws.dash.outcomes')}</caption>
          <thead><tr><th scope="col">{t.t('ws.col.caseType')}</th><th scope="col">{t.t('ws.col.state')}</th><th scope="col">{t.t('ws.col.count')}</th></tr></thead>
          <tbody>{o.closed.outcomes.map((s) => <tr key={`${s.caseType}/${s.state}`}><td>{localised(s.title, lang) || s.caseType}</td><td>{localised(s.label, lang) || s.state}</td><td>{s.count}</td></tr>)}</tbody>
        </table>
      ) : null}
      {o.reasons.length ? (
        <table className="worklist" data-testid="ws-fig-reasons">
          <caption>{t.t('ws.dash.reasons')}</caption>
          <thead><tr><th scope="col">{t.t('ws.col.caseType')}</th><th scope="col">{t.t('ws.col.reason')}</th><th scope="col">{t.t('ws.col.kind')}</th><th scope="col">{t.t('ws.col.count')}</th></tr></thead>
          <tbody>{o.reasons.map((x) => <tr key={`${x.caseType}/${x.code}`}><td>{x.caseType}</td><td>{localised(x.label, lang) || x.code}</td><td>{x.kind ? t.t(`ws.reason.${x.kind}`) : ''}</td><td>{x.count}</td></tr>)}</tbody>
        </table>
      ) : null}
      {o.workload ? (
        <table className="worklist" data-testid="ws-fig-workload">
          <caption>{t.t('ws.dash.workload')}</caption>
          <thead><tr><th scope="col">{t.t('ws.col.officer')}</th><th scope="col">{t.t('ws.dash.n.open')}</th><th scope="col">{t.t('ws.dash.n.overdue')}</th><th scope="col">{t.t('ws.dash.n.closed')}</th></tr></thead>
          <tbody>{o.workload.map((w) => <tr key={w.assignee}><td>{t.t('ws.handler.colleague', { id: shortId(w.assignee) })}</td><td>{w.open}</td><td>{w.overdue}</td><td>{w.closed}</td></tr>)}</tbody>
        </table>
      ) : null}
    </section>
  );
}
