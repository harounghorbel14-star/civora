import { notFound } from 'next/navigation';
import { Notice } from '@/components/Notice';
import { recordLinesOf, RESOURCE_TYPES, type RecordLine } from '@/lib/health';
import { isLang } from '@/lib/locales';
import { translator } from '@/lib/messages';
import { dateOf } from '@/server/cases';
import { store } from '@/server/context';
import { clinicSession, currentAccess, fhir } from '@/server/health';
import { cancelIdentityCheck, checkPatientIdentity, closeAccess, emergencyAccess, requestAccess } from './actions';

/**
 * The clinic demo app (Phase 7, P7-D6; synthetic data only, decision P7-DEC1): a clinician asks for access with the
 * code the patient gave them and reads the kinds of record the consent names, or looks a patient up, confirms their
 * name and year of birth (finding PR-2), opens an emergency access with a justification and sees the emergency dataset. Records are fetched through the bridge for each view and never kept.
 */
export default async function ClinicPage({ params, searchParams }: { params: Promise<{ lang: string }>; searchParams: Promise<Record<string, string | string[]>> }) {
  const { lang } = await params;
  if (!isLang(lang)) notFound();
  const t = translator(lang);
  const { notice } = await searchParams;
  const here = `/${lang}/clinic`;
  const session = await clinicSession(here);
  const access = currentAccess(session);
  let check = session.clinicIdentityCheck ?? null;
  if (check && check.expiresAt <= Date.now()) {
    store().update(session.id, { clinicIdentityCheck: undefined });
    check = null;
  }
  let lines: RecordLine[] | null = null;
  let ended = false;
  if (access) {
    const paths = access.purpose === 'ETREAT' ? [`/Patient/${access.patient}/$emergency-dataset`]
      : access.resourceTypes.map((rt) => `/${rt}?patient=${encodeURIComponent(access.patient)}`);
    const answers = await Promise.all(paths.map((p) => fhir(session, access, p)));
    if (answers.some((a) => a === null)) ended = true;
    else lines = answers.every((a) => a!.status === 200) ? answers.flatMap((a) => recordLinesOf(a!.body) ?? []) : null;
  }
  const hidden = <input type="hidden" name="lang" value={lang} />;
  const byType = (rt: string) => (lines ?? []).filter((l) => l.type === rt);
  const label = (v: string): string => (t.t(`clinic.status.${v}`) === `clinic.status.${v}` ? v : t.t(`clinic.status.${v}`));
  return (
    <section data-testid="clinic">
      <h1>{t.t('clinic.title')}</h1>
      <p className="notice notice-warning" role="note" data-testid="clinic-synthetic">{t.t('clinic.synthetic')}</p>
      <Notice t={t} notice={ended ? 'clinicAccessEnded' : notice} />

      {access && !ended && (
        <div data-testid="clinic-record" data-purpose={access.purpose}>
          <h2>{t.t(access.purpose === 'ETREAT' ? 'clinic.record.emergencyTitle' : 'clinic.record.title')}</h2>
          <p>{t.t('clinic.record.patient')}: <code dir="ltr" data-testid="clinic-patient">{access.patient}</code></p>
          <p>{t.t('clinic.record.until', { date: dateOf(new Date(access.expiresAt).toISOString(), lang, true) })}</p>
          {access.emergency && <p role="note">{t.t('clinic.record.reviewed', { date: dateOf(access.emergency.reviewDueAt, lang, true) })}</p>}
          {lines === null ? <p role="status" data-testid="clinic-record-unavailable">{t.t('clinic.record.unavailable')}</p>
            : RESOURCE_TYPES.filter((rt) => access.resourceTypes.includes(rt)).map((rt) => (
              <div key={rt} data-testid={`clinic-type-${rt}`}>
                <h3>{t.t(`health.type.${rt}`)}</h3>
                {byType(rt).length === 0 ? <p>{t.t('clinic.record.none')}</p> : (
                  <ul className="list">
                    {byType(rt).map((l) => (
                      <li key={l.id} data-testid={`clinic-line-${l.id}`}>
                        <span lang="en" dir="ltr">{l.text}</span>
                        {l.detail && <> — <span lang="en" dir="ltr">{l.detail}</span></>}
                        {[l.status, l.risk].filter((v): v is string => !!v).map((v) => <span key={v}> ({label(v)})</span>)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          <form action={closeAccess}>{hidden}<button type="submit" className="secondary" data-testid="clinic-close">{t.t('clinic.record.close')}</button></form>
        </div>
      )}

      <h2 id="request-title">{t.t('clinic.request.title')}</h2>
      <form action={requestAccess} aria-labelledby="request-title" data-testid="clinic-request-form">
        {hidden}
        <p>{t.t('clinic.request.intro')}</p>
        <label htmlFor="patientCode">{t.t('clinic.request.code')}</label>
        <input id="patientCode" name="patientCode" required dir="ltr" autoComplete="off" maxLength={14} aria-describedby="patientCode-hint" />
        <p id="patientCode-hint" className="hint">{t.t('clinic.request.hint')}</p>
        <button type="submit" data-testid="clinic-request">{t.t('clinic.request.submit')}</button>
      </form>

      <h2 id="emergency-title">{t.t('clinic.emergency.title')}</h2>
      <p>{t.t('clinic.emergency.intro')}</p>
      {!check ? (
        <form action={checkPatientIdentity} aria-labelledby="emergency-title" data-testid="clinic-identity-form">
          {hidden}
          <label htmlFor="nationalId">{t.t('clinic.emergency.nationalId')}</label>
          <input id="nationalId" name="nationalId" inputMode="numeric" pattern="99[0-9]{6}" required dir="ltr" autoComplete="off" aria-describedby="nationalId-hint" />
          <p id="nationalId-hint" className="hint">{t.t('clinic.emergency.lookupHint')}</p>
          <button type="submit" data-testid="clinic-identity-check">{t.t('clinic.emergency.lookup')}</button>
        </form>
      ) : (
        <div data-testid="clinic-identity" role="group" aria-labelledby="confirm-title">
          <h3 id="confirm-title">{t.t('clinic.emergency.confirmTitle')}</h3>
          <dl>
            <dt>{t.t('clinic.emergency.name')}</dt><dd data-testid="clinic-identity-name">{check.name}</dd>
            <dt>{t.t('clinic.emergency.birthYear')}</dt>
            <dd data-testid="clinic-identity-birth-year">{check.birthYear ?? t.t('clinic.emergency.birthYearUnknown')}</dd>
          </dl>
          <p className="hint">{t.t('clinic.emergency.confirmUntil', { date: dateOf(new Date(check.expiresAt).toISOString(), lang, true) })}</p>
          <form action={emergencyAccess} aria-labelledby="confirm-title" data-testid="clinic-emergency-form">
            {hidden}
            <label htmlFor="justification">{t.t('clinic.emergency.justification')}</label>
            <textarea id="justification" name="justification" required minLength={20} maxLength={1000} rows={4} aria-describedby="justification-hint" />
            <p id="justification-hint" className="hint">{t.t('clinic.emergency.hint')}</p>
            <button type="submit" className="danger" data-testid="clinic-emergency">{t.t('clinic.emergency.submit')}</button>
          </form>
          <form action={cancelIdentityCheck}>{hidden}<button type="submit" className="secondary" data-testid="clinic-identity-cancel">{t.t('clinic.emergency.cancel')}</button></form>
        </div>
      )}
    </section>
  );
}
