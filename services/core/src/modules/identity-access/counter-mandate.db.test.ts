import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client, Pool } from 'pg';
import { APP_ROLE_TEST_PASSWORD, ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const digest = (s: string): Buffer => createHash('sha256').update(s).digest();

/** The rules of a mandate set up at a counter, in the database (migration iam-counter-mandate; docs/phase-9/06). */
describe('a mandate set up at a counter: iam.counter_create_mandate', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let owner: Client;
  let app: Pool;
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const person: Record<string, string> = {};
  const from = new Date();
  const until = new Date(Date.now() + 180 * 86_400_000);

  before(async () => {
    dbName = `counter_mandate_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    // One role for the whole server: set up behind the shared advisory lock, never with a bare ALTER ROLE (two at once
    // fail one with "tuple concurrently updated"; see the helper).
    const appPw = APP_ROLE_TEST_PASSWORD;
    await ensureAppRole(admin, appPw);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    owner = new Client({ connectionString: u.toString() });
    await owner.connect();
    const people = [['officer', 'staff', tenant], ['officer2', 'staff', tenant], ['officer3', 'staff', tenant], ['elsewhere', 'staff', otherTenant],
      ['hedi', 'citizens', null], ['unlinked', 'citizens', null], ['busy', 'citizens', null], ['full', 'citizens', null], ['daughter', 'citizens', null]] as const;
    for (const [k, realm, t] of people) {
      person[k] = (await owner.query<{ id: string }>('select iam.ensure_person($1, $2, $3, $4) as id', [realm, `kc-${k}`, t, 'ar-TN'])).rows[0]!.id;
    }
    await owner.query(`insert into iam.identity_claim (person_id, claim_type, value_digest, source, loa) values ($1, 'national-id-link', $2, 'eid-simulated', 'substantial')`,
      [person.hedi, digest('cin-of-hedi')]);
    u.username = 'civora_core_app';
    u.password = appPw;
    app = new Pool({ connectionString: u.toString(), max: 2 });
  });

  after(async () => {
    await app?.end();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
    await admin.end();
  });

  const call = async (o: { officer?: string; tenant?: string; subject: string | null; type?: string; doc: string; names?: boolean; code?: string; seenAlone?: boolean; readBack?: boolean; scopes?: string[] }) =>
    (await app.query<{ outcome: string; mandate_id: string | null; person_id: string | null }>(
      'select * from iam.counter_create_mandate($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
      [o.tenant ?? tenant, person[o.officer ?? 'officer'], o.subject, o.type ?? 'cin', digest(o.doc), o.names ?? false, o.scopes ?? ['benefits:read'],
        from, until, digest(o.code ?? 'code'), o.seenAlone ?? true, o.readBack ?? true])).rows[0]!;

  it('a linked principal: their national ID card creates a proposed mandate in their name, with the event created-at-counter', async () => {
    const r = await call({ subject: 'kc-hedi', doc: 'cin-of-hedi', code: 'code-for-daughter', scopes: ['benefits:read', 'appointments:submit'] });
    assert.equal(r.outcome, 'created');
    assert.equal(r.person_id, person.hedi);
    const m = (await owner.query('select principal_id, agent_id, status, scopes from iam.mandate where id = $1', [r.mandate_id])).rows[0];
    assert.deepEqual(m, { principal_id: person.hedi, agent_id: null, status: 'proposed', scopes: ['benefits:read', 'appointments:submit'] });
    const ev = (await owner.query('select actor_id, action from iam.mandate_event where mandate_id = $1', [r.mandate_id])).rows;
    assert.deepEqual(ev, [{ actor_id: person.hedi, action: 'created-at-counter' }], 'the principal is the actor; the officer is not a party');
    const row = (await owner.query('select officer_person_id, compared, outcome, seen_alone, read_back, mandate_id from iam.counter_mandate where mandate_id = $1', [r.mandate_id])).rows[0];
    assert.deepEqual(row, { officer_person_id: person.officer, compared: 'national-id-link', outcome: 'created', seen_alone: true, read_back: true, mandate_id: r.mandate_id });

    // The person Hédi chose accepts with the code, as for a mandate proposed online.
    const c = await app.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.person_id', $1, true)`, [person.daughter]);
      assert.equal((await c.query<{ ok: boolean }>('select iam.accept_mandate($1, $2) as ok', [r.mandate_id, digest('wrong')])).rows[0]!.ok, false);
      assert.equal((await c.query<{ ok: boolean }>('select iam.accept_mandate($1, $2) as ok', [r.mandate_id, digest('code-for-daughter')])).rows[0]!.ok, true);
      await c.query('commit');
    } finally { c.release(); }
    const after = (await owner.query('select agent_id, status from iam.mandate where id = $1', [r.mandate_id])).rows[0];
    assert.deepEqual(after, { agent_id: person.daughter, status: 'active' });
  });

  it('a linked principal: a passport, another card or the names are not enough', async () => {
    assert.equal((await call({ subject: 'kc-hedi', type: 'passport', doc: 'p', names: true })).outcome, 'not-matched');
    assert.equal((await call({ subject: 'kc-hedi', doc: 'another-card', names: true })).outcome, 'not-matched');
  });

  it('an account without an identity link: the names decide; no account: no match', async () => {
    assert.deepEqual(await call({ subject: 'kc-unlinked', doc: 'x', names: false }), { outcome: 'not-matched', mandate_id: null, person_id: null });
    assert.equal((await call({ subject: 'kc-unlinked', type: 'passport', doc: 'pp', names: true })).outcome, 'created');
    assert.deepEqual(await call({ subject: null, doc: 'x', names: true }), { outcome: 'not-matched', mandate_id: null, person_id: null });
    assert.deepEqual(await call({ subject: 'kc-nobody', doc: 'x', names: true }), { outcome: 'not-matched', mandate_id: null, person_id: null });
  });

  it('both attestations of the PROPOSED anti-abuse step are required; nothing is kept without them', async () => {
    const before = Number((await owner.query('select count(*) from iam.counter_mandate')).rows[0].count);
    await assert.rejects(call({ subject: 'kc-unlinked', doc: 'x', names: true, seenAlone: false }), (e: { code?: string }) => e.code === '22023');
    await assert.rejects(call({ subject: 'kc-unlinked', doc: 'x', names: true, readBack: false }), (e: { code?: string }) => e.code === '22023');
    assert.equal(Number((await owner.query('select count(*) from iam.counter_mandate')).rows[0].count), before);
  });

  it('only active staff of the institution named: a citizen or another institution\'s officer is refused', async () => {
    await assert.rejects(call({ officer: 'daughter', subject: 'kc-unlinked', doc: 'x', names: true }), (e: { code?: string }) => e.code === '42501');
    await assert.rejects(call({ officer: 'elsewhere', subject: 'kc-unlinked', doc: 'x', names: true }), (e: { code?: string }) => e.code === '42501');
    await owner.query(`update iam.account set status = 'suspended' where subject = 'kc-officer3'`);
    await assert.rejects(call({ officer: 'officer3', subject: 'kc-unlinked', doc: 'x', names: true }), (e: { code?: string }) => e.code === '42501');
  });

  it('at most 3 mandates set up at a counter for one principal in 30 days (PROPOSED); then limited', async () => {
    for (let i = 0; i < 3; i++) assert.equal((await call({ officer: 'officer2', subject: 'kc-busy', type: 'passport', doc: `b${i}`, names: true })).outcome, 'created');
    assert.deepEqual(await call({ officer: 'officer2', subject: 'kc-busy', type: 'passport', doc: 'b3', names: true }), { outcome: 'limited', mandate_id: null, person_id: null });
  });

  it('the daily quota on mandates still applies (SQLSTATE 53400, answered 429)', async () => {
    for (let i = 0; i < 30; i++) {
      await owner.query(`insert into iam.mandate (principal_id, scopes, status, valid_from, expires_at, invitation_code_digest) values ($1, '{cases:read}', 'proposed', now(), now() + interval '1 day', $2)`,
        [person.full, digest(`q${i}`)]);
    }
    await assert.rejects(call({ officer: 'officer2', subject: 'kc-full', type: 'passport', doc: 'f', names: true }), (e: { code?: string }) => e.code === '53400');
  });

  it('an officer makes at most 20 attempts an hour (PROPOSED)', async () => {
    const used = Number((await owner.query('select count(*) from iam.counter_mandate where officer_person_id = $1', [person.officer])).rows[0].count);
    for (let i = used; i < 20; i++) await call({ subject: null, doc: `n${i}` });
    assert.equal((await call({ subject: 'kc-unlinked', type: 'passport', doc: 'late', names: true })).outcome, 'limited');
  });

  it('the application cannot read or write the record directly; it holds no number and no name', async () => {
    await assert.rejects(app.query('select * from iam.counter_mandate'), /permission denied/);
    await assert.rejects(app.query(`insert into iam.counter_mandate (tenant_id, officer_person_id, document_type, document_digest, outcome, seen_alone, read_back) values ($1, $2, 'cin', $3, 'created', true, true)`,
      [tenant, person.officer, digest('x')]), /permission denied/);
    const cols = (await owner.query(`select column_name from information_schema.columns where table_schema = 'iam' and table_name = 'counter_mandate' order by 1`)).rows.map((r) => r.column_name);
    assert.ok(!cols.some((c: string) => /name|number|email/.test(c)), cols.join(','));
  });
});
