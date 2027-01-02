import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { anomaliesOf, emergenciesOf, integrityOf, LINK_REMOVAL_REASONS, linkRemovalsOf, noticesOf, problemCode } from '@/lib/health';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { clinicSession, health } from '@/server/health';
import { removeHealthLink, reviewEmergency } from '../actions';

/**
 * The supervising authority's screen (Phase 7, P7-SEC2; synthetic data only): emergency accesses to review within
 * 72 hours with their justification, the notices and anomalies the bridge raised, and the check of the access log's
 * hash chain and signed checkpoints (P7-C5) with the breaks declared after an incident (R-5), and the removal of a
 * link between an account and a record (R-3). For members of the supervising authority only (the bridge decides).
 */
export default async function SupervisionPage({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice, filter } = await searchParams;
  const f = filter === 'reviewed' || filter === 'all' ? filter : 'to-review';
  const here = `/${lang}/clinic/supervision`;
  const session = await clinicSession(here);
  const [l, n, i, u] = await Promise.all([
    health(session, `/v1/supervision/emergency-accesses?filter=${f}`, here),
    health(session, '/v1/supervision/notices', here),
    health(session, '/v1/supervision/log-integrity', here),
    health(session, '/v1/supervision/link-removals', here),
  ]);
  const hidden = <input type="hidden" name="lang" value={lang} />;
  if (l.status === 403 && problemCode(l.body) === 'supervisors-only') {
    return (
      <section data-testid="supervision">
        <h1>{t.t('supervision.title')}</h1>
        <p role="status" data-testid="supervision-forbidden">{t.t('supervision.forbidden')}</p>
      </section>
    );
  }
  const list = l.status === 200 ? emergenciesOf(l.body) : null;
  const notices = n.status === 200 ? noticesOf(n.body) : [];
  const anomalies = n.status === 200 ? anomaliesOf(n.body) : [];
  const integrity = i.status === 200 ? integrityOf(i.body) : null;
  const removals = u.status === 200 ? linkRemovalsOf(u.body) : null;
  return (
    <section data-testid="supervision">
      <h1>{t.t('supervision.title')}</h1>
      <p className="notice notice-warning" role="note">{t.t('clinic.synthetic')}</p>
      <Notice t={t} notice={notice} />

      <h2>{t.t('supervision.integrity.title')}</h2>
      {!integrity ? <p role="status" data-testid="supervision-integrity-unavailable">{t.t('health.unavailable')}</p> : (
        <p data-testid="supervision-integrity" data-chain={integrity.chain ? 'ok' : 'broken'} data-checkpoints={integrity.checkpointsValid ? 'ok' : 'broken'}>
          {t.t(integrity.chain && integrity.checkpointsValid ? 'supervision.integrity.ok' : 'supervision.integrity.broken',
            { entries: integrity.entries, checkpoints: integrity.checkpoints })}
          {!integrity.chain && integrity.firstBad !== null ? <> {t.t('supervision.integrity.firstBad', { seq: integrity.firstBad })}</> : null}
        </p>
      )}
      {integrity && integrity.declaredBreaks > 0 && (
        <p data-testid="supervision-integrity-breaks" data-breaks={integrity.declaredBreaks}>{t.t('supervision.integrity.declared', { count: integrity.declaredBreaks })}</p>
      )}

      <h2>{t.t('supervision.list.title')}</h2>
      <nav aria-label={t.t('supervision.list.filter')}>
        <ul className="inline-list">
          {(['to-review', 'reviewed', 'all'] as const).map((x) => (
            <li key={x}><a href={`${here}?filter=${x}`} aria-current={x === f ? 'page' : undefined}>{t.t(`supervision.filter.${x}`)}</a></li>
          ))}
        </ul>
      </nav>
      {list === null ? <p role="status">{t.t('health.unavailable')}</p>
        : list.length === 0 ? <p data-testid="supervision-empty">{t.t('supervision.list.empty')}</p> : (
          <ul className="list" data-testid="supervision-list">
            {list.map((x) => (
              <li key={x.id} data-testid={`review-${x.id}`} data-overdue={x.overdue ? 'yes' : 'no'}>
                <p>{t.t('supervision.item', { practitioner: x.practitionerId, patient: x.patient ?? '', date: dateOf(x.startedAt, lang, true) })}</p>
                {x.justification && <p>{t.t('health.emergency.justification')}: <q lang="en" dir="ltr">{x.justification}</q></p>}
                {x.reviewedAt ? <p>{t.t(`health.review.${x.reviewOutcome === 'justified' ? 'justified' : 'notJustified'}`, { date: dateOf(x.reviewedAt, lang) })}</p> : (
                  <form action={reviewEmergency}>
                    {hidden}<input type="hidden" name="id" value={x.id} />
                    <p className={x.overdue ? 'notice notice-danger' : undefined}>{t.t(x.overdue ? 'supervision.overdue' : 'health.review.pending', { date: dateOf(x.reviewDueAt, lang, true) })}</p>
                    <fieldset>
                      <legend>{t.t('supervision.outcome')}</legend>
                      <p><input type="radio" id={`j-${x.id}`} name="outcome" value="justified" required /> <label htmlFor={`j-${x.id}`}>{t.t('supervision.justified')}</label></p>
                      <p><input type="radio" id={`n-${x.id}`} name="outcome" value="not-justified" /> <label htmlFor={`n-${x.id}`}>{t.t('supervision.notJustified')}</label></p>
                    </fieldset>
                    <label htmlFor={`note-${x.id}`}>{t.t('supervision.note')}</label>
                    <textarea id={`note-${x.id}`} name="note" maxLength={1000} rows={3} />
                    <button type="submit" data-testid={`review-submit-${x.id}`}>{t.t('supervision.submit')}</button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}

      <h2>{t.t('supervision.anomalies.title')}</h2>
      {anomalies.length === 0 ? <p data-testid="supervision-anomalies-empty">{t.t('supervision.anomalies.empty')}</p> : (
        <ul className="list" data-testid="supervision-anomalies">
          {anomalies.map((a) => (
            <li key={a.id} data-rule={a.rule}><time dateTime={a.observedAt}>{dateOf(a.observedAt, lang, true)}</time>{' '}
              {t.t(`supervision.rule.${a.rule}`)}{a.practitionerId ? <> — <span dir="ltr">{a.practitionerId}</span></> : null}</li>
          ))}
        </ul>
      )}

      <h2>{t.t('supervision.links.title')}</h2>
      <p>{t.t('supervision.links.intro')}</p>
      <form action={removeHealthLink} data-testid="link-removal-form">
        {hidden}
        <label htmlFor="unlink-patient">{t.t('supervision.links.patient')}</label>
        <input id="unlink-patient" name="patient" required maxLength={64} pattern="[A-Za-z0-9.\-]{1,64}" dir="ltr" autoComplete="off" />
        <label htmlFor="unlink-reason">{t.t('supervision.links.reason')}</label>
        <select id="unlink-reason" name="reason" required>
          {LINK_REMOVAL_REASONS.map((r) => <option key={r} value={r}>{t.t(`supervision.links.reason.${r}`)}</option>)}
        </select>
        <label htmlFor="unlink-note">{t.t('supervision.links.note')}</label>
        <textarea id="unlink-note" name="note" required minLength={10} maxLength={1000} rows={3} />
        <p className="notice notice-warning" role="note">{t.t('supervision.links.warning')}</p>
        <button type="submit" data-testid="link-removal-submit">{t.t('supervision.links.submit')}</button>
      </form>
      {removals === null ? <p role="status">{t.t('health.unavailable')}</p>
        : removals.length === 0 ? <p data-testid="link-removals-empty">{t.t('supervision.links.empty')}</p> : (
          <ul className="list" data-testid="link-removals">
            {removals.map((x) => (
              <li key={x.id} data-reason={x.reason}>
                <p>{t.t('supervision.links.item', { patient: x.patient, date: dateOf(x.removedAt, lang, true), reason: t.t(`supervision.links.reason.${x.reason}`), consents: x.consentsRevoked })}</p>
                {x.note && <p>{t.t('supervision.links.note')}: <q dir="auto">{x.note}</q></p>}
              </li>
            ))}
          </ul>
        )}

      <h2>{t.t('supervision.notices.title')}</h2>
      {notices.length === 0 ? <p>{t.t('health.notices.empty')}</p> : (
        <ul className="list" data-testid="supervision-notices">
          {notices.map((x) => <li key={x.id} data-kind={x.kind}><time dateTime={x.createdAt}>{dateOf(x.createdAt, lang, true)}</time>{' '}{t.t(`health.notice.${x.kind}`)}</li>)}
        </ul>
      )}
    </section>
  );
}
