import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { errorReportsOf } from '@/lib/editor';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config, core, requireSession } from '@/server/context';
import { decideReport } from '../actions';

/**
 * The readers' error reports (P5-F4; doc phase-5/04 §5), open ones first: accepted (a new version will correct the
 * page) or rejected, with a note. Nothing in a report identifies the reader.
 */
export default async function EditorReports({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang) || config().appMode !== 'editor') notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/editor/reports`;
  const session = await requireSession(here);
  const r = await core(session, '/v1/admin/content-errors?status=open', here);
  const reports = r.status === 200 ? errorReportsOf(r.body) : null;
  return (
    <section data-testid="editor-reports">
      <p><a href={`/${lang}/editor`}>{t.t('editor.back')}</a></p>
      <h1>{t.t('editor.reports.title')}</h1>
      <Notice t={t} notice={notice} />
      <p>{t.t('editor.reports.intro')}</p>
      {reports === null ? <p role="status">{t.t(r.status === 403 ? 'editor.notAllowed' : 'editor.unavailable')}</p>
        : reports.length === 0 ? <p data-testid="reports-empty">{t.t('editor.reports.empty')}</p> : (
          <ul className="reports">
            {reports.map((x) => (
              <li key={x.id} className="card" data-testid={`report-${x.id}`}>
                <p><a href={`/${lang}/services/${x.slug}/`} dir="ltr">{x.code}</a> — {t.t('editor.reports.version', { version: x.version })} — <time dateTime={x.createdAt}>{x.createdAt.slice(0, 10)}</time></p>
                <blockquote dir="auto">{x.message}</blockquote>
                <form action={decideReport}>
                  <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={x.id} />
                  <label htmlFor={`note-${x.id}`}>{t.t('editor.reports.note')}</label>
                  <input id={`note-${x.id}`} name="note" maxLength={1000} />
                  <button type="submit" name="decision" value="accept" data-testid={`accept-${x.id}`}>{t.t('editor.reports.accept')}</button>{' '}
                  <button type="submit" name="decision" value="reject" className="secondary" data-testid={`reject-${x.id}`}>{t.t('editor.reports.reject')}</button>
                </form>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
