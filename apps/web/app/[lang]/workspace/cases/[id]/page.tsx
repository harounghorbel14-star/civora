import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import { AssistantDrafts } from '@/components/AssistantDrafts';
import { Notice } from '@/components/Notice';
import { RequestReads } from '@/components/RequestReads';
import { fileSize, historyLine, intakeLines, localised, readsOf, shortId, staffCaseOf, statusKey, UUID } from '@/lib/cases';
import { draftsOf } from '@/lib/drafts';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { casePaymentsOf, eventKey, feeStatusKey, formatMoney, intentStateKey, REFUND_REASONS, refundReasonKey, refundStateKey, sourceKey } from '@/lib/payments';
import { core } from '@/server/context';
import { caseTypes, dateOf, deadlineOf, officeNames, workspaceSession } from '@/server/cases';
import { assignCase, claimCase, decideRefund, recordStep, requestRefund } from '../../actions';

/**
 * One request as its office sees it (P6-D1): what the applicant entered (labelled from the country pack), the documents
 * against the checklist, the deadline, the audited history, and the steps the core says this member of staff may take
 * now (take it, give it to a member of the office, or a step of the workflow with its reason and an internal note).
 * Phase 8 (week 3): the case's fees and every change of its payments with its source (Cedar payment:view). Week 4
 * (P8-F3): every charge with its refunds; a supervisor may start a refund (Cedar payment:refund) and another approve it
 * (payment:refund-approve, four eyes). SIMULATED provider only.
 */
export default async function StaffCasePage({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/workspace/cases/${id}`;
  const session = await workspaceSession(lang, here);
  const [r, me, types, offices, p, dr, rd] = await Promise.all([
    core(session, `/v1/cases/${id}`, here), core<{ id?: string }>(session, '/v1/me', here), caseTypes(session, here), officeNames(session, here),
    core(session, `/v1/cases/${id}/payments`, here), core(session, `/v1/workspace/cases/${id}/drafts`, here).catch(() => null),
    core(session, `/v1/cases/${id}/reads`, here).catch(() => null),
  ]);
  const c = r.status === 200 ? staffCaseOf(r.body) : null;
  if (!c) {
    return (
      <section data-testid="ws-case-missing">
        <h1>{t.t('ws.queue.title')}</h1>
        <Notice t={t} notice={notice} />
        <p role="status">{t.t(r.status === 404 ? 'ws.notice.notFound' : 'ws.unavailable')}</p>
        <p><a href={`/${lang}/workspace`}>{t.t('ws.case.back')}</a></p>
      </section>
    );
  }
  const myId = me.status === 200 && typeof me.body?.id === 'string' ? me.body.id : null;
  const ct = types.get(c.caseType);
  const deadline = deadlineOf(c.sla, lang);
  const members = c.canAssign && c.officeId
    ? await core<{ personId: string; role: string }[]>(session, `/v1/org/units/${c.officeId}/members`, here).catch(() => null) : null;
  const memberList = members?.status === 200 && Array.isArray(members.body) ? members.body.filter((m) => UUID.test(m.personId)) : null;
  const handler = c.assignee ? (c.assignee === myId ? t.t('ws.handler.you') : t.t('ws.handler.colleague', { id: shortId(c.assignee) })) : t.t('ws.handler.none');
  const hidden = (<><input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={c.id} /><input type="hidden" name="version" value={c.version} /></>);
  const sep = lang === 'ar' ? '، ' : ', ';
  const pay = p.status === 200 ? casePaymentsOf(p.body) : null;
  const money = (amount: number) => (pay ? formatMoney(amount, pay.currency, pay.minorUnits, lang) : '');
  const feeName = (code: string) => localised(pay?.fees.find((f) => f.code === code)?.label, lang) || code;
  const decimal = (amount: number) => (pay ? (amount / 10 ** pay.minorUnits).toFixed(pay.minorUnits) : '');
  return (
    <section data-testid="ws-case" data-state={c.state} data-version={c.version}>
      <p><a href={`/${lang}/workspace`}>{t.t('ws.case.back')}</a></p>
      <h1>{localised(c.title, lang) || c.caseType} <span dir="ltr" data-testid="ws-case-reference">{c.reference}</span></h1>
      <Notice t={t} notice={notice} />
      {notice === 'stepUp' ? (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      ) : null}
      {ct?.status === 'synthetic-development-only' ? <p className="notice notice-info">{t.t('ws.synthetic')}</p> : null}
      {!c.chainIntact ? <p className="notice notice-danger" role="alert" data-testid="ws-chain-broken">{t.t('ws.case.chainBroken')}</p> : null}

      <h2>{t.t('ws.case.summary')}</h2>
      <dl className="summary">
        <dt>{t.t('ws.case.state')}</dt><dd data-testid="ws-case-state">{localised(c.stateLabel, lang) || c.state}</dd>
        <dt>{t.t('ws.case.publicStatus')}</dt><dd>{t.t(statusKey(c.publicStatus))}</dd>
        <dt>{t.t('ws.case.office')}</dt><dd>{localised(offices.get(c.officeId ?? ''), lang)}</dd>
        <dt>{t.t('ws.case.jurisdiction')}</dt><dd dir="ltr">{c.jurisdiction}</dd>
        <dt>{t.t('ws.case.submitted')}</dt><dd><time dateTime={c.submittedAt}>{dateOf(c.submittedAt, lang, true)}</time></dd>
        <dt>{t.t('ws.case.handler')}</dt><dd data-testid="ws-case-handler">{handler}</dd>
        <dt>{t.t('ws.case.deadline')}</dt>
        <dd data-deadline={deadline.tone}>{t.t(deadline.key, { date: deadline.date })}{c.sla.escalatedAt ? <> ({t.t('ws.deadline.escalated')})</> : null}
          {!c.sla.calendarVerified && c.sla.dueAt ? <><br /><span className="hint">{t.t('ws.deadline.unverified')}</span></> : null}</dd>
        <dt>{t.t('ws.case.rules')}</dt><dd dir="ltr">{t.t('ws.case.rulesValue', { version: c.caseTypeVersion, digest: c.packDigest.slice(0, 12) })}</dd>
      </dl>
      {c.chainIntact ? <p className="hint">{t.t('ws.case.chainIntact')}</p> : null}

      <h2>{t.t('ws.case.actions')}</h2>
      {c.closedAt ? <p data-testid="ws-case-closed">{t.t('ws.case.closed')}</p> : null}
      {!c.caseTypeCurrent ? <p className="notice notice-warning">{t.t('ws.case.oldVersion')}</p> : null}
      {c.canClaim ? (
        <form action={claimCase}>{hidden}<button type="submit" data-testid="ws-claim">{t.t('ws.case.claim')}</button></form>
      ) : null}
      {c.canAssign ? (memberList ? (
        <form action={assignCase} className="row">{hidden}
          <label>{t.t('ws.case.assign')}{' '}
            <select name="assignee" required data-testid="ws-assignee">
              {memberList.map((m) => <option key={m.personId} value={m.personId} data-role={m.role}>{t.t('ws.case.assign.member', { id: m.personId === myId ? t.t('ws.handler.you') : shortId(m.personId), role: t.t(m.role === 'supervisor' ? 'ws.role.supervisor' : 'ws.role.member') })}</option>)}
            </select>
          </label>
          <button type="submit" className="secondary" data-testid="ws-assign">{t.t('ws.case.assign.submit')}</button>
        </form>
      ) : <p className="hint">{t.t('ws.case.assign.unavailable')}</p>) : null}
      {c.transitions.length > 0 && c.chainIntact ? (
        <form action={recordStep} className="stack" data-testid="ws-step-form">{hidden}
          <fieldset>
            <legend>{t.t('ws.case.step')}</legend>
            {c.transitions.map((s, i) => (
              <label key={s.code} className="choice">
                <input type="radio" name="transition" value={s.code} required defaultChecked={i === 0 && c.transitions.length === 1} data-testid={`ws-step-${s.code}`} />{' '}
                {localised(s.label, lang)}
                {s.reason ? <input type="hidden" name={`needs-${s.code}`} value={s.reason} /> : null}
              </label>
            ))}
          </fieldset>
          {c.transitions.some((s) => s.reason) && ct ? (
            <label>{t.t('ws.case.reason')}
              <select name="reasonCode" data-testid="ws-reason" defaultValue="">
                <option value="">{t.t('ws.case.reason.none')}</option>
                {(['correction', 'rejection'] as const).filter((k) => c.transitions.some((s) => s.reason === k)).map((k) => (
                  <optgroup key={k} label={t.t(`ws.case.reason.${k}`)} data-group={k}>
                    {ct.reasonCodes.filter((x) => x.kind === k).map((x) => <option key={x.code} value={x.code}>{localised(x.label, lang)}</option>)}
                  </optgroup>
                ))}
              </select>
            </label>
          ) : null}
          <label>{t.t('ws.case.note')}
            <textarea name="note" rows={3} maxLength={2000} data-testid="ws-note" />
          </label>
          <p><button type="submit" data-testid="ws-record">{t.t('ws.case.record')}</button></p>
        </form>
      ) : !c.closedAt && !c.canClaim && !c.canAssign ? <p data-testid="ws-no-step">{t.t('ws.case.noStep')}</p> : null}

      <h2>{t.t('ws.case.intake')}</h2>
      <dl className="summary" data-testid="ws-intake">
        {intakeLines(ct, c.intake, lang, t.t('req.yes'), t.t('req.no')).map((l) => <div key={l.label}><dt>{l.label}</dt><dd>{l.value}</dd></div>)}
      </dl>

      <h2>{t.t('ws.case.documents')}</h2>
      <table className="worklist" data-testid="ws-documents">
        <caption className="visually-hidden">{t.t('ws.case.documents')}</caption>
        <thead><tr><th scope="col">{t.t('ws.col.document')}</th><th scope="col">{t.t('ws.col.kind')}</th><th scope="col">{t.t('ws.col.files')}</th></tr></thead>
        <tbody>
          {c.checklist.items.map((i) => {
            const files = c.documents.filter((d) => d.documentCode === i.code);
            return (
              <tr key={i.code} data-testid={`ws-doc-${i.code}`} data-provided={i.provided}>
                <td>{localised(i.label, lang)}</td>
                <td>{t.t(i.required ? 'ws.case.doc.required' : 'ws.case.doc.optional')}</td>
                <td>{files.length === 0 ? t.t('ws.case.doc.none') : (
                  <ul className="list">{files.map((d) => (
                    <li key={d.id}>
                      <a href={`/case-documents/${c.id}/${d.id}?lang=${lang}`} download data-testid={`ws-file-${d.id}`}>
                        {t.t('ws.case.doc.file', { name: d.fileName ?? i.code, type: d.mediaType.split('/')[1]!.toUpperCase(), size: fileSize(d.sizeBytes, LOCALES[lang]) })}
                      </a>{' '}
                      <time dateTime={d.uploadedAt}>{dateOf(d.uploadedAt, lang, true)}</time>
                      {d.scanner ? <><br /><span className="hint">{t.t('ws.case.doc.scanned', { engine: d.scanner })}</span></> : null}
                    </li>
                  ))}</ul>
                )}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {c.checklist.missingRequired.length ? (
        <p data-testid="ws-missing">{t.t('ws.docs.missing', { list: c.checklist.missingRequired.map((code) => localised(c.checklist.items.find((i) => i.code === code)?.label, lang) || code).join(sep) })}</p>
      ) : null}

      <AssistantDrafts t={t} lang={lang} c={c} ct={ct} drafts={dr?.status === 200 ? draftsOf(dr.body) : null} here={here} />

      <h2>{t.t('ws.case.history')}</h2>
      <table className="worklist" data-testid="ws-history">
        <caption className="visually-hidden">{t.t('ws.case.history')}</caption>
        <thead><tr><th scope="col">{t.t('ws.col.when')}</th><th scope="col">{t.t('ws.col.who')}</th><th scope="col">{t.t('ws.col.what')}</th><th scope="col">{t.t('ws.col.reason')}</th><th scope="col">{t.t('ws.col.note')}</th></tr></thead>
        <tbody>
          {c.history.map((e) => {
            const l = historyLine(e, ct, myId, lang, c.documents);
            return (
              <tr key={e.seq} data-testid={`ws-event-${e.seq}`} data-transition={e.transition}>
                <td><time dateTime={e.at}>{dateOf(e.at, lang, true)}</time></td>
                <td>{t.t(l.who[0], l.who[1])}</td>
                <td>{t.t(l.what[0], l.what[1])}</td>
                <td>{e.reason ? localised(e.reason, lang) : ''}</td>
                <td>{e.note ?? ''}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {/* S11-3: a supervisor of the office sees who read it; the core refuses the others (403). */}
      {rd && rd.status !== 403 ? <RequestReads t={t} lang={lang} log={rd.status === 200 ? readsOf(rd.body) : null} documents={c.checklist.items} me={myId} /> : null}

      {pay && (pay.fees.length || pay.history.length) ? (
        <div data-testid="ws-payments">
          <h2>{t.t('ws.pay.title')}</h2>
          {pay.simulated ? <p className="notice notice-info">{t.t('ws.pay.simulated')}</p> : null}
          <table className="worklist">
            <caption className="visually-hidden">{t.t('pay.fees.title')}</caption>
            <thead><tr><th scope="col">{t.t('pay.col.fee')}</th><th scope="col">{t.t('pay.col.amount')}</th><th scope="col">{t.t('pay.col.status')}</th><th scope="col">{t.t('ws.col.payment')}</th></tr></thead>
            <tbody>
              {pay.fees.map((f) => (
                <tr key={f.code} data-testid={`ws-fee-${f.code}`} data-status={f.status}>
                  <td>{localised(f.label, lang) || f.code}</td>
                  <td><span dir="ltr">{money(f.amount)}</span></td>
                  <td>{t.t(feeStatusKey(f.status))}{f.paidAt ? <> (<time dateTime={f.paidAt}>{dateOf(f.paidAt, lang, true)}</time>)</> : null}</td>
                  <td>{f.reference ? <span dir="ltr">{f.reference}</span> : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {pay.history.length ? (
            <table className="worklist" data-testid="ws-payment-history">
              <caption className="visually-hidden">{t.t('pay.history.title')}</caption>
              <thead><tr><th scope="col">{t.t('ws.col.when')}</th><th scope="col">{t.t('ws.col.payment')}</th><th scope="col">{t.t('ws.col.what')}</th><th scope="col">{t.t('pay.col.status')}</th><th scope="col">{t.t('ws.col.source')}</th></tr></thead>
              <tbody>
                {pay.history.map((e, i) => (
                  <tr key={i} data-kind={e.kind} data-source={e.source ?? ''}>
                    <td><time dateTime={e.at}>{dateOf(e.at, lang, true)}</time></td>
                    <td><span dir="ltr">{e.reference}</span></td>
                    <td>{t.t(eventKey(e.kind))}</td>
                    <td>{t.t(intentStateKey(e.state))}</td>
                    <td>{t.t(sourceKey(e.source))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {pay.charges.length ? (
            <div data-testid="ws-charges">
              <h3>{t.t('ws.charges.title')}</h3>
              <table className="worklist">
                <caption className="visually-hidden">{t.t('ws.charges.title')}</caption>
                <thead><tr><th scope="col">{t.t('ws.col.payment')}</th><th scope="col">{t.t('ws.col.fee')}</th><th scope="col">{t.t('ws.col.amount')}</th><th scope="col">{t.t('pay.col.status')}</th><th scope="col">{t.t('ws.col.refunded')}</th><th scope="col">{t.t('ws.col.refunds')}</th></tr></thead>
                <tbody>
                  {pay.charges.map((ch) => (
                    <tr key={ch.intentId} data-testid={`ws-charge-${ch.reference}`} data-state={ch.state} data-second-charge={ch.secondCharge}>
                      <td><span dir="ltr">{ch.reference}</span>{ch.secondCharge ? <> ({t.t('ws.charges.secondCharge')})</> : null}</td>
                      <td>{feeName(ch.feeCode)}</td>
                      <td><span dir="ltr">{money(ch.amount)}</span></td>
                      <td>{t.t(intentStateKey(ch.state))}</td>
                      <td><span dir="ltr">{money(ch.refundedAmount)}</span></td>
                      <td>{ch.refunds.length ? (
                        <ul className="list">{ch.refunds.map((r) => (
                          <li key={r.id} data-testid={`ws-refund-${r.reference}`} data-state={r.state}>
                            <span dir="ltr">{r.reference}</span>: <span dir="ltr">{money(r.amount)}</span>, {t.t(refundStateKey(r.state))} ({t.t(refundReasonKey(r.reason))})
                            {r.canDecide ? (
                              <div className="row">
                                {(['approve', 'reject'] as const).map((d) => (
                                  <form key={d} action={decideRefund}>{hidden}
                                    <input type="hidden" name="refundId" value={r.id} /><input type="hidden" name="decision" value={d} />
                                    <button type="submit" className={d === 'reject' ? 'secondary' : undefined} data-testid={`ws-refund-${d}-${r.reference}`}>{t.t(`ws.refund.${d}`, { reference: r.reference })}</button>
                                  </form>
                                ))}
                              </div>
                            ) : r.state === 'awaiting-approval' && r.requestedByMe ? <><br /><span className="hint">{t.t('ws.refund.yours')}</span></> : null}
                          </li>
                        ))}</ul>
                      ) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {pay.charges.some((ch) => ch.canRefund) ? (
                <p className="hint">{pay.refundApprovalAbove === 0 ? t.t('ws.refund.approvalAll')
                  : pay.refundApprovalAbove !== null ? t.t('ws.refund.approvalAbove', { amount: money(pay.refundApprovalAbove) }) : null}{' '}
                {t.t('ws.refund.stepUpHint')}</p>
              ) : null}
              {pay.charges.filter((ch) => ch.canRefund).map((ch) => (
                <form key={ch.intentId} action={requestRefund} className="stack" data-testid={`ws-refund-form-${ch.reference}`}>{hidden}
                  <input type="hidden" name="intentId" value={ch.intentId} /><input type="hidden" name="key" value={randomUUID()} />
                  <fieldset>
                    <legend>{t.t('ws.refund.title')} <span dir="ltr">{ch.reference}</span></legend>
                    <label>{t.t('ws.refund.amount', { currency: pay.currency, max: money(ch.refundable) })}
                      <input name="amount" inputMode="decimal" dir="ltr" required autoComplete="off" defaultValue={decimal(ch.refundable)} data-testid={`ws-refund-amount-${ch.reference}`} />
                    </label>
                    <label>{t.t('ws.refund.reason')}
                      <select name="reason" defaultValue={ch.secondCharge ? 'second-charge' : 'institution-decision'} data-testid={`ws-refund-reason-${ch.reference}`}>
                        {REFUND_REASONS.map((r) => <option key={r} value={r}>{t.t(refundReasonKey(r))}</option>)}
                      </select>
                    </label>
                  </fieldset>
                  <p><button type="submit" data-testid={`ws-refund-submit-${ch.reference}`}>{t.t('ws.refund.submit')}</button></p>
                </form>
              ))}
            </div>
          ) : null}
        </div>
      ) : p.status !== 200 && p.status !== 404 && p.status !== 503 ? <p className="hint" role="status">{t.t('ws.pay.unavailable')}</p> : null}
    </section>
  );
}
