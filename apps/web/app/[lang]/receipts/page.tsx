import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { localised } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { formatMoney, receiptNumber, receiptsOf } from '@/lib/payments';
import { core } from '@/server/context';
import { citizenSession, dateOf } from '@/server/cases';

/**
 * The citizen's receipts (Phase 8 week 4; P8-F2; docs/phase-8/01 §2.5): one for each fee payment and each refund,
 * newest first. Every receipt is a PROTOTYPE (its legal value is open: Q8-4) and made from a SIMULATED provider's
 * payments only (P8-DEC1 (a)). The core answers with the caller's own receipts only.
 */
export default async function ReceiptsPage({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/receipts`;
  const session = await citizenSession(here);
  const r = await core(session, '/v1/me/receipts', here);
  const list = r.status === 200 && Array.isArray(r.body) ? receiptsOf(r.body) : null;
  return (
    <section data-testid="receipts">
      <h1>{t.t('rcpt.title')}</h1>
      <Notice t={t} notice={notice} />
      <p className="notice notice-warning" data-testid="receipts-prototype">{t.t('rcpt.prototype')}</p>
      <p>{t.t('rcpt.intro')}</p>
      {list === null ? <p role="status">{t.t('rcpt.unavailable')}</p>
        : list.length === 0 ? <p data-testid="receipts-none">{t.t('rcpt.none')}</p> : (
          <table className="worklist" data-testid="receipts-list">
            <caption className="visually-hidden">{t.t('rcpt.title')}</caption>
            <thead><tr><th scope="col">{t.t('rcpt.col.number')}</th><th scope="col">{t.t('rcpt.col.kind')}</th><th scope="col">{t.t('pay.col.fee')}</th><th scope="col">{t.t('pay.col.amount')}</th><th scope="col">{t.t('rcpt.col.date')}</th></tr></thead>
            <tbody>
              {list.map((x) => (
                <tr key={x.id} data-testid={`receipt-row-${x.number}`} data-kind={x.kind}>
                  <td><a href={`/${lang}/receipts/${x.id}`} aria-label={t.t('rcpt.open', { number: receiptNumber(x.number) })}><span dir="ltr">{receiptNumber(x.number)}</span></a></td>
                  <td>{t.t(`rcpt.kind.${x.kind}`)}</td>
                  <td>{localised(x.feeLabel, lang) || x.feeCode}</td>
                  <td><span dir="ltr">{formatMoney(x.amount, x.currency, x.minorUnits, lang)}</span></td>
                  <td><time dateTime={x.issuedAt}>{dateOf(x.issuedAt, lang, true)}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </section>
  );
}
