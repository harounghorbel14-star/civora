import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';

/**
 * Phase 6 week 1: the cases schema (P6-DB1..DB4) as the least-privilege application role. Tenant isolation (P6-SEC1),
 * append-only hash-chained events (P6-SEC5), the outbox in the same transaction (P6-A3), optimistic concurrency,
 * actor checks and four-eyes. Synthetic data only. Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const CT = 'CT-TN-CIV-BIRTH-EXTRACT';
const DIGEST = 'a'.repeat(64);
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };

interface Who { person: string; tenant?: string; admin?: boolean; actors?: string[] }

describe('cases schema (Phase 6, P6-DB1..DB4)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let appUrl = '';
  let app: Client;
  let owner: Client;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const adminA: Who = { person: randomUUID(), tenant: tenantA, admin: true };
  const officerA: Who = { person: randomUUID(), tenant: tenantA, actors: ['officer'] };
  const supervisorA: Who = { person: randomUUID(), tenant: tenantA, actors: ['officer', 'supervisor'] };
  const supervisorA2: Who = { person: randomUUID(), tenant: tenantA, actors: ['supervisor'] };
  const officerB: Who = { person: randomUUID(), tenant: tenantB, actors: ['officer'] };
  const citizen: Who = { person: randomUUID() };
  const other: Who = { person: randomUUID() };

  before(async () => {
    dbName = `cases_db_${Date.now()}_${process.pid}`;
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

  /** One transaction as this caller, the way CasesRepository runs every call. */
  async function as<T>(who: Who, fn: (c: Client) => Promise<T>, client: Client = app): Promise<T> {
    await client.query('begin');
    try {
      await client.query("select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.tenant_admin', $3, true), set_config('app.case_actors', $4, true)",
        [who.person, who.tenant ?? '', who.admin ? 'true' : 'false', (who.actors ?? []).join(',')]);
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
  const open = (who: Who, tenant = tenantA) => as(who, async (c) => (await c.query(
    "select * from cases.open_case($1, $2, '0.1.0', $3, 'submitted', 'received', $4, 'officer')", [tenant, CT, DIGEST, { fullName: 'Synthetic Person' }])).rows[0] as { id: string; reference: string; version: number });
  const step = (who: Who, id: string, v: number, actor: string, transition: string, from: string, to: string, opts: { final?: boolean; reason?: string; note?: string; queue?: string | null; publicStatus?: string } = {}) =>
    as(who, async (c) => (await c.query('select * from cases.apply_transition($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [id, v, actor, transition, from, to, opts.publicStatus ?? 'in-analysis', opts.final ?? false, opts.reason ?? null, opts.note ?? null, opts.queue === undefined ? 'officer' : opts.queue])).rows[0] as { version: number; seq: number });

  it('offerings: only the tenant administrator sets them, for their own tenant', async () => {
    assert.equal(await code(as(officerA, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]))), '42501');
    assert.equal(await code(as(citizen, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]))), '42501');
    await as(adminA, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]));
    await as({ person: randomUUID(), tenant: tenantB, admin: true }, (c) => c.query('select cases.set_offering($1, $2, true)', [CT, INST]));
    const rows = (await app.query('select tenant_id from cases.offering where case_type = $1 order by tenant_id', [CT])).rows.map((r) => r.tenant_id);
    assert.deepEqual(rows.sort(), [tenantA, tenantB].sort(), 'offerings are public (no personal data)');
    assert.equal(await code(app.query('insert into cases.offering (tenant_id, case_type, institution, changed_by) values ($1, $2, $3, $1)', [randomUUID(), CT, INST])), '42501');
  });

  it('a citizen opens a case: first event, an officer task and an outbox entry, in one transaction', async () => {
    const c = await open(citizen);
    assert.match(c.reference, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal(c.version, 1);
    const ev = (await owner.query('select seq, actor_kind, transition, from_state, to_state, prev_hash, hash from cases.case_event where case_id = $1', [c.id])).rows;
    assert.equal(ev.length, 1);
    assert.deepEqual([ev[0].seq, ev[0].actor_kind, ev[0].transition, ev[0].from_state, ev[0].to_state, ev[0].prev_hash], [1, 'applicant', 'open', null, 'submitted', null]);
    assert.equal((await owner.query("select queue from cases.task where case_id = $1 and state = 'open'", [c.id])).rows[0].queue, 'officer');
    const ob = (await owner.query('select event_type, payload from cases.outbox where case_id = $1', [c.id])).rows;
    assert.equal(ob[0].event_type, 'case.opened');
    assert.deepEqual(Object.keys(ob[0].payload).sort(), ['caseId', 'caseType', 'publicStatus', 'seq', 'state', 'tenantId'], 'references only: no intake data in events (ADR-008)');
  });

  it('opening is for a citizen, with an institution that offers the case type', async () => {
    assert.equal(await code(open(officerA)), '42501', 'staff (tenant set) cannot open a case as themselves');
    assert.equal(await code(open(citizen, randomUUID())), '42704');
    await as({ person: randomUUID(), tenant: tenantB, admin: true }, (c) => c.query('select cases.set_offering($1, $2, false)', [CT, INST]));
    assert.equal(await code(open(citizen, tenantB)), '42704', 'an offering that was stopped accepts no new case');
  });

  it('tenant isolation and applicant isolation (P6-SEC1)', async () => {
    const c = await open(citizen);
    const sees = (who: Who) => as(who, async (cl) => (await cl.query('select count(*)::int as n from cases.case where id = $1', [c.id])).rows[0].n);
    const seesEvents = (who: Who) => as(who, async (cl) => (await cl.query('select count(*)::int as n from cases.case_event where case_id = $1', [c.id])).rows[0].n);
    assert.equal(await sees(citizen), 1);
    assert.equal(await sees(officerA), 1);
    assert.equal(await sees(other), 0);
    assert.equal(await sees(officerB), 0);
    assert.equal(await seesEvents(other), 0);
    assert.equal(await seesEvents(officerB), 0);
    assert.equal(await sees({ person: citizen.person, tenant: tenantB, actors: ['officer'] }), 0, 'with a tenant set, only that tenant\'s cases');
    assert.equal(await as(officerB, async (cl) => (await cl.query('select count(*)::int as n from cases.task where case_id = $1', [c.id])).rows[0].n), 0);
    assert.equal(await as(citizen, async (cl) => (await cl.query('select count(*)::int as n from cases.task')).rows[0].n), 0, 'tasks are for staff');
    assert.equal(await code(app.query('select * from cases.outbox')), '42501', 'the application role cannot read the outbox');
  });

  it('the application role writes nothing directly: functions only', async () => {
    const c = await open(citizen);
    assert.equal(await code(as(officerA, (cl) => cl.query("update cases.case set state = 'delivered' where id = $1", [c.id]))), '42501');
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
    const r1 = await step(officerA, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review');
    assert.deepEqual([r1.version, r1.seq], [2, 2]);
    const r2 = await step(officerA, c.id, 2, 'officer', 'request-correction', 'in-review', 'correction-requested',
      { reason: 'illegible-document', note: 'Page 2 is unreadable (synthetic).', queue: 'applicant', publicStatus: 'information-requested' });
    assert.deepEqual([r2.version, r2.seq], [3, 3]);
    const r3 = await step(citizen, c.id, 3, 'applicant', 'resubmit', 'correction-requested', 'in-review');
    assert.equal(r3.seq, 4);
    assert.equal(await as(citizen, async (cl) => (await cl.query('select cases.verify_chain($1) as ok', [c.id])).rows[0].ok), true);
    assert.equal(await as(officerA, async (cl) => (await cl.query('select cases.verify_chain($1) as ok', [c.id])).rows[0].ok), true);
    assert.equal(await as(officerB, async (cl) => (await cl.query('select cases.verify_chain($1) as ok', [c.id])).rows[0].ok), false, 'another tenant sees no event');
    const tasks = (await owner.query('select queue, state, opened_seq, closed_seq from cases.task where case_id = $1 order by opened_seq', [c.id])).rows;
    assert.deepEqual(tasks.map((t) => `${t.queue}:${t.state}:${t.opened_seq}-${t.closed_seq ?? ''}`), ['officer:done:1-2', 'officer:done:2-3', 'applicant:done:3-4', 'officer:open:4-']);
    const ob = (await owner.query('select seq, event_type, payload->>\'transition\' as t from cases.outbox where case_id = $1 order by seq', [c.id])).rows;
    assert.deepEqual(ob.map((o) => `${o.seq}:${o.event_type}:${o.t ?? ''}`), ['1:case.opened:', '2:case.transitioned:start-review', '3:case.transitioned:request-correction', '4:case.transitioned:resubmit']);
  });

  it('a stale version or a state that moved on is refused (optimistic concurrency)', async () => {
    const c = await open(citizen);
    await step(officerA, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review');
    assert.equal(await code(step(officerA, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review')), '55000');
    assert.equal(await code(step(officerA, c.id, 2, 'officer', 'approve', 'submitted', 'ready')), '55000');
  });

  it('two officers act on the same version at the same time: exactly one wins', async () => {
    const c = await open(citizen);
    const a = new Client({ connectionString: appUrl });
    const b = new Client({ connectionString: appUrl });
    await Promise.all([a.connect(), b.connect()]);
    try {
      const results = await Promise.all([
        code(as(officerA, (cl) => cl.query("select * from cases.apply_transition($1, 1, 'officer', 'start-review', 'submitted', 'in-review', 'in-analysis', false, null, null, 'officer')", [c.id]), a)),
        code(as(supervisorA, (cl) => cl.query("select * from cases.apply_transition($1, 1, 'officer', 'start-review', 'submitted', 'in-review', 'in-analysis', false, null, null, 'officer')", [c.id]), b)),
      ]);
      assert.deepEqual(results.sort(), ['55000', 'ok']);
    } finally {
      await Promise.all([a.end(), b.end()]);
    }
    assert.equal((await owner.query('select count(*)::int as n from cases.case_event where case_id = $1', [c.id])).rows[0].n, 2);
  });

  it('actors: the token must grant the actor kind; other tenants and other applicants get "not found"', async () => {
    const c = await open(citizen);
    assert.equal(await code(step({ ...officerA, actors: [] }, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review')), '42501');
    assert.equal(await code(step(officerA, c.id, 1, 'supervisor', 'start-review', 'submitted', 'in-review')), '42501');
    assert.equal(await code(step(officerB, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review')), '42704');
    assert.equal(await code(step(other, c.id, 1, 'applicant', 'withdraw', 'submitted', 'withdrawn', { final: true })), '42704');
    assert.equal(await code(step(citizen, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review')), '42704', 'a citizen cannot act as staff');
    assert.equal(await code(step(citizen, c.id, 1, 'system', 'x', 'submitted', 'in-review')), '42704');
  });

  it('four-eyes: a supervisor cannot confirm their own step; another supervisor can', async () => {
    const c = await open(citizen);
    await step(supervisorA, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review');
    await step(supervisorA, c.id, 2, 'officer', 'propose', 'in-review', 'pending-validation', { queue: 'supervisor' });
    assert.equal(await code(step(supervisorA, c.id, 3, 'supervisor', 'validate', 'pending-validation', 'transcribed', { final: true, publicStatus: 'decided' })), '42501');
    await step(supervisorA2, c.id, 3, 'supervisor', 'validate', 'pending-validation', 'transcribed', { final: true, publicStatus: 'decided', queue: null });
    const row = (await owner.query('select state, public_status, version, closed_at from cases.case where id = $1', [c.id])).rows[0];
    assert.deepEqual([row.state, row.public_status, row.version], ['transcribed', 'decided', 4]);
    assert.ok(row.closed_at instanceof Date);
    assert.equal((await owner.query("select count(*)::int as n from cases.task where case_id = $1 and state = 'open'", [c.id])).rows[0].n, 0, 'a closed case waits for nobody');
    assert.equal(await code(step(citizen, c.id, 4, 'applicant', 'withdraw', 'transcribed', 'withdrawn', { final: true })), '55000', 'a closed case does not move');
  });

  it('tampering with an event breaks the chain, even when done by someone who can switch the trigger off', async () => {
    const c = await open(citizen);
    await step(officerA, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review', { note: 'Original note (synthetic).' });
    await owner.query('alter table cases.case_event disable trigger case_event_append_only');
    try {
      await owner.query("update cases.case_event set note = 'Rewritten note' where case_id = $1 and seq = 2", [c.id]);
    } finally {
      await owner.query('alter table cases.case_event enable trigger case_event_append_only');
    }
    assert.equal(await as(officerA, async (cl) => (await cl.query('select cases.verify_chain($1) as ok', [c.id])).rows[0].ok), false);
  });

  it('the chain does not depend on the session time zone', async () => {
    const c = await open(citizen);
    await step(officerA, c.id, 1, 'officer', 'start-review', 'submitted', 'in-review');
    await app.query("set time zone 'Pacific/Kiritimati'");
    try {
      assert.equal(await as(officerA, async (cl) => (await cl.query('select cases.verify_chain($1) as ok', [c.id])).rows[0].ok), true);
    } finally {
      await app.query('reset time zone');
    }
  });

  it('at most 20 open cases per applicant and institution', async () => {
    const busy: Who = { person: randomUUID() };
    for (let i = 0; i < 20; i++) await open(busy);
    assert.equal(await code(open(busy)), '54000');
  });
});
