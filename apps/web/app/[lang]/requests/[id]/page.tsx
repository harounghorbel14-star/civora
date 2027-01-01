import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { RequestReads } from '@/components/RequestReads';
import { myAppointmentsOf, officesOf, whenOf } from '@/lib/appointments';
import { applicantCaseOf, fileSize, intakeLines, localised, MEDIA_TYPES, readsOf, statusKey, UUID } from '@/lib/cases';
import { isLang, LOCALES } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { casePaymentsOf, eventKey, feeStatusKey, formatMoney } from '@/lib/payments';
import { core } from '@/server/context';
import { caseTypes, citizenSession, dateOf } from '@/server/cases';
import { payFee, requestStep } from '../actions';

/**
 * One of the citizen's requests (P6-D2): its public status and what happened (with the reasons the administration
 * gave), the answers, the documents against the checklist, adding a document while that is allowed, and the steps the
 * applicant may take (send it back after a correction, withdraw it). No internal state, note or officer is shown: the
 * core does not send them to the applicant. Phase 8 (week 3): the request's fees, paying one, and its payments. Week 4:
 * each paid fee's receipt and what was refunded of it. Phase 11 (S11-3): who was given the request, when and why.
 */
export default async function RequestPage({ params, searchParams }: { params: Promise<{ lang: string; id: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang, id } = await params;
  if (!isLang(lang) || !UUID.test(id)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/requests/${id}`;
  const session = await citizenSession(here);
  const [r, types, p, rd] = await Promise.all([core(session, `/v1/cases/${id}`, here), caseTypes(session, here), core(session, `/v1/cases/${id}/payments`, here),
    core(session, `/v1/cases/${id}/reads`, here)]);
  const c = r.status === 200 ? applicantCaseOf(r.body) : null;
  if (!c) {
    return (
      <section data-testid="request-missing">
        <h1>{t.t('req.title')}</h1>
        <Notice t={t} notice={notice} />
        <p role="status">{t.t(r.status === 404 ? 'req.notice.notFound' : 'req.unavailable')}</p>
        <p><a href={`/${lang}/requests`}>{t.t('req.view.back')}</a></p>
      </section>
    );
  }
  const ct = types.get(c.caseType);
  // P6-F7: an open request whose office takes appointments offers booking there; a booked one is shown.
  const officeId = c.officeId && UUID.test(c.officeId) ? c.officeId : null;
  const [o, m] = officeId && UUID.test(c.tenantId ?? '') && !c.closedAt
    ? await Promise.all([core(session, `/v1/appointment-offices?tenantId=${c.tenantId}`, here), core(session, '/v1/me/appointments', here)])
    : [null, null];
  const apptOffice = o && o.status === 200 ? officesOf(o.body).find((x) => x.officeId === officeId) : undefined;
  const booked = m && m.status === 200 ? (myAppointmentsOf(m.body) ?? []).filter((a) => a.caseId === c.id && a.state === 'booked') : [];
  const sep = lang === 'ar' ? '، ' : ', ';
  const missing = c.checklist.missingRequired.map((code) => localised(c.checklist.items.find((i) => i.code === code)?.label, lang) || code);
  // Phase 8: the fees (none when the cell has no payments: 503, or the case type has none).
  const pay = p.status === 200 ? casePaymentsOf(p.body) : null;
  const money = (amount: number) => (pay ? formatMoney(amount, pay.currency, pay.minorUnits, lang) : '');
  return (
    <section data-testid="request" data-status={c.publicStatus} data-version={c.version}>
      <p><a href={`/${lang}/requests`}>{t.t('req.view.back')}</a></p>
      <h1>{localised(c.title, lang) || c.caseType} <span dir="ltr" data-testid="request-reference">{c.reference}</span></h1>
      <Notice t={t} notice={notice} />
      {notice === 'stepUp' && (
        <p><a className="button" data-testid="step-up" href={`/auth/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      {ct?.status === 'synthetic-development-only' ? <p className="notice notice-info">{t.t('ws.synthetic')}</p> : null}
      <dl className="summary">
        <dt>{t.t('req.view.status')}</dt><dd data-testid="request-status"><strong>{t.t(statusKey(c.publicStatus))}</strong></dd>
        <dt>{t.t('req.col.submitted')}</dt><dd><time dateTime={c.submittedAt}>{dateOf(c.submittedAt, lang, true)}</time></dd>
        <dt>{t.t('req.col.updated')}</dt><dd><time dateTime={c.updatedAt}>{dateOf(c.updatedAt, lang, true)}</time></dd>
      </dl>

      {pay && pay.fees.length ? (
        <div data-testid="request-fees">
          <h2>{t.t('pay.fees.title')}</h2>
          <p>{t.t('pay.fees.intro')}</p>
          {pay.simulated ? <p className="notice notice-info" data-testid="request-fees-simulated">{t.t('pay.simulated')}</p> : null}
          <table className="worklist">
            <caption className="visually-hidden">{t.t('pay.fees.title')}</caption>
            <thead><tr><th scope="col">{t.t('pay.col.fee')}</th><th scope="col">{t.t('pay.col.amount')}</th><th scope="col">{t.t('pay.col.status')}</th><th scope="col">{t.t('pay.col.action')}</th></tr></thead>
            <tbody>
              {pay.fees.map((f) => (
                <tr key={f.code} data-testid={`request-fee-${f.code}`} data-status={f.status}>
                  <td>{localised(f.label, lang) || f.code}</td>
                  <td><span dir="ltr">{money(f.amount)}</span></td>
                  <td>{f.status === 'paid' && f.paidAt && f.reference
                    ? t.t('pay.fee.paidOn', { date: dateOf(f.paidAt, lang, true), reference: f.reference })
                    : t.t(feeStatusKey(f.status))}
                    {f.refundedAmount > 0 ? <><br /><span dir="auto" data-testid={`request-refunded-${f.code}`}>{t.t('pay.fee.refundedAmount', { amount: money(f.refundedAmount) })}</span></> : null}
                    {f.receiptId ? <><br /><a href={`/${lang}/receipts/${f.receiptId}`} data-testid={`request-receipt-${f.code}`}>{t.t('pay.view.receipt')}</a></> : null}</td>
                  <td>
                    {f.canPay ? (
                      <form action={payFee}>
                        <input type="hidden" name="lang" value={lang} /><input type="hidden" name="caseId" value={c.id} />
                        <input type="hidden" name="feeCode" value={f.code} /><input type="hidden" name="key" value={randomUUID()} />
                        <button type="submit" data-testid={`request-pay-${f.code}`}>{t.t(f.status === 'declined' ? 'pay.payAgain' : 'pay.pay', { amount: money(f.amount) })}</button>
                      </form>
                    ) : f.status === 'in-progress' && f.intentId ? (
                      <a href={`/${lang}/payments/${f.intentId}`} data-testid={`request-pay-continue-${f.code}`}>{t.t('pay.continue')}</a>
                    ) : (f.status === 'unpaid' || f.status === 'declined') ? t.t('pay.cannotPay') : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {pay.fees.some((f) => f.canPay) ? <p className="hint">{t.t('pay.stepUpHint')}</p> : null}
        </div>
      ) : p.status !== 200 && p.status !== 404 && p.status !== 503 ? <p className="hint" role="status">{t.t('pay.fees.unavailable')}</p> : null}

      <h2>{t.t('req.view.history')}</h2>
      <ol className="list" data-testid="request-history">
        {c.history.map((h, i) => (
          <li key={i} data-status={h.publicStatus ?? ''}>
            <time dateTime={h.at}>{dateOf(h.at, lang, true)}</time>: {t.t(h.byApplicant ? 'req.view.byYou' : 'req.view.byOffice')}, {t.t(statusKey(h.publicStatus))}
            {h.reason ? <><br /><span data-testid="request-reason">{t.t('req.view.reason', { reason: localised(h.reason, lang) })}</span></> : null}
          </li>
        ))}
      </ol>
      {pay && pay.history.length ? (
        <>
          <h3>{t.t('pay.history.title')}</h3>
          <ol className="list" data-testid="request-payments">
            {pay.history.map((e, i) => (
              <li key={i} data-kind={e.kind}>
                <time dateTime={e.at}>{dateOf(e.at, lang, true)}</time>: <a href={`/${lang}/payments/${e.intentId}`}>{t.t('pay.history.line', { reference: e.reference, what: t.t(eventKey(e.kind)) })}</a>
              </li>
            ))}
          </ol>
        </>
      ) : null}

      {c.transitions.length ? (
        <>
          <h2>{t.t('req.view.steps')}</h2>
          <div className="row">
            {c.transitions.map((s) => (
              <form key={s.code} action={requestStep}>
                <input type="hidden" name="lang" value={lang} /><input type="hidden" name="id" value={c.id} />
                <input type="hidden" name="version" value={c.version} /><input type="hidden" name="transition" value={s.code} />
                <button type="submit" className={s.code === 'withdraw' ? 'secondary' : undefined} data-testid={`request-step-${s.code}`}>{localised(s.label, lang)}</button>
              </form>
            ))}
          </div>
        </>
      ) : null}

      {apptOffice ? (
        <div data-testid="request-appointment">
          <h2>{t.t('req.view.appointment')}</h2>
          {booked.length ? booked.map((a) => (
            <p key={a.id} data-testid="request-appointment-booked">{t.t('req.view.appointmentBooked', { when: whenOf(a.startsAt, lang, apptOffice.timeZone), reference: a.reference })}{' '}
              <a href={`/${lang}/appointments/${a.id}`}>{t.t('req.view.appointmentSee')}</a></p>
          )) : (
            <p><a className="button" href={`/${lang}/appointments/new?${new URLSearchParams({ office: apptOffice.officeId, case: c.id })}`} data-testid="request-appointment-book">
              {t.t('req.view.appointmentBook')}</a></p>
          )}
        </div>
      ) : null}

      <h2>{t.t('req.view.documents')}</h2>
      <p data-testid="request-checklist" data-complete={c.checklist.complete ? 'yes' : 'no'}>
        {missing.length ? t.t('req.view.missing', { list: missing.join(sep) }) : t.t('req.view.complete')}
      </p>
      <table className="worklist">
        <caption className="visually-hidden">{t.t('req.view.documents')}</caption>
        <thead><tr><th scope="col">{t.t('ws.col.document')}</th><th scope="col">{t.t('ws.col.kind')}</th><th scope="col">{t.t('ws.col.files')}</th></tr></thead>
        <tbody>
          {c.checklist.items.map((i) => {
            const files = c.documents.filter((d) => d.documentCode === i.code);
            return (
              <tr key={i.code} data-testid={`request-doc-${i.code}`} data-provided={i.provided}>
                <td>{localised(i.label, lang)}</td>
                <td>{t.t(i.required ? 'ws.case.doc.required' : 'ws.case.doc.optional')}</td>
                <td>{files.length === 0 ? t.t('ws.case.doc.none') : (
                  <ul className="list">{files.map((d) => (
                    <li key={d.id}><a href={`/case-documents/${c.id}/${d.id}?lang=${lang}`} download>
                      {t.t('ws.case.doc.file', { name: localised(i.label, lang), type: d.mediaType.split('/')[1]!.toUpperCase(), size: fileSize(d.sizeBytes, LOCALES[lang]) })}</a>{' '}
                      <time dateTime={d.uploadedAt}>{dateOf(d.uploadedAt, lang, true)}</time></li>
                  ))}</ul>
                )}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {c.canAddDocuments ? (
        <form action={`/case-documents/${c.id}?lang=${lang}`} method="post" encType="multipart/form-data" className="stack" data-testid="request-upload">
          <h3>{t.t('req.view.add')}</h3>
          <label>{t.t('req.view.add.which')}
            <select name="documentCode" required defaultValue={c.checklist.missingRequired[0] ?? ''} data-testid="request-upload-code">
              {c.checklist.items.map((i) => <option key={i.code} value={i.code}>{localised(i.label, lang)}</option>)}
            </select>
          </label>
          <label>{t.t('req.view.add.file')}
            <input type="file" name="file" required accept={[...MEDIA_TYPES, '.pdf', '.jpg', '.jpeg', '.png'].join(',')} data-testid="request-upload-file" />
          </label>
          <p><button type="submit" data-testid="request-upload-submit">{t.t('req.view.add.submit')}</button></p>
        </form>
      ) : !c.closedAt ? <p className="hint">{t.t('req.view.add.closed')}</p> : null}

      <h2>{t.t('req.view.answers')}</h2>
      <dl className="summary" data-testid="request-answers">
        {intakeLines(ct, c.intake, lang, t.t('req.yes'), t.t('req.no')).map((l) => <div key={l.label}><dt>{l.label}</dt><dd>{l.value}</dd></div>)}
      </dl>

      <RequestReads t={t} lang={lang} log={rd.status === 200 ? readsOf(rd.body) : null} documents={c.checklist.items} />
    </section>
  );
}
