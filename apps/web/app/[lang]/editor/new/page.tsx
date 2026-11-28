import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { draftTemplate, sourcesOf } from '@/lib/editor';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config, core, requireSession, store } from '@/server/context';
import { createService } from '../actions';

/** A new procedure with its first draft (P5-D2): its code, page address and category, and the content as the API takes it. */
export default async function EditorNew({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang) || config().appMode !== 'editor') notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/editor/new`;
  const session = await requireSession(here);
  const sr = await core(session, '/v1/admin/sources', here);
  const sources = sr.status === 200 ? sourcesOf(sr.body) : [];
  const kept = session.editorDraft?.target === 'new' ? session.editorDraft.text : null;
  if (kept !== null) store().update(session.id, { editorDraft: undefined });
  return (
    <section data-testid="editor-new-page">
      <p><a href={`/${lang}/editor`}>{t.t('editor.back')}</a></p>
      <h1>{t.t('editor.newService.title')}</h1>
      <Notice t={t} notice={notice} />
      <form action={createService} data-testid="new-form">
        <input type="hidden" name="lang" value={lang} />
        <label htmlFor="code">{t.t('editor.newService.code')}</label>
        <input id="code" name="code" required pattern="TN-[A-Z]{3}-[0-9]{3}" dir="ltr" autoComplete="off" aria-describedby="code-hint" data-testid="new-code" />
        <p className="hint" id="code-hint">{t.t('editor.newService.codeHint')}</p>
        <label htmlFor="slug">{t.t('editor.newService.slug')}</label>
        <input id="slug" name="slug" required pattern="[a-z0-9][a-z0-9\-]{2,80}" dir="ltr" autoComplete="off" aria-describedby="slug-hint" data-testid="new-slug" />
        <p className="hint" id="slug-hint">{t.t('editor.newService.slugHint')}</p>
        <label htmlFor="category">{t.t('editor.newService.category')}</label>
        <input id="category" name="category" required pattern="[a-z][a-z\-]{2,40}" dir="ltr" autoComplete="off" data-testid="new-category" />
        <label htmlFor="draft">{t.t('editor.draft.label')}</label>
        <p className="hint" id="draft-hint">{t.t('editor.draft.help')}</p>
        <textarea id="draft" name="draft" rows={24} dir="auto" spellCheck={false} aria-describedby="draft-hint" data-testid="draft-text"
          defaultValue={kept ?? JSON.stringify(draftTemplate(new Date().toISOString().slice(0, 10)), null, 2)} />
        <button type="submit" data-testid="new-create">{t.t('editor.newService.create')}</button>
      </form>
      <section aria-labelledby="sources"><h2 id="sources">{t.t('editor.sources.title')}</h2>
        <p>{t.t('editor.sources.help')}</p>
        {sources.length === 0 ? <p>{t.t('editor.sources.none')}</p> : (
          <ul>{sources.map((s) => <li key={s.id}><code dir="ltr">{s.id}</code> — {s.title} ({s.publisher}{s.jortReference ? `, ${s.jortReference}` : ''}), <span dir="ltr">{s.accessedOn}</span></li>)}</ul>
        )}
      </section>
    </section>
  );
}
