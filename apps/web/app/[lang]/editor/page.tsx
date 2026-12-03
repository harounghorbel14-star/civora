import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { localised, worklistOf } from '@/lib/editor';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config, core, requireSession } from '@/server/context';

/**
 * The editors' worklist (P5-D2; doc phase-5/07): approved versions waiting for publication, versions waiting for an
 * approver, then drafts, each with the last review decision. Only in the editor deployment (APP_MODE=editor).
 */
export default async function EditorWorklist({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang) || config().appMode !== 'editor') notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/editor`;
  const session = await requireSession(here);
  const r = await core(session, '/v1/admin/services', here);
  const rows = r.status === 200 ? worklistOf(r.body) : null;
  return (
    <section data-testid="editor-worklist">
      <h1>{t.t('editor.title')}</h1>
      <Notice t={t} notice={notice} />
      <p>{t.t('editor.intro')}</p>
      <p><a className="button" href={`/${lang}/editor/new`} data-testid="editor-new">{t.t('editor.new')}</a> <a href={`/${lang}/editor/reports`}>{t.t('nav.editorReports')}</a></p>
      {rows === null ? <p role="status" data-testid="editor-unavailable">{t.t(r.status === 403 ? 'editor.notAllowed' : 'editor.unavailable')}</p>
        : rows.length === 0 ? <p data-testid="editor-empty">{t.t('editor.empty')}</p> : (
          <table className="worklist">
            <caption className="visually-hidden">{t.t('editor.title')}</caption>
            <thead><tr><th scope="col">{t.t('editor.col.service')}</th><th scope="col">{t.t('editor.col.version')}</th><th scope="col">{t.t('editor.col.state')}</th><th scope="col">{t.t('editor.col.last')}</th></tr></thead>
            <tbody>
              {rows.map((w) => (
                <tr key={`${w.serviceId}/${w.version}`} data-testid={`work-${w.code}-${w.version}`} data-state={w.state}>
                  <td><a href={`/${lang}/editor/services/${w.serviceId}/v/${w.version}`}><span dir="ltr">{w.code}</span> — {localised(w.title, lang)}</a></td>
                  <td>{w.version}{w.publishedVersion ? <> ({t.t('editor.version.published', { version: w.publishedVersion })})</> : null}</td>
                  <td>{t.t(`editor.state.${w.state}`)}</td>
                  <td>{w.lastDecision ? t.t(`editor.decision.${w.lastDecision}`) : ''}{w.lastComment ? <>: <q>{w.lastComment}</q></> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
    </section>
  );
}
