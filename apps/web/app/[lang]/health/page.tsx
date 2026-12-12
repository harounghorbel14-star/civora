import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { consentsOf, emergenciesOf, meOf, noticesOf, RESOURCE_TYPES } from '@/lib/health';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { store } from '@/server/context';
import { dateOf } from '@/server/cases';
import { health, patientSession } from '@/server/health';
import { grantConsent, linkRecord, readHealthNotice, revokeConsent, startHealthEidLink } from './actions';

/**
 * The patient's health record access (Phase 7, P7-D5; synthetic data only, decision P7-DEC1): who may read which
 * kinds of record and until when, the code to give the clinician, the notices (an access, an emergency access, its
 * review) and the emergency accesses with their justification. No clinical content is shown here or kept by the app.
 */
export default async function HealthPage({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/health`;
  const session = await patientSession(here);
  const granted = session.healthGranted;
  if (granted) store().update(session.id, { healthGranted: undefined }); // the patient code is shown once, never in a URL
  const me = await health(session, '/v1/health/me', here);
  const m = me.status === 200 ? meOf(me.body) : null;
  const linked = m?.linked === true;
  const [c, n, e] = linked && !session.acting
    ? await Promise.all([health(session, '/v1/health/consents', here), health(session, '/v1/health/notices', here), health(session, '/v1/health/emergency-accesses', here)])
    : [null, null, null];
  const consents = c?.status === 200 ? consentsOf(c.body) : null;
  const notices = n?.status === 200 ? noticesOf(n.body) : [];
  const emergencies = e?.status === 200 ? emergenciesOf(e.body) ?? [] : [];
  const hidden = <input type="hidden" name="lang" value={lang} />;
  return (
    <section data-testid="health">
      <h1>{t.t('health.title')}</h1>
      <p className="notice notice-warning" role="note" data-testid="health-synthetic">{t.t('health.synthetic')}</p>
      <Notice t={t} notice={notice} />
      {notice === 'healthStepUp' && (
        <p><a className="button" data-testid="health-step-up" href={`/auth/health/login?${new URLSearchParams({ returnTo: here, reauth: '1' })}`}>{t.t('stepUp.confirm')}</a></p>
      )}
      {session.acting ? <p role="status" data-testid="health-no-mandate">{t.t('health.noMandate')}</p>
        : !m ? <p role="status" data-testid="health-unavailable">{t.t('health.unavailable')}</p>
        : !linked ? (
          <>
            <h2>{t.t('health.link.title')}</h2>
            <p><a href={`${here}/privacy`} data-testid="health-privacy-link">{t.t('health.privacy.link')}</a></p>
            {m.eidLinks && (
              <form action={startHealthEidLink} data-testid="health-eid-link-form">
                {hidden}
                <p>{t.t('health.link.eidIntro')}</p>
                <button type="submit" data-testid="health-eid-link">{t.t('health.link.eidSubmit')}</button>
              </form>
            )}
            {m.syntheticLinks && (
              <form action={linkRecord} data-testid="health-link-form" aria-labelledby="synthetic-link-title">
                {hidden}
                <h3 id="synthetic-link-title">{t.t('health.link.syntheticTitle')}</h3>
                <p>{t.t('health.link.intro')}</p>
                <label htmlFor="nationalId">{t.t('health.link.nationalId')}</label>
                <input id="nationalId" name="nationalId" inputMode="numeric" pattern="99[0-9]{6}" required dir="ltr" autoComplete="off" aria-describedby="nationalId-hint" />
                <p id="nationalId-hint" className="hint">{t.t('health.link.hint')}</p>
                <button type="submit" className={m.eidLinks ? 'secondary' : undefined} data-testid="health-link">{t.t('health.link.submit')}</button>
              </form>
            )}
            {!m.eidLinks && !m.syntheticLinks && <p data-testid="health-link-unavailable">{t.t('health.link.unavailable')}</p>}
          </>
        ) : (
          <>
            {granted && (
              <div className="notice notice-success" role="status" data-testid="health-code-box">
                <p>{t.t('health.code.intro', { name: granted.practitionerName })}</p>
                <p><code dir="ltr" data-testid="patient-code">{granted.patientCode}</code></p>
                <p>{t.t('health.code.once')}</p>
              </div>
            )}
            {m.link && (
              <p data-testid="health-link-method" data-method={m.link.method}>
                {m.link.method === 'eid-simulated'
                  ? t.t('health.link.byEid', { loa: t.t(`health.loa.${m.link.loa ?? 'substantial'}`), date: dateOf(m.link.linkedAt, lang) })
                  : t.t('health.link.bySynthetic', { date: dateOf(m.link.linkedAt, lang) })}
              </p>
            )}
            {m.link?.reconfirm && m.eidLinks && (
              <form action={startHealthEidLink} className="notice notice-warning" data-testid="health-reconfirm-form">
                {hidden}
                <p>{t.t('health.link.reconfirmIntro')}</p>
                <button type="submit" data-testid="health-reconfirm">{t.t('health.link.reconfirmSubmit')}</button>
              </form>
            )}
            <p><a href={`${here}/access-log`} data-testid="health-access-log-link">{t.t('health.log.link')}</a></p>

            <h2>{t.t('health.consents.title')}</h2>
            {consents === null ? <p role="status">{t.t('health.unavailable')}</p>
              : consents.length === 0 ? <p data-testid="health-consents-empty">{t.t('health.consents.empty')}</p> : (
                <table className="worklist" data-testid="health-consents">
                  <caption className="visually-hidden">{t.t('health.consents.title')}</caption>
                  <thead><tr>
                    <th scope="col">{t.t('health.col.practitioner')}</th><th scope="col">{t.t('health.col.types')}</th>
                    <th scope="col">{t.t('health.col.until')}</th><th scope="col">{t.t('health.col.status')}</th>
                    <th scope="col"><span className="visually-hidden">{t.t('health.col.actions')}</span></th>
                  </tr></thead>
                  <tbody>
                    {consents.map((x) => (
                      <tr key={x.id} data-testid={`consent-${x.practitionerId}`} data-status={x.status}>
                        <td dir="ltr">{x.practitionerId}</td>
                        <td>{x.resourceTypes.map((rt) => t.t(`health.type.${rt}`)).join(t.t('health.listSep'))}</td>
                        <td><time dateTime={x.validUntil}>{dateOf(x.validUntil, lang, true)}</time></td>
                        <td>{t.t(`health.status.${x.status}`)}</td>
                        <td>{x.status === 'active' || x.status === 'pending' ? (
                          <form action={revokeConsent}>{hidden}<input type="hidden" name="id" value={x.id} />
                            <button type="submit" className="secondary" data-testid={`revoke-${x.practitionerId}`}>{t.t('health.revoke')}</button></form>
                        ) : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

            <h2 id="grant-title">{t.t('health.grant.title')}</h2>
            <form action={grantConsent} aria-labelledby="grant-title" data-testid="health-grant-form">
              {hidden}
              <p>{t.t('health.grant.intro')}</p>
              <p><a href={`${here}/privacy`} data-testid="health-privacy-link">{t.t('health.privacy.link')}</a></p>
              <label htmlFor="practitionerId">{t.t('health.grant.licence')}</label>
              <input id="practitionerId" name="practitionerId" pattern="PR-[0-9]{8}" required dir="ltr" autoComplete="off" aria-describedby="practitionerId-hint" />
              <p id="practitionerId-hint" className="hint">{t.t('health.grant.licenceHint')}</p>
              <fieldset>
                <legend>{t.t('health.grant.types')}</legend>
                {RESOURCE_TYPES.map((rt) => (
                  <p key={rt}><input type="checkbox" id={`type-${rt}`} name="resourceTypes" value={rt} data-testid={`grant-type-${rt}`} />{' '}
                    <label htmlFor={`type-${rt}`}>{t.t(`health.type.${rt}`)}</label></p>
                ))}
              </fieldset>
              <label htmlFor="hours">{t.t('health.grant.duration')}</label>
              <select id="hours" name="hours" defaultValue="24">
                {[1, 24, 72, 168, 720].map((h) => <option key={h} value={h}>{t.t(`health.hours.${h}`)}</option>)}
              </select>
              <p className="hint">{t.t('health.grant.stepUpHint')}</p>
              <button type="submit" data-testid="health-grant">{t.t('health.grant.submit')}</button>
            </form>

            <h2>{t.t('health.notices.title')}</h2>
            {notices.length === 0 ? <p data-testid="health-notices-empty">{t.t('health.notices.empty')}</p> : (
              <ul className="list" data-testid="health-notices">
                {notices.map((x) => (
                  <li key={x.id} data-kind={x.kind} data-read={x.read ? 'yes' : 'no'}>
                    <time dateTime={x.createdAt}>{dateOf(x.createdAt, lang, true)}</time>{' '}{t.t(`health.notice.${x.kind}`)}
                    {!x.read && <form action={readHealthNotice} className="inline">{hidden}<input type="hidden" name="id" value={x.id} />
                      <button type="submit" className="link">{t.t('health.notices.markRead')}</button></form>}
                  </li>
                ))}
              </ul>
            )}

            <h2>{t.t('health.emergency.title')}</h2>
            <p>{t.t('health.emergency.intro')}</p>
            {emergencies.length === 0 ? <p data-testid="health-emergencies-empty">{t.t('health.emergency.empty')}</p> : (
              <ul className="list" data-testid="health-emergencies">
                {emergencies.map((x) => (
                  <li key={x.id} data-testid={`emergency-${x.practitionerId}`} data-reviewed={x.reviewedAt ? 'yes' : 'no'}>
                    <p>{t.t('health.emergency.line', { practitioner: x.practitionerId, date: dateOf(x.startedAt, lang, true) })}</p>
                    {x.justification && <p>{t.t('health.emergency.justification')}: <q lang="en" dir="ltr">{x.justification}</q></p>}
                    <p>{x.reviewedAt ? t.t(`health.review.${x.reviewOutcome === 'justified' ? 'justified' : 'notJustified'}`, { date: dateOf(x.reviewedAt, lang) })
                      : t.t('health.review.pending', { date: dateOf(x.reviewDueAt, lang, true) })}</p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
    </section>
  );
}
