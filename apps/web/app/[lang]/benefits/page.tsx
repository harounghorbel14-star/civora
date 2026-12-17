import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { claimsOf, claimsPath, claimStatusKey, claimTime, fundKey, FUNDS } from '@/lib/benefits';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession } from '@/server/cases';
import { followClaim } from './actions';

/**
 * The claims at social funds the person follows, or, acting under a mandate, the principal's (Phase 9 weeks 1-2; P9-F1,
 * P9-F3; docs/phase-9/05). Each is asked of the fund again when the page is shown; when the fund does not answer, the
 * last status it gave is shown, marked not up to date. SIMULATED fund only; the vocabulary and limits are PROPOSED.
 */
export default async function MyClaims({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/benefits`;
  const session = await citizenSession(here);
  const r = await core(session, claimsPath('/v1/benefits/claims', session.acting?.mandateId), here);
  const rows = r.status === 200 ? claimsOf(r.body) : null;
  return (
    <section data-testid="claims">
      <h1>{t.t('claims.title')}</h1>
      <Notice t={t} notice={notice} />
      <p>{t.t('claims.intro')}</p>
      <p className="notice notice-info" data-testid="claims-simulated">{t.t('claims.simulated')}</p>
      <p className="hint">{t.t('claims.proposed')}</p>
      {session.acting ? <p role="status" data-testid="claims-acting">{t.t('claims.acting')}</p> : null}
      {r.status === 403 ? <p role="status" data-testid="claims-not-allowed">{t.t('claims.notAllowed')}</p>
        : rows === null ? <p role="status" data-testid="claims-unavailable">{t.t('claims.unavailable')}</p>
          : rows.length === 0 ? <p data-testid="claims-empty">{t.t('claims.empty')}</p> : (
            <table className="worklist">
              <caption className="visually-hidden">{t.t('claims.list.caption')}</caption>
              <thead><tr>
                <th scope="col">{t.t('claims.col.reference')}</th><th scope="col">{t.t('claims.col.fund')}</th>
                <th scope="col">{t.t('claims.col.status')}</th><th scope="col">{t.t('claims.col.since')}</th>
                <th scope="col">{t.t('claims.col.checked')}</th>
              </tr></thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id} data-testid={`claim-${c.claimReference}`} data-status={c.status} data-stale={c.stale ? 'yes' : 'no'}>
                    <td><a href={`${here}/${c.id}`} dir="ltr">{c.claimReference}</a></td>
                    <td>{t.t(fundKey(c.fund))}</td>
                    <td>{t.t(claimStatusKey(c.status))}{c.stale ? <> <span className="hint" data-testid="claim-stale">({t.t('claims.staleBadge')})</span></> : null}</td>
                    <td><time dateTime={c.statusAt}>{claimTime(c.statusAt, lang)}</time></td>
                    <td><time dateTime={c.checkedAt}>{claimTime(c.checkedAt, lang)}</time></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

      {r.status === 403 ? null : (
        <>
          <h2>{t.t('claims.follow.title')}</h2>
          <form action={followClaim} className="stack" data-testid="claim-follow" autoComplete="off">
            <input type="hidden" name="lang" value={lang} />
            <p>
              <label htmlFor="claim-fund">{t.t('claims.follow.fund')}</label>
              <select id="claim-fund" name="fund" defaultValue={FUNDS[0]}>
                {FUNDS.map((f) => <option key={f} value={f}>{t.t(fundKey(f))}</option>)}
              </select>
            </p>
            <p>
              <label htmlFor="claim-reference">{t.t('claims.follow.reference')}</label>
              <input id="claim-reference" name="claimReference" required maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9\/._\-]{0,63}" dir="ltr"
                aria-describedby="claim-reference-hint" spellCheck={false} />
              <span id="claim-reference-hint" className="hint">{t.t('claims.follow.referenceHint')}</span>
            </p>
            <p>
              <label htmlFor="claim-check">{t.t('claims.follow.check')}</label>
              <input id="claim-check" name="holderCheck" required minLength={4} maxLength={32} pattern="[A-Za-z0-9]{4,32}" dir="ltr"
                inputMode="text" aria-describedby="claim-check-hint" spellCheck={false} />
              <span id="claim-check-hint" className="hint">{t.t('claims.follow.checkHint')}</span>
            </p>
            <p><button type="submit" data-testid="claim-follow-submit">{t.t('claims.follow.submit')}</button></p>
          </form>
        </>
      )}
    </section>
  );
}
