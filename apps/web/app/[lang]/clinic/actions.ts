'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { accessOf, healthNotice, isUuid, PATIENT_CODE, SYNTHETIC_NATIONAL_ID } from '@/lib/health';
import { isLang, type Lang } from '@/lib/locales';
import { config, currentSession, loginUrl, store } from '@/server/context';
import { health } from '@/server/health';

/**
 * The clinic demo app's actions (Phase 7, P7-D6; synthetic data only): ask for access with the patient's code, open an
 * emergency access with a justification, close the record, and the supervising authority's review. The bridge checks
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

/** J6 step 6: emergency access (break-glass) with a justification; the emergency dataset only, 30 minutes, reviewed. */
export async function emergencyAccess(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/clinic`;
  const nationalId = str(form, 'nationalId');
  const justification = str(form, 'justification');
  if (!SYNTHETIC_NATIONAL_ID.test(nationalId)) redirect(`${page}?notice=healthSyntheticOnly`);
  if (justification.length < 20 || justification.length > 1000) redirect(`${page}?notice=clinicJustification`);
  const s = await clinician(page);
  const r = await health(s, '/v1/health/emergency-access', page, { method: 'POST', body: { nationalId, justification } });
  const access = r.status === 201 ? accessOf(r.body) : null;
  if (access) store().update(s.id, { clinicAccess: access });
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
