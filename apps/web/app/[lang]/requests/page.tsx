import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { localised, myCasesOf, statusKey } from '@/lib/cases';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core } from '@/server/context';
import { citizenSession, dateOf } from '@/server/cases';

/** The citizen's requests (P6-D2, P6-API4), newest first, with their public status. */
export default async function MyRequests({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/requests`;
  const session = await citizenSession(here);
  const r = await core(session, '/v1/me/cases', here);
  const rows = r.status === 200 ? myCasesOf(r.body) : null;
  return (
    <section data-testid="requests">
      <h1>{t.t('req.title')}</h1>
      <Notice t={t} notice={notice} />
      <p>{t.t('req.intro')}</p>
      <p><a className="button" href={`/${lang}/requests/new`} data-testid="request-new">{t.t('req.new')}</a></p>
      {rows === null ? <p role="status" data-testid="requests-unavailable">{t.t('req.unavailable')}</p>
        : rows.length === 0 ? <p data-testid="requests-empty">{t.t('req.empty')}</p> : (
          <table className="worklist">
            <caption className="visually-hidden">{t.t('req.title')}</caption>
            <thead><tr><th scope="col">{t.t('req.col.reference')}</th><th scope="col">{t.t('req.col.request')}</th><th scope="col">{t.t('req.col.status')}</th><th scope="col">{t.t('req.col.submitted')}</th><th scope="col">{t.t('req.col.updated')}</th></tr></thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id} data-testid={`request-${c.reference}`} data-status={c.publicStatus}>
                  <td><a href={`${here}/${c.id}`} dir="ltr">{c.reference}</a></td>
                  <td>{localised(c.title, lang) || c.caseType}</td>
                  <td>{t.t(statusKey(c.publicStatus))}</td>
                  <td><time dateTime={c.submittedAt}>{dateOf(c.submittedAt, lang)}</time></td>
                  <td><time dateTime={c.updatedAt}>{dateOf(c.updatedAt, lang, true)}</time></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </section>
  );
}
