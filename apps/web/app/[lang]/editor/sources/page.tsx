import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { sourcesOf } from '@/lib/editor';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config, core, requireSession } from '@/server/context';
import { addSource } from '../actions';

/**
 * The official sources the drafts cite (P5-DB4): a legal text with its official journal (JORT) reference, or an
 * official government page. Registered by the editors, read one by one (doc phase-5/00: nothing without a source).
 */
export default async function EditorSources({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang) || config().appMode !== 'editor') notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/editor/sources`;
  const session = await requireSession(here);
  const r = await core(session, '/v1/admin/sources', here);
  const sources = r.status === 200 ? sourcesOf(r.body) : null;
  return (
    <section data-testid="editor-sources">
      <p><a href={`/${lang}/editor`}>{t.t('editor.back')}</a></p>
      <h1>{t.t('editor.sources.title')}</h1>
      <Notice t={t} notice={notice} />
      <form action={addSource} data-testid="source-form" className="card">
        <h2>{t.t('editor.sources.add')}</h2>
        <input type="hidden" name="lang" value={lang} />
        <fieldset>
          <legend>{t.t('editor.sources.kind')}</legend>
          <label><input type="radio" name="kind" value="official-page" defaultChecked /> {t.t('editor.sources.kind.official-page')}</label>
          <label><input type="radio" name="kind" value="legal-text" /> {t.t('editor.sources.kind.legal-text')}</label>
        </fieldset>
        <label htmlFor="title">{t.t('editor.sources.titleField')}</label>
        <input id="title" name="title" required minLength={3} maxLength={400} dir="auto" data-testid="source-title" />
        <label htmlFor="publisher">{t.t('editor.sources.publisher')}</label>
        <input id="publisher" name="publisher" required minLength={2} maxLength={200} dir="auto" data-testid="source-publisher" />
        <label htmlFor="url">{t.t('editor.sources.url')}</label>
        <input id="url" name="url" type="url" required pattern="https://.+" maxLength={500} dir="ltr" data-testid="source-url" />
        <label htmlFor="jort">{t.t('editor.sources.jort')}</label>
        <input id="jort" name="jort_reference" maxLength={200} dir="auto" aria-describedby="jort-hint" />
        <p className="hint" id="jort-hint">{t.t('editor.sources.jortHint')}</p>
        <label htmlFor="language">{t.t('editor.sources.language')}</label>
        <select id="language" name="language" defaultValue="fr"><option value="ar">العربية</option><option value="fr">Français</option><option value="en">English</option></select>
        <label htmlFor="accessed">{t.t('editor.sources.accessed')}</label>
        <input id="accessed" name="accessed_on" type="date" required defaultValue={new Date().toISOString().slice(0, 10)} />
        <button type="submit" data-testid="source-add">{t.t('editor.sources.addButton')}</button>
      </form>
      {sources === null ? <p role="status">{t.t(r.status === 403 ? 'editor.notAllowed' : 'editor.unavailable')}</p>
        : sources.length === 0 ? <p>{t.t('editor.sources.none')}</p> : (
          <ul data-testid="sources">{sources.map((s) => <li key={s.id}><a href={s.url} rel="noreferrer" dir="auto">{s.title}</a> ({s.publisher}{s.jortReference ? `, ${s.jortReference}` : ''}), <span dir="ltr">{s.accessedOn}</span> — <code dir="ltr" data-testid="source-id">{s.id}</code></li>)}</ul>
        )}
    </section>
  );
}
