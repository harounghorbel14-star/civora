import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { actionsFor, editorVersionOf, localised, qaOf, sourcesOf, UUID } from '@/lib/editor';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { config, core, requireSession, store } from '@/server/context';
import { versionAction } from '../../../../actions';

/**
 * One version for the editors (P5-D2; doc phase-5/07): its state and people, what is missing before review, the content
 * QA (P5-T1), the editorial log, the content (editable while it is a draft), and the next steps. The core decides each
 * step; approval is never offered to the version's author (four-eyes), and the core refuses it anyway.
 */
/** What the database says is missing before review (catalogue.completeness), in the page's language. */
const MISSING: Record<string, string> = {
  'no steps': 'editor.missing.noSteps', 'a cited source does not exist': 'editor.missing.badSource',
  'no last-verified date': 'editor.missing.noDate', 'last-verified date in the future': 'editor.missing.futureDate',
};

export default async function EditorVersionPage({ params, searchParams }: {
  params: Promise<{ lang: string; id: string; v: string }>;
  searchParams: Promise<Record<string, string | string[]>>;
}) {
  const { lang, id, v } = await params;
  if (!isLang(lang) || config().appMode !== 'editor' || !UUID.test(id) || !/^[0-9]{1,4}$/.test(v)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/editor/services/${id}/v/${v}`;
  const session = await requireSession(here);
  const [vr, qr, me, sr] = await Promise.all([
    core(session, `/v1/admin/services/${id}/versions/${v}`, here),
    core(session, `/v1/admin/services/${id}/versions/${v}/qa`, here),
    core<{ id?: string }>(session, '/v1/me', here),
    core(session, '/v1/admin/sources', here),
  ]);
  if (vr.status === 404) notFound();
  const ver = vr.status === 200 ? editorVersionOf(vr.body) : null;
  if (!ver) {
    return <section><h1>{t.t('editor.title')}</h1><p role="status">{t.t(vr.status === 403 ? 'editor.notAllowed' : 'editor.unavailable')}</p></section>;
  }
  const qa = qr.status === 200 ? qaOf(qr.body) : null;
  const myId = me.status === 200 && typeof me.body?.id === 'string' ? me.body.id : null;
  const sources = sr.status === 200 ? sourcesOf(sr.body) : [];
  const actions = actionsFor(ver, myId);
  // A draft the core refused is shown again once, as typed.
  const kept = session.editorDraft?.target === `${id}/${v}` ? session.editorDraft.text : null;
  if (kept !== null) store().update(session.id, { editorDraft: undefined });
  const who = (person: string) => (person === myId ? t.t('editor.you') : person.slice(0, 8));
  const hidden = <><input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={id} /><input type="hidden" name="v" value={ver.version} /></>;
  const blocks = qa?.findings.filter((f) => f.severity === 'block') ?? [];
  const reviews = qa?.findings.filter((f) => f.severity === 'review') ?? [];
  return (
    <section data-testid="editor-version" data-state={ver.state}>
      <p><a href={`/${lang}/editor`}>{t.t('editor.back')}</a></p>
      <h1><span dir="ltr">{ver.code}</span> — {localised(ver.draft.title, lang)}</h1>
      <Notice t={t} notice={notice} />
      <dl className="facts">
        <dt>{t.t('editor.col.version')}</dt><dd>{ver.version}</dd>
        <dt>{t.t('editor.col.state')}</dt><dd data-testid="version-state">{t.t(`editor.state.${ver.state}`)}</dd>
        <dt>{t.t('editor.author')}</dt><dd>{who(ver.author)}</dd>
        {ver.approvedBy && <><dt>{t.t('editor.approver')}</dt><dd>{who(ver.approvedBy)}</dd></>}
        <dt>{t.t('editor.published')}</dt><dd>{ver.publishedVersion ? t.t('editor.version.published', { version: ver.publishedVersion }) : t.t('editor.version.none')}</dd>
      </dl>

      {ver.missing.length > 0 && (
        <section aria-labelledby="missing"><h2 id="missing">{t.t('editor.missing.title')}</h2>
          <ul data-testid="missing">{ver.missing.map((m) => <li key={m}>{MISSING[m] ? t.t(MISSING[m]) : <span dir="ltr">{m}</span>}</li>)}</ul></section>
      )}

      <section aria-labelledby="qa"><h2 id="qa">{t.t('editor.qa.title')}</h2>
        {!qa ? <p role="status">{t.t('editor.unavailable')}</p> : (
          <>
            {blocks.length === 0 ? <p data-testid="qa-clear">{t.t('editor.qa.clear')}</p> : (
              <><h3>{t.t('editor.qa.block')}</h3><ul data-testid="qa-blocks">{blocks.map((f) => <li key={`${f.rule}-${f.where}`}><span dir="ltr">{f.rule}</span>: {qa.checklist.find((c) => c.rule === f.rule)?.text ?? ''} — <span dir="ltr">{f.where}</span></li>)}</ul></>
            )}
            {reviews.length > 0 && (
              <><h3>{t.t('editor.qa.review')}</h3><ul data-testid="qa-reviews">{reviews.map((f) => <li key={`${f.rule}-${f.where}`}><span dir="ltr">{f.rule}</span>: {qa.checklist.find((c) => c.rule === f.rule)?.text ?? ''} — <span dir="ltr">{f.where}</span></li>)}</ul></>
            )}
            <details><summary>{t.t('editor.qa.checklist')}</summary>
              <ul lang="en" dir="ltr">{qa.checklist.map((c) => <li key={c.rule}>{c.rule} ({c.severity}): {c.text}</li>)}</ul></details>
          </>
        )}
      </section>

      <section aria-labelledby="log"><h2 id="log">{t.t('editor.log.title')}</h2>
        {ver.reviews.length === 0 ? <p>{t.t('editor.log.empty')}</p> : (
          <ol data-testid="review-log">{ver.reviews.map((r, i) => <li key={i}>{t.t(`editor.decision.${r.decision}`)} — {who(r.reviewer)} — <time dateTime={r.at}>{r.at.slice(0, 16).replace('T', ' ')}</time>{r.comment ? <>: <q>{r.comment}</q></> : null}</li>)}</ol>
        )}
      </section>

      <section aria-labelledby="content"><h2 id="content">{t.t('editor.draft.title')}</h2>
        {actions.includes('save') ? (
          <form action={versionAction} data-testid="draft-form">
            {hidden}<input type="hidden" name="action" value="save" />
            <label htmlFor="draft">{t.t('editor.draft.label')}</label>
            <p className="hint" id="draft-hint">{t.t('editor.draft.help')}</p>
            <textarea id="draft" name="draft" rows={24} dir="auto" spellCheck={false} aria-describedby="draft-hint" defaultValue={kept ?? JSON.stringify(ver.draft, null, 2)} data-testid="draft-text" />
            <button type="submit" data-testid="action-save">{t.t('editor.action.save')}</button>
          </form>
        ) : (
          <><p>{t.t('editor.draft.readOnly')}</p><pre dir="auto" data-testid="draft-read">{JSON.stringify(ver.draft, null, 2)}</pre></>
        )}
      </section>

      {actions.filter((a) => a !== 'save').length > 0 && (
        <section aria-labelledby="next"><h2 id="next">{t.t('editor.next')}</h2>
          {actions.filter((a) => a !== 'save').map((a) => (
            <form key={a} action={versionAction} className="card" data-testid={`form-${a}`}>
              {hidden}<input type="hidden" name="action" value={a} />
              {a === 'request-changes' && <><label htmlFor="comment">{t.t('editor.comment.label')}</label><textarea id="comment" name="comment" rows={3} minLength={3} maxLength={2000} required data-testid="comment" /></>}
              {a === 'approve' && <>
                <p className="hint">{t.t('editor.approve.hint')}</p>
                <fieldset data-testid="attestation"><legend>{t.t('editor.attest.legend')}</legend>
                  {(['sources', 'legal', 'findings'] as const).map((k) => (
                    <div key={k}><input type="checkbox" id={`attest-${k}`} name={`attest-${k}`} value="yes" required data-testid={`attest-${k}`} /> <label htmlFor={`attest-${k}`}>{t.t(`editor.attest.${k}`)}</label></div>
                  ))}
                  <label htmlFor="attest-note">{t.t('editor.attest.note')}</label>
                  <textarea id="attest-note" name="attest-note" rows={3} minLength={10} maxLength={2000} required dir="auto" data-testid="attest-note" />
                </fieldset>
              </>}
              <button type="submit" className={a === 'request-changes' ? 'secondary' : undefined} data-testid={`action-${a}`}>{t.t(`editor.action.${a}`)}</button>
            </form>
          ))}
        </section>
      )}

      {actions.includes('save') && (
        <section aria-labelledby="sources"><h2 id="sources">{t.t('editor.sources.title')}</h2>
          <p>{t.t('editor.sources.help')}</p>
          {sources.length === 0 ? <p>{t.t('editor.sources.none')}</p> : (
            <ul data-testid="sources">{sources.map((s) => <li key={s.id}><code dir="ltr">{s.id}</code> — {s.title} ({s.publisher}{s.jortReference ? `, ${s.jortReference}` : ''}), <span dir="ltr">{s.accessedOn}</span></li>)}</ul>
          )}
        </section>
      )}
    </section>
  );
}
