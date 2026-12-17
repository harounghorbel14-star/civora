import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { changeSourceKey, claimActionKey, claimAmount, claimDetailOf, claimsPath, claimStatusKey, claimTime, fundKey, isFinal } from '@/lib/benefits';
import { UUID } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession } from '@/server/cases';
import { unfollowClaim } from '../actions';

/**
 * One followed claim (Phase 9 week 2; P9-F1): asked of the fund again, its steps at the fund, what the fund asks of the
 * person if anything, and the changes CIVORA saw with how it learned of each (a look, the scheduled read, the fund's
 * signed callback). Another person's claim answers "not found" (the core decides). SIMULATED fund only.
 */
export default async function ClaimPage({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const q = await searchParams;
  const here = `/${lang}/benefits/${id}`;
  const session = await citizenSession(here);
  const r = await core(session, claimsPath(`/v1/benefits/claims/${id}`, session.acting?.mandateId), here);
  const c = r.status === 200 ? claimDetailOf(r.body) : null;
  if (!c) {
    return (
      <section data-testid="claim-missing">
        <h1>{t.t('claims.view.title')}</h1>
        <Notice t={t} notice={q.notice} />
        <p role="status">{t.t(r.status === 404 ? 'claims.view.missing' : r.status === 403 ? 'claims.notAllowed' : 'claims.unavailable')}</p>
        <p><a href={`/${lang}/benefits`}>{t.t('claims.view.back')}</a></p>
      </section>
    );
  }
  const action = c.status === 'action-needed' && c.action ? claimActionKey(c.action) : null;
  const amount = claimAmount(c.amount, c.currency, lang);
  return (
    <section data-testid="claim" data-status={c.status} data-stale={c.stale ? 'yes' : 'no'}>
      <p><a href={`/${lang}/benefits`}>{t.t('claims.view.back')}</a></p>
      <h1>{t.t('claims.view.title')} <span dir="ltr" data-testid="claim-reference">{c.claimReference}</span></h1>
      <Notice t={t} notice={q.notice} />
      {c.simulated ? <p className="notice notice-info" data-testid="claim-simulated">{t.t('claims.simulated')}</p> : null}
      {session.acting ? <p role="status">{t.t('claims.acting')}</p> : null}
      {c.stale ? <p className="notice notice-warning" role="status" data-testid="claim-stale-reason" data-reason={c.staleReason ?? 'unavailable'}>
        {t.t(c.staleReason === 'not-found' ? 'claims.staleNotFound' : 'claims.stale')}</p> : null}
      <dl className="summary">
        <dt>{t.t('claims.view.fund')}</dt><dd>{t.t(fundKey(c.fund))}</dd>
        <dt>{t.t('claims.view.status')}</dt><dd data-testid="claim-status"><strong>{t.t(claimStatusKey(c.status))}</strong></dd>
        <dt>{t.t('claims.view.since')}</dt><dd><time dateTime={c.statusAt}>{claimTime(c.statusAt, lang)}</time></dd>
        {amount ? <><dt>{t.t('claims.view.amount')}</dt><dd data-testid="claim-amount" dir="ltr">{amount}</dd></> : null}
        <dt>{t.t('claims.view.checked')}</dt><dd><time dateTime={c.checkedAt}>{claimTime(c.checkedAt, lang)}</time></dd>
        <dt>{t.t('claims.view.followedBy')}</dt><dd data-testid="claim-followed-by" data-by={c.followedBy}>{t.t(`claims.followedBy.${c.followedBy}`)}</dd>
      </dl>
      {action ? (
        <div className="notice notice-warning" data-testid="claim-action" data-action={c.action}>
          <h2>{t.t('claims.view.action')}</h2>
          <p>{t.t(action)}</p>
          <p className="hint">{t.t('claims.view.actionHint')}</p>
        </div>
      ) : null}
      {isFinal(c.status) ? <p className="hint" data-testid="claim-final">{t.t('claims.view.final')}</p> : null}

      <h2>{t.t('claims.view.history')}</h2>
      <ol className="list" data-testid="claim-history">
        {c.history.map((h, i) => (
          <li key={`${h.at}-${i}`} data-status={h.status}><time dateTime={h.at}>{claimTime(h.at, lang)}</time>: {t.t(claimStatusKey(h.status))}</li>
        ))}
      </ol>

      <h2>{t.t('claims.view.changes')}</h2>
      <p>{t.t('claims.view.changesIntro')}</p>
      {c.changes.length === 0 ? <p data-testid="claim-no-changes">{t.t('claims.view.noChanges')}</p> : (
        <table className="worklist" data-testid="claim-changes">
          <caption className="visually-hidden">{t.t('claims.changes.caption')}</caption>
          <thead><tr>
            <th scope="col">{t.t('claims.changes.col.status')}</th><th scope="col">{t.t('claims.changes.col.statusAt')}</th>
            <th scope="col">{t.t('claims.changes.col.seenAt')}</th><th scope="col">{t.t('claims.changes.col.source')}</th>
          </tr></thead>
          <tbody>
            {c.changes.map((x, i) => (
              <tr key={`${x.seenAt}-${i}`} data-testid="claim-change" data-status={x.status} data-source={x.source}>
                <td>{t.t(claimStatusKey(x.status))}</td>
                <td><time dateTime={x.statusAt}>{claimTime(x.statusAt, lang)}</time></td>
                <td><time dateTime={x.seenAt}>{claimTime(x.seenAt, lang)}</time></td>
                <td>{t.t(changeSourceKey(x.source))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>{t.t('claims.view.stop')}</h2>
      <form action={unfollowClaim} data-testid="claim-unfollow">
        <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={c.id} />
        <p>{t.t('claims.view.stopHint')}</p>
        <p><button type="submit" className="secondary" data-testid="claim-unfollow-submit">{t.t('claims.view.stop')}</button></p>
      </form>
    </section>
  );
}
