import { notFound } from 'next/navigation';
import { formatDate } from '@civora/i18n';
import { Notice } from '@/components/Notice';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { heldDiplomasOf } from '@/lib/diplomas';
import { HOLDER_REASONS, issuedOf, offerables, offerQr, type Offerable } from '@/lib/wallet';
import { config, core, requireSession, store } from '@/server/context';
import { collectDiploma, requestOffer, revokeIssued } from './actions';

/** The issuer's public OpenID4VCI metadata, read by this server (no session needed). */
async function metadata(slug: string): Promise<unknown> {
  try {
    const r = await fetch(`${config().coreUrl}/.well-known/openid-credential-issuer/issuers/${slug}`, { signal: AbortSignal.timeout(3000), cache: 'no-store' });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** Digital documents (Phase 4: P4-F1 offer QR, P4-F5 revocation by the holder; doc phase-4/09). */
export default async function Wallet({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang) || config().appMode !== 'citizen') notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/wallet`;
  const session = await requireSession(here);
  const offer = session.walletOffer;
  if (offer) store().update(session.id, { walletOffer: undefined }); // the QR and the code are shown once
  const issued = issuedOf((await core(session, '/v1/wallet/issued', here)).body);
  // Phase 9 week 6: diplomas collected with a university's code (docs/phase-9/09).
  const diplomas = heldDiplomasOf((await core(session, '/v1/wallet/diplomas', here)).body);
  const types: Offerable[] = (await Promise.all(config().walletIssuers.map(async (slug) => offerables(slug, await metadata(slug), lang)))).flat();
  const date = (iso: string) => formatDate(new Date(iso), LOCALES[lang]);
  return (
    <section>
      <h1>{t.t('wallet.title')}</h1>
      <Notice t={t} notice={notice} />
      {notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      <p>{t.t('wallet.intro')}</p>
      {offer && (
        <section className="card" aria-labelledby="offer-title" data-testid="wallet-offer">
          <h2 id="offer-title">{t.t('wallet.offer.title')}</h2>
          <p>{t.t('wallet.offer.scan')}</p>
          <figure className="qr" data-testid="offer-qr" dangerouslySetInnerHTML={{ __html: offerQr(offer.offerUri, t.t('wallet.offer.qrLabel')) }} />
          <p>{t.t('wallet.offer.code')}: <code dir="ltr" className="code" data-testid="offer-code">{offer.txCode}</code></p>
          <p>{t.t('wallet.offer.expires', { date: date(offer.expiresAt) })}</p>
        </section>
      )}
      <h2>{t.t('wallet.add.title')}</h2>
      {types.length === 0 ? <p>{t.t('wallet.add.none')}</p> : (
        <ul className="plain">
          {types.map((o) => (
            <li key={`${o.slug}/${o.configId}`}>
              <form action={requestOffer}>
                <input type="hidden" name="lang" value={lang} />
                <input type="hidden" name="slug" value={o.slug} />
                <input type="hidden" name="config" value={o.configId} />
                <button type="submit" data-testid={`offer-${o.configId}`}>{t.t('wallet.add.button', { name: o.name, issuer: o.issuer })}</button>
              </form>
            </li>
          ))}
        </ul>
      )}
      <h2 id="diplomas">{t.t('dipl.wallet.title')}</h2>
      <p>{t.t('dipl.wallet.intro')}</p>
      <form action={collectDiploma} className="stack" data-testid="diploma-collect">
        <input type="hidden" name="lang" value={lang} />
        <label>{t.t('dipl.wallet.code')} <input name="code" required maxLength={40} autoComplete="off" spellCheck={false} dir="ltr" data-testid="diploma-code" /></label>
        <button type="submit" data-testid="diploma-collect-submit">{t.t('dipl.wallet.collect')}</button>
      </form>
      {diplomas.length === 0 ? <p>{t.t('dipl.wallet.none')}</p> : (
        <ul className="plain" data-testid="diploma-list">
          {diplomas.map((d) => (
            <li key={d.id} className="card" data-testid={`diploma-${d.id}`} data-status={d.status}>
              <p><strong>{d.claims.degree_title}</strong> — {t.t(`wallet.status.${d.status}`)}</p>
              <p>{d.claims.given_name} {d.claims.family_name} · <span dir="ltr">{d.claims.diploma_number}</span></p>
              <p>{t.t('dipl.wallet.issuer', { issuer: d.issuer.name[lang] ?? d.issuer.name.en ?? d.issuer.id, date: date(d.issuedAt) })}{d.issuer.simulated ? ` ${t.t('dipl.wallet.simulated')}` : ''}</p>
              <p><a href={`/${lang}/wallet/diplomas/${d.id}`} data-testid={`diploma-open-${d.id}`}>{t.t('dipl.wallet.open')}</a></p>
            </li>
          ))}
        </ul>
      )}
      <h2>{t.t('wallet.issued.title')}</h2>
      {issued.length === 0 ? <p>{t.t('wallet.issued.none')}</p> : (
        <ul className="plain" data-testid="issued-list">
          {issued.map((c) => (
            <li key={c.id} className="card" data-testid={`issued-${c.id}`} data-status={c.status}>
              <p><strong dir="ltr">{c.vct}</strong> — {t.t(`wallet.status.${c.status}`)}</p>
              <p>{t.t('wallet.issued.issuer', { issuer: c.issuer, date: date(c.issuedAt) })}. {t.t('wallet.issued.expires', { date: date(c.expiresAt) })}</p>
              {c.status !== 'revoked' && (
                <form action={revokeIssued}>
                  <input type="hidden" name="lang" value={lang} />
                  <input type="hidden" name="id" value={c.id} />
                  <fieldset>
                    <legend>{t.t('wallet.revoke.reason')}</legend>
                    {HOLDER_REASONS.map((r, i) => (
                      <label key={r}><input type="radio" name="reason" value={r} defaultChecked={i === 0} /> {t.t(`wallet.revoke.reason.${r}`)}</label>
                    ))}
                  </fieldset>
                  <p className="hint">{t.t('wallet.revoke.warning')}</p>
                  <button type="submit" className="danger" data-testid={`revoke-${c.id}`}>{t.t('wallet.revoke.button')}</button>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
