'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { appointmentNotice } from '@/lib/appointments';
import { UUID } from '@/lib/cases';
import { StepUpRequired } from '@/lib/core';
import { isLang, type Lang } from '@/lib/locales';
import { config, core, currentSession, loginUrl } from '@/server/context';

/**
 * The citizen's appointment actions (P6-F7): book a place, move it, cancel it. POST from this site only (server
 * actions), post/redirect/get with a notice name. The core keeps the places and decides; a full time answers 409 and
 * nothing is taken.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string) : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function citizen(lang: Lang, page: string) {
  if (config().appMode !== 'citizen') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return s;
}

/** Book the chosen time, for the request named on the page if any. */
export async function bookAppointment(form: FormData): Promise<void> {
  const lang = langOf(form);
  const office = str(form, 'office'), slotId = str(form, 'slotId'), caseId = str(form, 'case');
  if (!UUID.test(office)) redirect(`/${lang}/appointments?notice=appointmentInvalid`);
  const page = `/${lang}/appointments/new?${new URLSearchParams({ office, ...(UUID.test(caseId) ? { case: caseId } : {}) })}`;
  if (!UUID.test(slotId)) redirect(`${page}&notice=appointmentChoose`);
  const s = await citizen(lang, page);
  try {
    const r = await core<{ id?: string }>(s, '/v1/appointments', page, { method: 'POST', body: { slotId, ...(UUID.test(caseId) ? { caseId } : {}) } });
    if (r.status === 201 && typeof r.body?.id === 'string' && UUID.test(r.body.id)) redirect(`/${lang}/appointments/${r.body.id}?notice=appointmentBooked`);
    redirect(`${page}&notice=${appointmentNotice(r.status, 'appointmentBooked')}`);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}&notice=stepUp`);
    throw e;
  }
}

/** Move an appointment to another time of the same office, at the version the page showed. */
export async function moveAppointment(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id'), slotId = str(form, 'slotId'), version = Number(str(form, 'version'));
  if (!UUID.test(id)) redirect(`/${lang}/appointments?notice=appointmentInvalid`);
  const page = `/${lang}/appointments/${id}`;
  if (!UUID.test(slotId)) redirect(`${page}?notice=appointmentChoose`);
  if (!Number.isInteger(version) || version < 1) redirect(`${page}?notice=appointmentInvalid`);
  const s = await citizen(lang, page);
  try {
    const r = await core(s, `/v1/appointments/${id}`, page, { method: 'PATCH', body: { expectedVersion: version, slotId } });
    redirect(`${page}?notice=${appointmentNotice(r.status, 'appointmentMoved')}`);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
}

/** Cancel an appointment; the place is free again. Cancelling twice changes nothing. */
export async function cancelAppointment(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id');
  if (!UUID.test(id)) redirect(`/${lang}/appointments?notice=appointmentInvalid`);
  const page = `/${lang}/appointments/${id}`;
  const s = await citizen(lang, page);
  try {
    const r = await core(s, `/v1/appointments/${id}`, page, { method: 'DELETE' });
    redirect(`${page}?notice=${appointmentNotice(r.status, 'appointmentCancelled')}`);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
}
