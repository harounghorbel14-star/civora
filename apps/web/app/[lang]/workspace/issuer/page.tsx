import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { batchesOf, issuerViewOf } from '@/lib/diplomas';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { dateOf, workspaceSession } from '@/server/cases';

/**
 * Phase 9 week 6 (P9-F4; docs/phase-9/09): a SIMULATED university's issuer portal. Its staff see the university as an
 * issuer, what each of them may do (Cedar, PROPOSED pending Q9-3), and its diploma batches, newest first. The core
 * decides everything; this page shows its answers.
 */
export default async function IssuerPortal({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const here = `/${lang}/workspace/issuer`;
  const session = await workspaceSession(lang, here);
  const me = await core(session, '/v1/workspace/issuer', here);
  const issuer = me.status === 200 ? issuerViewOf(me.body) : null;
  const list = issuer ? await core(session, '/v1/workspace/issuer/batches', here) : null;
  const batches = list && list.status === 200 ? batchesOf(list.body) : null;
  return (
    <section data-testid="ws-issuer">
      <h1>{t.t('dipl.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <p className="notice notice-info" data-testid="dipl-simulated">{t.t('dipl.simulated')}</p>
      {!issuer ? <p role="status" data-testid="ws-unavailable">{t.t(me.status === 403 || me.status === 404 ? 'dipl.notAllowed' : 'ws.unavailable')}</p> : (<>
        <p data-testid="dipl-issuer">{t.t('dipl.issuer', { name: issuer.name[lang] ?? issuer.name.en ?? issuer.id })}</p>
        <p>{t.t('dipl.intro')}</p>
        <ul data-testid="dipl-may">
          {issuer.may.prepare && <li>{t.t('dipl.may.prepare')}</li>}
          {issuer.may.approve && <li>{t.t('dipl.may.approve')}</li>}
          {issuer.may.revoke && <li>{t.t('dipl.may.revoke')}</li>}
        </ul>
        {issuer.may.prepare && <p><a className="button" href={`${here}/batches/new`} data-testid="dipl-new">{t.t('dipl.new.link')}</a></p>}
        <h2>{t.t('dipl.list.title')}</h2>
        {batches === null ? <p role="status">{t.t('ws.unavailable')}</p>
          : batches.length === 0 ? <p data-testid="dipl-empty">{t.t('dipl.list.empty')}</p> : (
            <table className="worklist" data-testid="dipl-batches">
              <caption className="visually-hidden">{t.t('dipl.list.caption')}</caption>
              <thead><tr>
                <th scope="col">{t.t('dipl.col.sent')}</th><th scope="col">{t.t('dipl.col.status')}</th><th scope="col">{t.t('dipl.col.rows')}</th>
                <th scope="col">{t.t('dipl.col.collected')}</th><th scope="col">{t.t('dipl.col.revoked')}</th><th scope="col">{t.t('dipl.col.open')}</th>
              </tr></thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id} data-testid="dipl-batch" data-status={b.status}>
                    <th scope="row"><time dateTime={b.preparedAt}>{dateOf(b.preparedAt, lang, true)}</time></th>
                    <td>{t.t(`dipl.batch.${b.status}`)}</td>
                    <td>{b.rows}</td>
                    <td>{b.status === 'issued' ? `${b.collected ?? 0} / ${b.issued ?? 0}` : '—'}</td>
                    <td>{b.status === 'issued' ? b.revoked ?? 0 : '—'}</td>
                    <td><a href={`${here}/batches/${b.id}`} data-testid="dipl-open">{t.t('dipl.open', { rows: b.rows })}</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </>)}
    </section>
  );
}
