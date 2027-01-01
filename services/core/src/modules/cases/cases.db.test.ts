import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

/**
 * Phase 6 weeks 1 and 2: the cases schema (P6-DB1..DB4) as the least-privilege application role. Tenant isolation
 * (P6-SEC1), office isolation and assignment (P6-F3, P6-SEC2), append-only hash-chained events (P6-SEC5), the outbox
 * in the same transaction (P6-A3), optimistic concurrency, actor checks and four-eyes, the status page's lookup.
 * Synthetic data only. Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const CT = 'CT-TN-CIV-BIRTH-EXTRACT';
const DIGEST = 'a'.repeat(64);
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };

interface Who { person: string; tenant?: string; admin?: boolean; actors?: string[]; units?: string[]; supervised?: string[] }
const OFFICE = (en: string) => ({ ar: 'مكتب اصطناعي', fr: `Bureau synthétique ${en}`, en: `Synthetic office ${en}` });

describe('cases schema (Phase 6, P6-DB1..DB4)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let appUrl = '';
  let app: Client;
  let owner: Client;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  // Offices (organisation units, by uuid): A1 serves TN-11 and TN-12, A2 serves TN-13 (tenant A); B1 serves TN-11 (tenant B).
  const A1 = randomUUID();
  const A2 = randomUUID();
  const B1 = randomUUID();
  const adminA: Who = { person: randomUUID(), tenant: tenantA, admin: true };
  const adminB: Who = { person: randomUUID(), tenant: tenantB, admin: true };
  const officerA: Who = { person: randomUUID(), tenant: tenantA, actors: ['officer'], units: [A1] };
  const officerA3: Who = { person: randomUUID(), tenant: tenantA, actors: ['officer'], units: [A1] };
  const officerA2: Who = { person: randomUUID(), tenant: tenantA, actors: ['officer'], units: [A2] };
  const supervisorA: Who = { person: randomUUID(), tenant: tenantA, actors: ['officer', 'supervisor'], units: [A1], supervised: [A1] };
  const supervisorA2: Who = { person: randomUUID(), tenant: tenantA, actors: ['supervisor'], units: [A1], supervised: [A1] };
  const officerB: Who = { person: randomUUID(), tenant: tenantB, actors: ['officer'], units: [B1] };
  const citizen: Who = { person: randomUUID() };
  const other: Who = { person: randomUUID() };

  before(async () => {
    dbName = `cases_db_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    await ensureAppRole(admin, appPw);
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
    await dropTestDatabase(admin, dbName);
    await admin.end();
  });

  /** One transaction as this caller, the way CasesRepository runs every call. */
  async function as<T>(who: Who, fn: (c: Client) => Promise<T>, client: Client = app): Promise<T> {
    await client.query('begin');
    try {
      await client.query(`select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.tenant_admin', $3, true),
        set_config('app.case_actors', $4, true), set_config('app.case_units', $5, true), set_config('app.case_supervised', $6, true)`,
        [who.person, who.tenant ?? '', who.admin ? 'true' : 'false', (who.actors ?? []).join(','), (who.units ?? []).join(','), (who.supervised ?? []).join(',')]);
      const out = await fn(client);
      await client.query('commit');
      return out;
    } catch (e) {
      await client.query('rollback');
      throw e;
    }
  }
  const code = async (p: Promise<unknown>): Promise<string> => {
    try { await p; return 'ok'; } catch (e) { return (e as { code: string }).code; }
  };
  const open = (who: Who, tenant = tenantA, jurisdiction = 'TN-11') => as(who, async (c) => (await c.query(
    "select * from cases.open_case($1, $2, '0.1.0', $3, 'submitted', 'received', $4, 'officer', $5)", [tenant, CT, DIGEST, { fullName: 'Synthetic Person' }, jurisdiction])).rows[0] as { id: string; reference: string; version: number; office_id: string });
  const assign = (who: Who, id: string, v: number, assignee = who.person) => as(who, async (c) => (await c.query(
    'select * from cases.assign_case($1, $2, $3)', [id, v, assignee])).rows[0] as { version: number; seq: number; kind: string });
  const setOffice = (who: Who, unit: string, jurisdictions: string[], active = true) => as(who, (c) => c.query('select cases.set_office($1, $2, $3, $4)', [unit, OFFICE(unit.slice(0, 4)), jurisdictions, active]));
  const verify = (who: Who, id: string) => as(who, async (cl) => (await cl.query('select cases.verify_chain($1) as ok', [id])).rows[0].ok as boolean);
  const step = (who: Who, id: string, v: number, actor: string, transition: string, from: string, to: string, opts: { final?: boolean; reason?: string; note?: string; queue?: string | null; publicStatus?: string } = {}) =>
    as(who, async (c) => (await c.query('select * from cases.apply_transition($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [id, v, actor, transition, from, to, opts.publicStatus ?? 'in-analysis', opts.final ?? false, opts.reason ?? null, opts.note ?? null, opts.queue === undefined ? 'officer' : opts.queue])).rows[0] as { version: number; seq: number });

  it('offerings: only the tenant administrator sets them, for their own tenant', async () => {
    assert.equal(await code(as(officerA, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]))), '42501');
    assert.equal(await code(as(citizen, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]))), '42501');
    await as(adminA, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]));
    await as(adminB, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]));
    const rows = (await app.query('select tenant_id from cases.offering where case_type = $1 order by tenant_id', [CT])).rows.map((r) => r.tenant_id);
    assert.deepEqual(rows.sort(), [tenantA, tenantB].sort(), 'offerings are public (no personal data)');
    assert.equal(await code(app.query('insert into cases.offering (tenant_id, case_type, institution, changed_by) values ($1, $2, $3, $1)', [randomUUID(), CT, INST])), '42501');
  });

  it('offices (P6-F3): the administrator declares them; one active office per jurisdiction within a tenant', async () => {
    assert.equal(await code(setOffice(officerA, A1, ['TN-11'])), '42501');
    assert.equal(await code(setOffice(citizen, A1, ['TN-11'])), '42501');
    await setOffice(adminA, A1, ['TN-12', 'TN-11', 'TN-11']);
    await setOffice(adminA, A2, ['TN-13']);
    await setOffice(adminB, B1, ['TN-11']);
    assert.equal(await code(setOffice(adminA, randomUUID(), ['TN-14', 'TN-12'])), '23505', 'TN-12 is already served by A1');
    assert.equal(await code(setOffice(adminB, A1, ['TN-15'])), '42704', 'another tenant\'s unit');
    assert.equal(await code(setOffice(adminA, randomUUID(), ['tn-11'])), '23514', 'jurisdiction codes are checked');
    assert.equal(await code(setOffice(adminA, randomUUID(), [])), '22023');
    const a1 = (await app.query('select tenant_id, jurisdictions, active from cases.office where unit_id = $1', [A1])).rows[0];
    assert.deepEqual([a1.tenant_id, a1.jurisdictions, a1.active], [tenantA, ['TN-11', 'TN-12'], true], 'stored sorted and without duplicates; public');
    assert.equal(await code(app.query("insert into cases.office (unit_id, tenant_id, name, jurisdictions, changed_by) values ($1, $1, $2, '{TN-11}', $1)", [randomUUID(), INST])), '42501');
  });

  it('a citizen opens a case: routed to the office for the jurisdiction; first event, an officer task and an outbox entry', async () => {
    const c = await open(citizen);
    assert.match(c.reference, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal(c.version, 1);
    assert.equal(c.office_id, A1);
    assert.equal((await open(citizen, tenantA, 'TN-13')).office_id, A2);
    assert.equal((await open(citizen, tenantB, 'TN-11')).office_id, B1, 'the same jurisdiction goes to each institution\'s own office');
    const ev = (await owner.query('select seq, actor_kind, transition, from_state, to_state, prev_hash, hash from cases.case_event where case_id = $1', [c.id])).rows;
    assert.equal(ev.length, 1);
    assert.deepEqual([ev[0].seq, ev[0].actor_kind, ev[0].transition, ev[0].from_state, ev[0].to_state, ev[0].prev_hash], [1, 'applicant', 'open', null, 'submitted', null]);
    assert.equal((await owner.query("select queue from cases.task where case_id = $1 and state = 'open'", [c.id])).rows[0].queue, 'officer');
    const ob = (await owner.query('select event_type, payload from cases.outbox where case_id = $1', [c.id])).rows;
    assert.equal(ob[0].event_type, 'case.opened');
    assert.deepEqual(Object.keys(ob[0].payload).sort(), ['caseId', 'caseType', 'officeId', 'publicStatus', 'seq', 'state', 'tenantId'], 'references only: no intake data in events (ADR-008)');
  });

  it('opening is for a citizen, with an institution that offers the case type and has an office for the jurisdiction', async () => {
    assert.equal(await code(open(officerA)), '42501', 'staff (tenant set) cannot open a case as themselves');
    assert.equal(await code(open(citizen, randomUUID())), '42704');
    assert.equal(await code(open(citizen, tenantA, 'TN-99')), '42704', 'no office serves TN-99');
    assert.equal(await code(open(citizen, tenantB, 'TN-13')), '42704', 'TN-13 is served in tenant A only');
  });

  it('tenant, office and applicant isolation (P6-SEC1, P6-SEC2)', async () => {
    const c = await open(citizen);
    const sees = (who: Who) => as(who, async (cl) => (await cl.query('select count(*)::int as n from cases.case where id = $1', [c.id])).rows[0].n);
    const seesEvents = (who: Who) => as(who, async (cl) => (await cl.query('select count(*)::int as n from cases.case_event where case_id = $1', [c.id])).rows[0].n);
    const seesTask = (who: Who) => as(who, async (cl) => (await cl.query('select count(*)::int as n from cases.task where case_id = $1', [c.id])).rows[0].n);
    assert.equal(await sees(citizen), 1);
    assert.equal(await sees(officerA), 1);
    assert.equal(await sees(supervisorA2), 1);
    assert.equal(await sees(officerA2), 0, 'an officer of another office of the same institution');
    assert.equal(await seesTask(officerA2), 0);
    assert.equal(await seesTask(officerA), 1);
    assert.equal(await sees(adminA), 0, 'the administrator works in no office: no case contents');
    assert.equal(await sees(other), 0);
    assert.equal(await sees(officerB), 0);
    assert.equal(await sees({ ...officerB, units: [A1] }), 0, 'a unit of another tenant does not open its cases');
    assert.equal(await seesEvents(other), 0);
    assert.equal(await seesEvents(officerB), 0);
    assert.equal(await seesEvents(officerA2), 0);
    assert.equal(await sees({ person: citizen.person, tenant: tenantB, actors: ['officer'], units: [B1] }), 0, 'with a tenant set, only that tenant\'s cases');
    assert.equal(await as(citizen, async (cl) => (await cl.query('select count(*)::int as n from cases.task')).rows[0].n), 0, 'tasks are for staff');
    assert.equal(await code(app.query('select * from cases.outbox')), '42501', 'the application role cannot read the outbox');
  });

  it('the application role writes nothing directly: functions only', async () => {
    const c = await open(citizen);
    assert.equal(await code(as(officerA, (cl) => cl.query("update cases.case set state = 'delivered' where id = $1", [c.id]))), '42501');
    assert.equal(await code(as(officerA, (cl) => cl.query('update cases.case set assignee = $2, assigned_at = now() where id = $1', [c.id, officerA.person]))), '42501');
    assert.equal(await code(as(officerA, (cl) => cl.query('delete from cases.case_event where case_id = $1', [c.id]))), '42501');
    assert.equal(await code(as(citizen, (cl) => cl.query("insert into cases.case_event (case_id, seq, at, actor_kind, actor_id, transition, from_state, to_state, prev_hash, hash) values ($1, 2, now(), 'applicant', $2, 'x', 'a', 'b', '\\x00', '\\x00')", [c.id, citizen.person]))), '42501');
  });

  it('events are append-only even for the schema owner (P6-SEC5)', async () => {
    const c = await open(citizen);
    await assert.rejects(owner.query("update cases.case_event set note = 'x' where case_id = $1", [c.id]), /append-only/);
    await assert.rejects(owner.query('delete from cases.case_event where case_id = $1', [c.id]), /append-only/);
    await assert.rejects(owner.query('truncate cases.case_event cascade'), /append-only/);
  });

  it('a transition: version and sequence move on, the chain verifies, the task changes hands, the outbox follows', async () => {
    const c = await open(citizen);
    const a = await assign(officerA, c.id, 1);
    assert.deepEqual([a.version, a.seq, a.kind], [2, 2, 'claim']);
    const r1 = await step(officerA, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review');
    assert.deepEqual([r1.version, r1.seq], [3, 3]);
    const r2 = await step(officerA, c.id, 3, 'officer', 'request-correction', 'in-review', 'correction-requested',
      { reason: 'illegible-document', note: 'Page 2 is unreadable (synthetic).', queue: 'applicant', publicStatus: 'information-requested' });
    assert.deepEqual([r2.version, r2.seq], [4, 4]);
    const r3 = await step(citizen, c.id, 4, 'applicant', 'resubmit', 'correction-requested', 'in-review');
    assert.equal(r3.seq, 5);
    assert.equal(await verify(citizen, c.id), true);
    assert.equal(await verify(officerA, c.id), true);
    assert.equal(await verify(officerB, c.id), false, 'another tenant sees no event');
    const tasks = (await owner.query('select queue, state, opened_seq, closed_seq from cases.task where case_id = $1 order by opened_seq', [c.id])).rows;
    assert.deepEqual(tasks.map((t) => `${t.queue}:${t.state}:${t.opened_seq}-${t.closed_seq ?? ''}`), ['officer:done:1-3', 'officer:done:3-4', 'applicant:done:4-5', 'officer:open:5-']);
    const ob = (await owner.query('select seq, event_type, payload->>\'transition\' as t from cases.outbox where case_id = $1 order by seq', [c.id])).rows;
    assert.deepEqual(ob.map((o) => `${o.seq}:${o.event_type}:${o.t ?? ''}`),
      ['1:case.opened:', '2:case.assigned:', '3:case.transitioned:start-review', '4:case.transitioned:request-correction', '5:case.transitioned:resubmit']);
    const row = (await owner.query('select assignee, public_status, public_status_at, submitted_at, updated_at from cases.case where id = $1', [c.id])).rows[0];
    assert.equal(row.assignee, officerA.person, 'the officer keeps the case while the applicant corrects it');
    assert.ok(row.public_status_at > row.submitted_at && row.public_status_at <= row.updated_at, 'the public status date moves with the public status only');
  });

  it('a stale version or a state that moved on is refused (optimistic concurrency)', async () => {
    const c = await open(citizen);
    await assign(officerA, c.id, 1);
    await step(officerA, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review');
    assert.equal(await code(step(officerA, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review')), '55000');
    assert.equal(await code(step(officerA, c.id, 3, 'officer', 'approve', 'submitted', 'ready')), '55000');
    assert.equal(await code(assign(supervisorA2, c.id, 2, officerA3.person)), '55000', 'assignment is versioned too');
  });

  it('two officers claim the same case at the same time: exactly one gets it', async () => {
    const c = await open(citizen);
    const a = new Client({ connectionString: appUrl });
    const b = new Client({ connectionString: appUrl });
    await Promise.all([a.connect(), b.connect()]);
    try {
      const claim = (who: Who, cl: Client) => code(as(who, (x) => x.query('select * from cases.assign_case($1, 1, $2)', [c.id, who.person]), cl));
      const results = await Promise.all([claim(officerA, a), claim(officerA3, b)]);
      assert.deepEqual(results.sort(), ['55000', 'ok']);
    } finally {
      await Promise.all([a.end(), b.end()]);
    }
    assert.equal((await owner.query('select count(*)::int as n from cases.case_event where case_id = $1', [c.id])).rows[0].n, 2);
  });

  it('actors: the token must grant the actor kind; an officer acts only when assigned; others get "not found"', async () => {
    const c = await open(citizen);
    assert.equal(await code(step(officerA, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review')), '42501', 'unassigned: nobody acts as officer yet');
    await assign(officerA, c.id, 1);
    assert.equal(await code(step({ ...officerA, actors: [] }, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review')), '42501');
    assert.equal(await code(step(officerA, c.id, 2, 'supervisor', 'start-review', 'submitted', 'in-review')), '42501');
    assert.equal(await code(step(officerA3, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review')), '42501', 'same office, not the assignee');
    assert.equal(await code(step(officerA2, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review')), '42704', 'another office');
    assert.equal(await code(step({ ...officerA, units: [] }, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review')), '42704', 'the assignee left the office');
    assert.equal(await code(step(officerB, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review')), '42704');
    assert.equal(await code(step(other, c.id, 2, 'applicant', 'withdraw', 'submitted', 'withdrawn', { final: true })), '42704');
    assert.equal(await code(step(citizen, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review')), '42704', 'a citizen cannot act as staff');
    assert.equal(await code(step(citizen, c.id, 2, 'system', 'x', 'submitted', 'in-review')), '42704');
    await step(officerA, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review');
  });

  it('assignment (P6-F3): claim when unassigned; a supervisor of the office reassigns; recorded and hash-chained', async () => {
    const c = await open(citizen);
    assert.equal(await code(assign(officerA2, c.id, 1)), '42704', 'an officer of another office does not see it');
    assert.equal(await code(assign(officerA, c.id, 1, officerA3.person)), '42501', 'an officer does not assign to someone else');
    assert.equal(await code(assign(citizen, c.id, 1)), '42704');
    assert.equal(await code(assign(adminA, c.id, 1)), '42704');
    assert.equal((await assign(officerA, c.id, 1)).kind, 'claim');
    assert.equal(await code(assign(officerA3, c.id, 2)), '55000', 'already claimed');
    assert.equal(await code(assign({ ...supervisorA2, supervised: [] }, c.id, 2, officerA3.person)), '42501', 'a supervisor of another office');
    const r = await assign(supervisorA2, c.id, 2, officerA3.person);
    assert.deepEqual([r.version, r.seq, r.kind], [3, 3, 'assign']);
    assert.equal(await code(assign(supervisorA2, c.id, 3, officerA3.person)), '55000', 'already assigned to this person');
    const ev = (await owner.query('select actor_kind, actor_id, transition, from_state, to_state, data from cases.case_event where case_id = $1 and seq = 3', [c.id])).rows[0];
    assert.deepEqual([ev.actor_kind, ev.actor_id, ev.transition, ev.from_state, ev.to_state], ['supervisor', supervisorA2.person, 'assign', 'submitted', 'submitted']);
    assert.deepEqual(ev.data, { assignee: officerA3.person, previous: officerA.person });
    assert.equal(await verify(officerA3, c.id), true);
    assert.equal(await code(step(officerA, c.id, 3, 'officer', 'start-review', 'submitted', 'in-review')), '42501', 'no longer assigned');
    await step(officerA3, c.id, 3, 'officer', 'start-review', 'submitted', 'in-review');
    const ob = (await owner.query("select payload from cases.outbox where case_id = $1 and event_type = 'case.assigned' order by seq", [c.id])).rows;
    assert.deepEqual(ob.map((o) => o.payload.assignee), [officerA.person, officerA3.person]);
    // Tampering with the assignee is detected like any other change.
    await owner.query('alter table cases.case_event disable trigger case_event_append_only');
    try {
      await owner.query("update cases.case_event set data = jsonb_set(data, '{assignee}', to_jsonb($2::text)) where case_id = $1 and seq = 3", [c.id, officerA.person]);
    } finally {
      await owner.query('alter table cases.case_event enable trigger case_event_append_only');
    }
    assert.equal(await verify(officerA3, c.id), false);
  });

  it('four-eyes: a supervisor cannot confirm their own step, even after an assignment in between; another supervisor can', async () => {
    const c = await open(citizen);
    await assign(supervisorA, c.id, 1);
    await step(supervisorA, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review');
    await step(supervisorA, c.id, 3, 'officer', 'propose', 'in-review', 'pending-validation', { queue: 'supervisor' });
    assert.equal(await code(step(supervisorA, c.id, 4, 'supervisor', 'validate', 'pending-validation', 'transcribed', { final: true, publicStatus: 'decided' })), '42501');
    await assign(supervisorA, c.id, 4, officerA.person);
    assert.equal(await code(step(supervisorA, c.id, 5, 'supervisor', 'validate', 'pending-validation', 'transcribed', { final: true, publicStatus: 'decided' })), '42501',
      'the assignment does not hide who proposed');
    assert.equal(await code(step({ ...supervisorA2, supervised: [] }, c.id, 5, 'supervisor', 'validate', 'pending-validation', 'transcribed', { final: true, publicStatus: 'decided' })), '42501',
      'a supervisor who does not supervise this office');
    await step(supervisorA2, c.id, 5, 'supervisor', 'validate', 'pending-validation', 'transcribed', { final: true, publicStatus: 'decided', queue: null });
    const row = (await owner.query('select state, public_status, version, closed_at from cases.case where id = $1', [c.id])).rows[0];
    assert.deepEqual([row.state, row.public_status, row.version], ['transcribed', 'decided', 6]);
    assert.ok(row.closed_at instanceof Date);
    assert.equal((await owner.query("select count(*)::int as n from cases.task where case_id = $1 and state = 'open'", [c.id])).rows[0].n, 0, 'a closed case waits for nobody');
    assert.equal(await code(step(citizen, c.id, 6, 'applicant', 'withdraw', 'transcribed', 'withdrawn', { final: true })), '55000', 'a closed case does not move');
    assert.equal(await code(assign(supervisorA2, c.id, 6, officerA3.person)), '55000', 'a closed case is not reassigned');
  });

  it('tampering with an event breaks the chain, even when done by someone who can switch the trigger off', async () => {
    const c = await open(citizen);
    await assign(officerA, c.id, 1);
    await step(officerA, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review', { note: 'Original note (synthetic).' });
    await owner.query('alter table cases.case_event disable trigger case_event_append_only');
    try {
      await owner.query("update cases.case_event set note = 'Rewritten note' where case_id = $1 and seq = 3", [c.id]);
    } finally {
      await owner.query('alter table cases.case_event enable trigger case_event_append_only');
    }
    assert.equal(await verify(officerA, c.id), false);
  });

  it('the week-2 hash is the week-1 hash for an event without data, so earlier chains still verify', async () => {
    const r = (await app.query(`select cases.event_hash(null, $1, 1, now(), 'applicant', $2, 'open', null, 'submitted', null, null)
        = cases.event_hash(null, $1, 1, now(), 'applicant', $2, 'open', null, 'submitted', null, null, null::jsonb) as same,
      cases.event_hash(null, $1, 1, now(), 'applicant', $2, 'open', null, 'submitted', null, null)
        = cases.event_hash(null, $1, 1, now(), 'applicant', $2, 'open', null, 'submitted', null, null, '{"a":1}'::jsonb) as with_data`, [randomUUID(), randomUUID()])).rows[0];
    assert.deepEqual([r.same, r.with_data], [true, false]);
  });

  it('an office keeps a jurisdiction (and stays open) while it has open cases of it', async () => {
    const A4 = randomUUID();
    await setOffice(adminA, A4, ['TN-16']);
    const c = await open(citizen, tenantA, 'TN-16');
    assert.equal(await code(setOffice(adminA, A4, ['TN-17'])), '55000', 'the open case would be left where nobody may act on it');
    assert.equal(await code(setOffice(adminA, A4, ['TN-16'], false)), '55000');
    await setOffice(adminA, A4, ['TN-16', 'TN-17']);
    await step(citizen, c.id, 1, 'applicant', 'withdraw', 'submitted', 'withdrawn', { final: true, publicStatus: 'decided', queue: null });
    await setOffice(adminA, A4, ['TN-17']);
    await setOffice(adminA, A4, ['TN-17'], false);
    assert.equal(await code(open(citizen, tenantA, 'TN-17')), '42704', 'a closed office takes no new case');
  });

  it('the status page looks up one exact reference (P3-R2)', async () => {
    const c = await open(citizen);
    const r = (await app.query('select * from cases.status_by_reference($1)', [c.reference])).rows;
    assert.equal(r.length, 1);
    assert.deepEqual([r[0].reference, r[0].tenant_id, r[0].applicant_id, r[0].public_status], [c.reference, tenantA, citizen.person, 'received']);
    assert.deepEqual(r[0].institution, INST);
    assert.ok(r[0].since instanceof Date);
    // Exact match only. A reference is 12 random hex digits: about 1 in 280 has no letter, and its lower-case form is
    // itself. The near-miss then changes one digit instead.
    const nearMiss = /[A-F]/.test(c.reference) ? c.reference.toLowerCase() : c.reference.replace(/^./, (d) => (d === '0' ? '1' : '0'));
    assert.equal((await app.query('select * from cases.status_by_reference($1)', [nearMiss])).rows.length, 0, 'exact match only');
    assert.equal((await app.query("select * from cases.status_by_reference('%')")).rows.length, 0, 'no pattern matching');
  });

  it('the chain does not depend on the session time zone', async () => {
    const c = await open(citizen);
    await assign(officerA, c.id, 1);
    await step(officerA, c.id, 2, 'officer', 'start-review', 'submitted', 'in-review');
    await app.query("set time zone 'Pacific/Kiritimati'");
    try {
      assert.equal(await verify(officerA, c.id), true);
    } finally {
      await app.query('reset time zone');
    }
  });

  it('at most 20 open cases per applicant and institution', async () => {
    const busy: Who = { person: randomUUID() };
    for (let i = 0; i < 20; i++) await open(busy);
    assert.equal(await code(open(busy)), '54000');
  });

  it('documents (P6-F2, P6-DB3, P6-SEC4): the applicant\'s own open case only; recorded in the chain; refusals audited; no direct writes', async () => {
    const c = await open(citizen);
    const sha = Buffer.alloc(32, 7);
    const add = (who: Who, id: string, key: string, docId = randomUUID()) => as(who, async (cl) => (await cl.query(
      "select * from cases.add_document($1, $2, 'applicant-id', $3, 'image/png', 1234, $4, 'ClamAV 1.4.3/27000/synthetic', 'id.png')", [id, docId, key, sha])).rows[0] as { seq: number });
    const refuse = (who: Who, id: string) => as(who, async (cl) => (await cl.query(
      "select * from cases.refuse_document($1, 'applicant-id', $2, 'Eicar-Test-Signature', 'ClamAV 1.4.3/27000/synthetic')", [id, sha])).rows[0] as { seq: number });
    // Nobody but the applicant: not staff, not another citizen, not another tenant (all "not found").
    for (const who of [officerA, supervisorA, adminA, other, officerB]) {
      assert.equal(await code(add(who, c.id, `cases/${tenantA}/${c.id}/${randomUUID()}`)), '42704', JSON.stringify(who.actors ?? who.admin ?? 'citizen'));
      assert.equal(await code(refuse(who, c.id)), '42704');
    }
    const key = `cases/${tenantA}/${c.id}/${randomUUID()}`;
    const a = await add(citizen, c.id, key);
    assert.equal(a.seq, 2);
    assert.equal(await code(add(citizen, c.id, key)), '23505', 'one object, one record');
    const r = await refuse(citizen, c.id);
    assert.equal(r.seq, 3);
    const ev = (await owner.query('select transition, from_state, to_state, actor_kind, data from cases.case_event where case_id = $1 and seq > 1 order by seq', [c.id])).rows;
    assert.deepEqual(ev.map((e) => [e.transition, e.from_state, e.to_state, e.actor_kind]), [['document-added', 'submitted', 'submitted', 'applicant'], ['document-refused', 'submitted', 'submitted', 'applicant']]);
    assert.equal(ev[0].data.sha256, sha.toString('hex'));
    assert.deepEqual([ev[1].data.reason, ev[1].data.signature], ['malware', 'Eicar-Test-Signature']);
    assert.equal(await verify(citizen, c.id), true, 'the hash covers the document events and their data');
    const row = (await owner.query('select version, state from cases.case where id = $1', [c.id])).rows[0];
    assert.deepEqual([row.version, row.state], [1, 'submitted'], 'a document is not a transition');
    const ob = (await owner.query("select event_type from cases.outbox where case_id = $1 and event_type like 'case.document-%' order by seq", [c.id])).rows.map((x) => x.event_type);
    assert.deepEqual(ob, ['case.document-added', 'case.document-refused']);
    // Who sees the record: the applicant and the office's staff (row-level security), nobody else.
    const seen = (who: Who) => as(who, async (cl) => (await cl.query('select count(*)::int as n from cases.case_document where case_id = $1', [c.id])).rows[0].n as number);
    assert.deepEqual([await seen(citizen), await seen(officerA), await seen(officerA2), await seen(officerB), await seen(other)], [1, 1, 0, 0, 0]);
    // No direct writes; the stored fields are checked.
    assert.equal(await code(as(citizen, (cl) => cl.query("insert into cases.case_document (case_id, document_code, object_key, media_type, size_bytes, sha256, uploaded_by) values ($1, 'applicant-id', 'k/x', 'image/png', 1, $2, $3)", [c.id, sha, citizen.person]))), '42501');
    assert.equal(await code(as(citizen, (cl) => cl.query('delete from cases.case_document where case_id = $1', [c.id]))), '42501');
    assert.equal(await code(as(citizen, (cl) => cl.query("select * from cases.add_document($1, $2, 'applicant-id', $3, 'text/html', 10, $4, 'x', 'a.html')", [c.id, randomUUID(), `cases/${tenantA}/${c.id}/${randomUUID()}`, sha]))), '23514', 'only PDF, JPEG, PNG');
    assert.equal(await code(as(citizen, (cl) => cl.query("select * from cases.add_document($1, $2, 'applicant-id', $3, 'image/png', 10, $4, 'x', '../a.png')", [c.id, randomUUID(), `cases/${tenantA}/${c.id}/${randomUUID()}`, sha]))), '23514', 'no path in the file name');
    assert.equal(await code(as(citizen, (cl) => cl.query('select cases.applicant_case($1)', [c.id]))), '42501', 'the helper is not callable by the application');
    // Bounded: 20 documents per case.
    for (let i = 1; i < 20; i++) await add(citizen, c.id, `cases/${tenantA}/${c.id}/${randomUUID()}`);
    assert.equal(await code(add(citizen, c.id, `cases/${tenantA}/${c.id}/${randomUUID()}`)), '54000');
    // Closed: no more documents.
    await as(citizen, (cl) => cl.query("select * from cases.apply_transition($1, 1, 'applicant', 'withdraw', 'submitted', 'withdrawn', 'decided', true, null, null, null)", [c.id]));
    assert.equal(await code(refuse(citizen, c.id)), '55000');
  });

  it('the record of reads (S11-3): staff of the office only, the purpose worked out here, append-only, chained, for the applicant and a supervisor', async () => {
    const citizen: Who = { person: randomUUID() }; // at most 20 open cases each
    const c = await open(citizen);
    const elsewhere = await open(citizen);
    const doc = randomUUID();
    await as(citizen, (cl) => cl.query("select * from cases.add_document($1, $2, 'applicant-id', $3, 'image/png', 1234, $4, 'ClamAV 1.4.3/27000/synthetic', 'id.png')",
      [c.id, doc, `cases/${tenantA}/${c.id}/${doc}`, Buffer.alloc(32, 7)]));
    const read = (who: Who, what = 'request', document: string | null = null, id = c.id) => as(who, (cl) => cl.query('select cases.record_read($1, $2, $3)', [id, what, document]));
    const reads = (who: Who) => as(who, async (cl) => (await cl.query('select * from cases.reads_of($1, 100)', [c.id])).rows as Record<string, unknown>[]);
    const intact = (who: Who) => as(who, async (cl) => (await cl.query('select cases.verify_reads($1) as ok', [c.id])).rows[0].ok as boolean);

    assert.deepEqual([await reads(citizen), await intact(citizen)], [[], true], 'nobody has read it yet');
    await read(officerA);
    await read(supervisorA2);
    await assign(officerA, c.id, 1);
    await read(officerA, 'document', doc);
    await read(officerA3);
    await read(officerA, 'draft');
    // Who cannot be given it cannot record it, so the service stops before giving anything.
    for (const who of [citizen, other, adminA, officerA2, officerB]) assert.equal(await code(read(who)), '42704', JSON.stringify(who.actors ?? who.admin ?? 'citizen'));
    assert.equal(await code(read(officerA, 'document', doc, elsewhere.id)), '42704', 'a document of another case');
    assert.equal(await code(read(officerA, 'document')), '23514', 'a document read names the document');
    assert.equal(await code(read(officerA, 'everything')), '23514');

    const line = (r: Record<string, unknown>) => [r.reader, r.what, r.document_code, r.purpose];
    const expected = [[1, 'draft', null, 'handling'], [3, 'request', null, 'colleague'], [1, 'document', 'applicant-id', 'handling'], [2, 'request', null, 'supervision'], [1, 'request', null, 'queue']];
    const mine = await reads(citizen);
    assert.deepEqual(mine.map(line), expected);
    assert.ok(mine.every((r) => r.reader_id === null), 'the applicant sees how many people, not who');
    const theirs = await reads(supervisorA2);
    assert.deepEqual(theirs.map(line), expected);
    assert.deepEqual(theirs.map((r) => r.reader_id), [officerA, officerA3, officerA, supervisorA2, officerA].map((w) => w.person));
    for (const who of [other, officerA, officerA2, officerB, adminA]) assert.deepEqual([await code(reads(who)), await code(intact(who))], ['42704', '42704']);

    // Nothing but the functions, and no change afterwards.
    assert.equal(await code(as(supervisorA2, (cl) => cl.query('select * from cases.case_read'))), '42501');
    assert.equal(await code(as(officerA, (cl) => cl.query("insert into cases.case_read select * from cases.case_read"))), '42501');
    for (const q of ['update cases.case_read set purpose = purpose', 'delete from cases.case_read', 'truncate cases.case_read']) assert.equal(await code(owner.query(q)), '55000', q);
    assert.equal(await intact(citizen), true);
    // Somebody who can switch the trigger off: the chain shows a changed entry and one taken out of the middle.
    await owner.query('alter table cases.case_read disable trigger case_read_append_only');
    try {
      await owner.query("update cases.case_read set purpose = 'handling' where case_id = $1 and seq = 4", [c.id]);
      assert.deepEqual([await intact(citizen), await intact(supervisorA2)], [false, false]);
      await owner.query("update cases.case_read set purpose = 'colleague' where case_id = $1 and seq = 4", [c.id]);
      assert.equal(await intact(citizen), true);
      await owner.query('delete from cases.case_read where case_id = $1 and seq = 2', [c.id]);
      assert.equal(await intact(citizen), false);
    } finally {
      await owner.query('alter table cases.case_read enable trigger case_read_append_only');
    }
  });

  it('reads at the same moment are all recorded, in one intact chain, and do not wait for a step on the case', async () => {
    const citizen: Who = { person: randomUUID() };
    const c = await open(citizen);
    const clients = await Promise.all(Array.from({ length: 6 }, async () => { const x = new Client({ connectionString: appUrl }); await x.connect(); return x; }));
    try {
      await owner.query('begin');
      await owner.query('select 1 from cases.case where id = $1 for update', [c.id]); // a step in progress holds the case
      await Promise.all(clients.flatMap((x, i) => [as(i % 2 ? officerA : officerA3, async (cl) => {
        await cl.query("set local lock_timeout = '5s'");
        for (let k = 0; k < 5; k += 1) await cl.query("select cases.record_read($1, 'request', null)", [c.id]);
      }, x)]));
    } finally {
      await owner.query('rollback');
      await Promise.all(clients.map((x) => x.end()));
    }
    const r = await as(citizen, async (cl) => (await cl.query('select (select count(*)::int from cases.reads_of($1, 100)) as n, cases.verify_reads($1) as ok', [c.id])).rows[0]);
    assert.deepEqual(r, { n: 30, ok: true });
  });

  it('four-eyes looks past document events to the step that led to the current state', async () => {
    const c = await open(citizen);
    let v = (await assign(supervisorA, c.id, 1)).version;
    v = (await step(supervisorA, c.id, v, 'officer', 'start-review', 'submitted', 'in-review')).version;
    // A document arriving while the case waits does not hide who proposed (simulated: added before the proposal is confirmed).
    await as(citizen, (cl) => cl.query("select * from cases.add_document($1, $2, 'applicant-id', $3, 'image/png', 10, $4, 'x', 'a.png')", [c.id, randomUUID(), `cases/${tenantA}/${c.id}/${randomUUID()}`, Buffer.alloc(32, 1)]));
    assert.equal(await code(step(supervisorA, c.id, v, 'supervisor', 'validate', 'in-review', 'ready')), '42501', 'own step, a document event in between');
    assert.equal(await code(step(supervisorA2, c.id, v, 'supervisor', 'validate', 'in-review', 'ready')), 'ok', 'another supervisor confirms');
  });

  describe('deadlines and escalation (P6-F4, P6-AC2) with a controlled clock', () => {
    const H = 3_600_000;
    /** Opens a case and starts its clock in the same transaction, as the API does. */
    const openTimed = (dueInHours: number, who: Who = citizen) => as(who, async (c) => {
      const row = (await c.query("select * from cases.open_case($1, $2, '0.1.0', $3, 'submitted', 'received', $4, 'officer', 'TN-11')", [tenantA, CT, DIGEST, { fullName: 'Synthetic Person' }])).rows[0] as { id: string; submitted_at: Date };
      const due = new Date(row.submitted_at.getTime() + dueInHours * H);
      await c.query('select cases.start_clock($1, $2)', [row.id, due]);
      return { id: row.id, due, who };
    });
    const escalate = async (now: Date, client: Client = app) => (await client.query('select o_case as id, o_seq as seq from cases.escalate($1, 100)', [now])).rows as { id: string; seq: number }[];
    const caseRow = async (id: string) => (await owner.query('select due_at, clock_paused_at, escalated_due_at, escalated_at, version from cases.case where id = $1', [id])).rows[0];
    const events = async (id: string) => (await owner.query("select seq, actor_kind, actor_id, transition, data from cases.case_event where case_id = $1 and transition like 'sla-%' order by seq", [id])).rows;

    it('the clock starts once, in the transaction that opens the case, and only for the applicant', async () => {
      const { id, due } = await openTimed(72);
      assert.equal((await caseRow(id)).due_at.getTime(), due.getTime());
      assert.equal(await code(as(citizen, (c) => c.query('select cases.start_clock($1, $2)', [id, new Date(due.getTime() + H)]))), '55000', 'not twice, not later');
      assert.equal(await code(as(other, (c) => c.query('select cases.start_clock($1, $2)', [id, due]))), '42704');
      assert.equal(await code(as(officerA, (c) => c.query('select cases.start_clock($1, $2)', [id, due]))), '42704');
      const plain = await open(citizen);
      assert.equal(await code(as(citizen, (c) => c.query('select cases.start_clock($1, $2)', [plain.id, due]))), '55000', 'a case opened in an earlier transaction');
      assert.equal(await code(as(citizen, async (c) => {
        const r = (await c.query("select * from cases.open_case($1, $2, '0.1.0', $3, 'submitted', 'received', $4, 'officer', 'TN-11')", [tenantA, CT, DIGEST, {}])).rows[0];
        await c.query('select cases.start_clock($1, $2)', [r.id, new Date(r.submitted_at.getTime() - 1)]);
      })), '22023', 'a deadline before the submission');
      assert.equal(await code(app.query('update cases.case set due_at = null where id = $1', [id])), '42501', 'no direct writes');
    });

    it('escalation fires when the deadline has passed, not before, and once per deadline', async () => {
      const { id, due } = await openTimed(24);
      assert.ok(!(await escalate(new Date(due.getTime() - 1000))).some((r) => r.id === id), 'one second before: nothing');
      const fired = (await escalate(new Date(due.getTime()))).filter((r) => r.id === id);
      assert.equal(fired.length, 1, 'at the deadline: escalated');
      assert.ok(!(await escalate(new Date(due.getTime() + 48 * H))).some((r) => r.id === id), 'once per deadline');
      const ev = await events(id);
      assert.deepEqual(ev.map((e) => [e.transition, e.actor_kind, e.actor_id]), [['sla-escalated', 'system', null]]);
      assert.equal(ev[0].data.dueAt, due.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z'));
      const row = await caseRow(id);
      assert.equal(row.escalated_due_at.getTime(), due.getTime());
      assert.equal(row.version, 1, 'an escalation is not a step');
      const ob = (await owner.query("select payload from cases.outbox where case_id = $1 and event_type = 'case.sla-escalated'", [id])).rows;
      assert.equal(ob.length, 1);
      assert.deepEqual([ob[0].payload.officeId, ob[0].payload.tenantId], [A1, tenantA], 'for the office\'s supervisors');
      assert.equal(await verify(citizen, id), true, 'the system event is in the chain');
      assert.equal(await code(as(citizen, (c) => c.query('select * from cases.escalate(now(), 10)'))), 'ok', 'callable by the application role (no caller needed)');
    });

    it('the clock stops while the case waits for the applicant; the deadline then moves by the wait, once, in the step\'s transaction', async () => {
      const { id, due } = await openTimed(72);
      let v = (await assign(officerA, id, 1)).version;
      v = (await step(officerA, id, v, 'officer', 'start-review', 'submitted', 'in-review')).version;
      v = (await step(officerA, id, v, 'officer', 'request-correction', 'in-review', 'correction-requested', { reason: 'illegible-document', queue: 'applicant', publicStatus: 'information-requested' })).version;
      assert.ok((await caseRow(id)).clock_paused_at, 'stopped');
      assert.ok(!(await escalate(new Date(due.getTime() + 30 * 24 * H))).some((r) => r.id === id), 'a stopped clock is never escalated');
      // The applicant answers; in the same transaction the deadline moves by the wait.
      const later = new Date(due.getTime() + 24 * H);
      const resubmit = (extendTo: Date | null, who: Who = citizen) => as(who, async (c) => {
        const r = (await c.query("select * from cases.apply_transition($1, $2, 'applicant', 'resubmit', 'correction-requested', 'in-review', 'in-analysis', false, null, null, 'officer')", [id, v])).rows[0];
        if (extendTo) await c.query('select * from cases.extend_clock($1, $2)', [id, extendTo]);
        return r as { version: number };
      });
      assert.equal(await code(resubmit(new Date(due.getTime() - H))), '22023', 'never earlier');
      assert.equal(await code(resubmit(new Date(due.getTime() + 40 * 24 * H))), '22023', 'not more than the wait allows');
      v = (await resubmit(later)).version;
      const row = await caseRow(id);
      assert.deepEqual([row.clock_paused_at, row.due_at.getTime()], [null, later.getTime()], 'running again, moved');
      const ev = await events(id);
      assert.deepEqual(ev.map((e) => e.transition), ['sla-extended']);
      assert.equal(ev[0].data.dueAt, later.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z'));
      assert.ok(ev[0].data.waitFrom && ev[0].data.waitTo);
      assert.equal(await code(as(citizen, (c) => c.query('select * from cases.extend_clock($1, $2)', [id, new Date(later.getTime() + H)]))), '42704', 'only in the step\'s own transaction');
      assert.equal(await code(as(officerA, async (c) => {
        await c.query("select * from cases.apply_transition($1, $2, 'officer', 'approve', 'in-review', 'ready', 'decided', false, null, null, 'officer')", [id, v]);
        await c.query('select * from cases.extend_clock($1, $2)', [id, new Date(later.getTime() + H)]);
      })), '55000', 'only after a wait for the applicant');
      assert.ok((await escalate(later)).some((r) => r.id === id), 'the moved deadline is escalated when it passes');
      assert.equal(await verify(citizen, id), true);
    });

    it('a deadline moved after an escalation can be escalated again; closed cases never are', async () => {
      const { id, due } = await openTimed(1);
      assert.ok((await escalate(new Date(due.getTime() + 1))).some((r) => r.id === id));
      let v = (await assign(officerA, id, 1)).version;
      v = (await step(officerA, id, v, 'officer', 'start-review', 'submitted', 'in-review')).version;
      v = (await step(officerA, id, v, 'officer', 'request-correction', 'in-review', 'correction-requested', { reason: 'illegible-document', queue: 'applicant', publicStatus: 'information-requested' })).version;
      const moved = new Date(due.getTime() + 2 * H);
      v = (await as(citizen, async (c) => {
        const r = (await c.query("select * from cases.apply_transition($1, $2, 'applicant', 'resubmit', 'correction-requested', 'in-review', 'in-analysis', false, null, null, 'officer')", [id, v])).rows[0];
        await c.query('select * from cases.extend_clock($1, $2)', [id, moved]);
        return r;
      })).version;
      assert.ok((await escalate(new Date(moved.getTime() + 1))).some((r) => r.id === id), 'the new deadline');
      assert.deepEqual((await events(id)).map((e) => e.transition), ['sla-escalated', 'sla-extended', 'sla-escalated']);
      const closed = await openTimed(1);
      await as(citizen, (c) => c.query("select * from cases.apply_transition($1, 1, 'applicant', 'withdraw', 'submitted', 'withdrawn', 'decided', true, null, null, null)", [closed.id]));
      assert.ok(!(await escalate(new Date(closed.due.getTime() + H))).some((r) => r.id === closed.id), 'closed');
    });

    it('four-eyes is not fooled by system events between the proposal and the validation', async () => {
      const { id, due } = await openTimed(1);
      let v = (await assign(supervisorA, id, 1)).version;
      v = (await step(supervisorA, id, v, 'officer', 'start-review', 'submitted', 'in-review')).version;
      assert.ok((await escalate(new Date(due.getTime() + 1))).some((r) => r.id === id));
      assert.equal(await code(step(supervisorA, id, v, 'supervisor', 'validate', 'in-review', 'ready')), '42501');
      assert.equal(await code(step(supervisorA2, id, v, 'supervisor', 'validate', 'in-review', 'ready')), 'ok');
    });

    it('sweeps run safely side by side: a case held by a step is left for the next sweep; each deadline is escalated once', async () => {
      const timed: { id: string; due: Date; who: Who }[] = [];
      for (let i = 0; i < 6; i++) timed.push(await openTimed(1, { person: randomUUID() })); // one shared connection: one at a time
      const ids = new Set(timed.map((t) => t.id));
      const now = new Date(Math.max(...timed.map((t) => t.due.getTime())) + 1);
      // A step in progress holds one case: an upload, whose transaction keeps the case row locked until it ends.
      const lock = new Client({ connectionString: appUrl });
      await lock.connect();
      await lock.query('begin');
      await lock.query("select set_config('app.person_id', $1, true), set_config('app.tenant_id', '', true)", [timed[0]!.who.person]);
      await lock.query('select * from cases.add_document($1, $2, \'applicant-id\', $3, \'image/png\', 1, $4, \'x\', \'a.png\')',
        [timed[0]!.id, randomUUID(), `cases/${tenantA}/${timed[0]!.id}/${randomUUID()}`, Buffer.alloc(32, 9)]);
      const a = new Client({ connectionString: appUrl });
      const b = new Client({ connectionString: appUrl });
      await a.connect();
      await b.connect();
      try {
        const [ra, rb] = await Promise.all([escalate(now, a), escalate(now, b)]);
        const first = [...ra, ...rb].filter((r) => ids.has(r.id)).map((r) => r.id);
        assert.equal(new Set(first).size, first.length, 'no case escalated twice');
        assert.ok(!first.includes(timed[0]!.id), 'the held case is skipped, not waited for');
        assert.equal(first.length, 5);
        await lock.query('commit');
        const second = (await escalate(now)).filter((r) => ids.has(r.id)).map((r) => r.id);
        assert.deepEqual(second, [timed[0]!.id], 'picked up by the next sweep');
      } finally {
        await lock.query('rollback').catch(() => undefined);
        await Promise.all([a.end(), b.end(), lock.end()]);
      }
    });
  });
});
