import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { localised } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { formatMoney, receiptNumber, receiptOf, UUID } from '@/lib/payments';
import { config, core } from '@/server/context';
import { citizenSession, dateOf } from '@/server/cases';
import { offerReceipt } from '../../wallet/actions';

/**
 * One of the citizen's receipts (Phase 8 week 4; P8-F2; docs/phase-8/01 §2.5): what was paid or refunded, for which fee,
 * its references and dates, and (when this deployment has a receipt issuer, WALLET_RECEIPT_ISSUER) adding it to the
 * citizen's digital documents as a credential. A PROTOTYPE whatever it says (Q8-4); SIMULATED provider only (P8-DEC1).
 * The core answers about the caller's own receipts only (another person's → 404).
 */
export default async function ReceiptPage({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/receipts/${id}`;
  const session = await citizenSession(here);
  const r = await core(session, `/v1/receipts/${id}`, here);
  const x = r.status === 200 ? receiptOf(r.body) : null;
  if (!x) {
    return (
      <section data-testid="receipt-missing">
        <h1>{t.t('rcpt.title')}</h1>
        <Notice t={t} notice={notice} />
        <p role="status">{t.t(r.status === 404 ? 'rcpt.missing' : 'rcpt.unavailable')}</p>
        <p><a href={`/${lang}/receipts`}>{t.t('rcpt.view.back')}</a></p>
      </section>
    );
  }
  const number = receiptNumber(x.number);
  return (
    <section data-testid="receipt" data-kind={x.kind} data-number={x.number}>
      <p><a href={`/${lang}/receipts`}>{t.t('rcpt.view.back')}</a></p>
      <h1>{t.t('rcpt.view.title', { number })}</h1>
      <Notice t={t} notice={notice} />
      <p className="notice notice-warning" data-testid="receipt-prototype">{t.t('rcpt.prototype')}</p>
      {x.simulated ? <p className="notice notice-info" data-testid="receipt-simulated">{t.t('rcpt.simulated')}</p> : null}
      {x.secondCharge && x.kind === 'payment' ? <p className="notice notice-info" data-testid="receipt-second-charge">{t.t('rcpt.view.secondCharge')}</p> : null}
      <dl className="summary">
        <dt>{t.t('rcpt.view.kind')}</dt><dd data-testid="receipt-kind">{t.t(`rcpt.kind.${x.kind}`)}</dd>
        <dt>{t.t('rcpt.view.fee')}</dt><dd>{localised(x.feeLabel, lang) || x.feeCode}</dd>
        <dt>{t.t('rcpt.view.amount')}</dt><dd><span dir="ltr" data-testid="receipt-amount">{formatMoney(x.amount, x.currency, x.minorUnits, lang)}</span></dd>
        <dt>{t.t('rcpt.view.paymentReference')}</dt><dd><span dir="ltr" data-testid="receipt-payment-reference">{x.intentReference}</span></dd>
        {x.refundReference ? <><dt>{t.t('rcpt.view.refundReference')}</dt><dd><span dir="ltr" data-testid="receipt-refund-reference">{x.refundReference}</span></dd></> : null}
        {x.refersTo ? <><dt>{t.t('rcpt.view.refersTo')}</dt><dd><a href={`/${lang}/receipts/${x.refersTo}`} data-testid="receipt-refers-to">{t.t('pay.view.receipt')}</a></dd></> : null}
        <dt>{t.t('rcpt.view.movedAt')}</dt><dd><time dateTime={x.movedAt}>{dateOf(x.movedAt, lang, true)}</time></dd>
        <dt>{t.t('rcpt.view.issuedAt')}</dt><dd><time dateTime={x.issuedAt}>{dateOf(x.issuedAt, lang, true)}</time></dd>
      </dl>
      <ul className="list">
        <li><a href={`/${lang}/payments/${x.intentId}`} data-testid="receipt-payment">{t.t('rcpt.view.payment')}</a></li>
        <li><a href={`/${lang}/requests/${x.caseId}`} data-testid="receipt-request">{t.t('rcpt.view.request')}</a></li>
      </ul>
      {config().walletReceiptIssuer ? (
        <form action={offerReceipt} data-testid="receipt-wallet-form">
          <input type="hidden" name="lang" value={lang} /><input type="hidden" name="receipt" value={x.id} />
          <p><button type="submit" data-testid="receipt-wallet">{t.t('rcpt.wallet.add')}</button></p>
          <p className="hint">{t.t('rcpt.wallet.hint')}</p>
        </form>
      ) : null}
    </section>
  );
}
