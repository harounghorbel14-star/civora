import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';

/**
 * Phase 6 week 5: the appointments schema (P6-DB5..DB7) as the least-privilege application role. Calendars, slots in
 * the office's time zone, capacity under concurrent bookings (the week's proof), the per-person limit, moving without
 * deadlocks, cancelling, attendance, row-level security, append-only history and the outbox. Synthetic data only.
 * Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const NAME = { ar: 'مكتب اصطناعي', fr: 'Bureau synthétique', en: 'Synthetic office' };
const WEEKDAYS = { 1: [['08:30', '12:30'], ['14:00', '16:00']], 2: [['08:30', '12:30']], 3: [['08:30', '12:30']], 4: [['08:30', '12:30']], 5: [['08:30', '12:30']] };
const EVERY_DAY = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((d) => [d, [['09:00', '10:00']]]));

interface Who { person: string; tenant?: string; admin?: boolean; units?: string[]; supervised?: string[] }
const SETTINGS = `select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.tenant_admin', $3, true),
  set_config('app.appt_units', $4, true), set_config('app.appt_supervised', $5, true)`;
const settings = (w: Who) => [w.person, w.tenant ?? '', w.admin ? 'true' : 'false', (w.units ?? []).join(','), (w.supervised ?? []).join(',')];
const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};

describe('appointments schema (Phase 6 week 5, P6-DB5..DB7)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let appUrl = '';
  let app: Client;
  let owner: Client;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const office = { main: randomUUID(), crowd: randomUUID(), swap: randomUUID(), other: randomUUID() };
  const adminA: Who = { person: randomUUID(), tenant: tenantA, admin: true };
  const adminB: Who = { person: randomUUID(), tenant: tenantB, admin: true };
  const supervisorMain: Who = { person: randomUUID(), tenant: tenantA, units: [office.main], supervised: [office.main] };
  const officerMain: Who = { person: randomUUID(), tenant: tenantA, units: [office.main] };
  const officerOther: Who = { person: randomUUID(), tenant: tenantA, units: [office.other] };
  // Staff of another institution who claim the office's unit: the tenant still keeps them out.
  const officerB: Who = { person: randomUUID(), tenant: tenantB, units: [office.main], supervised: [office.main] };
  const citizen: Who = { person: randomUUID() };
  const other: Who = { person: randomUUID() };

  const as = async (c: Client, who: Who, sql: string, params: unknown[] = []) => {
    await c.query('begin');
    try {
      await c.query(SETTINGS, settings(who));
      const r = await c.query(sql, params);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback');
      throw e;
    }
  };
  const setCalendar = (who: Who, officeId: string, x: { expected?: number | null; tz?: string; hours?: unknown; slot?: number; capacity?: number; horizon?: number;
    notice?: number; max?: number; closed?: string[]; active?: boolean; mode?: string | null } = {}) =>
    as(app, who, 'select appointments.set_calendar($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date[], $12, $13) as v',
      [officeId, x.expected ?? null, NAME, x.tz ?? 'Africa/Tunis', JSON.stringify(x.hours ?? WEEKDAYS), x.slot ?? 30, x.capacity ?? 2, x.horizon ?? 14,
        x.notice ?? 0, x.max ?? 1, x.closed ?? [], x.active ?? true, x.mode === undefined ? 'in-person' : x.mode]);
  const book = (who: Who, slot: string, caseId: string | null = null, c: Client = app) =>
    as(c, who, 'select id, reference, version from appointments.book($1, $2)', [slot, caseId]).then((r) => r.rows[0] as { id: string; reference: string; version: number });
  const futureSlots = async (officeId: string, n: number): Promise<string[]> =>
    (await owner.query("select id from appointments.slot where office_id = $1 and not closed and starts_at > now() + interval '1 hour' order by starts_at limit $2",
      [officeId, n])).rows.map((r) => r.id as string);
  const slotRow = async (id: string) => (await owner.query('select capacity, booked, closed, starts_at from appointments.slot where id = $1', [id])).rows[0];
  const connect = async (n: number): Promise<Client[]> =>
    Promise.all(Array.from({ length: n }, async () => { const c = new Client({ connectionString: appUrl }); await c.connect(); return c; }));
  // All transactions begin together, then each calls `sql` at once and commits (or rolls back) as soon as its own call ends.
  const together = async (clients: Client[], who: Who[], sql: string, params: unknown[][]) => {
    await Promise.all(clients.map(async (c, i) => { await c.query('begin'); await c.query(SETTINGS, settings(who[i]!)); }));
    return Promise.allSettled(clients.map((c, i) => c.query(sql, params[i]).then(
      async (r) => { await c.query('commit'); return r; },
      async (e) => { await c.query('rollback'); throw e; })));
  };

  before(async () => {
    dbName = `appointments_db_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    await admin.query(`alter role civora_core_app login nobypassrls password '${appPw}'`);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    owner = new Client({ connectionString: u.toString() });
    await owner.connect();
    u.username = 'civora_core_app';
    u.password = appPw;
    appUrl = u.toString();
    app = new Client({ connectionString: appUrl });
    await app.connect();
  });
  after(async () => {
    await app?.end();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  it('a calendar is set by the administrator or the office\'s supervisor, checked, and makes slots in local time without the closed days', async () => {
    assert.equal(await code(setCalendar(officerMain, office.main)), '42501', 'an officer does not set the calendar');
    assert.equal(await code(setCalendar(citizen, office.main)), '42501');
    assert.equal(await code(setCalendar({ ...supervisorMain, supervised: [] }, office.main)), '42501', 'nor a supervisor of another office');
    assert.equal(await code(setCalendar(adminA, office.main, { tz: 'Mars/Olympus' })), '22023');
    assert.equal(await code(setCalendar(adminA, office.main, { hours: { 8: [['09:00', '10:00']] } })), '22023', 'day 8');
    assert.equal(await code(setCalendar(adminA, office.main, { hours: { 1: [['09:00', '09:10']] } })), '22023', 'shorter than a slot');
    assert.equal(await code(setCalendar(adminA, office.main, { hours: { 1: [['10:00', '12:00'], ['11:00', '13:00']] } })), '22023', 'overlapping');
    assert.equal(await code(setCalendar(adminA, office.main, { hours: { 1: [['9:00', '10:00']] } })), '22023', 'HH:MM');
    assert.equal(await code(setCalendar(adminA, office.main, { capacity: 0 })), '23514');

    const today = (await owner.query("select (now() at time zone 'Africa/Tunis')::date::text as d")).rows[0].d as string;
    const plus = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    assert.equal((await setCalendar(supervisorMain, office.main, { hours: EVERY_DAY, horizon: 6, closed: [plus(2)] })).rows[0].v, 1);
    const slots = (await owner.query("select (starts_at at time zone 'UTC')::text as s, (ends_at - starts_at) as len, capacity from appointments.slot where office_id = $1 order by starts_at",
      [office.main])).rows;
    assert.equal(slots.length, 2 * 6, 'two half hours a day, seven days, one closed');
    assert.ok(!slots.some((s) => s.s.startsWith(plus(2))), 'nothing on the closed day');
    assert.equal(slots[0].s, `${today} 08:00:00`, '09:00 in Tunis is 08:00 UTC');
    assert.equal(slots[1].s, `${today} 08:30:00`);
    assert.equal(slots[0].capacity, 2);
    assert.equal(await code(setCalendar(adminB, office.main, { hours: EVERY_DAY })), '42704', 'another institution cannot take the office over');
    assert.equal(await code(setCalendar(adminA, office.main, { hours: EVERY_DAY, expected: 7 })), '55000', 'stale version');
    assert.equal(await code(setCalendar(adminA, randomUUID(), { expected: 3 })), '55000', 'a new calendar is version 0');
    // Public: anyone reads calendars and slots; nobody writes them directly.
    assert.equal((await as(app, citizen, 'select count(*)::int as n from appointments.slot where office_id = $1', [office.main])).rows[0].n, 12);
    assert.equal(await code(as(app, adminA, 'update appointments.slot set capacity = 100')), '42501');
    assert.equal(await code(as(app, adminA, 'update appointments.office_calendar set capacity = 100')), '42501');
  });

  it('a teleconsultation office (P7-F4): the mode is checked, set on each booking from the calendar, and kept when the calendar changes', async () => {
    const tele = randomUUID();
    assert.equal(await code(setCalendar(adminA, tele, { hours: EVERY_DAY, horizon: 3, mode: 'video' })), '22023', 'in-person or remote only');
    assert.equal(await code(setCalendar(adminA, tele, { hours: EVERY_DAY, horizon: 3, mode: null })), '22023');
    assert.equal((await setCalendar(adminA, tele, { hours: EVERY_DAY, horizon: 3, mode: 'remote' })).rows[0].v, 1);
    assert.equal((await owner.query('select mode from appointments.office_calendar where office_id = $1', [tele])).rows[0].mode, 'remote');
    const [s1, s2] = await futureSlots(tele, 2);
    const patient: Who = { person: randomUUID() };
    const first = await book(patient, s1!);
    const modeOf = async (id: string) => (await owner.query('select mode from appointments.appointment where id = $1', [id])).rows[0].mode as string;
    assert.equal(await modeOf(first.id), 'remote', 'from the calendar, never from the caller');
    // The office goes back to in-person: the booked teleconsultation stays one; new bookings are in person.
    await setCalendar(adminA, tele, { expected: 1, hours: EVERY_DAY, horizon: 3, max: 2 });
    assert.equal(await modeOf(first.id), 'remote', 'kept when the calendar changes');
    const second = await book(patient, s2!);
    assert.equal(await modeOf(second.id), 'in-person');
    // Moving keeps the mode; nobody changes it, not even the owner.
    const [s3] = (await futureSlots(tele, 3)).slice(2);
    await as(app, patient, 'select * from appointments.reschedule($1, 1, $2)', [first.id, s3]);
    assert.equal(await modeOf(first.id), 'remote', 'moved, still remote');
    assert.equal(await code(as(app, adminA, "update appointments.appointment set mode = 'in-person'")), '42501');
    assert.equal(await code(owner.query("update appointments.appointment set mode = 'in-person' where id = $1", [first.id])), '42501', 'kept even for the owner');
  });

  let mainBooking: { id: string; reference: string };
  it('a citizen books a place for themself: the history and the outbox say so; the applicant and the office\'s staff see it, nobody else', async () => {
    await setCalendar(adminA, office.main, { expected: 1, hours: EVERY_DAY, horizon: 6 });
    const [slot] = await futureSlots(office.main, 1);
    assert.ok(slot, 'a future slot');
    assert.equal(await code(book(officerMain, slot!)), '42501', 'staff do not book for themselves');
    assert.equal(await code(book(citizen, randomUUID())), '42704');
    const caseId = randomUUID();
    mainBooking = await book(citizen, slot!, caseId);
    assert.match(mainBooking.reference, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal((await slotRow(slot!)).booked, 1);
    const ev = (await owner.query('select seq, actor_kind, actor_id, kind, slot_id from appointments.appointment_event where appointment_id = $1', [mainBooking.id])).rows;
    assert.deepEqual(ev.map((e) => [e.seq, e.actor_kind, e.actor_id, e.kind, e.slot_id]), [[1, 'applicant', citizen.person, 'booked', slot]]);
    const out = (await owner.query('select event_type, payload from appointments.outbox where appointment_id = $1', [mainBooking.id])).rows;
    assert.equal(out.length, 1);
    assert.equal(out[0].event_type, 'appointment.booked');
    assert.deepEqual([out[0].payload.personId, out[0].payload.caseId, out[0].payload.officeId, out[0].payload.tenantId], [citizen.person, caseId, office.main, tenantA]);
    assert.ok(!JSON.stringify(out[0].payload).includes('Synthetic'), 'no names in events');

    const sees = async (who: Who) => (await as(app, who, 'select count(*)::int as n from appointments.appointment where id = $1', [mainBooking.id])).rows[0].n;
    const history = async (who: Who) => (await as(app, who, 'select count(*)::int as n from appointments.appointment_event where appointment_id = $1', [mainBooking.id])).rows[0].n;
    assert.deepEqual([await sees(citizen), await sees(officerMain), await sees(supervisorMain)], [1, 1, 1]);
    assert.deepEqual([await sees(other), await sees(officerOther), await sees(officerB), await sees(adminA)], [0, 0, 0, 0], 'other people, offices and institutions');
    assert.deepEqual([await history(citizen), await history(officerOther)], [1, 0]);
    assert.equal(await code(as(app, citizen, 'select count(*) from appointments.outbox')), '42501', 'the outbox is not readable');
    assert.equal(await code(as(app, citizen, "update appointments.appointment set state = 'cancelled'")), '42501');
    assert.equal(await code(as(app, citizen, 'insert into appointments.appointment_event (appointment_id, seq, at, actor_kind, actor_id, kind, slot_id) values ($1, 9, now(), \'applicant\', $2, \'booked\', $1)',
      [mainBooking.id, citizen.person])), '42501');
    assert.equal(await code(book(citizen, slot!)), '54000', 'one upcoming appointment at this office (the calendar\'s limit)');
  });

  it('capacity holds under concurrent bookings: 20 citizens at once for a time with 3 places get 3 bookings, the others "not available"', async () => {
    await setCalendar(adminA, office.crowd, { hours: EVERY_DAY, capacity: 3, horizon: 6 });
    const [slot] = await futureSlots(office.crowd, 1);
    const people: Who[] = Array.from({ length: 20 }, () => ({ person: randomUUID() }));
    const clients = await connect(people.length);
    try {
      const results = await together(clients, people, 'select id from appointments.book($1, null)', people.map(() => [slot]));
      const ok = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      assert.equal(ok.length, 3);
      assert.deepEqual([...new Set(refused.map((r) => (r.reason as { code?: string }).code))], ['55000']);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    const row = await slotRow(slot!);
    assert.deepEqual([row.capacity, row.booked], [3, 3]);
    assert.equal((await owner.query("select count(*)::int as n from appointments.appointment where slot_id = $1 and state = 'booked'", [slot])).rows[0].n, 3);
    assert.equal((await owner.query("select count(*)::int as n from appointments.outbox where event_type = 'appointment.booked' and payload->>'slotId' = $1", [slot])).rows[0].n, 3);
    assert.equal(await code(owner.query('update appointments.slot set booked = 4 where id = $1', [slot])), '23514', 'the check backs the rule up');
  });

  it('one person, one office: five bookings at once by the same citizen give one appointment (the calendar allows one)', async () => {
    const slots = await futureSlots(office.crowd, 6);
    const person: Who = { person: randomUUID() };
    const clients = await connect(5);
    try {
      const results = await together(clients, clients.map(() => person), 'select id from appointments.book($1, null)', slots.slice(1, 6).map((s) => [s]));
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
      assert.deepEqual([...new Set(results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason as { code?: string }).code))], ['54000']);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('moving takes the new place and frees the old; a full time is refused and nothing changes; swaps side by side do not deadlock', async () => {
    const [s1, s2, s3] = await futureSlots(office.main, 4).then((x) => x.slice(1));
    const cur = (await owner.query('select slot_id, version from appointments.appointment where id = $1', [mainBooking.id])).rows[0];
    const move = (who: Who, id: string, v: number, slot: string, c: Client = app) => as(c, who, 'select version, seq from appointments.reschedule($1, $2, $3)', [id, v, slot]);
    assert.equal(await code(move(citizen, mainBooking.id, cur.version + 1, s1!)), '55000', 'stale version');
    assert.equal(await code(move(other, mainBooking.id, cur.version, s1!)), '42704', 'not theirs');
    assert.equal(await code(move(officerOther, mainBooking.id, cur.version, s1!)), '42704', 'another office');
    assert.equal(await code(move(officerB, mainBooking.id, cur.version, s1!)), '42704', 'another institution');
    assert.equal(await code(move(citizen, mainBooking.id, cur.version, cur.slot_id)), '22023', 'the same time');
    const crowd = (await futureSlots(office.crowd, 1))[0]!;
    assert.equal(await code(move(citizen, mainBooking.id, cur.version, crowd)), '42704', 'a slot of another office');
    const moved = (await move(citizen, mainBooking.id, cur.version, s1!)).rows[0];
    assert.deepEqual([moved.version, moved.seq], [2, 2]);
    assert.deepEqual([(await slotRow(cur.slot_id)).booked, (await slotRow(s1!)).booked], [0, 1]);
    // The office's staff move it too.
    assert.equal((await move(officerMain, mainBooking.id, 2, s2!)).rows[0].version, 3);
    const ev = (await owner.query('select kind, actor_kind, slot_id, from_slot_id from appointments.appointment_event where appointment_id = $1 order by seq', [mainBooking.id])).rows;
    assert.deepEqual(ev.slice(1).map((e) => [e.kind, e.actor_kind, e.from_slot_id, e.slot_id]), [['rescheduled', 'applicant', cur.slot_id, s1], ['rescheduled', 'staff', s1, s2]]);
    // A full time: refused, the appointment and both slots as they were.
    await book(other, s3!);
    await book({ person: randomUUID() }, s3!);
    assert.equal(await code(move(citizen, mainBooking.id, 3, s3!)), '55000');
    assert.deepEqual([(await slotRow(s2!)).booked, (await slotRow(s3!)).booked], [1, 2]);
    assert.equal((await owner.query('select version from appointments.appointment where id = $1', [mainBooking.id])).rows[0].version, 3);

    // Swaps: ten appointments on ten slots, five pairs exchange their times at once.
    await setCalendar(adminA, office.swap, { hours: EVERY_DAY, capacity: 2, horizon: 6 });
    const slots = await futureSlots(office.swap, 10);
    const people: Who[] = slots.map(() => ({ person: randomUUID() }));
    const appts = [];
    for (let i = 0; i < slots.length; i++) appts.push(await book(people[i]!, slots[i]!));
    const partner = (i: number) => (i % 2 === 0 ? i + 1 : i - 1);
    const clients = await connect(slots.length);
    try {
      const results = await together(clients, people, 'select version from appointments.reschedule($1, 1, $2)', appts.map((a, i) => [a.id, slots[partner(i)]]));
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map((r) => (r.reason as { code?: string }).code);
      assert.deepEqual(failed, [], 'no deadlock, no refusal');
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    for (let i = 0; i < slots.length; i++) {
      assert.equal((await owner.query('select slot_id from appointments.appointment where id = $1', [appts[i]!.id])).rows[0].slot_id, slots[partner(i)]);
      assert.equal((await slotRow(slots[i]!)).booked, 1);
    }
  });

  it('cancelling frees the place, once; staff give a reason; nothing is moved or cancelled after its time; attendance once the time has come', async () => {
    const slot = (await owner.query('select slot_id from appointments.appointment where id = $1', [mainBooking.id])).rows[0].slot_id as string;
    const cancel = (who: Who, id: string, reason: string | null = null) => as(app, who, 'select version, seq from appointments.cancel($1, $2)', [id, reason]);
    assert.equal(await code(cancel(other, mainBooking.id)), '42704');
    assert.equal(await code(cancel(officerMain, mainBooking.id)), '22023', 'staff give a reason');
    assert.equal(await code(cancel(officerMain, mainBooking.id, 'because')), '22023');
    const c1 = (await cancel(citizen, mainBooking.id)).rows[0];
    assert.equal(c1.version, 4);
    assert.equal((await slotRow(slot)).booked, 0, 'the place is free again');
    const c2 = (await cancel(citizen, mainBooking.id)).rows[0];
    assert.deepEqual([c2.version, c2.seq], [4, null], 'cancelling again changes nothing');
    const last = (await owner.query('select kind, reason, actor_kind from appointments.appointment_event where appointment_id = $1 order by seq desc limit 1', [mainBooking.id])).rows[0];
    assert.deepEqual([last.kind, last.reason, last.actor_kind], ['cancelled', 'applicant-request', 'applicant']);
    assert.equal(await code(as(app, citizen, 'select * from appointments.reschedule($1, 4, $2)', [mainBooking.id, slot])), '55000', 'a cancelled appointment does not move');

    // Staff cancel with a reason.
    const again = await book(citizen, slot);
    assert.equal((await cancel(officerMain, again.id, 'office-unavailable')).rows[0].version, 2);
    const out = (await owner.query("select payload from appointments.outbox where appointment_id = $1 and event_type = 'appointment.cancelled'", [again.id])).rows;
    assert.equal(out[0].payload.reason, 'office-unavailable');

    // Once the time has passed (moved back as the database owner): no moving, no cancelling; attendance by the office's staff.
    const past = await book(citizen, slot);
    await owner.query("update appointments.slot set starts_at = now() - interval '2 hours', ends_at = now() - interval '90 minutes' where id = $1", [slot]);
    const attend = (who: Who, v: number, state: string) => as(app, who, 'select version from appointments.record_attendance($1, $2, $3)', [past.id, v, state]);
    assert.equal(await code(cancel(citizen, past.id)), '55000');
    assert.equal(await code(attend(citizen, 1, 'attended')), '42501', 'staff record attendance');
    assert.equal(await code(attend(officerOther, 1, 'attended')), '42704');
    assert.equal(await code(attend(officerMain, 1, 'late')), '22023');
    assert.equal((await attend(officerMain, 1, 'no-show')).rows[0].version, 2);
    assert.equal(await code(attend(officerMain, 2, 'attended')), '55000', 'recorded once');
    // And not before the time.
    const [later] = await futureSlots(office.main, 1);
    const early = await book(other, later!).catch(async () => {
      await as(app, other, "select appointments.cancel(id, null) from appointments.appointment where person_id = $1 and state = 'booked'", [other.person]);
      return book(other, later!);
    });
    assert.equal(await code(as(app, officerMain, 'select appointments.record_attendance($1, 1, $2)', [early.id, 'attended'])), '55000');
  });

  it('a changed calendar keeps every booking; the history is append-only; the horizon moves forward day by day', async () => {
    const [slot] = await futureSlots(office.crowd, 1);
    const before = await slotRow(slot!);
    assert.equal(before.booked, 3);
    // New hours with no slot at that time, one place per slot: the booked slot stays, closed, with its bookings.
    const v = (await owner.query('select version from appointments.office_calendar where office_id = $1', [office.crowd])).rows[0].version as number;
    await setCalendar(adminA, office.crowd, { expected: v, hours: { 1: [['13:00', '14:00']], 2: [['13:00', '14:00']], 3: [['13:00', '14:00']], 4: [['13:00', '14:00']],
      5: [['13:00', '14:00']], 6: [['13:00', '14:00']], 7: [['13:00', '14:00']] }, capacity: 1, horizon: 6 });
    const after1 = await slotRow(slot!);
    assert.deepEqual([after1.booked, after1.closed], [3, true]);
    assert.equal((await owner.query("select count(*)::int as n from appointments.appointment where slot_id = $1 and state = 'booked'", [slot])).rows[0].n, 3);
    assert.equal(await code(book({ person: randomUUID() }, slot!)), '55000', 'a closed slot takes no new booking');
    // Back to the old hours with one place: the slot reopens, its capacity never below its bookings.
    await setCalendar(adminA, office.crowd, { expected: v + 1, hours: EVERY_DAY, capacity: 1, horizon: 6 });
    const after2 = await slotRow(slot!);
    assert.deepEqual([after2.booked, after2.capacity, after2.closed], [3, 3, false]);

    assert.equal(await code(owner.query('update appointments.appointment_event set kind = \'booked\'')), '55000', 'append-only, even for the owner');
    assert.equal(await code(owner.query('delete from appointments.appointment_event')), '55000');

    // The horizon: as if the slots had been made two days ago, the missing days are added once, then nothing.
    const count = async () => (await owner.query('select count(*)::int as n from appointments.slot where office_id = $1 and not closed', [office.main])).rows[0].n as number;
    const n0 = await count();
    await owner.query("update appointments.office_calendar set generated_until = generated_until - 2 where office_id = $1", [office.main]);
    await owner.query("delete from appointments.slot s where office_id = $1 and starts_at >= ((select generated_until + 1 from appointments.office_calendar where office_id = $1)::timestamp at time zone 'Africa/Tunis') and booked = 0 and not exists (select 1 from appointments.appointment a where a.slot_id = s.id)", [office.main]);
    const n1 = await count();
    assert.ok(n1 < n0);
    await as(app, citizen, 'select appointments.ensure_slots($1)', [office.main]);
    assert.equal(await count(), n0);
    await as(app, citizen, 'select appointments.ensure_slots($1)', [office.main]);
    assert.equal(await count(), n0, 'once');
  });
});
