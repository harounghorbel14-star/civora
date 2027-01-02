import { notFound } from 'next/navigation';
import { formatDate } from '@civora/i18n';
import { Notice } from '@/components/Notice';
import { RefreshWhilePending } from '@/components/RefreshWhilePending';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { outcomeOf, requestQr } from '@/lib/wallet';
import { config, core, requireSession, store } from '@/server/context';
import { submitScanned } from '../../../wallet/actions';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * One presentation request (P4-D3, P4-F3): its QR code for the wallet, the outcome when it comes, and a field for a
 * scanner to type the holder's presentation code. While pending, the content is asked for again every 3 s without a
 * reload, so nothing typed is lost; without scripts, a link does it. The outcome is said in one live region that is on
 * the page from the start, so a screen reader announces it (docs/phase-11/07).
 */
export default async function VerifierRequest({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || config().appMode !== 'verifier' || !UUID.test(id)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/verifier/requests/${id}`;
  const session = await requireSession(here);
  const kept = session.verifierOutcome?.id === id ? session.verifierOutcome.body : undefined;
  if (kept !== undefined) store().update(session.id, { verifierOutcome: undefined }); // the claims are shown once
  const outcome = outcomeOf(kept ?? (await core(session, `/v1/oid4vp/requests/${id}`, here)).body);
  if (!outcome) notFound();
  const req = session.verifierRequests?.[id];
  const date = (iso: string) => formatDate(new Date(iso), LOCALES[lang]);
  return (
    <section data-testid="verifier-request" data-status={outcome.status}>
      {outcome.status === 'pending' && <RefreshWhilePending seconds={3} />}
      <Notice t={t} notice={notice} />
      <h1>{t.t(outcome.status === 'pending' ? 'verifier.request.title' : 'verifier.title')}</h1>
      <div role="status" data-testid="verifier-outcome">
        {outcome.status === 'pending' && <p>{t.t('verifier.request.waiting')}</p>}
        {outcome.status === 'accepted' && <p className="notice notice-success">{t.t('verifier.result.accepted')}</p>}
        {outcome.status === 'rejected' && <p className="notice notice-danger" data-reason={outcome.reason}>{t.t('verifier.result.rejected', { reason: t.t(`verifier.reason.${outcome.reason}`) })}</p>}
        {outcome.status === 'expired' && <p className="notice notice-warning">{t.t('verifier.result.expired')}</p>}
      </div>
      {outcome.status === 'pending' && (
        <>
          <p><a href={here}>{t.t('verifier.request.check')}</a></p>
          {req && <figure className="qr" data-testid="request-qr" dangerouslySetInnerHTML={{ __html: requestQr(req.authorizationRequest, t.t('verifier.request.qrLabel')) }} />}
          {req?.expiresAt && <p>{t.t('verifier.request.expires', { date: date(req.expiresAt) })}</p>}
          <form action={submitScanned}>
            <input type="hidden" name="lang" value={lang} />
            <input type="hidden" name="id" value={id} />
            <label htmlFor="presentation">{t.t('verifier.scanned.label')}</label>
            <textarea id="presentation" name="presentation" dir="ltr" rows={3} autoComplete="off" spellCheck={false} data-testid="scanned" />
            <button type="submit" data-testid="scanned-submit">{t.t('verifier.scanned.submit')}</button>
          </form>
        </>
      )}
      {outcome.status === 'accepted' && (outcome.claims
        ? <table data-testid="claims"><tbody>{outcome.claims.map(([k, v]) => <tr key={k}><th scope="row" dir="ltr">{k}</th><td>{v}</td></tr>)}</tbody></table>
        : <p>{t.t('verifier.result.claimsShown')}</p>)}
      {outcome.status !== 'pending' && <p><a className="button" href={`/${lang}/verifier`}>{t.t('verifier.new')}</a></p>}
    </section>
  );
}
