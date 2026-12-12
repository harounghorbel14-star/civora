import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { localised } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { eventKey, formatMoney, intentOf, intentStateKey, isOpen, providerPage, UUID } from '@/lib/payments';
import { config, core } from '@/server/context';
import { citizenSession, dateOf } from '@/server/cases';

/**
 * One of the citizen's payments (Phase 8 week 3; P8-F1): where it stands, the way to the provider's page while it is
 * open there, and what happened. The page the citizen comes back to from the provider. The core answers only about the
 * caller's own payments (another person's → 404). SIMULATED provider only (P8-DEC1 (a)).
 */
export default async function PaymentPage({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/payments/${id}`;
  const session = await citizenSession(here);
  const r = await core(session, `/v1/payment-intents/${id}`, here);
  const p = r.status === 200 ? intentOf(r.body) : null;
  if (!p) {
    return (
      <section data-testid="payment-missing">
        <h1>{t.t('pay.history.title')}</h1>
        <Notice t={t} notice={notice} />
        <p role="status">{t.t(r.status === 404 ? 'pay.view.missing' : 'pay.view.unavailable')}</p>
        <p><a href={`/${lang}/requests`}>{t.t('req.view.back')}</a></p>
      </section>
    );
  }
  const go = isOpen(p.state) ? providerPage(p.redirectUrl, config().paymentPageOrigins) : null;
  const outcome = p.state === 'succeeded' || p.state === 'refund-pending' || p.state === 'partially-refunded' ? { key: 'pay.view.paid', tone: 'success' }
    : p.state === 'failed' ? { key: 'pay.view.declined', tone: 'danger' }
      : p.state === 'cancelled' || p.state === 'expired' ? { key: 'pay.view.ended', tone: 'warning' }
        : p.state === 'duplicate' ? { key: 'pay.view.duplicate', tone: 'info' } : null;
  return (
    <section data-testid="payment" data-state={p.state}>
      <p><a href={`/${lang}/requests/${p.caseId}`} data-testid="payment-request">{t.t('pay.view.request')}</a></p>
      <h1>{t.t('pay.view.title')} <span dir="ltr" data-testid="payment-reference">{p.reference}</span></h1>
      <Notice t={t} notice={notice} />
      {p.simulated ? <p className="notice notice-info">{t.t('pay.simulated')}</p> : null}
      {outcome ? <p className={`notice notice-${outcome.tone}`} role="status" data-testid="payment-outcome">{t.t(outcome.key)}</p> : null}
      <dl className="summary">
        <dt>{t.t('pay.view.fee')}</dt><dd>{localised(p.feeLabel, lang) || p.feeCode}</dd>
        <dt>{t.t('pay.view.amount')}</dt><dd><span dir="ltr" data-testid="payment-amount">{formatMoney(p.amount, p.currency, p.minorUnits, lang)}</span></dd>
        <dt>{t.t('pay.view.state')}</dt><dd data-testid="payment-state"><strong>{t.t(intentStateKey(p.state))}</strong></dd>
        <dt>{t.t('pay.view.started')}</dt><dd><time dateTime={p.createdAt}>{dateOf(p.createdAt, lang, true)}</time></dd>
        {p.paidAt ? <><dt>{t.t('pay.view.paidAt')}</dt><dd><time dateTime={p.paidAt}>{dateOf(p.paidAt, lang, true)}</time></dd></> : null}
      </dl>
      {isOpen(p.state) ? (
        go ? (
          <>
            <p><a className="button" href={go} data-testid="payment-go">{t.t('pay.view.go')}</a></p>
            <p className="hint">{t.t('pay.view.goHint')}</p>
          </>
        ) : (
          <p role="status">{t.t(p.state === 'pending' ? 'pay.view.waiting' : 'pay.view.noPage')}{' '}
            <a href={here} data-testid="payment-check">{t.t('pay.view.check')}</a></p>
        )
      ) : null}
      {p.events.length ? (
        <>
          <h2>{t.t('pay.view.history')}</h2>
          <ol className="list" data-testid="payment-history">
            {p.events.map((e, i) => (
              <li key={i} data-kind={e.kind}><time dateTime={e.at}>{dateOf(e.at, lang, true)}</time>: {t.t(eventKey(e.kind))}</li>
            ))}
          </ol>
        </>
      ) : null}
    </section>
  );
}
