import type { Translator } from '@civora/i18n';
import { askAssistant, reviewAssistant } from '@/app/[lang]/workspace/actions';
import { type CaseDocument, type CaseTypeDef, localised, type StaffCase } from '@/lib/cases';
import { detailReasons, type Draft, type Drafts, failureKey, fieldKey, latestDrafts, reasonKey, typeKey, verdictsFor } from '@/lib/drafts';
import { type Lang, LOCALES } from '@/lib/locales';

const when = (at: string, lang: Lang) => new Intl.DateTimeFormat(LOCALES[lang], { dateStyle: 'long', timeZone: 'Africa/Tunis' }).format(new Date(at));

/**
 * The Workspace assistant on a request's documents (Phase 10 work package 12d, P10-WAI; doc phase-10/16 §10). It is
 * called a program everywhere, never a colleague. Nothing is chosen for the officer: every detail needs their own
 * check against the document, whatever the assistant "agreed" on. Plain forms: it works without scripts.
 */
export function AssistantDrafts({ t, lang, c, ct, drafts, here }: { t: Translator; lang: Lang; c: StaffCase; ct: CaseTypeDef | undefined; drafts: Drafts | null; here: string }) {
  if (!drafts) return <p className="hint" role="status" data-testid="ws-draft-unavailable">{t.t('ws.draft.unavailable')}</p>;
  // An institution without the assistant sees nothing of it.
  if ((!drafts.available && drafts.drafts.length === 0) || c.documents.length === 0) return null;
  const latest = latestDrafts(drafts);
  const label = (d: CaseDocument) => localised(ct?.documents.find((x) => x.code === d.documentCode)?.label ?? c.checklist.items.find((i) => i.code === d.documentCode)?.label, lang) || d.documentCode;
  const hidden = (<><input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={c.id} /><input type="hidden" name="version" value={c.version} /></>);
  return (
    <section data-testid="ws-drafts" data-available={drafts.available} aria-labelledby="ws-drafts-title">
      <h2 id="ws-drafts-title">{t.t('ws.draft.title')}</h2>
      <p>{t.t('ws.draft.intro')}</p>
      <p className="notice notice-info">{t.t('ws.draft.synthetic')}</p>
      {!drafts.available ? <p data-testid="ws-draft-off">{t.t('ws.draft.off')}</p> : !drafts.canRequest ? <p className="hint" data-testid="ws-draft-not-yours">{t.t('ws.draft.onlyOfficer')}</p> : null}
      {c.documents.map((d) => {
        const x = latest.get(d.id);
        const file = `/case-documents/${c.id}/${d.id}?lang=${lang}`;
        const busy = x?.state === 'requested' || x?.state === 'proposed';
        return (
          <div key={d.id} data-testid={`ws-draft-${d.documentCode}`} data-document={d.id} data-state={x?.state ?? 'none'}>
            <h3>{label(d)}{d.fileName ? <> (<bdi>{d.fileName}</bdi>)</> : null}</h3>
            {x?.state === 'requested' ? (
              <p role="status">{t.t('ws.draft.waiting')}{' '}<a href={here} data-testid="ws-draft-reload">{t.t('ws.draft.reload')}</a></p>
            ) : x?.state === 'failed' ? <p data-testid="ws-draft-failed" data-failure={x.failure ?? ''}>{t.t('ws.draft.failed', { reason: t.t(failureKey(x.failure)) })}</p>
              : x?.state === 'accepted' || x?.state === 'rejected' ? <p data-testid="ws-draft-done">{t.t(`ws.draft.${x.state}`)}</p>
                : x?.state === 'proposed' ? <Proposal t={t} lang={lang} x={x} file={file} canReview={drafts.canReview} hidden={hidden} /> : null}
            {drafts.available && drafts.canRequest && !busy ? (d.mediaType === 'application/pdf' ? (
              <form action={askAssistant}>{hidden}<input type="hidden" name="documentId" value={d.id} />
                <button type="submit" className="secondary" data-testid={`ws-draft-ask-${d.documentCode}`}>{t.t('ws.draft.ask')}</button>
              </form>
            ) : <p className="hint">{t.t('ws.draft.pdfOnly')}</p>) : null}
          </div>
        );
      })}
    </section>
  );
}

function Proposal({ t, lang, x, file, canReview, hidden }: { t: Translator; lang: Lang; x: Draft; file: string; canReview: boolean; hidden: React.ReactNode }) {
  const p = x.proposal!;
  const table = (
    <table className="worklist">
      <caption className="visually-hidden">{t.t('ws.draft.review')}</caption>
      <thead><tr><th scope="col">{t.t('ws.draft.col.detail')}</th><th scope="col">{t.t('ws.draft.col.read')}</th><th scope="col">{t.t('ws.draft.col.look')}</th>
        {canReview ? <th scope="col">{t.t('ws.draft.col.verdict')}</th> : null}</tr></thead>
      <tbody>
        {p.fields.map((f) => (
          <tr key={f.name} data-testid={`ws-draft-field-${f.name}`} data-level={f.level}>
            <th scope="row">{t.t(fieldKey(f.name))}</th>
            <td>{f.value !== null ? <bdi data-testid="ws-draft-value">{f.value}</bdi> : f.candidates.length ? (
              <>{t.t('ws.draft.candidates')}<ul className="draft-list">{f.candidates.map((v) => <li key={v}><bdi>{v}</bdi></li>)}</ul></>
            ) : t.t('ws.draft.none')}</td>
            <td>{f.level === 'agreed' && f.reasons.length === 0 ? t.t('ws.draft.agreed') : (
              <ul className="draft-list">{[...new Set(detailReasons(p, f).map((r) => t.t(reasonKey(r))))].map((r) => <li key={r}>{r}</li>)}</ul>
            )}</td>
            {canReview ? (
              <td>
                <input type="hidden" name="field" value={f.name} />
                <fieldset className="draft-verdict">
                  <legend className="visually-hidden">{t.t('ws.draft.verdict', { detail: t.t(fieldKey(f.name)) })}</legend>
                  {verdictsFor(f).map((v) => (
                    <label key={v} className="check"><input type="radio" name={`verdict-${f.name}`} value={v} required data-testid={`ws-draft-${f.name}-${v}`} /><span>{t.t(`ws.draft.verdict.${v}`)}</span></label>
                  ))}
                </fieldset>
              </td>
            ) : null}
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <div data-testid="ws-draft-proposal">
      <h4>{t.t('ws.draft.review')}</h4>
      {p.instructionsSuspected ? <p className="notice notice-danger" role="alert" data-testid="ws-draft-instructions">{t.t('ws.draft.instructions')}</p> : null}
      <p className="notice notice-warning" data-testid="ws-draft-compare">{t.t('ws.draft.compare')}</p>
      <p><a href={file} download>{t.t('ws.draft.open')}</a></p>
      <p data-testid="ws-draft-kind" data-kind={p.type}>{t.t('ws.draft.kind', { type: t.t(typeKey(p.type)) })}</p>
      {p.typeLevel === 'check' ? <p className="hint" data-testid="ws-draft-kind-check">{t.t('ws.draft.kindCheck')}</p> : null}
      {p.fields.length === 0 ? <p>{t.t('ws.draft.nothing')}</p> : null}
      {canReview ? (
        <form action={reviewAssistant} data-testid="ws-draft-form">{hidden}<input type="hidden" name="draftId" value={x.id} />
          {p.fields.length ? table : null}
          <p className="hint">{t.t('ws.draft.deleted')} {t.t('ws.draft.until', { date: when(x.expiresAt, lang) })}</p>
          <p className="row">
            {p.fields.length ? <button type="submit" name="do" value="review" data-testid="ws-draft-submit">{t.t('ws.draft.submit')}</button> : null}{' '}
            <button type="submit" name="do" value="aside" formNoValidate className="secondary" data-testid="ws-draft-aside">{t.t('ws.draft.aside')}</button>
          </p>
        </form>
      ) : p.fields.length ? table : null}
    </div>
  );
}
