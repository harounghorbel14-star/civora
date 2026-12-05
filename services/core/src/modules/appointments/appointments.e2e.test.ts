import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';

/**
 * Phase 6 week 5, end to end: appointments through the API (P6-API3) on the real application, as the least-privilege
 * database role, with tokens signed the way Keycloak signs them and organisation units in iam. Calendars (P6-DB5),
 * bookable times, booking for a case (through the cases module's public API), capacity under concurrent requests,
 * moving, cancelling, attendance, and who sees what (Cedar WA1..WA3, FWA1, row-level security). Synthetic data only.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };
const INTAKE = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };
const NAME = { ar: 'مكتب اصطناعي', fr: 'Bureau nord (synthétique)', en: 'North office (synthetic)' };
const EVERY_DAY = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((d) => [d, [['09:00', '11:00']]]));
const localDate = (at: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tunis', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));

describe('appointments API, end to end (Phase 6 week 5)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let dbUrl = '';
  let sign: (sub: string, staff?: { tenant: string; roles: string[] }) => Promise<string>;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const t: Record<string, string> = {};
  const person: Record<string, string> = {};
  const unit = { north: randomUUID(), south: randomUUID(), b: randomUUID() };

  before(async () => {
    dbName = `appointments_e2e_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    await admin.query(`alter role civora_core_app login nobypassrls password '${appPw}'`);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    sign = (sub, staff) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('5m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS,
      OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'), SLA_SWEEP_SECONDS: 'off' });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    t.adminA = await sign('admin-a', { tenant: tenantA, roles: ['tenant-admin'] });
    t.adminB = await sign('admin-b', { tenant: tenantB, roles: ['tenant-admin'] });
    t.officer = await sign('officer-north', { tenant: tenantA, roles: ['case-handler'] });
    t.clerk = await sign('clerk-north', { tenant: tenantA, roles: [] });
    t.supNorth = await sign('sup-north', { tenant: tenantA, roles: ['supervisor'] });
    t.supSouth = await sign('sup-south', { tenant: tenantA, roles: ['supervisor'] });
    t.officerSouth = await sign('officer-south', { tenant: tenantA, roles: ['case-handler'] });
    t.officerB = await sign('officer-b', { tenant: tenantB, roles: ['case-handler', 'supervisor'] });
    t.citizen = await sign('citizen-1');
    t.other = await sign('citizen-2');
    for (const k of ['officer', 'clerk', 'supNorth', 'supSouth', 'officerSouth', 'officerB', 'citizen']) {
      const me = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${t[k]}` } });
      person[k] = ((await me.json()) as { id: string }).id;
    }
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query(`insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values
        ($1, $4, null, 'branch', 'North (synthetic)'), ($2, $4, null, 'branch', 'South (synthetic)'), ($3, $5, null, 'branch', 'B (synthetic)')`,
      [unit.north, unit.south, unit.b, tenantA, tenantB]);
      const m = (who: string, u: string, role: string) => owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, $3)', [person[who], u, role]);
      await m('officer', unit.north, 'member');
      await m('clerk', unit.north, 'member');
      await m('supNorth', unit.north, 'supervisor');
      await m('supSouth', unit.south, 'supervisor');
      await m('officerSouth', unit.south, 'member');
      await m('officerB', unit.b, 'member');
    } finally {
      await owner.end();
    }
  });
  after(async () => {
    await app?.close();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  const call = async (path: string, token?: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(base + path, {
      method: init.method ?? 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };
  const calendar = (token: string, office: string, body: Record<string, unknown>) => call(`/v1/workspace/offices/${office}/calendar`, token, { method: 'PUT', body });
  const CAL = { name: NAME, hours: EVERY_DAY, slotMinutes: 30, capacity: 2, horizonDays: 14 };
  const slots = async (office: string, token: string) => (await call(`/v1/offices/${office}/slots?days=14`, token)).body.slots as { id: string; startsAt: string; available: number }[];

  it('an office\'s calendar (P6-DB5): set by the administrator or the office\'s supervisor, checked, public, with the pack\'s holidays', async () => {
    assert.equal((await calendar(t.officer!, unit.north, CAL)).status, 403, 'an officer');
    assert.equal((await calendar(t.citizen!, unit.north, CAL)).status, 403);
    assert.equal((await calendar(t.supSouth!, unit.north, CAL)).status, 403, 'a supervisor of another office (Cedar WA3)');
    assert.equal((await calendar(t.adminB!, unit.north, CAL)).status, 404, 'a unit of another institution');
    assert.equal((await calendar(t.adminA!, randomUUID(), CAL)).status, 404, 'no such unit');
    assert.equal((await calendar(t.adminA!, unit.north, { ...CAL, hours: { 1: [['9:00', '10:00']] } })).status, 400);
    assert.equal((await calendar(t.adminA!, unit.north, { ...CAL, capacity: 0 })).status, 400);
    assert.equal((await calendar(t.adminA!, unit.north, { ...CAL, name: { en: 'x' } })).status, 400);
    assert.equal((await calendar(t.adminA!, unit.north, { ...CAL, closedDates: ['2026-02-30'] })).status, 400);
    const set = await calendar(t.adminA!, unit.north, CAL);
    assert.equal(set.status, 200);
    assert.deepEqual(set.body, { officeId: unit.north, version: 1 });
    assert.equal((await calendar(t.supNorth!, unit.north, { ...CAL, expectedVersion: 1, minNoticeMinutes: 60 })).body.version, 2, 'the office\'s supervisor');
    assert.equal((await calendar(t.supNorth!, unit.north, { ...CAL, expectedVersion: 1 })).status, 409, 'stale version');
    assert.equal((await calendar(t.supSouth!, unit.south, { ...CAL, capacity: 1 })).status, 200);
    const offices = (await call(`/v1/appointment-offices?tenantId=${tenantA}`)).body as { officeId: string; timeZone: string; closedDates: string[]; minNoticeMinutes: number }[];
    const north = offices.find((o) => o.officeId === unit.north)!;
    assert.deepEqual([north.timeZone, north.minNoticeMinutes], ['Africa/Tunis', 60]);
    assert.ok(north.closedDates.includes('2026-12-17'), 'the pack\'s holidays are closed days');
    assert.equal(offices.length, 2);
  });

  let booked: { id: string; version: number; startsAt: string };
  it('bookable times and booking for one\'s own case (P6-API3, P6-F7); who sees the appointment', async () => {
    assert.equal((await call(`/v1/offices/${unit.north}/slots`)).status, 401);
    assert.equal((await call(`/v1/offices/${randomUUID()}/slots`, t.citizen)).status, 404);
    assert.equal((await call(`/v1/offices/${unit.north}/slots?days=40`, t.citizen)).status, 400);
    const free = await slots(unit.north, t.citizen!);
    assert.ok(free.length >= 2 * 12, 'two hours a day, 30-minute slots, for most of the horizon');
    assert.ok(free.every((s) => s.available === 2 && Date.parse(s.startsAt) > Date.now() + 3_600_000 && !localDate(s.startsAt).endsWith('-12-17')));

    // A case at this office (the cases module: offering, office for TN-11, the citizen applies).
    assert.equal((await call(`/v1/workspace/offerings/${BIRTH}`, t.adminA, { method: 'PUT', body: { institution: INST, active: true } })).status, 204);
    assert.equal((await call(`/v1/workspace/offices/${unit.north}`, t.adminA, { method: 'PUT', body: { name: NAME, jurisdictions: ['TN-11'], active: true } })).status, 204);
    const kase = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(kase.status, 201);

    const post = (token: string | undefined, body: unknown) => call('/v1/appointments', token, { method: 'POST', body });
    assert.equal((await post(t.officer!, { slotId: free[0]!.id })).status, 403, 'citizens book');
    assert.equal((await post(t.citizen!, { slotId: 'x' })).status, 400);
    assert.equal((await post(t.citizen!, { slotId: randomUUID() })).status, 404);
    assert.equal((await post(t.other!, { slotId: free[0]!.id, caseId: kase.body.id })).status, 404, 'another person\'s case');
    const southSlot = (await slots(unit.south, t.citizen!))[0]!;
    assert.equal((await post(t.citizen!, { slotId: southSlot.id, caseId: kase.body.id })).status, 409, 'the case is handled at another office');
    const made = await post(t.citizen!, { slotId: free[0]!.id, caseId: kase.body.id });
    assert.equal(made.status, 201);
    assert.match(made.body.reference, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.deepEqual([made.body.state, made.body.caseId, made.body.officeId, made.body.office.en, made.body.canChange], ['booked', kase.body.id, unit.north, NAME.en, true]);
    assert.deepEqual(made.body.history.map((e: { kind: string; by: string }) => [e.kind, e.by]), [['booked', 'applicant']]);
    assert.equal(made.body.personId, undefined, 'the applicant\'s view');
    booked = { id: made.body.id, version: made.body.version, startsAt: made.body.startsAt };
    assert.equal((await post(t.citizen!, { slotId: free[1]!.id })).status, 429, 'one upcoming appointment per person at this office');
    assert.equal((await slots(unit.north, t.citizen!)).find((s) => s.id === free[0]!.id)!.available, 1);

    // Who sees it.
    const get = (token: string) => call(`/v1/appointments/${booked.id}`, token);
    assert.equal((await get(t.other!)).status, 404);
    assert.equal((await get(t.officerSouth!)).status, 404, 'another office');
    assert.equal((await get(t.officerB!)).status, 404, 'another institution');
    assert.equal((await get(t.adminA!)).status, 404, 'the administrator is not the office');
    const staff = await get(t.officer!);
    assert.equal(staff.status, 200);
    assert.deepEqual([staff.body.personId, staff.body.canChange], [person.citizen, true]);
    const clerk = await get(t.clerk!);
    assert.deepEqual([clerk.status, clerk.body.canChange], [200, false], 'a member without a case role reads, does not manage (WA1, WA2)');
    const mine = (await call('/v1/me/appointments', t.citizen)).body as { id: string }[];
    assert.deepEqual(mine.map((a) => a.id), [booked.id]);
    assert.equal((await call('/v1/me/appointments', t.officer)).status, 403);
    const day = (path: string, token: string) => call(`/v1/workspace/offices/${path}/appointments?date=${localDate(booked.startsAt)}`, token);
    assert.deepEqual((await day(unit.north, t.officer!)).body.appointments.map((a: { id: string }) => a.id), [booked.id]);
    assert.equal((await day(unit.north, t.officerSouth!)).status, 403);
    assert.equal((await day(unit.north, t.officerB!)).status, 404);
  });

  it('capacity through the API: eight citizens at once for a time with one place left get one booking, seven 409', async () => {
    const slot = (await slots(unit.north, t.citizen!)).find((s) => s.id !== undefined && s.available === 2)!;
    const first = await call('/v1/appointments', await sign('crowd-first'), { method: 'POST', body: { slotId: slot.id } });
    assert.equal(first.status, 201);
    const tokens = await Promise.all(Array.from({ length: 8 }, (_, i) => sign(`crowd-${i}`)));
    const results = await Promise.all(tokens.map((tok) => call('/v1/appointments', tok, { method: 'POST', body: { slotId: slot.id } })));
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
    assert.ok(!(await slots(unit.north, t.citizen!)).some((s) => s.id === slot.id), 'the full time is no longer offered');
  });

  it('moving, cancelling and attendance through the API (P6-F7)', async () => {
    const free = (await slots(unit.north, t.citizen!)).filter((s) => s.available === 2);
    const patch = (token: string, body: unknown) => call(`/v1/appointments/${booked.id}`, token, { method: 'PATCH', body });
    assert.equal((await patch(t.citizen!, { expectedVersion: booked.version + 1, slotId: free[0]!.id })).status, 409);
    assert.equal((await patch(t.citizen!, { expectedVersion: booked.version, slotId: free[0]!.id, state: 'attended' })).status, 400, 'one change at a time');
    assert.equal((await patch(t.citizen!, { expectedVersion: booked.version, state: 'attended' })).status, 403, 'staff record attendance');
    assert.equal((await patch(t.clerk!, { expectedVersion: booked.version, slotId: free[0]!.id })).status, 403, 'a member without a case role');
    assert.equal((await patch(t.officerSouth!, { expectedVersion: booked.version, slotId: free[0]!.id })).status, 404);
    const moved = await patch(t.citizen!, { expectedVersion: booked.version, slotId: free[0]!.id });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.startsAt, free[0]!.startsAt);
    const byStaff = await patch(t.officer!, { expectedVersion: moved.body.version, slotId: free[1]!.id });
    assert.equal(byStaff.status, 200);
    assert.deepEqual(byStaff.body.history.map((e: { kind: string; by: string }) => [e.kind, e.by]), [['booked', 'applicant'], ['rescheduled', 'applicant'], ['rescheduled', 'staff']]);
    const seen = (await call(`/v1/appointments/${booked.id}`, t.citizen)).body;
    assert.ok(!JSON.stringify(seen).includes(person.officer!), 'the applicant does not see which staff member acted');

    const del = (token: string, q = '') => fetch(`${base}/v1/appointments/${booked.id}${q}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
    assert.equal(await del(t.officer!), 400, 'staff give a reason');
    assert.equal(await del(t.other!), 404);
    assert.equal(await del(t.officer!, '?reason=office-unavailable'), 204);
    assert.equal(await del(t.citizen!), 204, 'again: nothing changes');
    const cancelled = (await call(`/v1/appointments/${booked.id}`, t.citizen)).body;
    assert.deepEqual([cancelled.state, cancelled.canChange, cancelled.history.at(-1).reason], ['cancelled', false, 'office-unavailable']);
    assert.equal((await slots(unit.north, t.citizen!)).find((s) => s.id === free[1]!.id)!.available, 2, 'the place is free again');

    // Attendance once the time has come (the slot moved back as the database owner).
    const again = await call('/v1/appointments', t.citizen, { method: 'POST', body: { slotId: free[2]!.id } });
    assert.equal(again.status, 201);
    const record = (token: string, v: number, state: string) => call(`/v1/appointments/${again.body.id}`, token, { method: 'PATCH', body: { expectedVersion: v, state } });
    assert.equal((await record(t.officer!, 1, 'attended')).status, 409, 'not before its time');
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query("update appointments.slot set starts_at = now() - interval '1 hour', ends_at = now() - interval '30 minutes' where id = $1", [free[2]!.id]);
    } finally {
      await owner.end();
    }
    const done = await record(t.officer!, 1, 'attended');
    assert.equal(done.status, 200);
    assert.deepEqual([done.body.state, done.body.canRecordAttendance], ['attended', false]);
    assert.equal(await fetch(`${base}/v1/appointments/${again.body.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${t.citizen}` } }).then((r) => r.status), 409,
      'an appointment that took place is not cancelled');
  });

  it('a teleconsultation office (P7-F4): scheduling only, the mode shown to the applicant and the office, kept when the calendar changes', async () => {
    assert.equal((await calendar(t.supSouth!, unit.south, { ...CAL, capacity: 1, mode: 'video', expectedVersion: 1 })).status, 400);
    assert.equal((await calendar(t.supSouth!, unit.south, { ...CAL, capacity: 1, mode: 'remote', expectedVersion: 1 })).body.version, 2);
    const offices = (await call(`/v1/appointment-offices?tenantId=${tenantA}`)).body as { officeId: string; mode: string }[];
    assert.deepEqual(offices.map((o) => [o.officeId === unit.south ? 'south' : 'north', o.mode]).sort(), [['north', 'in-person'], ['south', 'remote']]);
    const open = await call(`/v1/offices/${unit.south}/slots?days=14`, t.other);
    assert.equal(open.body.mode, 'remote');
    const made = await call('/v1/appointments', t.other, { method: 'POST', body: { slotId: open.body.slots[0].id } });
    assert.equal(made.status, 201);
    assert.equal(made.body.mode, 'remote');
    const text = JSON.stringify(made.body);
    assert.ok(!/https?:|meet|video|join/i.test(text), 'no link to join and no video platform in CIVORA');
    assert.equal(((await call('/v1/me/appointments', t.other)).body as { id: string; mode: string }[]).find((a) => a.id === made.body.id)!.mode, 'remote');
    const day = await call(`/v1/workspace/offices/${unit.south}/appointments?date=${localDate(made.body.startsAt)}`, t.officerSouth);
    assert.equal(day.body.appointments.find((a: { id: string }) => a.id === made.body.id).mode, 'remote');
    // Back to in person: the booked teleconsultation stays one.
    assert.equal((await calendar(t.supSouth!, unit.south, { ...CAL, capacity: 1, expectedVersion: 2 })).body.version, 3);
    assert.equal((await call(`/v1/appointments/${made.body.id}`, t.other)).body.mode, 'remote');
    assert.equal((await call(`/v1/offices/${unit.south}/slots?days=14`, t.other)).body.mode, 'in-person');
  });
});
