import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { DEGREE_LEVELS, DIPLOMA_COLUMNS, HONOURS, issuerViewOf, MAX_ROWS } from '@/lib/diplomas';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { core, store } from '@/server/context';
import { workspaceSession } from '@/server/cases';

/**
 * Phase 9 week 6 (P9-API2; docs/phase-9/09): a diploma officer sends the university's CSV file. The form carries an
 * Idempotency-Key made for this page, so sending the same file twice (a double click, a retry) is one batch. The file
 * goes to a route handler (app/issuer-batches), which reads it and sends its rows to the core; rows the core refused
 * come back here once, from the session.
 */
export default async function NewDiplomaBatch({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const here = `/${lang}/workspace/issuer/batches/new`;
  const session = await workspaceSession(lang, here);
  const refused = session.diplomaUpload && Date.now() - session.diplomaUpload.at < 30 * 60_000 ? session.diplomaUpload : undefined;
  if (session.diplomaUpload) store().update(session.id, { diplomaUpload: undefined }); // shown once
  const me = await core(session, '/v1/workspace/issuer', here);
  const issuer = me.status === 200 ? issuerViewOf(me.body) : null;
  return (
    <section data-testid="ws-issuer-new">
      <h1>{t.t('dipl.new.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <p className="notice notice-info">{t.t('dipl.simulated')}</p>
      {refused?.rows && refused.rows.length > 0 && (
        <div className="card" role="alert" data-testid="dipl-problems">
          <p>{t.t('dipl.problems.count', { total: refused.total ?? refused.rows.length })}</p>
          <ul>{refused.rows.map((r) => <li key={r.row} data-row={r.row}>{t.t('dipl.problems.row', { row: r.row })} <span dir="ltr">{r.problems.join(' · ')}</span></li>)}</ul>
          {(refused.total ?? 0) > refused.rows.length && <p>{t.t('dipl.problems.more', { shown: refused.rows.length })}</p>}
        </div>
      )}
      {refused?.duplicates && refused.duplicates.length > 0 && (
        <p role="alert" className="notice notice-danger" data-testid="dipl-duplicates">{t.t('dipl.problems.duplicates')} <span dir="ltr">{refused.duplicates.join(', ')}</span></p>
      )}
      {(refused?.unknown?.length || refused?.missing?.length) ? (
        <ul role="alert" className="notice notice-danger" data-testid="dipl-columns">
          {refused.unknown && refused.unknown.length > 0 && <li>{t.t('dipl.columns.unknown')} <span dir="ltr">{refused.unknown.join(', ')}</span></li>}
          {refused.missing && refused.missing.length > 0 && <li>{t.t('dipl.columns.missing')} <span dir="ltr">{refused.missing.join(', ')}</span></li>}
        </ul>
      ) : null}
      {!issuer || !issuer.may.prepare ? <p role="status" data-testid="ws-unavailable">{t.t('dipl.new.notAllowed')}</p> : (<>
        <p>{t.t('dipl.new.intro', { max: Math.min(issuer.maxBatchRows, MAX_ROWS) })}</p>
        <details>
          <summary>{t.t('dipl.new.columns')}</summary>
          <ul dir="ltr">{DIPLOMA_COLUMNS.map((c) => <li key={c}><code>{c}</code>{c === 'honours' ? ` (${t.t('dipl.new.optional')}): ${HONOURS.join(', ')}` : c === 'degree_level' ? `: ${DEGREE_LEVELS.join(', ')}` : /date/.test(c) ? ': YYYY-MM-DD' : ''}</li>)}</ul>
          <p><a href="/issuer-template" data-testid="dipl-template">{t.t('dipl.new.template')}</a></p>
        </details>
        <form method="post" action="/issuer-batches" encType="multipart/form-data" className="stack" data-testid="dipl-send">
          <input type="hidden" name="lang" value={lang} />
          <input type="hidden" name="issuer" value={issuer.id} />
          <input type="hidden" name="key" value={randomUUID()} />
          <label>{t.t('dipl.new.file')} <input type="file" name="file" accept=".csv,text/csv" required data-testid="dipl-file" /></label>
          <p className="hint">{t.t('dipl.new.hint')}</p>
          <button type="submit" data-testid="dipl-send-submit">{t.t('dipl.new.submit')}</button>
        </form>
      </>)}
      <p><a href={`/${lang}/workspace/issuer`}>{t.t('dipl.back')}</a></p>
    </section>
  );
}
