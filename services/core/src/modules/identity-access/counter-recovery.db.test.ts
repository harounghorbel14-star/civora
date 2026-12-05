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
    for (const [k, realm, t] of [['agent', 'staff', tenant], ['agent2', 'staff', tenant], ['unlinked', 'citizens', null], ['linked', 'citizens', null], ['busy', 'citizens', null]] as const) {
      person[k] = (await owner.query<{ id: string }>('select iam.ensure_person($1, $2, $3, $4) as id', [realm, `kc-${k}`, t, 'fr-TN'])).rows[0]!.id;
    }
    await owner.query(`insert into iam.identity_claim (person_id, claim_type, value_digest, source, loa) values ($1, 'national-id-link', $2, 'eid-simulated', 'substantial')`,
      [person.linked, digest('cin-of-linked')]);
    u.username = 'civora_core_app';
    u.password = appPw;
    app = new Pool({ connectionString: u.toString(), max: 2 });
  });

  after(async () => {
    await app?.end();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  const call = async (agent: string, subject: string | null, type: string, doc: string, names: boolean) =>
    (await app.query<{ outcome: string; subject: string | null }>('select * from iam.counter_recover($1, $2, $3, $4, $5, $6)',
      [tenant, person[agent], subject, type, digest(doc), names])).rows[0]!;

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
});
