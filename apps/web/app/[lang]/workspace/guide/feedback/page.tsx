import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { queueOf, queueQuery, REVIEWS } from '@/lib/guide-admin';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { guideAdmin, guideConsoleSession, guideMe } from '@/server/guide-console';
import { reviewGuideFeedback } from '../actions';
import { ConsoleNav, NoConsole } from '../ConsoleNav';

const REASONS = ['wrong', 'incomplete', 'unclear', 'not-cited', 'out-of-date', 'other'];

/**
 * The review queue (Phase 10 work package 8b, P10-D7, §8.6 step 6): what people said about the Guide's answers, with
 * the question as stored (redacted) and the answer's record. Evaluators and editors mark an item reviewed; editors
 * mark it corrected once the corpus was corrected where the content lives (the directory's editors). Nothing here
 * names the person who asked: the guide store has no account or address.
 */
export default async function GuideFeedback({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const q = queueQuery(sp);
  const page = `/${lang}/workspace/guide/feedback`;
  const filter = { review: q.review, rating: q.rating };
  const here = `${page}?${new URLSearchParams(filter)}`;
  const session = await guideConsoleSession(here);
  const { me, status } = await guideMe(session, here, sp.notice);
  const r = me ? await guideAdmin(session, `/v1/admin/feedback?${new URLSearchParams({ ...filter, limit: '20', ...(q.after ? { after: q.after } : {}) })}`, here) : null;
  const queue = r?.status === 200 ? queueOf(r.body) : null;
  const editor = me?.roles.includes('guide-editor') ?? false;
  const num = (v: number) => new Intl.NumberFormat(LOCALES[lang], { maximumFractionDigits: 3 }).format(v);
  const kinds = (c: Record<string, number>) => Object.entries(c).map(([k, n]) => `${k} ×${n}`).join(', ');
  return (
    <section data-testid="gc-feedback-page">
      <h1>{t.t('gc.fb.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <ConsoleNav t={t} lang={lang} here="feedback" me={me} />
      <p>{t.t('gc.fb.intro')}</p>
      {!me ? <NoConsole t={t} status={status} here={here} /> : r?.status === 403 ? <NoConsole t={t} status={403} here={here} /> : (
        <>
          <form method="get" action={page} data-testid="gc-fb-filter">
            <fieldset>
              <legend>{t.t('gc.fb.filter')}</legend>
              <p className="row">
                <label>{t.t('gc.fb.filter.review')} <select name="review" defaultValue={q.review} data-testid="gc-fb-review">
                  {[...REVIEWS, 'all'].map((v) => <option key={v} value={v}>{t.t(`gc.review.${v}`)}</option>)}
                </select></label>
                <label>{t.t('gc.fb.filter.rating')} <select name="rating" defaultValue={q.rating} data-testid="gc-fb-rating">
                  {['up', 'down', 'all'].map((v) => <option key={v} value={v}>{t.t(`gc.rating.${v}`)}</option>)}
                </select></label>
                <button type="submit" data-testid="gc-fb-show">{t.t('gc.fb.filter.show')}</button>
              </p>
            </fieldset>
          </form>
          {!queue ? <p role="status" data-testid="gc-unavailable">{t.t('gc.unavailable')}</p> : (
            <>
              <p data-testid="gc-fb-counts" data-new={queue.counts.new} data-reviewed={queue.counts.reviewed} data-corrected={queue.counts.corrected}>
                {t.t('gc.fb.counts', queue.counts)}
              </p>
              {queue.items.length === 0 ? <p data-testid="gc-fb-empty">{t.t('gc.fb.empty')}</p> : (
                <ol className="stack" data-testid="gc-fb-items" style={{ listStyle: 'none', padding: 0 }}>
                  {queue.items.map((i) => {
                    const m = i.message;
                    const headingId = `fb-${i.id}`;
                    return (
                      <li key={i.id}>
                        <article aria-labelledby={headingId} data-testid="gc-fb-item" data-id={i.id} data-review={i.review} data-rating={i.rating}>
                          <h2 id={headingId}>{t.t('gc.fb.item', { at: dateOf(i.createdAt, lang, true) })}</h2>
                          <p>
                            {t.t('gc.fb.rating', { rating: t.t(`gc.rating.${i.rating}`) })}
                            {i.reason && <> · {t.t('gc.fb.reason', { reason: REASONS.includes(i.reason) ? t.t(`gc.reason.${i.reason}`) : i.reason })}</>}
                          </p>
                          {i.comment && <><h3>{t.t('gc.fb.comment')}</h3><p dir="auto" data-testid="gc-fb-comment">{i.comment}</p></>}
                          <h3>{t.t('gc.fb.question')}</h3>
                          <p dir="auto" data-testid="gc-fb-question">{m.question}</p>
                          {Object.keys(m.redacted).length > 0 && <p data-testid="gc-fb-redacted"><small dir="ltr">{t.t('gc.fb.redacted', { kinds: kinds(m.redacted) })}</small></p>}
                          <h3>{t.t('gc.fb.answer')}</h3>
                          {m.outcome === 'refused' && <p data-testid="gc-fb-refused">{t.t('gc.fb.refused', { refusal: m.refusal ?? '—' })}</p>}
                          {m.answer ? <p dir="auto" style={{ whiteSpace: 'pre-line' }} data-testid="gc-fb-answer">{m.answer}</p> : <p>{t.t('gc.fb.noAnswer')}</p>}
                          <p><small>
                            {t.t('gc.fb.details', { language: m.language, mode: t.t(`gc.fb.mode.${m.mode ?? 'none'}`), confidence: num(m.confidence), version: m.corpusVersion })}
                            {m.draft && <> {t.t('gc.fb.draft')}</>}
                          </small></p>
                          {m.procedures.length > 0 && <p><small dir="ltr">{t.t('gc.fb.procedures', { codes: m.procedures.join(', ') })}</small></p>}
                          <p><small>{t.t('gc.fb.citations', { n: m.citations.length })}</small></p>
                          {(m.modelSha256 || m.template) && <p><small dir="ltr">{t.t('gc.fb.model', { sha: m.modelSha256 ? m.modelSha256.slice(0, 12) : '—', template: m.template ?? '—' })}</small></p>}
                          {Object.keys(m.checkFailures).length > 0 && <p><small dir="ltr">{t.t('gc.fb.checks', { failures: kinds(m.checkFailures) })}</small></p>}
                          {i.review !== 'new' && i.reviewedBy && i.reviewedAt && (
                            <p data-testid="gc-fb-reviewed">
                              {t.t('gc.fb.reviewedBy', { review: t.t(`gc.review.${i.review}`), by: i.reviewedBy, at: dateOf(i.reviewedAt, lang, true) })}
                              {i.reviewNote && <><br />{t.t('gc.fb.note', { note: i.reviewNote })}</>}
                            </p>
                          )}
                          <form action={reviewGuideFeedback} className="stack" data-testid="gc-fb-review-form">
                            <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={i.id} />
                            <input type="hidden" name="show" value={q.review} /><input type="hidden" name="showRating" value={q.rating} />
                            <fieldset>
                              <legend>{t.t('gc.fb.review')}</legend>
                              <p><label><input type="radio" name="review" value="reviewed" required defaultChecked={!editor} data-testid="gc-fb-reviewed-radio" /> {t.t('gc.fb.review.reviewed')}</label></p>
                              {editor && <p><label><input type="radio" name="review" value="corrected" data-testid="gc-fb-corrected-radio" /> {t.t('gc.fb.review.corrected')}</label></p>}
                              <label>{t.t('gc.fb.review.note')}
                                <textarea name="note" maxLength={600} rows={2} dir="auto" data-testid="gc-fb-note" />
                              </label>
                              <p><button type="submit" data-testid="gc-fb-submit">{t.t('gc.fb.review.submit')}</button></p>
                            </fieldset>
                          </form>
                        </article>
                      </li>
                    );
                  })}
                </ol>
              )}
              <p className="row">
                {queue.next && <a href={`${page}?${new URLSearchParams({ ...filter, after: queue.next })}`} data-testid="gc-fb-older">{t.t('gc.fb.older')}</a>}
                {q.after && <a href={`${page}?${new URLSearchParams(filter)}`} data-testid="gc-fb-newest">{t.t('gc.fb.newest')}</a>}
              </p>
            </>
          )}
        </>
      )}
    </section>
  );
}
