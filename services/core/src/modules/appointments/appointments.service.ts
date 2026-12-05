import type { LoadedPack } from '@civora/country-packs';
import type { AppointmentAction, PolicyEngine } from '@civora/policies';
import type { CaseReferences } from '../cases/public-api';
import { APPOINTMENT_MODES, type AppointmentEventRow, type AppointmentMode, type AppointmentRow, AppointmentsError, type AppointmentsRepository, type CalendarRow, type Caller } from './appointments.repository';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const CANCEL_REASONS = ['applicant-request', 'office-unavailable', 'duplicate', 'other'] as const;

const invalid = (m: string): never => { throw new AppointmentsError('invalid', m); };
const notFound = (m: string): never => { throw new AppointmentsError('not-found', m); };

function isDate(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function int(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) invalid(`${name}: a whole number from ${min} to ${max}`);
  return v as number;
}

/** The local date (YYYY-MM-DD) of an instant in a time zone. */
export function localToday(tz: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** The staff member's actor kinds from their realm roles (the same mapping as the cases module). */
export function staffActors(roles: readonly string[]): string[] {
  const out: string[] = [];
  if (roles.includes('case-handler') || roles.includes('officer')) out.push('officer');
  if (roles.includes('supervisor')) out.push('supervisor');
  return out;
}

export interface CalendarInput {
  name?: unknown; hours?: unknown; slotMinutes?: unknown; capacity?: unknown; horizonDays?: unknown; minNoticeMinutes?: unknown;
  maxPerPerson?: unknown; closedDates?: unknown; active?: unknown; mode?: unknown; expectedVersion?: unknown;
}

/**
 * Appointments (Phase 6 week 5: P6-D4, P6-F7, P6-API3). Offices publish a calendar; citizens book, move and cancel a
 * place; the office's staff see the day's appointments, move or cancel them and record attendance. Capacity is kept by
 * the database (one conditional update per place, migration 1766188800000); this layer checks input, who may act
 * (Cedar for staff, ADR-006), and an appointment's case (the cases module's public API).
 */
export class Appointments {
  constructor(
    private readonly repo: AppointmentsRepository,
    private readonly pack: LoadedPack,
    private readonly policy: PolicyEngine,
    private readonly units: { unitExists(caller: Caller, unitId: string): Promise<boolean> },
    private readonly cases: () => CaseReferences | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private allowed(caller: Caller, action: AppointmentAction, r: { id: string; tenantId: string; officeId: string }, officeTenant: string): boolean {
    if (!caller.tenantId) return false;
    return this.policy.appointmentDecision({
      action,
      staff: { id: caller.personId, tenant: caller.tenantId, memberOf: caller.units, supervises: caller.supervised, actors: caller.actors },
      resource: { id: r.id, tenant: r.tenantId, office: r.officeId, officeTenant },
    }).allowed;
  }

  private calendarView(c: CalendarRow) {
    return {
      officeId: c.officeId, tenantId: c.tenantId, name: c.name, timeZone: c.timeZone, hours: c.hours, slotMinutes: c.slotMinutes,
      capacity: c.capacity, horizonDays: c.horizonDays, minNoticeMinutes: c.minNoticeMinutes, maxPerPerson: c.maxPerPerson,
      closedDates: c.closedDates, active: c.active, mode: c.mode, version: c.version,
    };
  }

  /** Offices taking appointments, with their opening hours and rules (public: no personal data). */
  async offices(tenantId?: string): Promise<unknown[]> {
    if (tenantId !== undefined && !UUID.test(tenantId)) invalid('tenantId: a uuid');
    return (await this.repo.calendars(tenantId)).map((c) => this.calendarView(c));
  }

  /**
   * The institution's administrator, or a supervisor of the office (Cedar WA3), sets the office's calendar. The cell's
   * time zone and the pack's holidays are added here: offices do not choose them.
   */
  async setCalendar(caller: Caller, officeId: string, body: CalendarInput): Promise<{ officeId: string; version: number }> {
    if (!caller.tenantId) throw new AppointmentsError('forbidden', 'for an institution\'s staff');
    if (!UUID.test(officeId)) invalid('officeId: a uuid');
    const name = body.name as Record<string, unknown> | undefined;
    if (!name || typeof name !== 'object' || Array.isArray(name) || Object.keys(name).sort().join() !== 'ar,en,fr'
      || !Object.values(name).every((v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 200)) {
      invalid('name: the office\'s name in ar, fr and en (1 to 200 characters each)');
    }
    const hours = body.hours as Record<string, unknown> | undefined;
    if (!hours || typeof hours !== 'object' || Array.isArray(hours)) invalid('hours: an object by ISO day of the week, "1" (Monday) to "7" (Sunday)');
    for (const [day, ranges] of Object.entries(hours!)) {
      if (!/^[1-7]$/.test(day) || !Array.isArray(ranges) || ranges.length > 4
        || !ranges.every((r) => Array.isArray(r) && r.length === 2 && HHMM.test(String(r[0])) && HHMM.test(String(r[1])))) {
        invalid(`hours: day ${day} has at most four ranges of ["HH:MM", "HH:MM"]`);
      }
    }
    const closed = body.closedDates === undefined ? [] : body.closedDates;
    if (!Array.isArray(closed) || closed.length > 200 || !closed.every(isDate)) invalid('closedDates: at most 200 dates, YYYY-MM-DD');
    if (body.active !== undefined && typeof body.active !== 'boolean') invalid('active: true or false');
    if (body.mode !== undefined && !(APPOINTMENT_MODES as readonly unknown[]).includes(body.mode)) invalid('mode: in-person or remote');
    const expectedVersion = body.expectedVersion === undefined ? null : int(body.expectedVersion, 'expectedVersion', 0, 1_000_000);
    const input = {
      name: name as Record<string, string>,
      hours: hours as Record<string, [string, string][]>,
      slotMinutes: int(body.slotMinutes, 'slotMinutes', 5, 240),
      capacity: int(body.capacity, 'capacity', 1, 100),
      horizonDays: int(body.horizonDays, 'horizonDays', 1, 90),
      minNoticeMinutes: int(body.minNoticeMinutes ?? 0, 'minNoticeMinutes', 0, 10080),
      maxPerPerson: int(body.maxPerPerson ?? 1, 'maxPerPerson', 1, 5),
      // The office's own closures and the pack's public holidays (as the pack has them: verified or not).
      closedDates: [...new Set([...(closed as string[]), ...this.pack.pack.calendar.holidays.map((h) => h.date)])].sort(),
      timeZone: this.pack.pack.timeZone,
      active: (body.active as boolean | undefined) ?? true,
      // P7-F4: a teleconsultation is scheduled like any appointment; CIVORA holds no video link and no clinical content.
      mode: (body.mode as AppointmentMode | undefined) ?? 'in-person',
    };
    if (!(await this.units.unitExists(caller, officeId))) notFound('office not found');
    const existing = await this.repo.calendar(officeId);
    if (existing && existing.tenantId !== caller.tenantId) notFound('office not found');
    if (!caller.tenantAdmin && !this.allowed(caller, 'calendar:configure', { id: officeId, tenantId: caller.tenantId, officeId }, existing?.tenantId ?? caller.tenantId)) {
      throw new AppointmentsError('forbidden', 'the institution\'s administrator or the office\'s supervisor sets its calendar');
    }
    const version = await this.repo.setCalendar(caller, officeId, expectedVersion, input);
    return { officeId, version };
  }

  /** Bookable times of an office: `days` local days from `from` (default today), each with the places left. */
  async slots(officeId: string, q: { from?: string; days?: string }): Promise<unknown> {
    if (!UUID.test(officeId)) invalid('officeId: a uuid');
    const cal = await this.repo.calendar(officeId);
    if (!cal || !cal.active) notFound('this office takes no appointments');
    const from = q.from ?? localToday(cal!.timeZone, this.now());
    if (!isDate(from)) invalid('from: YYYY-MM-DD');
    const days = q.days === undefined ? 7 : Number(q.days);
    if (!Number.isInteger(days) || days < 1 || days > 31) invalid('days: 1 to 31');
    const rows = await this.repo.slots(officeId, from, days);
    return {
      officeId, timeZone: cal!.timeZone, mode: cal!.mode, from, days,
      slots: rows.map((s) => ({ id: s.id, startsAt: s.startsAt, endsAt: s.endsAt, available: s.capacity - s.booked })),
    };
  }

  /** A citizen books a place, possibly for one of their open cases handled at this office. */
  async book(caller: Caller, body: { slotId?: unknown; caseId?: unknown }): Promise<unknown> {
    if (caller.tenantId) throw new AppointmentsError('forbidden', 'appointments are booked by citizens');
    if (typeof body.slotId !== 'string' || !UUID.test(body.slotId)) invalid('slotId: a uuid');
    if (body.caseId !== undefined && body.caseId !== null && (typeof body.caseId !== 'string' || !UUID.test(body.caseId))) invalid('caseId: a uuid');
    const slot = await this.repo.slot(body.slotId as string);
    if (!slot) notFound('slot not found');
    const caseId = (body.caseId as string | undefined) ?? null;
    if (caseId) {
      const refs = this.cases();
      if (!refs) throw new AppointmentsError('unavailable', 'cases are not available in this cell');
      const ref = await refs!.applicantCase(caller.personId, caseId);
      if (!ref) notFound('case not found');
      if (!ref!.open) throw new AppointmentsError('conflict', 'the case is closed');
      if (ref!.tenantId !== slot!.tenantId || (ref!.officeId !== null && ref!.officeId !== slot!.officeId)) {
        throw new AppointmentsError('conflict', 'the case is handled at another office');
      }
    }
    const made = await this.repo.book(caller, slot!.id, caseId);
    return this.get(caller, made.id);
  }

  /** One appointment: the applicant's view, or the office staff's (Cedar WA1 and row-level security). */
  async get(caller: Caller, id: string): Promise<Record<string, unknown>> {
    if (!UUID.test(id)) notFound('appointment not found');
    const found = await this.repo.appointment(caller, id);
    if (!found) notFound('appointment not found');
    const { row, events } = found!;
    const cal = await this.repo.calendar(row.officeId);
    if (caller.tenantId && !this.allowed(caller, 'appointment:view', row, cal?.tenantId ?? '-')) notFound('appointment not found');
    return caller.tenantId ? this.staffView(row, events, cal, caller) : this.applicantView(row, events, cal);
  }

  private changeable(row: AppointmentRow): boolean {
    return row.state === 'booked' && row.startsAt.getTime() > this.now().getTime();
  }

  private applicantView(row: AppointmentRow, events: AppointmentEventRow[], cal: CalendarRow | null): Record<string, unknown> {
    return {
      id: row.id, reference: row.reference, officeId: row.officeId, office: cal?.name ?? null, timeZone: cal?.timeZone ?? null, caseId: row.caseId,
      startsAt: row.startsAt, endsAt: row.endsAt, state: row.state, mode: row.mode, version: row.version, canChange: this.changeable(row),
      history: events.map((e) => ({ seq: e.seq, at: e.at, kind: e.kind, by: e.actorKind, reason: e.reason })),
    };
  }

  private staffView(row: AppointmentRow, events: AppointmentEventRow[], cal: CalendarRow | null, caller: Caller): Record<string, unknown> {
    const manage = this.allowed(caller, 'appointment:manage', row, cal?.tenantId ?? '-');
    return {
      ...this.applicantView(row, events, cal), tenantId: row.tenantId, personId: row.personId, slotId: row.slotId, createdAt: row.createdAt,
      canChange: manage && this.changeable(row),
      canRecordAttendance: manage && row.state === 'booked' && row.startsAt.getTime() <= this.now().getTime(),
      history: events.map((e) => ({ seq: e.seq, at: e.at, kind: e.kind, by: e.actorKind, actorId: e.actorId, slotId: e.slotId, fromSlotId: e.fromSlotId, reason: e.reason })),
    };
  }

  /** The citizen's appointments, the next first. */
  async mine(caller: Caller): Promise<unknown[]> {
    if (caller.tenantId) throw new AppointmentsError('forbidden', 'for citizens');
    const rows = await this.repo.mine(caller, 200);
    return rows.map((r) => ({ id: r.id, reference: r.reference, officeId: r.officeId, caseId: r.caseId, startsAt: r.startsAt, endsAt: r.endsAt, state: r.state, mode: r.mode, version: r.version }));
  }

  /** An office's appointments on a local day (default today), for its staff. */
  async officeDay(caller: Caller, officeId: string, date?: string): Promise<unknown> {
    if (!caller.tenantId) throw new AppointmentsError('forbidden', 'for an institution\'s staff');
    if (!UUID.test(officeId)) notFound('office not found');
    const cal = await this.repo.calendar(officeId);
    if (!cal || cal.tenantId !== caller.tenantId) notFound('office not found');
    const day = date ?? localToday(cal!.timeZone, this.now());
    if (!isDate(day)) invalid('date: YYYY-MM-DD');
    if (!this.allowed(caller, 'appointment:view', { id: `office:${officeId}`, tenantId: cal!.tenantId, officeId }, cal!.tenantId)) {
      throw new AppointmentsError('forbidden', 'staff of the office only');
    }
    const rows = await this.repo.officeDay(caller, officeId, day);
    return {
      officeId, date: day, timeZone: cal!.timeZone,
      appointments: rows.map((r) => ({ id: r.id, reference: r.reference, personId: r.personId, caseId: r.caseId, startsAt: r.startsAt, endsAt: r.endsAt, state: r.state, mode: r.mode, version: r.version })),
    };
  }

  /** Staff may act on an appointment they can see only with Cedar WA2; the database checks the office again. */
  private async staffMayManage(caller: Caller, id: string): Promise<void> {
    if (!caller.tenantId) return;
    const found = await this.repo.appointment(caller, id);
    if (!found) notFound('appointment not found');
    const cal = await this.repo.calendar(found!.row.officeId);
    if (!this.allowed(caller, 'appointment:view', found!.row, cal?.tenantId ?? '-')) notFound('appointment not found');
    if (!this.allowed(caller, 'appointment:manage', found!.row, cal?.tenantId ?? '-')) {
      throw new AppointmentsError('forbidden', 'an officer or supervisor of the office');
    }
  }

  /** Move an appointment to another time of the same office, or (staff, once the time has come) record attendance. */
  async change(caller: Caller, id: string, body: { expectedVersion?: unknown; slotId?: unknown; state?: unknown }): Promise<Record<string, unknown>> {
    if (!UUID.test(id)) notFound('appointment not found');
    const expected = int(body.expectedVersion, 'expectedVersion', 1, 1_000_000);
    if ((body.slotId === undefined) === (body.state === undefined)) invalid('either slotId (move) or state (attendance)');
    await this.staffMayManage(caller, id);
    if (body.slotId !== undefined) {
      if (typeof body.slotId !== 'string' || !UUID.test(body.slotId)) invalid('slotId: a uuid');
      await this.repo.reschedule(caller, id, expected, body.slotId as string);
    } else {
      if (!caller.tenantId) throw new AppointmentsError('forbidden', 'the office\'s staff record attendance');
      if (body.state !== 'attended' && body.state !== 'no-show') invalid('state: attended or no-show');
      await this.repo.recordAttendance(caller, id, expected, body.state as 'attended' | 'no-show');
    }
    return this.get(caller, id);
  }

  /** Cancel: the applicant, or the office's staff with a reason. Cancelling again changes nothing. */
  async cancel(caller: Caller, id: string, reason?: string): Promise<void> {
    if (!UUID.test(id)) notFound('appointment not found');
    if (caller.tenantId && !(CANCEL_REASONS as readonly string[]).includes(reason ?? '')) invalid(`reason: ${CANCEL_REASONS.join(', ')}`);
    await this.staffMayManage(caller, id);
    await this.repo.cancel(caller, id, caller.tenantId ? reason! : null);
  }

  async close(): Promise<void> {
    await this.repo.close();
  }
}
