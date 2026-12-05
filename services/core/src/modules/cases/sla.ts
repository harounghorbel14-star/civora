import { addWorkingDays, type PackCalendar, workingDaysBetween } from '@civora/country-packs';

/**
 * P6-F4 deadlines (ADR-022): counted in the cell's time zone, in working days from the pack's calendar or in calendar
 * days, as the case type says. The day the case is submitted is not counted; the case is due at the end of the last
 * day (local midnight). While the case waits for the applicant the clock stops: on the answer, the deadline moves by
 * the days that passed, counted the same way (the day of the request not counted, the day of the answer counted).
 */
export interface Sla { deadline: number | null; unit: 'working-days' | 'calendar-days' | null }

function parts(at: Date, tz: string): Record<string, number> {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(at)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

/** The local date (YYYY-MM-DD) of an instant in a time zone. */
export function localDate(at: Date, tz: string): string {
  const p = parts(at, tz);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function offsetMs(at: Date, tz: string): number {
  const p = parts(at, tz);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(at.getTime() / 1000) * 1000;
}

/** The instant a local date starts in a time zone (twice, so a change of offset that day is followed). */
export function startOfLocalDay(iso: string, tz: string): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d);
  let t = wall - offsetMs(new Date(wall), tz);
  t = wall - offsetMs(new Date(t), tz);
  return new Date(t);
}

export function addCalendarDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** The end of a local day: the start of the next one. */
export function endOfLocalDay(iso: string, tz: string): Date {
  return startOfLocalDay(addCalendarDays(iso, 1), tz);
}

/** When a case submitted at `submittedAt` is due, or null when the case type has no deadline (an unverified value is null). */
export function dueAt(submittedAt: Date, sla: Sla, cal: PackCalendar, tz: string): Date | null {
  if (sla.deadline === null || sla.unit === null) return null;
  const start = localDate(submittedAt, tz);
  const last = sla.unit === 'working-days' ? addWorkingDays(start, sla.deadline, cal) : addCalendarDays(start, sla.deadline);
  return endOfLocalDay(last, tz);
}

/** The days a pause counts for: working days (or calendar days) after the day it started, up to and including the day it ended. */
export function pausedDays(from: Date, to: Date, sla: Sla, cal: PackCalendar, tz: string): number {
  const a = localDate(from, tz);
  const b = localDate(to, tz);
  if (b <= a) return 0;
  return sla.unit === 'working-days' ? workingDaysBetween(a, b, cal) : daysBetween(a, b);
}

/** The deadline after a pause: moved by the days the pause counts for; never earlier. */
export function extendedDue(due: Date, from: Date, to: Date, sla: Sla, cal: PackCalendar, tz: string): Date {
  const n = pausedDays(from, to, sla, cal, tz);
  if (n === 0) return due;
  const last = localDate(new Date(due.getTime() - 1), tz);
  return endOfLocalDay(sla.unit === 'working-days' ? addWorkingDays(last, n, cal) : addCalendarDays(last, n), tz);
}
