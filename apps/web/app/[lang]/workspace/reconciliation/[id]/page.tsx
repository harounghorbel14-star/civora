import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import {
  amountLabel, batchSourceKey, batchStateKey, dayLabel, differenceKindKey, outcomeKey, reportOf, resolutionKey, shortDigest, UUID,
} from '@/lib/reconciliation';
import { core } from '@/server/context';
import { dateOf, workspaceSession } from '@/server/cases';
import { runReconciliation } from '../../actions';

/**
 * One reconciliation and its report of differences (Phase 8 week 5; P8-D4, P8-API4; docs/phase-8/01 §6): what CIVORA
 * expected and what the provider's file held, each difference by payment, refund and provider reference (never by
 * card), and whether it was applied or is for a person to settle. Another institution's batch is not found (the core's
 * row-level security). SIMULATED provider only (P8-DEC1 (a)).
 */
export default async function ReconciliationReport({ params, searchParams }: {
  params: Promise<{ lang: string; id: string }>; searchParams: Promise<{ notice?: string | string[] }>;
}) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const list = `/${lang}/workspace/reconciliation`;
  const here = `${list}/${id}`;
  const session = await workspaceSession(lang, here);
  const r = await core(session, `/v1/admin/reconciliation/${id}`, here);
  const b = r.status === 200 ? reportOf(r.body) : null;
  if (!b) {
    return (
      <section data-testid="ws-reconciliation-report">
        <h1>{t.t('recon.title')}</h1>
        <p role="status" data-testid="ws-unavailable">{t.t(r.status === 404 ? 'recon.report.notFound' : r.status === 403 ? 'recon.notAllowed' : 'ws.unavailable')}</p>
        <p><a href={list}>{t.t('recon.report.back')}</a></p>
      </section>
    );
  }
  const day = dayLabel(b.settlementDate, lang);
  const amount = (a: { amount: number; currency: string } | null) => (a ? amountLabel(a, b, lang, t) : '—');
  const totals = (count: number, sum: number) => t.t('recon.report.count', { count, amount: amountLabel({ amount: sum, currency: b.currency }, b, lang, t) });
  return (
    <section data-testid="ws-reconciliation-report" data-state={b.state} data-current={b.current ? 'true' : 'false'} data-open={b.openDifferences}>
      <h1>{t.t('recon.report.title', { day })}</h1>
      <Notice t={t} notice={notice} />
      <p><a href={list} data-testid="recon-back">{t.t('recon.report.back')}</a></p>
      {b.simulated && <p className="notice notice-info" data-testid="recon-simulated">{t.t('recon.simulated')}</p>}
      {!b.current && <p className="notice notice-warning" role="status" data-testid="recon-superseded">{t.t('recon.report.superseded')}</p>}
      <dl className="summary">
        <div><dt>{t.t('recon.col.state')}</dt><dd data-testid="recon-state">{t.t(batchStateKey(b.state))}</dd></div>
        <div><dt>{t.t('recon.col.run')}</dt><dd>{t.t('recon.report.made', { date: dateOf(b.createdAt, lang, true), source: t.t(batchSourceKey(b.source)) })}</dd></div>
        <div><dt>{t.t('recon.col.day')}</dt><dd>{t.t('recon.report.timeZone', { zone: b.timeZone })}</dd></div>
        <div><dt>{t.t('recon.report.fileLabel')}</dt>
          <dd><span title={b.fileDigest}>{t.t('recon.report.file', { lines: b.lineCount, digest: shortDigest(b.fileDigest) })}</span></dd></div>
      </dl>

      <h2>{t.t('recon.report.summary')}</h2>
      <table className="worklist" data-testid="recon-totals">
        <thead><tr><td /><th scope="col">{t.t('recon.report.expected')}</th><th scope="col">{t.t('recon.report.found')}</th></tr></thead>
        <tbody>
          <tr data-testid="recon-totals-payments" data-expected={b.payments.expected} data-found={b.payments.found}>
            <th scope="row">{t.t('recon.report.payments')}</th>
            <td>{totals(b.payments.expected, b.payments.expectedAmount)}</td><td>{totals(b.payments.found, b.payments.foundAmount)}</td>
          </tr>
          <tr data-testid="recon-totals-refunds" data-expected={b.refunds.expected} data-found={b.refunds.found}>
            <th scope="row">{t.t('recon.report.refunds')}</th>
            <td>{totals(b.refunds.expected, b.refunds.expectedAmount)}</td><td>{totals(b.refunds.found, b.refunds.foundAmount)}</td>
          </tr>
        </tbody>
      </table>

      <h2>{t.t('recon.diff.title')}</h2>
      {b.differenceList.length === 0 ? <p data-testid="recon-none">{t.t('recon.report.none')}</p> : (
        <>
          {b.openDifferences > 0 && <p data-testid="recon-open-hint">{t.t('recon.diff.openHint')}</p>}
          <table className="worklist" data-testid="recon-differences">
            <caption className="visually-hidden">{t.t('recon.diff.caption', { day })}</caption>
            <thead><tr>
              <th scope="col">{t.t('recon.diff.col.n')}</th><th scope="col">{t.t('recon.diff.col.kind')}</th><th scope="col">{t.t('recon.diff.col.resolution')}</th>
              <th scope="col">{t.t('recon.diff.col.line')}</th><th scope="col">{t.t('recon.diff.col.payment')}</th><th scope="col">{t.t('recon.diff.col.refund')}</th>
              <th scope="col">{t.t('recon.diff.col.providerRef')}</th><th scope="col">{t.t('recon.diff.col.expected')}</th><th scope="col">{t.t('recon.diff.col.found')}</th>
            </tr></thead>
            <tbody>
              {b.differenceList.map((d) => (
                <tr key={d.seq} data-testid="recon-difference" data-kind={d.kind} data-resolution={d.resolution} data-outcome={d.outcome ?? ''}>
                  <th scope="row">{d.seq}</th>
                  <td>{t.t(differenceKindKey(d.kind))}</td>
                  <td>{t.t(resolutionKey(d.resolution))}{d.outcome ? <><br /><small>{t.t(outcomeKey(d.outcome))}</small></> : null}</td>
                  <td>{d.line ?? '—'}</td>
                  <td dir="ltr">{d.intentReference ?? '—'}</td>
                  <td dir="ltr">{d.refundReference ?? '—'}</td>
                  <td dir="ltr"><code>{d.providerRef ?? '—'}</code></td>
                  <td>{amount(d.expected)}</td>
                  <td>{amount(d.found)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <form action={runReconciliation} className="stack" data-testid="recon-run-again">
        <input type="hidden" name="lang" value={lang} />
        <input type="hidden" name="day" value={b.settlementDate} />
        <p><small>{t.t('recon.stepUpHint')}</small></p>
        <button type="submit" data-testid="recon-run-again-submit">{t.t('recon.run.again', { day })}</button>
      </form>
    </section>
  );
}
