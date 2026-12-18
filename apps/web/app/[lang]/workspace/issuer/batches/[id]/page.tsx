import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { batchDetailOf, REJECT_REASONS, REVOKE_REASONS, UUID } from '@/lib/diplomas';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { dateOf, workspaceSession } from '@/server/cases';
import { approveDiplomaBatch, changeDiplomaStatus, rejectDiplomaBatch, replaceDiplomaCode, replaceDiplomaCodes } from '../../../actions';

/**
 * Phase 9 week 6 (P9-F4; docs/phase-9/09): one diploma batch for the university's staff: its rows as sent, and, for a
 * second member of staff, approval (every diploma signed, codes downloaded once) or rejection; then each diploma's
 * status (suspend, reinstate, revoke) and new collection codes. Every decision needs a recent sign-in (step-up).
 */
export default async function DiplomaBatchPage({ params, searchParams }: {
  params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const here = `/${lang}/workspace/issuer/batches/${id}`;
  const session = await workspaceSession(lang, here);
  const r = await core(session, `/v1/workspace/issuer/batches/${id}`, here);
  const b = r.status === 200 ? batchDetailOf(r.body) : null;
  const codes = session.diplomaCodes && session.diplomaCodes.batchId === id && Date.now() - session.diplomaCodes.at < 3_600_000 ? session.diplomaCodes : undefined;
  const hidden = (extra: Record<string, string> = {}) => (<>
    <input type="hidden" name="lang" value={lang} />
    {Object.entries(extra).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
  </>);
  return (
    <section data-testid="ws-issuer-batch">
      <h1>{t.t('dipl.batch.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      {sp.notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      <p className="notice notice-info">{t.t('dipl.simulated')}</p>
      {codes && (
        <div className="card" role="status" data-testid="dipl-codes">
          <p>{t.t('dipl.codes.ready', { count: codes.codes.length })}</p>
          <p><a className="button" href={`/issuer-codes/${id}`} data-testid="dipl-codes-download">{t.t('dipl.codes.download')}</a></p>
          <p className="hint">{t.t('dipl.codes.once')}</p>
        </div>
      )}
      {!b ? <p role="status" data-testid="ws-unavailable">{t.t(r.status === 403 || r.status === 404 ? 'dipl.notAllowed' : 'ws.unavailable')}</p> : (<>
        <dl className="summary" data-testid="dipl-summary" data-status={b.status}>
          <dt>{t.t('dipl.col.status')}</dt><dd>{t.t(`dipl.batch.${b.status}`)}{b.rejectReason ? ` — ${t.t(`dipl.reject.${b.rejectReason}`)}` : ''}</dd>
          <dt>{t.t('dipl.col.sent')}</dt><dd><time dateTime={b.preparedAt}>{dateOf(b.preparedAt, lang, true)}</time></dd>
          <dt>{t.t('dipl.col.rows')}</dt><dd>{b.rows}</dd>
          {b.issuedAt && (<><dt>{t.t('dipl.issuedAt')}</dt><dd><time dateTime={b.issuedAt}>{dateOf(b.issuedAt, lang, true)}</time></dd></>)}
        </dl>
        {b.mayDecide && (
          <div className="card" data-testid="dipl-decide">
            <h2>{t.t('dipl.decide.title')}</h2>
            <p>{t.t('dipl.decide.intro')}</p>
            <p><small>{t.t('dipl.stepUpHint')}</small></p>
            <form action={approveDiplomaBatch}>{hidden({ id })}<button type="submit" data-testid="dipl-approve">{t.t('dipl.decide.approve', { rows: b.rows })}</button></form>
            <form action={rejectDiplomaBatch} className="stack">
              {hidden({ id })}
              <label>{t.t('dipl.decide.reason')} <select name="reason" required data-testid="dipl-reject-reason">
                {REJECT_REASONS.map((x) => <option key={x} value={x}>{t.t(`dipl.reject.${x}`)}</option>)}
              </select></label>
              <button type="submit" className="danger" data-testid="dipl-reject">{t.t('dipl.decide.reject')}</button>
            </form>
          </div>
        )}
        {b.status === 'issued' && b.mayChangeStatus && b.diplomas.some((d) => !d.collected && d.status !== 'revoked') && (
          <form action={replaceDiplomaCodes} data-testid="dipl-replace-all">{hidden({ id })}
            <p className="hint">{t.t('dipl.codes.replaceHint')}</p>
            <button type="submit">{t.t('dipl.codes.replaceAll')}</button>
          </form>
        )}
        <table className="worklist" data-testid="dipl-rows">
          <caption className="visually-hidden">{t.t('dipl.rows.caption')}</caption>
          <thead><tr>
            <th scope="col">#</th><th scope="col">{t.t('dipl.rows.number')}</th><th scope="col">{t.t('dipl.rows.name')}</th>
            <th scope="col">{t.t('dipl.rows.degree')}</th><th scope="col">{t.t('dipl.col.status')}</th>{b.status === 'issued' && b.mayChangeStatus && <th scope="col">{t.t('dipl.rows.actions')}</th>}
          </tr></thead>
          <tbody>
            {b.diplomas.map((d) => (
              <tr key={d.id} data-testid="dipl-row" data-status={d.status} data-collected={d.collected ? 'true' : 'false'}>
                <td>{d.row}</td>
                <td dir="ltr">{d.diplomaNumber}</td>
                <td>{d.claims.given_name} {d.claims.family_name}</td>
                <td>{d.claims.degree_title} <small>({d.claims.degree_level}{d.claims.honours ? `, ${d.claims.honours}` : ''})</small></td>
                <td>{t.t(`dipl.status.${d.status}`)}{d.collected ? ` · ${t.t('dipl.rows.collected')}` : ''}</td>
                {b.status === 'issued' && b.mayChangeStatus && (
                  <td>
                    {d.status === 'valid' && (
                      <form action={changeDiplomaStatus}>{hidden({ id: d.id, batch: id, action: 'suspend', reason: 'under-review' })}<button type="submit">{t.t('dipl.action.suspend')}</button></form>
                    )}
                    {d.status === 'suspended' && (
                      <form action={changeDiplomaStatus}>{hidden({ id: d.id, batch: id, action: 'reinstate', reason: 'review-cleared' })}<button type="submit">{t.t('dipl.action.reinstate')}</button></form>
                    )}
                    {d.status !== 'revoked' && (
                      <form action={changeDiplomaStatus}>{hidden({ id: d.id, batch: id, action: 'revoke' })}
                        <select name="reason" aria-label={t.t('dipl.action.reason')}>{REVOKE_REASONS.map((x) => <option key={x} value={x}>{t.t(`dipl.revoke.${x}`)}</option>)}</select>
                        <button type="submit" className="danger" data-testid="dipl-revoke">{t.t('dipl.action.revoke')}</button>
                      </form>
                    )}
                    {!d.collected && d.status !== 'revoked' && (
                      <form action={replaceDiplomaCode}>{hidden({ id: d.id, batch: id })}<button type="submit">{t.t('dipl.action.newCode')}</button></form>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </>)}
      <p><a href={`/${lang}/workspace/issuer`}>{t.t('dipl.back')}</a></p>
    </section>
  );
}
