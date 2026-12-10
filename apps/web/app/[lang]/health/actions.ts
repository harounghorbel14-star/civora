'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { eidStartOf, healthNotice, HealthStepUpRequired, isUuid, PRACTITIONER_ID, RESOURCE_TYPES, SYNTHETIC_NATIONAL_ID } from '@/lib/health';
import { isLang, type Lang } from '@/lib/locales';
import { config, currentSession, loginUrl, store } from '@/server/context';
import { health } from '@/server/health';

/**
 * The patient's health actions (Phase 7, synthetic data only): link the account to the record (through the national eID,
 * or to a synthetic record in dev and test), give a consent
 * to a named clinician, withdraw it, mark a notice read. POST from this site only (server actions), post/redirect/get
 * with a notice name. The bridge decides (Cedar policy, step-up for consents); nothing clinical passes through here.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string).trim() : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function patient(page: string) {
  const cfg = config();
  if (cfg.appMode !== 'citizen' || !cfg.healthUrl) redirect(page.split('/health')[0] || '/ar');
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return s;
}

/**
 * Finding PR-1: links this account to the patient's record through the national eID (SIMULATED in this prototype).
 * The bridge starts an attempt bound to this account and builds the eID's authorization request (PKCE, nonce, a fresh
 * sign-in); the attempt is kept in the session and completed by /health/eid/complete when the eID sends the browser back.
 */
export async function startHealthEidLink(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/health`;
  const s = await patient(page);
  const r = await health(s, '/v1/health/link/eid', page, { method: 'POST', body: { locale: lang } });
  const started = r.status === 201 ? eidStartOf(r.body) : null;
  if (started) {
    store().update(s.id, { healthEidAttempt: { id: started.id, lang } });
    navigate(started.authorizationUrl);
  }
  redirect(`${page}?notice=${healthNotice(r.status === 201 ? 502 : r.status, r.body, 'healthEidLinked')}`);
}

/** Dev and test only (decision P7-DEC1): links this account to the synthetic record with this synthetic national id. */
export async function linkRecord(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/health`;
  const nationalId = str(form, 'nationalId');
  if (!SYNTHETIC_NATIONAL_ID.test(nationalId)) redirect(`${page}?notice=healthSyntheticOnly`);
  const s = await patient(page);
  const r = await health(s, '/v1/health/link', page, { method: 'POST', body: { nationalId } });
  redirect(`${page}?notice=${healthNotice(r.status, r.body, 'healthLinked')}`);
}

/** A consent for one clinician, some kinds of record, a number of hours (step-up: the bridge wants a recent sign-in). */
export async function grantConsent(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/health`;
  const practitionerId = str(form, 'practitionerId').toUpperCase();
  const resourceTypes = form.getAll('resourceTypes').filter((t): t is string => typeof t === 'string' && (RESOURCE_TYPES as readonly string[]).includes(t));
  const hours = Number(str(form, 'hours'));
  if (!PRACTITIONER_ID.test(practitionerId)) redirect(`${page}?notice=healthInvalidLicence`);
  if (!resourceTypes.length) redirect(`${page}?notice=healthChooseTypes`);
  if (![1, 24, 72, 168, 720].includes(hours)) redirect(`${page}?notice=healthInvalidDuration`);
  const s = await patient(page);
  try {
    const r = await health<{ id?: string; patientCode?: string; practitionerName?: string }>(s, '/v1/health/consents', page,
      { method: 'POST', body: { practitionerId, resourceTypes, hours, purpose: 'TREAT' } });
    if (r.status === 201 && isUuid(r.body?.id) && typeof r.body?.patientCode === 'string') {
      // The code the patient gives the clinician: shown once on the next page, never in a URL.
      store().update(s.id, { healthGranted: { id: r.body.id, patientCode: r.body.patientCode, practitionerName: String(r.body.practitionerName ?? practitionerId).slice(0, 120) } });
    }
    redirect(`${page}?notice=${healthNotice(r.status, r.body, 'healthGranted')}`);
  } catch (e) {
    if (e instanceof HealthStepUpRequired) redirect(`${page}?notice=healthStepUp`);
    throw e;
  }
}

/** Withdraws a consent: in force at once (every read is checked); step-up. */
export async function revokeConsent(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/health`;
  const id = str(form, 'id');
  if (!isUuid(id)) redirect(`${page}?notice=invalid`);
  const s = await patient(page);
  try {
    const r = await health(s, `/v1/health/consents/${id}:revoke`, page, { method: 'POST' });
    redirect(`${page}?notice=${healthNotice(r.status, r.body, 'healthRevoked')}`);
  } catch (e) {
    if (e instanceof HealthStepUpRequired) redirect(`${page}?notice=healthStepUp`);
    throw e;
  }
}

export async function readHealthNotice(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/health`;
  const id = str(form, 'id');
  if (!isUuid(id)) redirect(`${page}?notice=invalid`);
  const s = await patient(page);
  const r = await health(s, `/v1/health/notices/${id}/read`, page, { method: 'POST' });
  redirect(`${page}?notice=${healthNotice(r.status, r.body, 'messageRead')}`);
}
