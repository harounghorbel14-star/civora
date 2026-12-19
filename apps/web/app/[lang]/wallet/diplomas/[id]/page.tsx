import { notFound } from 'next/navigation';
import { formatDate } from '@civora/i18n';
import { qrSvg } from '@civora/qr';
import { Notice } from '@/components/Notice';
import { checksOf, DEFAULT_LINK_DAYS, DEFAULT_SHOWN, LINK_DAYS, linksOf, presentationQr, SHAREABLE, verifyUrl } from '@/lib/diploma-share';
import { heldDiplomasOf, UUID } from '@/lib/diplomas';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { offerQr } from '@/lib/wallet';
import { config, core, requireSession, store } from '@/server/context';
import { offerDiplomaCopy, shareDiploma, showDiplomaQr, stopDiplomaLink } from '../../actions';

/**
 * Phase 9 week 7 (P9-F5; docs/phase-9/10): one of the graduate's diplomas, and the ways to have it checked: a link that
 * shows the claims they choose (PV-29), a QR code an employer checks offline (PV-32), a copy for their wallet app
 * (OpenID4VCI), and who checked it and when (PV-30). A SIMULATED university's diploma: synthetic, proves nothing.
 */
export default async function DiplomaPage({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || config().appMode !== 'citizen' || !UUID.test(id)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/wallet/diplomas/${id}`;
  const session = await requireSession(here);
  const diploma = heldDiplomasOf((await core(session, '/v1/wallet/diplomas', here)).body).find((d) => d.id === id);
  if (!diploma) notFound();
  // Shown once: the new link's token, the QR code's presentation and the copy's offer leave the session now.
  const shared = session.diplomaShare?.diploma === id ? session.diplomaShare : undefined;
  const qr = session.diplomaQr?.diploma === id ? session.diplomaQr : undefined;
  const offer = session.diplomaOffer?.diploma === id ? session.diplomaOffer : undefined;
  if (shared || qr || offer) store().update(session.id, { diplomaShare: undefined, diplomaQr: undefined, diplomaOffer: undefined });
  const [links, checks] = await Promise.all([
    core(session, `/v1/wallet/diplomas/${id}/links`, here).then((r) => linksOf(r.body)),
    core(session, `/v1/wallet/diplomas/${id}/checks`, here).then((r) => checksOf(r.body)),
  ]);
  const date = (iso: string) => formatDate(new Date(iso), LOCALES[lang]);
  const time = (iso: string) => new Date(iso).toLocaleString(LOCALES[lang], { dateStyle: 'medium', timeStyle: 'short' });
  const held = SHAREABLE.filter((c) => diploma.claims[c] !== undefined);
  const claimName = (c: string) => t.t(`dipl.claim.${c}`);
  const valid = diploma.status === 'valid';
  const link = shared ? verifyUrl(config().appOrigin, lang, shared.token) : null;
  const qrCode = qr ? presentationQr(qr.presentation, t.t('dipl.share.qrLabel')) : null;
  const claimBoxes = (prefix: string) => (
    <fieldset>
      <legend>{t.t('dipl.share.claims')}</legend>
      {held.map((c) => (
        <label key={c}><input type="checkbox" name="claim" value={c} defaultChecked={(DEFAULT_SHOWN as readonly string[]).includes(c)} data-testid={`${prefix}-claim-${c}`} /> {claimName(c)}</label>
      ))}
    </fieldset>
  );
  return (
    <section>
      <p><a href={`/${lang}/wallet#diplomas`}>{t.t('dipl.share.back')}</a></p>
      <h1>{diploma.claims.degree_title}</h1>
      <Notice t={t} notice={notice} />
      {diploma.issuer.simulated && <p className="notice notice-warning" role="note" data-testid="diploma-simulated">{t.t('dipl.simulated')}</p>}
      <p data-testid="diploma-status" data-status={diploma.status}>{t.t(`wallet.status.${diploma.status}`)} · {t.t('dipl.wallet.issuer', { issuer: diploma.issuer.name[lang] ?? diploma.issuer.name.en ?? diploma.issuer.id, date: date(diploma.issuedAt) })}</p>
      <dl className="summary">
        {held.map((c) => (<div key={c}><dt>{claimName(c)}</dt><dd dir={c === 'diploma_number' || c.endsWith('_date') ? 'ltr' : undefined}>{diploma.claims[c]}</dd></div>))}
      </dl>

      <h2 id="share">{t.t('dipl.share.title')}</h2>
      <p>{t.t('dipl.share.intro')}</p>
      {shared && link && (
        <section className="card" aria-labelledby="link-title" data-testid="diploma-link-new">
          <h3 id="link-title">{t.t('dipl.share.newTitle')}</h3>
          <p>{t.t('dipl.share.newOnce')}</p>
          <p><input readOnly value={link} dir="ltr" className="code" aria-label={t.t('dipl.share.newTitle')} data-testid="diploma-link-url" /></p>
          <figure className="qr" dangerouslySetInnerHTML={{ __html: qrSvg(link, { label: t.t('dipl.share.linkQrLabel'), ecc: 'M' }) }} />
          <p>{t.t('dipl.share.shows', { claims: shared.claims.map(claimName).join(', ') })} {t.t('dipl.share.until', { date: time(shared.expiresAt) })}</p>
        </section>
      )}
      {valid ? (
        <form action={shareDiploma} className="stack" data-testid="diploma-share">
          <input type="hidden" name="lang" value={lang} />
          <input type="hidden" name="diploma" value={id} />
          {claimBoxes('share')}
          <fieldset>
            <legend>{t.t('dipl.share.days')}</legend>
            {LINK_DAYS.map((d) => (<label key={d}><input type="radio" name="days" value={d} defaultChecked={d === DEFAULT_LINK_DAYS} /> {t.t(`dipl.share.days.${d}`)}</label>))}
          </fieldset>
          <p className="hint">{t.t('dipl.share.hint')}</p>
          <button type="submit" data-testid="diploma-share-submit">{t.t('dipl.share.submit')}</button>
        </form>
      ) : <p data-testid="diploma-not-shareable">{t.t('dipl.share.notValid')}</p>}

      <h2 id="links">{t.t('dipl.links.title')}</h2>
      {links.length === 0 ? <p>{t.t('dipl.links.none')}</p> : (
        <ul className="plain" data-testid="diploma-links">
          {links.map((l) => (
            <li key={l.id} className="card" data-testid={`diploma-link-${l.id}`} data-state={l.state}>
              <p><strong>{t.t(`dipl.links.state.${l.state}`)}</strong> · {t.t('dipl.share.shows', { claims: l.claims.map(claimName).join(', ') })}</p>
              <p>{t.t('dipl.links.dates', { made: time(l.createdAt), until: time(l.expiresAt) })} {t.t('dipl.links.checks', { count: l.checks })}</p>
              {l.state === 'open' && (
                <form action={stopDiplomaLink}>
                  <input type="hidden" name="lang" value={lang} />
                  <input type="hidden" name="diploma" value={id} />
                  <input type="hidden" name="link" value={l.id} />
                  <button type="submit" className="secondary" data-testid={`diploma-link-stop-${l.id}`}>{t.t('dipl.links.stop')}</button>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}

      <h2 id="offline">{t.t('dipl.offline.title')}</h2>
      <p>{t.t('dipl.offline.intro')}</p>
      <p className="hint">{t.t('dipl.offline.notLogged')}</p>
      {qr && (qrCode ? (
        <section className="card" aria-labelledby="qr-title" data-testid="diploma-qr">
          <h3 id="qr-title">{t.t('dipl.offline.qrTitle')}</h3>
          <figure className="qr qr-large" dangerouslySetInnerHTML={{ __html: qrCode }} />
          <p>{t.t('dipl.share.shows', { claims: qr.claims.map(claimName).join(', ') })}</p>
          <p className="hint">{t.t('dipl.offline.anyone')}</p>
        </section>
      ) : <p className="notice notice-warning" role="status" data-testid="diploma-qr-too-long">{t.t('dipl.offline.tooLong')}</p>)}
      {valid && (
        <form action={showDiplomaQr} className="stack" data-testid="diploma-qr-form">
          <input type="hidden" name="lang" value={lang} />
          <input type="hidden" name="diploma" value={id} />
          {claimBoxes('qr')}
          <button type="submit" data-testid="diploma-qr-submit">{t.t('dipl.offline.submit')}</button>
        </form>
      )}

      <h2 id="copy">{t.t('dipl.copy.title')}</h2>
      <p>{t.t('dipl.copy.intro')}</p>
      {offer && (
        <section className="card" aria-labelledby="copy-title" data-testid="diploma-offer">
          <h3 id="copy-title">{t.t('wallet.offer.title')}</h3>
          <p>{t.t('wallet.offer.scan')}</p>
          <figure className="qr" dangerouslySetInnerHTML={{ __html: offerQr(offer.offerUri, t.t('wallet.offer.qrLabel')) }} />
          <p>{t.t('wallet.offer.code')}: <code dir="ltr" className="code" data-testid="diploma-offer-code">{offer.txCode}</code></p>
          <p>{t.t('wallet.offer.expires', { date: time(offer.expiresAt) })}</p>
        </section>
      )}
      {valid && (
        <form action={offerDiplomaCopy}>
          <input type="hidden" name="lang" value={lang} />
          <input type="hidden" name="diploma" value={id} />
          <button type="submit" className="secondary" data-testid="diploma-offer-submit">{t.t('dipl.copy.submit')}</button>
        </form>
      )}

      <h2 id="checks">{t.t('dipl.checks.title')}</h2>
      <p>{t.t('dipl.checks.intro')}</p>
      {checks.length === 0 ? <p>{t.t('dipl.checks.none')}</p> : (
        <table data-testid="diploma-checks">
          <caption>{t.t('dipl.checks.caption')}</caption>
          <thead><tr><th scope="col">{t.t('dipl.checks.when')}</th><th scope="col">{t.t('dipl.checks.how')}</th><th scope="col">{t.t('dipl.checks.result')}</th></tr></thead>
          <tbody>
            {checks.map((c, i) => (
              <tr key={i} data-channel={c.channel} data-outcome={c.outcome}>
                <td>{time(c.at)}</td>
                <td>{c.channel === 'link' ? t.t('dipl.checks.byLink') : t.t('dipl.checks.byVerifier', { name: c.verifier?.name[lang] ?? c.verifier?.name.en ?? c.verifier?.id ?? '' })}</td>
                <td>{t.t(`dipl.result.${c.outcome}`)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
