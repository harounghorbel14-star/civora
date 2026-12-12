import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client, Pool } from 'pg';

const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/** The rules of recovery at a counter, in the database (migration iam-counter-recovery; doc phase-6/08). */
describe('recovery at a counter: iam.counter_recover', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let owner: Client;
  let app: Pool;
  let wide: Pool;   // enough connections for attempts that really run at the same time
  const tenant = randomUUID();
  const person: Record<string, string> = {};

  before(async () => {
    dbName = `counter_recovery_${Date.now()}_${process.pid}`;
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
    for (const [k, realm, t] of [['agent', 'staff', tenant], ['agent2', 'staff', tenant], ['unlinked', 'citizens', null], ['linked', 'citizens', null], ['busy', 'citizens', null],
      ['agent3', 'staff', tenant], ['agent4', 'staff', tenant], ['agent5', 'staff', tenant], ['agent6', 'staff', tenant],
      ['crowd', 'citizens', null], ['both', 'citizens', null], ['gone', 'citizens', null]] as const) {
      person[k] = (await owner.query<{ id: string }>('select iam.ensure_person($1, $2, $3, $4) as id', [realm, `kc-${k}`, t, 'fr-TN'])).rows[0]!.id;
    }
    await owner.query(`insert into iam.identity_claim (person_id, claim_type, value_digest, source, loa) values ($1, 'national-id-link', $2, 'eid-simulated', 'substantial')`,
      [person.linked, digest('cin-of-linked')]);
    await owner.query(`insert into iam.identity_claim (person_id, claim_type, value_digest, source, loa) values ($1, 'national-id-link', $2, 'eid-simulated', 'substantial')`,
      [person.both, digest('cin-of-both')]);
    u.username = 'civora_core_app';
    u.password = appPw;
    app = new Pool({ connectionString: u.toString(), max: 2 });
    wide = new Pool({ connectionString: u.toString(), max: 12 });
  });

  after(async () => {
    await app?.end();
    await wide?.end();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  const call = async (agent: string, subject: string | null, type: string, doc: string, names: boolean, pool: Pool = app) =>
    (await pool.query<{ outcome: string; subject: string | null }>('select outcome, subject from iam.counter_recover($1, $2, $3, $4, $5, $6)',
      [tenant, person[agent], subject, type, digest(doc), names])).rows[0]!;
  const attempt = async (agent: string, subject: string, doc: string) =>
    (await app.query<{ outcome: string; attempt: string }>('select outcome, attempt from iam.counter_recover($1, $2, $3, $4, $5, $6)',
      [tenant, person[agent], subject, 'passport', digest(doc), true])).rows[0]!;
  /** A recovery by the national eID, as the account-recovery flow runs it: start, claim, then finish with the eID's answer. */
  const byEid = async (doc: string): Promise<string> => {
    const state = digest(`state-${randomUUID()}`);
    const id = (await app.query<{ id: string }>('select iam.start_recovery($1, $2, $3, $4) as id', [state, 'n'.repeat(32), 'v'.repeat(43), 600])).rows[0]!.id;
    await app.query('select * from iam.claim_recovery($1, $2)', [id, state]);
    return (await app.query<{ outcome: string }>('select outcome from iam.finish_recovery($1, $2, $3)', [id, digest(doc), 'substantial'])).rows[0]!.outcome;
  };
  const tally = (outcomes: string[]) => outcomes.reduce<Record<string, number>>((t, o) => ({ ...t, [o]: (t[o] ?? 0) + 1 }), {});

  it('an account without an identity link: the names decide', async () => {
    assert.deepEqual(await call('agent', 'kc-unlinked', 'cin', 'any-card', false), { outcome: 'not-matched', subject: null });
    assert.deepEqual(await call('agent', 'kc-unlinked', 'passport', 'any-passport', true), { outcome: 'recovered', subject: 'kc-unlinked' });
  });

  it('no account found: no match', async () => {
    assert.deepEqual(await call('agent', null, 'cin', 'x', true), { outcome: 'not-matched', subject: null });
    assert.deepEqual(await call('agent', 'kc-nobody', 'cin', 'x', true), { outcome: 'not-matched', subject: null });
  });

  it('a linked account: only its national ID card matches; a passport or the names are not enough', async () => {
    assert.equal((await call('agent', 'kc-linked', 'passport', 'p', true)).outcome, 'not-matched');
    assert.equal((await call('agent', 'kc-linked', 'cin', 'another-card', true)).outcome, 'not-matched');
    assert.deepEqual(await call('agent', 'kc-linked', 'cin', 'cin-of-linked', false), { outcome: 'recovered', subject: 'kc-linked' });
  });

  it('at most 3 recoveries of one person in 24 hours (counting the eID path); then limited', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await call('agent2', 'kc-busy', 'passport', `p${i}`, true)).outcome, 'recovered');
    assert.deepEqual(await call('agent2', 'kc-busy', 'passport', 'p3', true), { outcome: 'limited', subject: null });
  });

  it('an agent makes at most 10 attempts an hour', async () => {
    const n = Number((await owner.query('select count(*) from iam.counter_recovery where agent_person_id = $1', [person.agent])).rows[0].count);
    for (let i = n; i < 10; i++) await call('agent', null, 'cin', `x${i}`, false);
    assert.deepEqual(await call('agent', 'kc-unlinked', 'passport', 'q', true), { outcome: 'limited', subject: null });
  });

  it('only staff may act as the agent; a citizen may not', async () => {
    await assert.rejects(app.query('select * from iam.counter_recover($1, $2, $3, $4, $5, $6)', [tenant, person.unlinked, 'kc-linked', 'cin', digest('cin-of-linked'), false]),
      /the agent is not staff/);
    await assert.rejects(app.query('select * from iam.counter_recover($1, $2, $3, $4, $5, $6)', [tenant, person.agent, 'kc-linked', 'licence', digest('x'), false]),
      /cin or passport/);
  });

  it('every attempt is kept for audit, with what it was compared with; the application cannot read or change the table', async () => {
    const rows = (await owner.query<{ outcome: string; compared: string | null; document_digest: Buffer }>(
      'select outcome, compared, document_digest from iam.counter_recovery order by created_at')).rows;
    assert.equal(rows.length, 15, "11 by the first agent (the 11th limited), 4 by the second");
    assert.ok(rows.every((r) => r.document_digest.length === 32));
    assert.deepEqual([...new Set(rows.map((r) => r.compared))].sort(), ['names', 'national-id-link', null].sort());
    await assert.rejects(app.query('select * from iam.counter_recovery'), /permission denied/);
    await assert.rejects(app.query('delete from iam.counter_recovery'), /permission denied/);
  });

  // Review of PR #35 (doc phase-6/10 §2, CR-2 to CR-4). The tests below use their own agents and persons.

  it('attempts at the same time keep the agent limit: 15 at once, exactly 10 go through', async () => {
    const r = await Promise.all(Array.from({ length: 15 }, (_, i) => call('agent3', null, 'cin', `par${i}`, false, wide)));
    assert.deepEqual(tally(r.map((x) => x.outcome)), { 'not-matched': 10, limited: 5 });
  });

  it('attempts at the same time keep the person limit: 6 at once by two agents, exactly 3 recover', async () => {
    const r = await Promise.all(Array.from({ length: 6 }, (_, i) => call(i % 2 ? 'agent4' : 'agent5', 'kc-crowd', 'passport', `crowd${i}`, true, wide)));
    assert.deepEqual(tally(r.map((x) => x.outcome)), { recovered: 3, limited: 3 });
  });

  it('the person limit covers both paths: 2 at a counter, then 1 by eID; after that neither path recovers', async () => {
    for (const d of ['b0', 'b1']) assert.equal((await call('agent6', 'kc-both', 'cin', 'cin-of-both', false)).outcome, 'recovered', d);
    assert.equal(await byEid('cin-of-both'), 'recovered');
    assert.equal(await byEid('cin-of-both'), 'limited', 'the eID path counts recoveries at a counter');
    assert.deepEqual(await call('agent6', 'kc-both', 'cin', 'cin-of-both', false), { outcome: 'limited', subject: null });
  });

  it('a reset that finds no account: the attempt is marked, by its own agent only, and no longer counts', async () => {
    const a = await attempt('agent2', 'kc-gone', 'g0');
    assert.equal(a.outcome, 'recovered');
    assert.equal((await app.query('select iam.counter_recovery_unavailable($1, $2) as ok', [a.attempt, person.agent3])).rows[0].ok, false, 'another agent');
    assert.equal((await app.query('select iam.counter_recovery_unavailable($1, $2) as ok', [a.attempt, person.agent2])).rows[0].ok, true);
    assert.equal((await app.query('select iam.counter_recovery_unavailable($1, $2) as ok', [a.attempt, person.agent2])).rows[0].ok, false, 'only once');
    assert.equal((await owner.query('select outcome from iam.counter_recovery where id = $1', [a.attempt])).rows[0].outcome, 'account-unavailable');
    for (let i = 1; i <= 3; i++) assert.equal((await attempt('agent2', 'kc-gone', `g${i}`)).outcome, 'recovered', `recovery ${i} of 3`);
    assert.equal((await attempt('agent2', 'kc-gone', 'g4')).outcome, 'limited');
  });
});
