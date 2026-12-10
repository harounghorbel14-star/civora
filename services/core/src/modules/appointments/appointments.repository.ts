import type { Pool, PoolClient } from 'pg';

/** Who calls: a citizen (no tenant) or staff of an institution, with the units they work in and supervise. */
export interface Caller {
  personId: string;
  tenantId: string | null;
  tenantAdmin: boolean;
  actors: string[];
  units: string[];
  supervised: string[];
}

export class AppointmentsError extends Error {
  constructor(readonly kind: 'not-found' | 'forbidden' | 'conflict' | 'invalid' | 'too-many' | 'unavailable', message: string) {
    super(message);
  }
}

function mapError(e: unknown): never {
  if (e instanceof AppointmentsError) throw e;
  const code = (e as { code?: string }).code;
  const msg = (e as Error).message;
  if (code === '42501') throw new AppointmentsError('forbidden', msg);
  if (code === '42704') throw new AppointmentsError('not-found', msg);
  if (code === '23505') {
    const once = (e as { constraint?: string }).constraint === 'appointment_once_per_slot';
    throw new AppointmentsError('conflict', once ? 'you already have an appointment at this time' : 'please try again');
  }
  if (code === '55000' || code === '40P01') throw new AppointmentsError('conflict', msg);
  if (code === '54000') throw new AppointmentsError('too-many', msg);
  if (code === '22023' || code === '23514' || code === '22P02' || code === '22007' || code === '22008') throw new AppointmentsError('invalid', msg);
  throw e;
}

export interface CalendarRow {
  officeId: string; tenantId: string; name: Record<string, string>; timeZone: string; hours: Record<string, [string, string][]>;
  slotMinutes: number; capacity: number; horizonDays: number; minNoticeMinutes: number; maxPerPerson: number; closedDates: string[];
  active: boolean; mode: AppointmentMode; version: number;
}
/** P7-F4: in person at the office, or a teleconsultation (scheduling only: no video platform, no link, no clinical content). */
export type AppointmentMode = 'in-person' | 'remote';
export const APPOINTMENT_MODES: readonly AppointmentMode[] = ['in-person', 'remote'];
export interface SlotRow { id: string; officeId: string; tenantId: string; startsAt: Date; endsAt: Date; capacity: number; booked: number; closed: boolean }
export interface AppointmentRow {
  id: string; reference: string; tenantId: string; officeId: string; slotId: string; personId: string; caseId: string | null; state: string;
  mode: AppointmentMode; version: number; createdAt: Date; updatedAt: Date; startsAt: Date; endsAt: Date;
}
export interface AppointmentEventRow { seq: number; at: Date; actorKind: string; actorId: string; kind: string; slotId: string; fromSlotId: string | null; reason: string | null }

const CALENDAR_COLUMNS = `office_id as "officeId", tenant_id as "tenantId", name, time_zone as "timeZone", hours, slot_minutes as "slotMinutes",
  capacity, horizon_days as "horizonDays", min_notice_minutes as "minNoticeMinutes", max_per_person as "maxPerPerson",
  to_json(closed_dates) as "closedDates", active, mode, version`;
const SLOT_COLUMNS = 's.id, s.office_id as "officeId", s.tenant_id as "tenantId", s.starts_at as "startsAt", s.ends_at as "endsAt", s.capacity, s.booked, s.closed';
const APPOINTMENT_COLUMNS = `a.id, a.reference, a.tenant_id as "tenantId", a.office_id as "officeId", a.slot_id as "slotId", a.person_id as "personId",
  a.case_id as "caseId", a.state, a.mode, a.version, a.created_at as "createdAt", a.updated_at as "updatedAt", s.starts_at as "startsAt", s.ends_at as "endsAt"`;

/**
 * The appointments schema, as the least-privilege application role. Every call that acts for someone runs in one
 * transaction with the caller's person, tenant, administrator flag and units set for that transaction only; row-level
 * security and the SECURITY DEFINER functions decide with them (migration 1766188800000).
 */
export class AppointmentsRepository {
  constructor(private readonly pool: Pool) {}

  private async as<T>(caller: Caller, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      await c.query(
        `select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.tenant_admin', $3, true),
                set_config('app.appt_units', $4, true), set_config('app.appt_supervised', $5, true)`,
        [caller.personId, caller.tenantId ?? '', caller.tenantAdmin ? 'true' : 'false', caller.units.join(','), caller.supervised.join(',')],
      );
      const out = await fn(c);
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch(() => undefined);
      mapError(e);
    } finally {
      c.release();
    }
  }

  /** Calendars of offices taking appointments (public: opening hours and rules). */
  async calendars(tenantId?: string): Promise<CalendarRow[]> {
    return (await this.pool.query<CalendarRow>(
      `select ${CALENDAR_COLUMNS} from appointments.office_calendar where active and ($1::uuid is null or tenant_id = $1) order by tenant_id, office_id limit 2000`,
      [tenantId ?? null])).rows;
  }

  async calendar(officeId: string): Promise<CalendarRow | null> {
    return (await this.pool.query<CalendarRow>(`select ${CALENDAR_COLUMNS} from appointments.office_calendar where office_id = $1`, [officeId])).rows[0] ?? null;
  }

  setCalendar(caller: Caller, officeId: string, expectedVersion: number | null, x: Omit<CalendarRow, 'officeId' | 'tenantId' | 'version'>): Promise<number> {
    return this.as(caller, async (c) => (await c.query<{ v: number }>(
      'select appointments.set_calendar($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date[], $12, $13) as v',
      [officeId, expectedVersion, x.name, x.timeZone, JSON.stringify(x.hours), x.slotMinutes, x.capacity, x.horizonDays, x.minNoticeMinutes,
        x.maxPerPerson, x.closedDates, x.active, x.mode])).rows[0]!.v);
  }

  /**
   * Bookable slots of an office between two local dates (inclusive), in the office's time zone: open, with a place left,
   * and far enough ahead. Slots for days that came into the horizon are made first.
   */
  async slots(officeId: string, from: string, days: number): Promise<SlotRow[]> {
    try {
      await this.pool.query('select appointments.ensure_slots($1)', [officeId]);
      return (await this.pool.query<SlotRow>(
        `select ${SLOT_COLUMNS} from appointments.slot s join appointments.office_calendar c on c.office_id = s.office_id
          where s.office_id = $1 and c.active and not s.closed and s.booked < s.capacity
            and s.starts_at >= now() + make_interval(mins => c.min_notice_minutes)
            and s.starts_at >= ($2::date)::timestamp at time zone c.time_zone
            and s.starts_at < ($2::date + $3::integer)::timestamp at time zone c.time_zone
          order by s.starts_at limit 2000`, [officeId, from, days])).rows;
    } catch (e) {
      mapError(e);
    }
  }

  async slot(slotId: string): Promise<SlotRow | null> {
    return (await this.pool.query<SlotRow>(`select ${SLOT_COLUMNS} from appointments.slot s where s.id = $1`, [slotId])).rows[0] ?? null;
  }

  book(caller: Caller, slotId: string, caseId: string | null): Promise<{ id: string; reference: string; version: number }> {
    return this.as(caller, async (c) => (await c.query('select id, reference, version from appointments.book($1, $2)', [slotId, caseId])).rows[0]);
  }

  /** The appointment and its history, or null when the caller cannot see it (row-level security). */
  appointment(caller: Caller, id: string): Promise<{ row: AppointmentRow; events: AppointmentEventRow[] } | null> {
    return this.as(caller, async (c) => {
      const r = await c.query<AppointmentRow>(`select ${APPOINTMENT_COLUMNS} from appointments.appointment a join appointments.slot s on s.id = a.slot_id where a.id = $1`, [id]);
      if (!r.rows[0]) return null;
      const e = await c.query<AppointmentEventRow>(
        `select seq, at, actor_kind as "actorKind", actor_id as "actorId", kind, slot_id as "slotId", from_slot_id as "fromSlotId", reason
           from appointments.appointment_event where appointment_id = $1 order by seq`, [id]);
      return { row: r.rows[0], events: e.rows };
    });
  }

  /** The citizen's own appointments, the next first, then the past. */
  mine(caller: Caller, limit: number): Promise<AppointmentRow[]> {
    return this.as(caller, async (c) => (await c.query<AppointmentRow>(
      `select ${APPOINTMENT_COLUMNS} from appointments.appointment a join appointments.slot s on s.id = a.slot_id
        where a.person_id = $1 order by (s.starts_at < now()), s.starts_at limit $2`, [caller.personId, limit])).rows);
  }

  /** An office's appointments on a local day (staff of the office: row-level security). */
  officeDay(caller: Caller, officeId: string, date: string): Promise<AppointmentRow[]> {
    return this.as(caller, async (c) => (await c.query<AppointmentRow>(
      `select ${APPOINTMENT_COLUMNS} from appointments.appointment a join appointments.slot s on s.id = a.slot_id
         join appointments.office_calendar c on c.office_id = a.office_id
        where a.office_id = $1 and s.starts_at >= ($2::date)::timestamp at time zone c.time_zone
          and s.starts_at < ($2::date + 1)::timestamp at time zone c.time_zone
        order by s.starts_at, a.created_at limit 2000`, [officeId, date])).rows);
  }

  reschedule(caller: Caller, id: string, expectedVersion: number, slotId: string): Promise<{ version: number; seq: number }> {
    return this.as(caller, async (c) => (await c.query('select version, seq from appointments.reschedule($1, $2, $3)', [id, expectedVersion, slotId])).rows[0]);
  }

  cancel(caller: Caller, id: string, reason: string | null): Promise<{ version: number; seq: number | null }> {
    return this.as(caller, async (c) => (await c.query('select version, seq from appointments.cancel($1, $2)', [id, reason])).rows[0]);
  }

  recordAttendance(caller: Caller, id: string, expectedVersion: number, state: 'attended' | 'no-show'): Promise<{ version: number; seq: number }> {
    return this.as(caller, async (c) => (await c.query('select version, seq from appointments.record_attendance($1, $2, $3)', [id, expectedVersion, state])).rows[0]);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
