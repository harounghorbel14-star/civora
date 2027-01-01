'use client';

import { useActionState } from 'react';
import type { NoticeView } from '@/lib/guide';
import { CardView, DIR, fill, LOCALE, ownSource, PieceView } from '../GuideChat';
import { explainNotice, type NoticeState } from './actions';

/**
 * The notice form and its explanation (Phase 10, work package 10b, P10-D9; doc phase-10/14). Texts come from the server
 * in the page's language; what guide-ai returns is shown in its own language and direction. It works without scripts:
 * the form posts and the page shows the explanation. Nothing of the notice is kept in the page after another is sent.
 */
type Text = Record<string, string>;

export function NoticeForm({ lang, text, canKeep, signInUrl, connectUrl, historyUrl }: {
  lang: 'ar' | 'fr' | 'en'; text: Text; canKeep: boolean; signInUrl: string | null; connectUrl: string; historyUrl: string | null;
}) {
  const [state, action, pending] = useActionState<NoticeState, FormData>(explainNotice, {});
  return (
    <div className="stack">
      {state.result && <NoticeResult r={state.result} lang={lang} text={text} historyUrl={historyUrl} />}
      <form action={action} className="stack" data-testid="gn-form" aria-busy={pending}>
        {state.result && <h2>{text['gn.another']}</h2>}
        {state.error && (
          <p className="notice notice-danger" role="alert" data-testid={`gn-error-${state.error}`}>
            {text[`gn.error.${state.error}`]}{state.error === 'connect' && <> <a href={connectUrl} data-testid="gn-connect">{text['gn.connectLink']}</a></>}
          </p>
        )}
        <label>{text['gn.label']}
          <textarea name="notice" rows={12} minLength={20} maxLength={6000} required defaultValue={state.error ? state.text ?? '' : ''} dir="auto"
            aria-describedby="gn-hint gn-privacy" data-testid="gn-notice" />
        </label>
        <p id="gn-hint" className="hint">{text['gn.hint']}</p>
        <p id="gn-privacy" className="hint">{text['gn.privacy']}</p>
        {canKeep ? (
          <>
            <label className="check"><input type="checkbox" name="keep" value="yes" aria-describedby="gn-keep-hint" data-testid="gn-keep" /> {text['gn.keep']}</label>
            <p id="gn-keep-hint" className="hint">{text['gn.keepHint']}</p>
          </>
        ) : signInUrl && <p className="hint" data-testid="gn-sign-in">{text['gn.signInToKeep']} <a href={signInUrl}>{text['gn.signInLink']}</a></p>}
        <button type="submit" disabled={pending} data-testid="gn-submit">{text['gn.submit']}</button>
        {pending && <p role="status" data-testid="gn-explaining">{text['gn.explaining']}</p>}
      </form>
    </div>
  );
}

function NoticeResult({ r, lang, text, historyUrl }: { r: NoticeView; lang: 'ar' | 'fr' | 'en'; text: Text; historyUrl: string | null }) {
  const ui = { lang: LOCALE[r.uiLanguage], dir: DIR[r.uiLanguage] };
  const id = 'gn';
  return (
    <article className="guide-exchange stack" aria-labelledby="gn-result" data-testid="gn-result" data-outcome={r.outcome} data-refusal={r.refusal ?? ''}
      data-mode={r.mode ?? ''} data-kept={r.kept ? 'yes' : 'no'}>
      <h2 id="gn-result">{text['gn.read']}</h2>
      {r.notices.map((n) => <p key={n} className="notice notice-warning" {...ui} data-testid="gn-guide-notice">{n}</p>)}
      <p className="hint">{text['gn.readHint']}</p>
      <blockquote dir="auto" style={{ whiteSpace: 'pre-wrap' }} data-testid="gn-read">{r.redactedNotice}</blockquote>
      {r.points.length > 0 && (
        <section aria-labelledby="gn-points" data-testid="gn-points">
          <h3 id="gn-points">{text['gn.points']}</h3>
          <p className="hint">{text['gn.pointsHint']}</p>
          <ul className="stack">
            {r.points.map((p, i) => (
              <li key={i} data-testid="gn-point">
                <q dir="auto">{p.text}</q> <span className="hint">({p.kinds.map((k) => text[`gn.kind.${k}`] ?? k).join(', ')})</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby="gn-explanation">
        <h3 id="gn-explanation">{text['gn.explanation']}</h3>
        <div className="guide-answer" lang={LOCALE[r.textLanguage]} dir={DIR[r.textLanguage]} data-testid="gn-answer">
          {r.paragraphs.map((pieces, i) => <p key={i}>{pieces.map((p, j) => <PieceView key={j} p={p} id={id} text={text} />)}</p>)}
        </div>
        {r.mode && <p className="hint">{text[`guide.mode.${r.mode}`]}</p>}
      </section>
      <p data-testid="gn-contact">{text['gn.contact']} <a href={`/${lang}/offices/`}>{text['guide.offices']}</a></p>
      {r.procedure && (
        <div className="card" data-testid="gn-procedure">
          <h4>{text['guide.procedure']}</h4>
          <CardView c={r.procedure} cardLang={r.cardLanguage} text={text} />
        </div>
      )}
      {r.suggestions.length > 0 && (
        <div data-testid="gn-suggestions">
          <h4>{text['guide.suggestions']}</h4>
          <ul className="guide-cards">{r.suggestions.map((c) => <li key={c.code} className="card"><CardView c={c} cardLang={r.cardLanguage} text={text} /></li>)}</ul>
        </div>
      )}
      {r.citations.length > 0 && (
        <div data-testid="gn-sources">
          <h4>{text['guide.sources']}</h4>
          <ul className="guide-sources">
            {r.citations.map((c, i) => (
              <li key={c.id} id={`${id}-${c.id}`} tabIndex={-1}>
                <p>{fill(text['guide.passage'], { n: i + 1, section: text[`guide.section.${c.section}`] ?? c.section })}</p>
                {r.mode === 'generated' && <blockquote lang={LOCALE[c.language]} dir={DIR[c.language]}>{c.text}</blockquote>}
                {c.sources.length > 0 && (
                  <p>{text['guide.officialSource']}{' '}
                    {c.sources.map((s, k) => <span key={s.url}>{k > 0 && ' · '}<a href={s.url} rel="noreferrer" {...ownSource(s.source)}>{s.source?.title ?? new URL(s.url).host}</a></span>)}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.notKept === 'history-off' && historyUrl && (
        <p className="notice notice-info" data-testid="gn-history-off">{text['gn.historyOff']} <a href={historyUrl}>{text['gn.historyLink']}</a></p>
      )}
      {r.kept && historyUrl && <p className="hint" data-testid="gn-kept"><a href={historyUrl}>{text['gn.historyLink']}</a></p>}
      <p className="hint" {...ui} data-testid="gn-disclaimer">{r.disclaimer}</p>
    </article>
  );
}
