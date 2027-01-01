'use client';

import { useActionState, useEffect, useState } from 'react';
import type { GuideCard, GuideSource, GuideView, Piece } from '@/lib/guide';
import { ask, sendFeedback, type Exchange, type FeedbackState, type GuideState } from './actions';

/**
 * The Guide's conversation (Phase 10 work package 8; doc phase-10/08). Texts come from the server, already in the page's
 * language; the Guide's own words come from guide-ai in the question's language, each block marked with its language
 * and direction. It works without scripts: the form posts, and the page shows the latest answer. With scripts, the page
 * keeps the last five exchanges; none of them is sent back to the server.
 */
export const LOCALE = { ar: 'ar-TN', fr: 'fr-TN', en: 'en' } as const;
export const DIR = { ar: 'rtl', fr: 'ltr', en: 'ltr' } as const;
const KEPT = 5;

type Text = Record<string, string>;
export const fill = (template: string, vars: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

interface Log { reset?: string; items: Exchange[] }
function merge(log: Log, s: GuideState): Log {
  if (s.reset && s.reset !== log.reset) return { reset: s.reset, items: [] };
  if (s.latest && !log.items.some((e) => e.answer.messageId === s.latest!.answer.messageId)) return { reset: log.reset, items: [...log.items, s.latest].slice(-KEPT) };
  return log;
}

export function GuideChat({ lang, text, reasons }: { lang: 'ar' | 'fr' | 'en'; text: Text; reasons: string[] }) {
  const [state, action, pending] = useActionState<GuideState, FormData>(ask, {});
  const [log, setLog] = useState<Log>({ items: [] });
  useEffect(() => setLog((l) => merge(l, state)), [state]);
  const shown = merge(log, state).items;
  return (
    <div className="stack">
      {shown.length > 0 && (
        <section role="log" aria-labelledby="guide-log-title" className="guide-log" data-testid="guide-log">
          <h2 id="guide-log-title">{text['guide.conversation']}</h2>
          {shown.map((e) => <ExchangeView key={e.answer.messageId} e={e} lang={lang} text={text} reasons={reasons} />)}
          {state.kept && <p className="hint" data-testid="guide-kept">{text['gh.kept']} <a href={`/${lang}/guide/history`}>{text['gh.manage']}</a></p>}
        </section>
      )}
      <form action={action} className="stack" data-testid="guide-form" aria-busy={pending}>
        {state.error && <p className="notice notice-danger" role="alert" data-testid={`guide-error-${state.error}`}>{text[`guide.error.${state.error}`]}</p>}
        <label>{text['guide.question']}
          <textarea name="question" rows={3} minLength={2} maxLength={1000} required defaultValue={state.error ? state.question ?? '' : ''}
            aria-describedby="guide-hint guide-privacy" data-testid="guide-question" />
        </label>
        <p id="guide-hint" className="hint">{text['guide.hint']}</p>
        <p id="guide-privacy" className="hint">{text['guide.privacy']}</p>
        <button type="submit" name="intent" value="ask" disabled={pending} data-testid="guide-submit">{text['guide.submit']}</button>
        {pending && <p role="status" data-testid="guide-asking">{text['guide.asking']}</p>}
      </form>
      {shown.length > 0 && (
        <form action={action}>
          <input type="hidden" name="intent" value="new" />
          <button type="submit" className="secondary" disabled={pending} data-testid="guide-new">{text['guide.new']}</button>
        </form>
      )}
    </div>
  );
}

function ExchangeView({ e, lang, text, reasons }: { e: Exchange; lang: 'ar' | 'fr' | 'en'; text: Text; reasons: string[] }) {
  const a: GuideView = e.answer;
  const id = a.messageId;
  const ui = { lang: LOCALE[a.uiLanguage], dir: DIR[a.uiLanguage] };
  return (
    <article className="guide-exchange" aria-labelledby={`q-${id}`} data-testid="guide-exchange" data-outcome={a.outcome} data-refusal={a.refusal ?? ''} data-mode={a.mode ?? ''}>
      <h3 id={`q-${id}`}>{text['guide.you']}</h3>
      <p className="guide-question" dir="auto">{e.question}</p>
      <h4>{text['guide.answer']}</h4>
      {a.notices.map((n) => <p key={n} className="notice notice-warning" {...ui} data-testid="guide-notice">{n}</p>)}
      <div className="guide-answer" lang={LOCALE[a.textLanguage]} dir={DIR[a.textLanguage]} data-testid="guide-answer">
        {a.paragraphs.map((pieces, i) => <p key={i}>{pieces.map((p, j) => <PieceView key={j} p={p} id={id} text={text} />)}</p>)}
      </div>
      {a.mode && <p className="hint">{text[`guide.mode.${a.mode}`]}</p>}
      {a.outcome === 'refused' && (
        <p data-testid="guide-contact">{text['guide.contact']} <a href={`/${lang}/offices/`}>{text['guide.offices']}</a></p>
      )}
      {a.procedure && (
        <div className="card" data-testid="guide-procedure">
          <h5>{text['guide.procedure']}</h5>
          <CardView c={a.procedure} cardLang={a.cardLanguage} text={text} />
        </div>
      )}
      {a.suggestions.length > 0 && (
        <div data-testid="guide-suggestions">
          <h5>{text['guide.suggestions']}</h5>
          <ul className="guide-cards">{a.suggestions.map((c) => <li key={c.code} className="card"><CardView c={c} cardLang={a.cardLanguage} text={text} /></li>)}</ul>
        </div>
      )}
      {a.walkthrough.length > 0 && (
        <details>
          <summary>{text['guide.steps']}</summary>
          <ol lang={LOCALE[a.textLanguage]} dir={DIR[a.textLanguage]}>{a.walkthrough.map((w) => <li key={w.id}>{w.text}</li>)}</ol>
        </details>
      )}
      {a.citations.length > 0 && (
        <div data-testid="guide-sources">
          <h5>{text['guide.sources']}</h5>
          <ul className="guide-sources">
            {a.citations.map((c, i) => (
              <li key={c.id} id={`${id}-${c.id}`} tabIndex={-1}>
                <p>{fill(text['guide.passage'], { n: i + 1, section: text[`guide.section.${c.section}`] ?? c.section })}</p>
                {a.mode === 'generated' && <blockquote lang={LOCALE[c.language]} dir={DIR[c.language]}>{c.text}</blockquote>}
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
      <p className="hint" {...ui} data-testid="guide-answer-disclaimer">{a.disclaimer}</p>
      <Feedback messageId={id} text={text} reasons={reasons} />
    </article>
  );
}

/** A source's title in its own language when known; otherwise only its direction, from its first letters. */
export function ownSource(s: GuideSource | null): { lang?: string; dir: 'rtl' | 'ltr' | 'auto' } {
  return s?.language ? { lang: LOCALE[s.language], dir: DIR[s.language] } : { dir: 'auto' };
}
export function PieceView({ p, id, text }: { p: Piece; id: string; text: Text }) {
  if (p.kind === 'text') return <>{p.text}</>;
  return <> <a href={`#${id}-${p.id}`} className="guide-cite" aria-label={fill(text['guide.cite'], { n: p.n })} data-testid="guide-cite">[{p.n}]</a></>;
}

export function CardView({ c, cardLang, text }: { c: GuideCard; cardLang: 'ar' | 'fr'; text: Text }) {
  const own = { lang: LOCALE[cardLang], dir: DIR[cardLang] };
  return (
    <>
      <p><strong {...own}>{c.title}</strong>{c.draft && <> <span className="badge" data-testid="guide-card-draft">{text['guide.cardDraft']}</span></>}</p>
      {c.institution && <p>{text['guide.institution']} <span {...own}>{c.institution}</span></p>}
      <ul>
        {c.directoryUrl && <li><a href={c.directoryUrl}>{text['guide.directoryPage']}</a></li>}
        {c.onlineUrl && <li><a href={c.onlineUrl} rel="noreferrer">{text['guide.online']}</a></li>}
        {c.officialSources.map((s) => <li key={s.url}><span {...ownSource(s)}><a href={s.url} rel="noreferrer">{s.title}</a>{s.publisher && <span className="hint"> ({s.publisher})</span>}</span></li>)}
      </ul>
    </>
  );
}

function Feedback({ messageId, text, reasons }: { messageId: string; text: Text; reasons: string[] }) {
  const [state, action, pending] = useActionState<FeedbackState, FormData>(sendFeedback, { step: 'ask' });
  if (state.step === 'sent') return <p className="notice notice-success" role="status" data-testid="guide-feedback-sent">{text['guide.feedback.sent']}</p>;
  return (
    <form action={action} className="guide-feedback" data-testid="guide-feedback">
      <fieldset>
        <legend>{text['guide.feedback.legend']}</legend>
        {state.error && <p className="notice notice-danger" role="alert" data-testid="guide-feedback-error">{text['guide.feedback.error']}</p>}
        <input type="hidden" name="message" value={messageId} />
        <label>{text['guide.feedback.reason']}
          <select name="reason" defaultValue="" data-testid="guide-feedback-reason">
            <option value="">{text['guide.feedback.reason.none']}</option>
            {reasons.map((r) => <option key={r} value={r}>{text[`guide.feedback.reason.${r}`]}</option>)}
          </select>
        </label>
        <div className="actions">
          <button type="submit" name="rating" value="up" disabled={pending} data-testid="guide-feedback-up">{text['guide.feedback.up']}</button>
          <button type="submit" name="rating" value="down" className="secondary" disabled={pending} data-testid="guide-feedback-down">{text['guide.feedback.down']}</button>
        </div>
      </fieldset>
    </form>
  );
}
