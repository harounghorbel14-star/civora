import { notFound } from 'next/navigation';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { alertsOf, ruleKey, subjectKey, windowMinutes } from '@/lib/payment-alerts';
import { dayLabel, rangeOf } from '@/lib/reconciliation';
import { core } from '@/server/context';
import { dateOf, workspaceSession } from '@/server/cases';

/**
 * Payment alerts (Phase 8 week 6; P8-SEC4; docs/phase-8/01 §7): the institution's finance staff see the fraud check's
 * signals, newest first, each with the payments that made it, by reference and case only (never the payer). The core
 * decides who may see them (Cedar payment-alerts:view, row-level security) and checks every day asked; this page only
 * shows its answers. The thresholds are PROPOSED defaults (Q8-8). SIMULATED provider only (P8-DEC1 (a)).
 */
export default async function PaymentAlerts({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);
  const range = rangeOf(one(sp.from), one(sp.to));
  const here = `/${lang}/workspace/payment-alerts`;
  const query = range && range !== 'default' ? `?${new URLSearchParams(range)}` : '';
  const session = await workspaceSession(lang, `${here}${query}`);
  const r = range ? await core(session, `/v1/admin/payment-alerts${query}`, here) : null;
  const alerts = r && r.status === 200 ? alertsOf(r.body) : null;
  return (
    <section data-testid="ws-payment-alerts">
      <h1>{t.t('payAlerts.title')}</h1>
      <p className="notice notice-info" data-testid="pay-alerts-simulated">{t.t('payAlerts.simulated')}</p>
      <p className="notice notice-warning" data-testid="pay-alerts-proposed">{t.t('payAlerts.proposed')}</p>
      <p>{t.t('payAlerts.intro')}</p>

      <form method="get" action={here} className="stack" data-testid="pay-alerts-range">
        <fieldset>
          <legend>{t.t('recon.range.legend')}</legend>
          <p className="row">
            <label>{t.t('recon.range.from')} <input type="date" name="from" required defaultValue={range && range !== 'default' ? range.from : ''} dir="ltr" data-testid="pay-alerts-from" /></label>
            <label>{t.t('recon.range.to')} <input type="date" name="to" required defaultValue={range && range !== 'default' ? range.to : ''} dir="ltr" data-testid="pay-alerts-to" /></label>
            <button type="submit" data-testid="pay-alerts-show">{t.t('recon.range.show')}</button>
          </p>
        </fieldset>
      </form>
      {range === null ? <p role="alert" className="notice notice-danger" data-testid="pay-alerts-range-invalid">{t.t('recon.range.invalid')}</p>
        : <p data-testid="pay-alerts-range-shown">{range === 'default' ? t.t('recon.range.default') : t.t('recon.range.shown', { from: dayLabel(range.from, lang), to: dayLabel(range.to, lang) })}</p>}

      {r === null ? null
        : alerts === null ? <p role="status" data-testid="ws-unavailable">{t.t(r.status === 403 ? 'payAlerts.notAllowed' : r.status === 400 ? 'recon.range.invalid' : 'ws.unavailable')}</p>
          : alerts.length === 0 ? <p data-testid="pay-alerts-empty">{t.t('payAlerts.empty')}</p> : (
            <table className="worklist" data-testid="pay-alerts">
              <caption className="visually-hidden">{t.t('payAlerts.list.caption')}</caption>
              <thead><tr>
                <th scope="col">{t.t('payAlerts.col.recorded')}</th><th scope="col">{t.t('payAlerts.col.what')}</th>
                <th scope="col">{t.t('payAlerts.col.window')}</th><th scope="col">{t.t('payAlerts.col.count')}</th>
                <th scope="col">{t.t('payAlerts.col.payments')}</th>
              </tr></thead>
              <tbody>
                {alerts.map((a) => (
                  <tr key={a.id} data-testid="pay-alert" data-id={a.id} data-rule={a.rule} data-subject={a.subject} data-observed={a.observed}
                    data-threshold={a.threshold} data-payments={a.payments.length}>
                    <th scope="row"><time dateTime={a.createdAt}>{dateOf(a.createdAt, lang, true)}</time></th>
                    <td>{t.t(ruleKey(a.rule))}<br /><small>{t.t(subjectKey(a.subject))}</small></td>
                    <td>
                      {t.t('payAlerts.window', { minutes: windowMinutes(a.window), end: dateOf(a.window.end, lang, true) })}
                    </td>
                    <td>
                      {t.t('payAlerts.count', { observed: a.observed, threshold: a.threshold })}
                      {a.thresholdProposed ? <><br /><small data-testid="pay-alert-proposed">{t.t('payAlerts.thresholdProposed')}</small></> : null}
                    </td>
                    <td>
                      <details>
                        <summary>{t.t('payAlerts.payments.summary', { shown: a.payments.length, observed: a.observed })}</summary>
                        <table data-testid="pay-alert-payments">
                          <caption className="visually-hidden">{t.t('payAlerts.payments.caption')}</caption>
                          <thead><tr>
                            <th scope="col">{t.t('payAlerts.payments.col.reference')}</th><th scope="col">{t.t('payAlerts.payments.col.started')}</th>
                            <th scope="col">{t.t('payAlerts.payments.col.state')}</th><th scope="col">{t.t('payAlerts.payments.col.order')}</th>
                          </tr></thead>
                          <tbody>
                            {a.payments.map((p) => (
                              <tr key={p.intentId} data-testid="pay-alert-payment" data-reference={p.reference} data-intent={p.intentId} data-state={p.state}>
                                <th scope="row"><span dir="ltr">{p.reference}</span></th>
                                <td><time dateTime={p.startedAt}>{dateOf(p.startedAt, lang, true)}</time></td>
                                <td>{t.t(`pay.state.${p.state}`)}</td>
                                {/* What the provider knows the attempt by: CIVORA's intent id, its order reference (doc 01 §6.1, §7.3). */}
                                <td dir="ltr"><code>{p.intentId}</code></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </details>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

      {r !== null && r.status === 403 ? null : (<>
      <h2>{t.t('payAlerts.howTo.title')}</h2>
      <ul>
        <li>{t.t('payAlerts.howTo.person')}</li>
        <li>{t.t('payAlerts.howTo.institution')}</li>
      </ul>
      </>)}
    </section>
  );
}
