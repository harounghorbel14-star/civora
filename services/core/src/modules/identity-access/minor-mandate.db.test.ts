import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client, Pool } from 'pg';
import { APP_ROLE_TEST_PASSWORD, ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const digest = (s: string): Buffer => createHash('sha256').update(s).digest();
const migrate = (url: string, ...args: string[]) => execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
  [...args, '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
  { cwd: root, env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
/** A date (YYYY-MM-DD) this many years and days from today. */
const fromToday = (years: number, days = 0): string => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() + years);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Parental and guardianship mandates, and revocation at a counter, in the database (migration iam-minor-mandate; docs/phase-9/07). */
describe('minors and revocation at a counter: iam.counter_grant_minor_mandate, iam.counter_revoke_mandates', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let url = '';
  let owner: Client;
  let app: Pool;
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const person: Record<string, string> = {};

  before(async () => {
    dbName = `minor_mandate_${Date.now()}_${process.pid}`;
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
    url = u.toString();
    migrate(url, 'up');
    owner = new Client({ connectionString: url });
    await owner.connect();
    const people = [['officer', 'staff', tenant], ['officer2', 'staff', tenant], ['elsewhere', 'staff', otherTenant],
      ['mother', 'citizens', null], ['father', 'citizens', null], ['aunt', 'citizens', null], ['hedi', 'citizens', null], ['daughter', 'citizens', null]] as const;
    for (const [k, realm, t] of people) {
      person[k] = (await owner.query<{ id: string }>('select iam.ensure_person($1, $2, $3, $4) as id', [realm, `kc-${k}`, t, k === 'father' ? 'fr-TN' : 'ar-TN'])).rows[0]!.id;
    }
    await owner.query(`insert into iam.identity_claim (person_id, claim_type, value_digest, source, loa) values ($1, 'national-id-link', $2, 'eid-simulated', 'substantial')`,
      [person.mother, digest('cin-of-mother')]);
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

  const grant = async (o: { officer?: string; tenant?: string; subject: string | null; doc: string; names?: boolean; basis?: string; minor: string; majority: string; link?: boolean; scopes?: string[] }) =>
    (await app.query<{ outcome: string; mandate_id: string | null; agent_id: string | null; other_agents: string[] }>(
      'select * from iam.counter_grant_minor_mandate($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [o.tenant ?? tenant, person[o.officer ?? 'officer'], o.subject, 'cin', digest(o.doc), o.names ?? false, o.basis ?? 'parental', digest(o.minor), o.majority,
        o.link ?? true, o.scopes ?? ['benefits:read', 'cases:submit']])).rows[0]!;
  const revoke = async (o: { officer?: string; subject: string | null; doc: string; names?: boolean; mandate?: string | null }) =>
    (await app.query<{ outcome: string; revoked: string[]; person_id: string | null }>(
      'select * from iam.counter_revoke_mandates($1, $2, $3, $4, $5, $6, $7)',
      [tenant, person[o.officer ?? 'officer'], o.subject, 'cin', digest(o.doc), o.names ?? false, o.mandate ?? null])).rows[0]!;
  const asPerson = async <T>(p: string, f: (c: import('pg').PoolClient) => Promise<T>): Promise<T> => {
    const c = await app.connect();
    try {
      await c.query('begin');
      await c.query(`select set_config('app.person_id', $1, true)`, [p]);
      const r = await f(c);
      await c.query('commit');
      return r;
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  };

  const majority = fromToday(8, 40);
  let minor = '';
  let motherMandate = '';

  it('a parent whose card matches gets an active parental mandate for the minor, ending at majority; the minor is a person with no account, no name, no date of birth', async () => {
    const r = await grant({ subject: 'kc-mother', doc: 'cin-of-mother', minor: 'birth-cert-1', majority });
    assert.equal(r.outcome, 'granted');
    assert.equal(r.agent_id, person.mother);
    assert.deepEqual(r.other_agents, [], 'no one else yet');
    motherMandate = r.mandate_id!;
    const m = (await owner.query(`select principal_id, agent_id, status, legal_basis, scopes, invitation_code_digest, accepted_at is not null as accepted,
      to_char(expires_at at time zone 'Africa/Tunis', 'YYYY-MM-DD HH24:MI') as ends from iam.mandate where id = $1`, [motherMandate])).rows[0];
    minor = m.principal_id;
    assert.deepEqual({ ...m, principal_id: undefined }, { principal_id: undefined, agent_id: person.mother, status: 'active', legal_basis: 'parental',
      scopes: ['benefits:read', 'cases:submit'], invitation_code_digest: null, accepted: true, ends: `${majority} 00:00` });
    assert.equal((await owner.query('select count(*)::int as n from iam.account where person_id = $1', [minor])).rows[0].n, 0, 'the minor has no account');
    assert.equal((await owner.query('select count(*)::int as n from iam.identity_claim where person_id = $1', [minor])).rows[0].n, 0, 'nor any identity claim');
    const row = (await owner.query('select * from iam.minor where person_id = $1', [minor])).rows[0];
    assert.deepEqual(Object.keys(row).sort(), ['created_at', 'document_digest', 'majority_on', 'person_id'], 'the minor\'s record: a digest and the date of majority, nothing else');
    assert.equal((await owner.query(`select preferred_locale from iam.person where id = $1`, [minor])).rows[0].preferred_locale, 'ar-TN', 'the parent\'s language');
    const ev = (await owner.query('select actor_id, action from iam.mandate_event where mandate_id = $1', [motherMandate])).rows;
    assert.deepEqual(ev, [{ actor_id: person.mother, action: 'granted-at-counter' }]);
    const rec = (await owner.query('select kind, outcome, link_checked, compared, person_id, mandate_id from iam.counter_mandate where mandate_id = $1', [motherMandate])).rows[0];
    assert.deepEqual(rec, { kind: 'parental', outcome: 'granted', link_checked: true, compared: 'national-id-link', person_id: person.mother, mandate_id: motherMandate });
  });

  it('the parent sees it as the agent and may act at once; the minor cannot be acted as (no account), and the mandate cannot be "accepted"', async () => {
    const seen = await asPerson(person.mother, async (c) => (await c.query('select id, legal_basis from iam.mandate')).rows);
    assert.deepEqual(seen, [{ id: motherMandate, legal_basis: 'parental' }]);
    assert.deepEqual(await asPerson(person.aunt, async (c) => (await c.query('select id from iam.mandate')).rows), [], 'nobody else sees it');
    await assert.rejects(owner.query(`update iam.mandate set status = 'proposed', agent_id = null where id = $1`, [motherMandate]), /mandate_minor_active/);
  });

  it('the second parent finds the same minor by the same document and date; both are told about each other (other_agents)', async () => {
    const r = await grant({ subject: 'kc-father', doc: 'passport-of-father', names: true, minor: 'birth-cert-1', majority });
    assert.equal(r.outcome, 'granted');
    assert.deepEqual(r.other_agents, [person.mother]);
    assert.equal((await owner.query('select principal_id from iam.mandate where id = $1', [r.mandate_id])).rows[0].principal_id, minor);
    assert.equal((await owner.query('select count(*)::int as n from iam.minor')).rows[0].n, 1);
  });

  it('the same parent twice gives "exists"; a third holder gives "limited" (two at most, PROPOSED); another date of birth for the same document gives "not-matched"', async () => {
    assert.equal((await grant({ subject: 'kc-mother', doc: 'cin-of-mother', minor: 'birth-cert-1', majority })).outcome, 'exists');
    assert.equal((await grant({ subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, basis: 'guardianship', minor: 'birth-cert-1', majority })).outcome, 'limited');
    assert.equal((await grant({ subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, minor: 'birth-cert-1', majority: fromToday(9) })).outcome, 'not-matched');
    const rows = (await owner.query(`select outcome from iam.counter_mandate where kind <> 'voluntary' order by created_at`)).rows.map((x) => x.outcome);
    assert.deepEqual(rows, ['granted', 'granted', 'exists', 'limited', 'not-matched']);
  });

  it('a linked parent must show the national identity card; an unlinked one, the names; no match records nothing else', async () => {
    assert.equal((await grant({ subject: 'kc-mother', doc: 'another-card', minor: 'birth-cert-2', majority })).outcome, 'not-matched');
    assert.equal((await grant({ subject: 'kc-aunt', doc: 'cin-of-aunt', names: false, minor: 'birth-cert-2', majority })).outcome, 'not-matched');
    assert.equal((await grant({ subject: null, doc: 'x', names: true, minor: 'birth-cert-2', majority })).outcome, 'not-matched', 'no account: the same answer');
    assert.equal((await owner.query('select count(*)::int as n from iam.minor')).rows[0].n, 1, 'no minor created on a failed attempt');
  });

  it('refused: without the link document checked, for an adult or a date too far, with another basis, or by an officer of another institution', async () => {
    await assert.rejects(grant({ subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, minor: 'm3', majority, link: false }), (e: { code?: string }) => e.code === '22023');
    await assert.rejects(grant({ subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, minor: 'm3', majority: fromToday(0, -1) }), (e: { code?: string }) => e.code === '22023');
    await assert.rejects(grant({ subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, minor: 'm3', majority: fromToday(18, 2) }), (e: { code?: string }) => e.code === '22023');
    await assert.rejects(grant({ subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, minor: 'm3', majority, basis: 'voluntary' }), (e: { code?: string }) => e.code === '22023');
    await assert.rejects(grant({ officer: 'elsewhere', subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, minor: 'm3', majority }), (e: { code?: string }) => e.code === '42501');
    await assert.rejects(owner.query(`insert into iam.counter_mandate (tenant_id, officer_person_id, document_type, document_digest, outcome, seen_alone, read_back, kind, link_checked)
      values ($1, $2, 'cin', $3, 'granted', false, false, 'parental', false)`, [tenant, person.officer, digest('x')]), /counter_mandate_granted/);
  });

  it('a voluntary mandate keeps its 366-day limit; a minor\'s mandate may last until majority', async () => {
    await assert.rejects(owner.query(`insert into iam.mandate (principal_id, scopes, status, valid_from, expires_at) values ($1, '{cases:read}', 'proposed', now(), now() + interval '400 days')`,
      [person.hedi]), /mandate_duration/);
    const n = (await owner.query(`select count(*)::int as n from iam.mandate where legal_basis = 'parental' and expires_at > now() + interval '366 days'`)).rows[0].n;
    assert.equal(n, 2);
  });

  it('the application can read neither the minor nor the counter record; it can only call the functions', async () => {
    await assert.rejects(app.query('select * from iam.minor'), /permission denied/);
    await assert.rejects(app.query('insert into iam.minor (person_id, document_digest, majority_on) values ($1, $2, $3)', [randomUUID(), digest('x'), majority]), /permission denied/);
    await assert.rejects(app.query('select * from iam.counter_match($1, $2, $3, $4, $5)', [person.officer, 'kc-mother', 'cin', digest('cin-of-mother'), false]), /permission denied/);
  });

  it('revocation at a counter: the principal\'s card revokes one mandate by its number, then all the others; the event is revoked-at-counter, by the principal', async () => {
    const mk = async () => (await owner.query<{ id: string }>(`insert into iam.mandate (principal_id, agent_id, scopes, status, valid_from, expires_at, accepted_at)
      values ($1, $2, '{benefits:read}', 'active', now(), now() + interval '300 days', now()) returning id`, [person.hedi, person.daughter])).rows[0]!.id;
    const a = await mk(), b = await mk();
    const c = (await owner.query<{ id: string }>(`insert into iam.mandate (principal_id, scopes, status, valid_from, expires_at, invitation_code_digest)
      values ($1, '{cases:read}', 'proposed', now(), now() + interval '30 days', $2) returning id`, [person.hedi, digest('code')])).rows[0]!.id;
    assert.equal((await revoke({ subject: 'kc-hedi', doc: 'cin-of-hedi', names: false, mandate: a })).outcome, 'not-matched', 'names required for an unlinked account');
    const one = await revoke({ subject: 'kc-hedi', doc: 'cin-of-hedi', names: true, mandate: a });
    assert.deepEqual([one.outcome, one.revoked, one.person_id], ['revoked', [a], person.hedi]);
    const all = await revoke({ subject: 'kc-hedi', doc: 'cin-of-hedi', names: true });
    assert.deepEqual([all.outcome, [...all.revoked].sort()], ['revoked', [b, c].sort()]);
    const st = (await owner.query(`select id, status, revoked_by, invitation_code_digest from iam.mandate where id = any($1)`, [[a, b, c]])).rows;
    assert.ok(st.every((x) => x.status === 'revoked' && x.revoked_by === person.hedi && x.invitation_code_digest === null));
    const ev = (await owner.query(`select mandate_id, actor_id, action from iam.mandate_event where action = 'revoked-at-counter'`)).rows;
    assert.equal(ev.length, 3);
    assert.ok(ev.every((x) => x.actor_id === person.hedi));
    assert.equal((await revoke({ subject: 'kc-hedi', doc: 'cin-of-hedi', names: true })).outcome, 'nothing-open');
    assert.equal((await revoke({ subject: 'kc-hedi', doc: 'cin-of-hedi', names: true, mandate: motherMandate })).outcome, 'nothing-open', 'only the principal\'s own mandates');
    const rec = (await owner.query(`select outcome, revoked_count, mandate_id from iam.counter_mandate where kind = 'revocation' order by created_at`)).rows;
    assert.deepEqual(rec.map((x) => [x.outcome, x.revoked_count]), [['not-matched', 0], ['revoked', 1], ['revoked', 2], ['nothing-open', 0], ['nothing-open', 0]]);
    assert.equal(rec[1].mandate_id, a);
  });

  it('finding: a proposed mandate (not yet accepted) can now be revoked in the app by its principal; an active one still needs its agent', async () => {
    const id = (await owner.query<{ id: string }>(`insert into iam.mandate (principal_id, scopes, status, valid_from, expires_at, invitation_code_digest)
      values ($1, '{cases:read}', 'proposed', now(), now() + interval '30 days', $2) returning id`, [person.aunt, digest('code-2')])).rows[0]!.id;
    assert.equal(await asPerson(person.aunt, async (c) => (await c.query('select iam.revoke_mandate($1) as ok', [id])).rows[0].ok), true);
    assert.deepEqual((await owner.query('select status, agent_id, invitation_code_digest from iam.mandate where id = $1', [id])).rows[0], { status: 'revoked', agent_id: null, invitation_code_digest: null });
    await assert.rejects(owner.query(`insert into iam.mandate (principal_id, scopes, status, valid_from, expires_at) values ($1, '{cases:read}', 'active', now(), now() + interval '3 days')`, [person.aunt]), /mandate_agent_by_status/);
  });

  it('the officer limit (20 attempts an hour) counts every kind of counter attempt', async () => {
    let last = '';
    for (let i = 0; i < 25; i++) last = (await revoke({ officer: 'officer2', subject: null, doc: `x${i}` })).outcome;
    assert.equal(last, 'limited');
    assert.equal((await grant({ officer: 'officer2', subject: 'kc-aunt', doc: 'cin-of-aunt', names: true, minor: 'm4', majority })).outcome, 'limited');
  });

  it('going below week 4 is refused while a minor\'s mandate or a counter revocation exists (nothing is lost)', () => {
    const files = readdirSync(resolve(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
    const steps = files.length - files.indexOf('1768003200000_iam-minor-mandate.sql');
    assert.ok(steps >= 1 && steps < files.length);
    assert.throws(() => migrate(url, 'down', String(steps)));
  });
});
