'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { accessOf, healthNotice, identityCheckOf, isLinkRemovalReason, isUuid, PATIENT_CODE, problemCode, SOURCE_PATIENT, SYNTHETIC_NATIONAL_ID } from '@/lib/health';
import { isLang, type Lang } from '@/lib/locales';
import { config, currentSession, loginUrl, store } from '@/server/context';
import { health } from '@/server/health';

/**
 * The clinic demo app's actions (Phase 7, P7-D6; synthetic data only): ask for access with the patient's code, look up
 * and confirm a patient, then open an emergency access with a justification, close the record, and the supervising authority's review. The bridge checks
 * the consent, the licence and the policy, and logs every step; the scoped token it issues stays on this server.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string).trim() : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function clinician(page: string) {
  if (config().appMode !== 'clinic') redirect('/ar');
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return s;
}

/** J6 steps 2–3: the patient's code, from the patient; a scoped token for the kinds of record the consent names. */
export async function requestAccess(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic`;
  const patientCode = str(form, 'patientCode').toUpperCase().replace(/[\s-]/g, '');
  if (!PATIENT_CODE.test(patientCode)) redirect(`${page}?notice=clinicInvalidCode`);
  const s = await clinician(page);
  const r = await health(s, '/v1/health/access-requests', page, { method: 'POST', body: { patientCode, purpose: 'TREAT' } });
  const access = r.status === 201 ? accessOf(r.body) : null;
  if (access) store().update(s.id, { clinicAccess: access });
  redirect(`${page}?notice=${access ? 'clinicAccessGranted' : healthNotice(r.status === 201 ? 502 : r.status, r.body, 'clinicAccessGranted')}`);
}

/**
 * J6 step 6, first part (finding PR-2): look the patient up by their synthetic national number. The bridge checks the
 * licence and the policy, records the look-up in the patient's access log, and answers the name and year of birth only,
 * so that the clinician can confirm it is the person in their care before any record is opened.
 */
export async function checkPatientIdentity(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic`;
  const nationalId = str(form, 'nationalId');
  if (!SYNTHETIC_NATIONAL_ID.test(nationalId)) redirect(`${page}?notice=healthSyntheticOnly`);
  const s = await clinician(page);
  const r = await health(s, '/v1/health/emergency-access/identity-checks', page, { method: 'POST', body: { nationalId } });
  const check = r.status === 201 ? identityCheckOf(r.body) : null;
  store().update(s.id, { clinicIdentityCheck: check ?? undefined });
  redirect(`${page}?notice=${check ? 'clinicIdentityShown' : healthNotice(r.status === 201 ? 502 : r.status, r.body, 'clinicIdentityShown')}`);
}

/** Not the right patient: the look-up is dropped (it also ends by itself after 10 minutes; nothing was opened). */
export async function cancelIdentityCheck(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic`;
  const s = await clinician(page);
  store().update(s.id, { clinicIdentityCheck: undefined });
  redirect(`${page}?notice=clinicIdentityCancelled`);
}

/**
 * J6 step 6, second part: emergency access (break-glass) for the patient just confirmed, with a justification; the
 * emergency dataset only, 30 minutes, reviewed. The look-up is the one kept in this session, never one from the form.
 */
export async function emergencyAccess(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic`;
  const justification = str(form, 'justification');
  const s = await clinician(page);
  const check = s.clinicIdentityCheck;
  if (!check || check.expiresAt <= Date.now()) {
    store().update(s.id, { clinicIdentityCheck: undefined });
    redirect(`${page}?notice=clinicIdentityCheckEnded`);
  }
  if (justification.length < 20 || justification.length > 1000) redirect(`${page}?notice=clinicJustification`);
  const r = await health(s, '/v1/health/emergency-access', page, { method: 'POST', body: { identityCheckId: check.id, justification } });
  const access = r.status === 201 ? accessOf(r.body) : null;
  // A look-up used, expired or unknown ends; one sent too soon after the look-up (ASVS V2.4.2) stays, to send again.
  const ended = r.status === 404 || (r.status === 409 && problemCode(r.body) !== 'too-fast');
  if (access || ended) store().update(s.id, { clinicIdentityCheck: undefined, ...(access ? { clinicAccess: access } : {}) });
  redirect(`${page}?notice=${access ? 'clinicEmergencyOpened' : healthNotice(r.status === 201 ? 502 : r.status, r.body, 'clinicEmergencyOpened')}`);
}

/** Closes the record on this screen: the scoped token is dropped (it also ends by itself). */
export async function closeAccess(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic`;
  const s = await clinician(page);
  store().update(s.id, { clinicAccess: undefined });
  redirect(`${page}?notice=clinicClosed`);
}

/** The supervising authority's review of an emergency access (within 72 hours; a note when not justified). */
export async function reviewEmergency(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic/supervision`;
  const id = str(form, 'id');
  const outcome = str(form, 'outcome');
  const note = str(form, 'note');
  if (!isUuid(id) || (outcome !== 'justified' && outcome !== 'not-justified')) redirect(`${page}?notice=invalid`);
  if (outcome === 'not-justified' && note.length < 10) redirect(`${page}?notice=clinicNoteRequired`);
  const s = await clinician(page);
  const r = await health(s, `/v1/supervision/emergency-accesses/${id}/review`, page, { method: 'POST', body: { outcome, ...(note ? { note } : {}) } });
  redirect(`${page}?notice=${healthNotice(r.status, r.body, 'clinicReviewed')}`);
}

/**
 * Finding R-3: the supervising authority removes the link between an account and a record (a wrong person linked, or
 * an account taken over). The bridge revokes the consents the account gave, keeps the reason and the note sealed, logs
 * it in the patient's access log and tells the patient.
 */
export async function removeHealthLink(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic/supervision`;
  const patient = str(form, 'patient');
  const reason = str(form, 'reason');
  const note = str(form, 'note');
  if (!SOURCE_PATIENT.test(patient) || !isLinkRemovalReason(reason)) redirect(`${page}?notice=invalid`);
  if (note.length < 10 || note.length > 1000) redirect(`${page}?notice=clinicLinkNoteRequired`);
  const s = await clinician(page);
  const r = await health(s, '/v1/supervision/link-removals', page, { method: 'POST', body: { patient, reason, note } });
  const code = healthNotice(r.status, r.body, 'clinicLinkRemoved');
  redirect(`${page}?notice=${code === 'clinicNoteRequired' ? 'clinicLinkNoteRequired' : code}`);
}
