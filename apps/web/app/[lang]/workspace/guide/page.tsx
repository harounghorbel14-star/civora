import { notFound, redirect } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { AGENTS, ALL_TENANTS, gatewayOf, sourcesOf } from '@/lib/guide-admin';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { guideAdmin, guideConsoleSession, guideMe } from '@/server/guide-console';
import { reindexGuideSource, resumeGuideAgent, stopGuideAgent, withdrawGuideSource } from './actions';
import { ConsoleNav, NoConsole } from './ConsoleNav';

/**
 * The Guide console (Phase 10 work package 8b, P10-D7; doc phase-10/09): the corpus's sources (editors: index again,
 * withdraw) and the model gateway (routes, the operator's switches, use), and the operator's stop of an agent without a
 * restart (work package 9b: any Guide role stops, an editor resumes). guide-ai decides who may see and do what; this
 * page offers each action only to the role guide-ai allows it to. Synthetic data and the drafts only.
 */
export default async function GuideConsole({ params, searchParams }: {
  params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const sp = await searchParams;
  const here = `/${lang}/workspace/guide`;
  const session = await guideConsoleSession(here);
  const { me, status } = await guideMe(session, here, sp.notice);
  // A call-centre agent (11a, P10-D11) has the hand-offs only: the Workspace's link to the console leads there.
  if (me && me.roles.length > 0 && me.roles.every((r) => r === 'guide-agent')) redirect(`/${lang}/workspace/guide/handoffs`);
  const editor = me?.roles.includes('guide-editor') ?? false;
  const corpus = editor ? await guideAdmin(session, '/v1/admin/corpus/sources', here) : null;
  const sources = corpus?.status === 200 ? sourcesOf(corpus.body) : null;
  const gw = me ? await guideAdmin(session, '/v1/admin/gateway', here) : null;
  const gateway = gw?.status === 200 ? gatewayOf(gw.body) : null;
  return (
    <section data-testid="gc-corpus-page">
      <h1>{t.t('gc.title')}</h1>
      <Notice t={t} notice={sp.notice} />
      <ConsoleNav t={t} lang={lang} here="corpus" me={me} />
      <p>{t.t('gc.intro')}</p>
      {!me ? <NoConsole t={t} status={status} here={here} /> : (
        <>
          <h2>{t.t('gc.corpus.title')}</h2>
          {!editor ? <p data-testid="gc-editors-only">{t.t('gc.corpus.editorsOnly')}</p>
            : !sources ? <p role="status" data-testid="gc-unavailable">{t.t('gc.unavailable')}</p>
            : (
              <>
                <p data-testid="gc-corpus-version" data-version={sources.corpusVersion}>{t.t('gc.corpus.version', { version: sources.corpusVersion })}</p>
                <p>{t.t('gc.withdraw.hint')}</p>
                {sources.sources.length === 0 ? <p>{t.t('gc.corpus.empty')}</p> : (
                  <table className="worklist" data-testid="gc-sources">
                    <caption className="visually-hidden">{t.t('gc.corpus.caption')}</caption>
                    <thead><tr>
                      <th scope="col">{t.t('gc.corpus.col.code')}</th><th scope="col">{t.t('gc.corpus.col.kind')}</th>
                      <th scope="col">{t.t('gc.corpus.col.review')}</th><th scope="col">{t.t('gc.corpus.col.status')}</th>
                      <th scope="col">{t.t('gc.corpus.col.chunks')}</th><th scope="col">{t.t('gc.corpus.col.indexed')}</th>
                      <th scope="col">{t.t('gc.corpus.col.actions')}</th>
                    </tr></thead>
                    <tbody>
                      {sources.sources.map((s) => (
                        <tr key={s.id} data-testid="gc-source" data-code={s.procedureCode} data-status={s.status} data-id={s.id}>
                          <th scope="row"><span dir="ltr">{s.procedureCode}</span>{s.procedureVersion !== null && <><br /><small>{t.t('gc.corpus.versionOf', { version: s.procedureVersion })}</small></>}</th>
                          <td>{t.t(`gc.kind.${s.kind}`)}</td>
                          <td>{t.t(`gc.review.${s.reviewStatus}`)}<br /><small>{t.t(`gc.served.${s.servedIn}`)}</small></td>
                          <td>
                            {t.t(`gc.status.${s.status}`)}
                            {s.withdrawal && <><br /><small data-testid="gc-withdrawal">{t.t('gc.withdrawn', { by: s.withdrawal.by, at: dateOf(s.withdrawal.at, lang, true), reason: s.withdrawal.reason })}</small></>}
                          </td>
                          <td>{s.chunks}</td>
                          <td>{s.indexedAt ? t.t('gc.corpus.indexedAt', { at: dateOf(s.indexedAt, lang, true), version: s.indexedCorpusVersion ?? '' }) : '—'}</td>
                          <td>
                            <form action={reindexGuideSource}>
                              <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={s.id} />
                              <button type="submit" data-testid="gc-reindex" aria-label={`${t.t('gc.reindex')} ${s.procedureCode}`}>{t.t('gc.reindex')}</button>
                            </form>
                            {s.status === 'active' && (
                              <form action={withdrawGuideSource} className="stack" data-testid="gc-withdraw-form">
                                <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={s.id} />
                                <label>{t.t('gc.withdraw.reason')} <span className="visually-hidden">{s.procedureCode}</span>
                                  <input name="reason" required minLength={3} maxLength={300} data-testid="gc-withdraw-reason" />
                                </label>
                                <button type="submit" data-testid="gc-withdraw" aria-label={`${t.t('gc.withdraw')} ${s.procedureCode}`}>{t.t('gc.withdraw')}</button>
                              </form>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </>
            )}

          <h2>{t.t('gc.gateway.title')}</h2>
          {!gateway ? <p role="status" data-testid="gc-gateway-unavailable">{t.t('gc.unavailable')}</p> : (
            <>
              <h3>{t.t('gc.gateway.routes')}</h3>
              {gateway.routes.length > 0 && gateway.routes.every((r) => !r.available) && <p data-testid="gc-none-loaded">{t.t('gc.gateway.noneLoaded')}</p>}
              {gateway.routes.length === 0 ? <p data-testid="gc-no-routes">{t.t('gc.gateway.noRoutes')}</p> : (
                <table className="worklist" data-testid="gc-routes">
                  <caption className="visually-hidden">{t.t('gc.gateway.routes')}</caption>
                  <thead><tr>
                    <th scope="col">{t.t('gc.gateway.col.route')}</th><th scope="col">{t.t('gc.gateway.col.task')}</th>
                    <th scope="col">{t.t('gc.gateway.col.location')}</th><th scope="col">{t.t('gc.gateway.col.model')}</th>
                    <th scope="col">{t.t('gc.gateway.col.loaded')}</th><th scope="col">{t.t('gc.gateway.col.approval')}</th>
                  </tr></thead>
                  <tbody>
                    {gateway.routes.map((r) => (
                      <tr key={r.id} data-testid="gc-route" data-route={r.id} data-available={r.available ? 'true' : 'false'}>
                        <th scope="row" dir="ltr">{r.id}</th><td dir="ltr">{r.task}</td>
                        <td>{['cell', 'in-country', 'foreign'].includes(r.location) ? t.t(`gc.location.${r.location}`) : r.location}</td>
                        <td><span dir="ltr">{r.model}</span>{r.modelStatus && <><br /><small>{t.t(`gc.model.${r.modelStatus}`)}</small></>}</td>
                        <td>{t.t(r.available ? 'gc.yes' : 'gc.no')}</td>
                        <td>{r.approval ? t.t('gc.gateway.approval', r.approval) : t.t('gc.gateway.noApproval')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <h3>{t.t('gc.gateway.switches')}</h3>
              <table className="worklist" data-testid="gc-switches">
                <caption className="visually-hidden">{t.t('gc.gateway.switches')}</caption>
                <thead><tr>
                  <th scope="col">{t.t('gc.gateway.col.agent')}</th><th scope="col">{t.t('gc.gateway.col.enabled')}</th><th scope="col">{t.t('gc.gateway.col.foreign')}</th>
                  <th scope="col">{t.t('gc.gateway.col.stopped')}</th><th scope="col">{t.t('gc.gateway.col.runs')}</th>
                </tr></thead>
                <tbody>
                  {gateway.switches.map((s) => (
                    <tr key={s.agent} data-testid="gc-switch" data-agent={s.agent} data-enabled={s.enabled ? 'true' : 'false'} data-stopped={s.stopped ? 'true' : 'false'} data-runs={s.runs ? 'true' : 'false'}>
                      <th scope="row" dir="ltr">{s.agent}</th><td>{t.t(s.enabled ? 'gc.yes' : 'gc.no')}</td><td>{t.t(s.foreignRoutes ? 'gc.yes' : 'gc.no')}</td>
                      <td>{t.t(s.stopped ? 'gc.yes' : 'gc.no')}</td><td>{t.t(s.runs ? 'gc.yes' : 'gc.no')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <h3 id="gc-stops-title">{t.t('gc.stops.title')}</h3>
              <p>{t.t('gc.stops.hint')}</p>
              {gateway.stops === null && <p role="alert" data-testid="gc-stops-unreadable">{t.t('gc.stops.unreadable')}</p>}
              {gateway.stops?.length === 0 && <p data-testid="gc-no-stops">{t.t('gc.stops.none')}</p>}
              {gateway.stops && gateway.stops.length > 0 && (
                <>
                  <table className="worklist" data-testid="gc-stops">
                    <caption className="visually-hidden">{t.t('gc.stops.inForce')}</caption>
                    <thead><tr>
                      <th scope="col">{t.t('gc.gateway.col.agent')}</th><th scope="col">{t.t('gc.stops.col.scope')}</th><th scope="col">{t.t('gc.stops.col.since')}</th>
                      <th scope="col">{t.t('gc.stops.col.by')}</th><th scope="col">{t.t('gc.stops.col.reason')}</th>
                      {editor && <th scope="col">{t.t('gc.corpus.col.actions')}</th>}
                    </tr></thead>
                    <tbody>
                      {gateway.stops.map((s) => (
                        <tr key={`${s.agent} ${s.tenant}`} data-testid="gc-stop" data-agent={s.agent} data-tenant={s.tenant}>
                          <th scope="row" dir="ltr">{s.agent}</th>
                          <td>{s.tenant === ALL_TENANTS ? t.t('gc.stops.cell') : <span dir="ltr">{s.tenant}</span>}</td>
                          <td>{dateOf(s.stoppedAt, lang, true)}</td><td dir="ltr">{s.stoppedBy}</td><td>{s.reason}</td>
                          {editor && (
                            <td>
                              <form action={resumeGuideAgent} className="stack" data-testid="gc-resume-form">
                                <input type="hidden" name="lang" value={lang} /><input type="hidden" name="agent" value={s.agent} /><input type="hidden" name="tenant" value={s.tenant} />
                                <label>{t.t('gc.stops.resumeReason')} <span className="visually-hidden">{s.agent}</span>
                                  <input name="reason" required minLength={3} maxLength={300} data-testid="gc-resume-reason" />
                                </label>
                                <button type="submit" data-testid="gc-resume" aria-label={`${t.t('gc.stops.resume')} ${s.agent}`}>{t.t('gc.stops.resume')}</button>
                              </form>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {!editor && <p data-testid="gc-editors-resume">{t.t('gc.stops.editorsResume')}</p>}
                </>
              )}
              {AGENTS.map((agent) => (
                <form key={agent} action={stopGuideAgent} className="stack" data-testid="gc-stop-form" data-agent={agent}>
                  <fieldset>
                    <legend>{t.t('gc.stops.stopTitle')} <span dir="ltr">{agent}</span></legend>
                    <input type="hidden" name="lang" value={lang} /><input type="hidden" name="agent" value={agent} />
                    <label>{t.t('gc.stops.reason')} <input name="reason" required minLength={3} maxLength={300} data-testid="gc-stop-reason" /></label>
                    <label>{t.t('gc.stops.tenant')} <input name="tenant" dir="ltr" maxLength={36} autoComplete="off" data-testid="gc-stop-tenant" /></label>
                    <button type="submit" data-testid="gc-stop">{t.t('gc.stops.stop', { agent })}</button>
                  </fieldset>
                </form>
              ))}
              <h4>{t.t('gc.stops.history')}</h4>
              {gateway.stopHistory === null ? <p role="status">{t.t('gc.stops.unreadable')}</p>
                : gateway.stopHistory.length === 0 ? <p data-testid="gc-no-stop-history">{t.t('gc.stops.noHistory')}</p> : (
                  <table className="worklist" data-testid="gc-stop-history">
                    <caption className="visually-hidden">{t.t('gc.stops.history')}</caption>
                    <thead><tr>
                      <th scope="col">{t.t('gc.stops.col.when')}</th><th scope="col">{t.t('gc.gateway.col.agent')}</th><th scope="col">{t.t('gc.stops.col.scope')}</th>
                      <th scope="col">{t.t('gc.stops.col.action')}</th><th scope="col">{t.t('gc.stops.col.by')}</th><th scope="col">{t.t('gc.stops.col.reason')}</th>
                    </tr></thead>
                    <tbody>
                      {gateway.stopHistory.map((e) => (
                        <tr key={e.id} data-testid="gc-stop-event" data-action={e.action} data-agent={e.agent}>
                          <th scope="row">{dateOf(e.at, lang, true)}</th><td dir="ltr">{e.agent}</td>
                          <td>{e.tenant === ALL_TENANTS ? t.t('gc.stops.cell') : <span dir="ltr">{e.tenant}</span>}</td>
                          <td>{t.t(`gc.stops.action.${e.action}`)}</td><td dir="ltr">{e.actor}</td><td>{e.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              <h3>{t.t('gc.gateway.usage')}</h3>
              {gateway.usage.length === 0 ? <p data-testid="gc-no-usage">{t.t('gc.gateway.noUsage')}</p> : (
                <table className="worklist" data-testid="gc-usage">
                  <caption className="visually-hidden">{t.t('gc.gateway.usage')}</caption>
                  <thead><tr>
                    <th scope="col">{t.t('gc.gateway.col.day')}</th><th scope="col">{t.t('gc.gateway.col.route')}</th><th scope="col">{t.t('gc.gateway.col.calls')}</th>
                    <th scope="col">{t.t('gc.gateway.col.refusals')}</th><th scope="col">{t.t('gc.gateway.col.tokens')}</th>
                  </tr></thead>
                  <tbody>
                    {gateway.usage.map((u) => (
                      <tr key={`${u.day} ${u.tenant} ${u.route} ${u.task}`}>
                        <th scope="row" dir="ltr">{u.day}</th><td dir="ltr">{u.route}</td><td>{u.calls}</td><td>{u.refusals}</td><td dir="ltr">{u.tokensIn} / {u.tokensOut}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
