import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { formatMoney } from '@/lib/payments';
import { batchesOf, batchSourceKey, batchStateKey, dayLabel, dayOf, rangeOf } from '@/lib/reconciliation';
import { core } from '@/server/context';
import { dateOf, workspaceSession } from '@/server/cases';
import { runReconciliation } from '../actions';

/**
 * Reconciliation with the payment provider (Phase 8 week 5; P8-D4, P8-API4; docs/phase-8/01 §6): the institution's
 * finance staff see each day's settlement file matched with CIVORA's record, newest day first, and reconcile a day
 * again. The core decides who may see and run it (Cedar reconciliation:view and :run, row-level security) and checks
 * every day asked; this page only shows its answers. SIMULATED provider only (P8-DEC1 (a)).
 */
export default async function Reconciliation({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);
  const range = rangeOf(one(sp.from), one(sp.to));
  const here = `/${lang}/workspace/reconciliation`;
  const query = range && range !== 'default' ? `?${new URLSearchParams(range)}` : '';
  const session = await workspaceSession(lang, `${here}${query}`);
  const r = range ? await core(session, `/v1/admin/reconciliation${query}`, here) : null;
  const batches = r && r.status === 200 ? batchesOf(r.body) : null;
  // After a step-up, the day that was asked is typed again for the person.
  const day = dayOf(one(sp.day)) ?? '';
  const stepUpReturn = day ? `${here}?${new URLSearchParams({ day })}` : here;
  const money = (amount: number, b: { currency: string; minorUnits: number }) => formatMoney(amount, b.currency, b.minorUnits, lang);
  return (
    <section data-testid="ws-reconciliation">
      <h1>{t.t('recon.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      {sp.notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: stepUpReturn, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      <p className="notice notice-info" data-testid="recon-simulated">{t.t('recon.simulated')}</p>
      <p>{t.t('recon.intro')}</p>

      <form method="get" action={here} className="stack" data-testid="recon-range">
        <fieldset>
          <legend>{t.t('recon.range.legend')}</legend>
          <p className="row">
            <label>{t.t('recon.range.from')} <input type="date" name="from" required defaultValue={range && range !== 'default' ? range.from : ''} dir="ltr" data-testid="recon-from" /></label>
            <label>{t.t('recon.range.to')} <input type="date" name="to" required defaultValue={range && range !== 'default' ? range.to : ''} dir="ltr" data-testid="recon-to" /></label>
            <button type="submit" data-testid="recon-show">{t.t('recon.range.show')}</button>
          </p>
        </fieldset>
      </form>
      {range === null ? <p role="alert" className="notice notice-danger" data-testid="recon-range-invalid">{t.t('recon.range.invalid')}</p>
        : <p data-testid="recon-range-shown">{range === 'default' ? t.t('recon.range.default') : t.t('recon.range.shown', { from: dayLabel(range.from, lang), to: dayLabel(range.to, lang) })}</p>}

      {r === null ? null
        : batches === null ? <p role="status" data-testid="ws-unavailable">{t.t(r.status === 403 ? 'recon.notAllowed' : r.status === 400 ? 'recon.range.invalid' : 'ws.unavailable')}</p>
          : batches.length === 0 ? <p data-testid="recon-empty">{t.t('recon.empty')}</p> : (
            <table className="worklist" data-testid="recon-batches">
              <caption className="visually-hidden">{t.t('recon.list.caption')}</caption>
              <thead><tr>
                <th scope="col">{t.t('recon.col.day')}</th><th scope="col">{t.t('recon.col.state')}</th>
                <th scope="col">{t.t('recon.col.payments')}</th><th scope="col">{t.t('recon.col.refunds')}</th>
                <th scope="col">{t.t('recon.col.differences')}</th><th scope="col">{t.t('recon.col.run')}</th><th scope="col">{t.t('recon.col.report')}</th>
              </tr></thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id} data-testid="recon-batch" data-day={b.settlementDate} data-state={b.state} data-current={b.current ? 'true' : 'false'}
                    data-open={b.openDifferences} data-source={b.source}>
                    <th scope="row"><time dateTime={b.settlementDate}>{dayLabel(b.settlementDate, lang)}</time></th>
                    <td>{t.t(batchStateKey(b.state))}</td>
                    <td>
                      <span dir="ltr">{t.t('recon.totals', { expected: b.payments.expected, found: b.payments.found })}</span><br />
                      <small>{t.t('recon.amounts', { expectedAmount: money(b.payments.expectedAmount, b), foundAmount: money(b.payments.foundAmount, b) })}</small>
                    </td>
                    <td>
                      <span dir="ltr">{t.t('recon.totals', { expected: b.refunds.expected, found: b.refunds.found })}</span><br />
                      <small>{t.t('recon.amounts', { expectedAmount: money(b.refunds.expectedAmount, b), foundAmount: money(b.refunds.foundAmount, b) })}</small>
                    </td>
                    <td>{b.differences === 0 ? '0' : t.t('recon.openOf', { open: b.openDifferences, total: b.differences })}</td>
                    <td>
                      {t.t(batchSourceKey(b.source))}<br />
                      <small><time dateTime={b.createdAt}>{dateOf(b.createdAt, lang, true)}</time> · {t.t(b.current ? 'recon.current' : 'recon.superseded')}</small>
                    </td>
                    <td><a href={`${here}/${b.id}`} data-testid="recon-open">{t.t('recon.view', { day: dayLabel(b.settlementDate, lang) })}</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

      {r !== null && r.status === 403 ? null : (<>
      <h2>{t.t('recon.run.title')}</h2>
      <p>{t.t('recon.run.intro')}</p>
      <p><small>{t.t('recon.stepUpHint')}</small></p>
      <form action={runReconciliation} className="stack" data-testid="recon-run">
        <input type="hidden" name="lang" value={lang} />
        <label>{t.t('recon.run.day')} <input type="date" name="day" required defaultValue={day} dir="ltr" data-testid="recon-day" /></label>
        <button type="submit" data-testid="recon-run-submit">{t.t('recon.run.submit')}</button>
      </form>
      </>)}
    </section>
  );
}
