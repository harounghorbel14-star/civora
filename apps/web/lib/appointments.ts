import { formatDate } from '@civora/i18n';
import { type Label, UUID } from './cases';
import { LOCALES, type Lang } from './locales';

/**
 * Appointments in the web app (P6-D4, P6-F7; doc phase-6/08). The core keeps the places (one conditional update per
 * place) and decides who may book, move or cancel; these helpers only read its answers defensively and shape them for
 * the pages. Times are shown in the office's time zone, the cell's (ADR-022), whatever the browser's.
 */

export const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const APPOINTMENT_STATES = ['booked', 'cancelled', 'attended', 'no-show'] as const;
/** The message key of an appointment's state; an unknown one shows as booked rather than as raw text. */
export const apptStateKey = (s: string): string => `appt.state.${(APPOINTMENT_STATES as readonly string[]).includes(s) ? s : 'booked'}`;

/**
 * P7-F4: in person at the office, or remote (a teleconsultation). Scheduling only: CIVORA holds no video link and no
 * clinical content. Anything but "remote" reads as in person, the Phase 6 default.
 */
export type AppointmentMode = 'in-person' | 'remote';
export const modeOf = (v: unknown): AppointmentMode => (v === 'remote' ? 'remote' : 'in-person');

export interface Office { officeId: string; tenantId: string; name: Label; timeZone: string; slotMinutes: number; horizonDays: number; minNoticeMinutes: number; maxPerPerson: number; active: boolean; mode?: string }
export function officesOf(body: unknown): Office[] {
  return Array.isArray(body) ? (body as Office[]).filter((o) => o && typeof o.officeId === 'string' && UUID.test(o.officeId) && typeof o.timeZone === 'string' && o.active === true) : [];
}

export interface Slot { id: string; startsAt: string; endsAt: string; available: number }
export interface Slots { officeId: string; timeZone: string; mode?: string; from: string; days: number; slots: Slot[] }
export function slotsOf(body: unknown): Slots | null {
  const s = body as Slots | null;
  return s && typeof s.timeZone === 'string' && DAY.test(s.from ?? '') && Array.isArray(s.slots)
    ? { ...s, slots: s.slots.filter((x) => x && typeof x.id === 'string' && UUID.test(x.id) && typeof x.startsAt === 'string' && Number.isInteger(x.available)) }
    : null;
}

export interface ApptEvent { seq: number; at: string; kind: string; by: string; reason: string | null }
export interface Appointment {
  id: string; reference: string; officeId: string; office: Label | null; timeZone: string | null; caseId: string | null;
  startsAt: string; endsAt: string; state: string; mode?: string; version: number; canChange: boolean; history: ApptEvent[];
}
export function appointmentOf(body: unknown): Appointment | null {
  const a = body as Appointment | null;
  return a && typeof a.id === 'string' && UUID.test(a.id) && typeof a.startsAt === 'string' && Number.isInteger(a.version) && Array.isArray(a.history) ? a : null;
}

export interface MyAppointment { id: string; reference: string; officeId: string; caseId: string | null; startsAt: string; endsAt: string; state: string; mode?: string; version: number }
export function myAppointmentsOf(body: unknown): MyAppointment[] | null {
  return Array.isArray(body) ? (body as MyAppointment[]).filter((a) => a && typeof a.id === 'string' && UUID.test(a.id) && typeof a.startsAt === 'string') : null;
}

export interface OfficeDay { officeId: string; date: string; timeZone: string; appointments: (MyAppointment & { personId: string })[] }
export function officeDayOf(body: unknown): OfficeDay | null {
  const d = body as OfficeDay | null;
  return d && typeof d.officeId === 'string' && DAY.test(d.date ?? '') && Array.isArray(d.appointments) ? d : null;
}

/** A time in the office's zone: "Mon 7 Dec 2026, 09:30" in the reader's language. */
export const whenOf = (iso: string, lang: Lang, timeZone: string, withDay = true): string =>
  // A 24-hour clock in every language, as offices post their hours and as the notifications write them (CLDR gives
  // fr-TN a 12-hour clock).
  formatDate(new Date(iso), LOCALES[lang], withDay ? { dateStyle: 'full', timeStyle: 'short', hourCycle: 'h23' } : { timeStyle: 'short', hourCycle: 'h23' }, 'latn', timeZone);

/** The day of an instant in the office's zone: "Monday 7 December 2026" in the reader's language. */
export const dayOf = (iso: string, lang: Lang, timeZone: string): string =>
  formatDate(new Date(iso), LOCALES[lang], { dateStyle: 'full' }, 'latn', timeZone);

/** The local day (YYYY-MM-DD) of an instant in a zone. */
export const localDay = (iso: string, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

/** Slots grouped by their local day, in order; full times are kept (shown, not offered) so the page tells the truth. */
export function byDay(slots: Slot[], timeZone: string): { day: string; slots: Slot[] }[] {
  const out: { day: string; slots: Slot[] }[] = [];
  for (const s of [...slots].sort((a, b) => a.startsAt.localeCompare(b.startsAt))) {
    const day = localDay(s.startsAt, timeZone);
    if (out.at(-1)?.day !== day) out.push({ day, slots: [] });
    out.at(-1)!.slots.push(s);
  }
  return out;
}

/** The day `n` days after a YYYY-MM-DD day (calendar arithmetic, no time zone involved). */
export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The notice after booking, moving or cancelling, from the core's answer. */
export function appointmentNotice(status: number, ok: string): string {
  if (status >= 200 && status < 300) return ok;
  if (status === 409) return 'slotTaken';
  if (status === 429) return 'appointmentLimit';
  if (status === 404) return 'appointmentNotFound';
  if (status === 400) return 'appointmentInvalid';
  if (status === 403) return 'appointmentRefused';
  return 'appointmentUnavailable';
}
