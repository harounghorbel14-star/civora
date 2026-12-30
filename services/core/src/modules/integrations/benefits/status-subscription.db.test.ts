import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { ensureAppRole } from '../../../common/app-role.test.helper';
import { dropTestDatabase } from '../../../common/drop-database.test.helper';

/**
 * Phase 9 week 1 (P9-DB1, P9-F3; docs/phase-9/02 §3, §4): followed claims (integrations.status_subscription) and the
 * record of an agent's use of a mandate (iam.record_mandate_use), as the least-privilege application role. Row-level
 * security, the holder check never stored, the follow-attempt limit, the limit of followed claims, and the mandate's
 * scope, state and dates checked again in the database. Synthetic data only; no fund is called here.
 * Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..', '..');

interface Who { person: string; principal?: string }
const SETTINGS = "select set_config('app.person_id', $1, true), set_config('app.integrations_principal', $2, true)";
const failure = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};
const HISTORY = JSON.stringify([{ status: 'received', at: '2026-12-01T09:00:00.000Z' }]);

describe('followed claims and mandate use (Phase 9 week 1, P9-DB1, P9-F3)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let app: Client;
  let owner: Client;
  const holder = randomUUID();
  const agent = randomUUID();
  const stranger = randomUUID();

  const as = async (who: Who, sql: string, params: unknown[] = []) => {
    await app.query('begin');
    try {
      await app.query(SETTINGS, [who.person, who.principal ?? '']);
      const r = await app.query(sql, params);
      await app.query('commit');
      return r;
    } catch (e) {
      await app.query('rollback');
      throw e;
    }
  };
  const FOLLOW = 'select id, created from integrations.follow_claim($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)';
  const follow = async (who: Who, reference: string, mandate: string | null = null) => {
    // begin_follow and follow_claim in one transaction, as the repository does around the fund's answer.
    await app.query('begin');
    try {
      await app.query(SETTINGS, [who.person, who.principal ?? '']);
      const attempt = (await app.query<{ a: string | null }>('select integrations.begin_follow() as a')).rows[0]!.a;
      if (!attempt) throw Object.assign(new Error('limit'), { code: 'LIMIT' });
      const r = await app.query(FOLLOW, [attempt, mandate, 'sim-fund', 'simulated-fund', 'simulated', reference, `${reference}.h`, 'received',
        '2026-12-01T09:00:00Z', HISTORY, null, null, null]);
      await app.query('commit');
      return r.rows[0] as { id: string; created: boolean };
    } catch (e) {
      await app.query('rollback');
      throw e;
    }
  };
  const visible = async (who: Who) => (await as(who, 'select id, person_id, claim_reference from integrations.status_subscription order by created_at')).rows;
  const mandate = async (scopes: string[], x: { status?: string; from?: string; to?: string } = {}) =>
    (await owner.query(`insert into iam.mandate (principal_id, agent_id, scopes, status, valid_from, expires_at, accepted_at)
      values ($1, $2, $3, $4, coalesce($5::timestamptz, now() - interval '1 day'), coalesce($6::timestamptz, now() + interval '30 days'), now()) returning id`,
    [holder, agent, scopes, x.status ?? 'active', x.from ?? null, x.to ?? null])).rows[0].id as string;
  const use = (who: string, id: string, action: string) => as({ person: who }, 'select iam.record_mandate_use($1, $2) as p', [id, action]).then((r) => r.rows[0].p as string | null);
  const events = async (id: string) => (await owner.query('select action from iam.mandate_event where mandate_id = $1 order by id', [id])).rows.map((r) => r.action as string);

  before(async () => {
    dbName = `p9_status_${Date.now()}_${process.pid}`;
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
    await owner.query('insert into iam.person (id) values ($1), ($2), ($3)', [holder, agent, stranger]);
    u.username = 'civora_core_app';
    u.password = appPw;
    app = new Client({ connectionString: u.toString() });
    await app.connect();
  });
  after(async () => {
    await app?.end();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    // Closed whatever happens: an open connection would keep this file's process alive and stall the runner.
    try { await dropTestDatabase(admin, dbName); } finally { await admin.end(); }
  });

  it('the holder follows a claim once; following it again refreshes the same subscription; no column holds a holder check', async () => {
    const a = await follow({ person: holder }, 'SIM-AAAA0001');
    assert.equal(a.created, true);
    const b = await follow({ person: holder }, 'SIM-AAAA0001');
    assert.deepEqual(b, { id: a.id, created: false });
    const cols = (await owner.query("select column_name from information_schema.columns where table_schema = 'integrations' and table_name = 'status_subscription'")).rows.map((r) => r.column_name);
    assert.ok(!cols.some((c: string) => /holder|secret|pin|^check$/.test(c)), cols.join(','));
  });

  it('row security: the holder sees theirs; another person and the agent without acting for the holder see nothing', async () => {
    assert.deepEqual((await visible({ person: holder })).map((r) => r.claim_reference), ['SIM-AAAA0001']);
    assert.deepEqual(await visible({ person: stranger }), []);
    assert.deepEqual(await visible({ person: agent }), []);
    assert.deepEqual(await visible({ person: agent, principal: holder }).then((r) => r.map((x) => x.claim_reference)), ['SIM-AAAA0001']);
  });

  it('the application role cannot write the tables directly, nor read the follow attempts', async () => {
    assert.equal(await failure(as({ person: holder }, "update integrations.status_subscription set status = 'paid'")), '42501');
    assert.equal(await failure(as({ person: holder }, 'delete from integrations.status_subscription')), '42501');
    assert.equal(await failure(as({ person: holder }, 'select * from integrations.follow_attempt')), '42501');
  });

  it('an agent follows for the principal only with a mandate id, and the row names the agent and the mandate', async () => {
    const m = randomUUID();
    assert.equal(await failure(follow({ person: agent, principal: holder }, 'SIM-AAAA0002')), '42501', 'acting for without a mandate');
    assert.equal(await failure(follow({ person: agent }, 'SIM-AAAA0002', m)), '42501', 'a mandate without acting for');
    assert.equal(await failure(follow({ person: agent, principal: agent }, 'SIM-AAAA0002', m)), '42501', 'acting for oneself');
    const r = await follow({ person: agent, principal: holder }, 'SIM-AAAA0002', m);
    const row = (await owner.query('select person_id, created_by, mandate_id from integrations.status_subscription where id = $1', [r.id])).rows[0];
    assert.deepEqual(row, { person_id: holder, created_by: agent, mandate_id: m });
  });

  it('ten attempts that find no claim in an hour stop the actor (pending ones count); a found claim does not count', async () => {
    const actor = randomUUID();
    for (let i = 0; i < 3; i++) await follow({ person: actor }, `SIM-BBBB000${i}`);
    for (let i = 0; i < 10; i++) {
      const a = (await as({ person: actor }, 'select integrations.begin_follow() as a')).rows[0].a as string;
      assert.ok(a, `attempt ${i}`);
      if (i < 9) await as({ person: actor }, 'select integrations.end_follow($1, $2)', [a, 'not-found']);
    }
    assert.equal((await as({ person: actor }, 'select integrations.begin_follow() as a')).rows[0].a, null, 'the eleventh is refused');
    assert.equal(await failure(follow({ person: actor }, 'SIM-BBBB0009')), 'LIMIT');
    assert.ok((await as({ person: randomUUID() }, 'select integrations.begin_follow() as a')).rows[0].a, 'another actor is not affected');
  });

  it('an unavailable fund does not count against the actor; another actor cannot end someone else\'s attempt', async () => {
    const actor = randomUUID();
    for (let i = 0; i < 12; i++) {
      const a = (await as({ person: actor }, 'select integrations.begin_follow() as a')).rows[0].a as string;
      assert.ok(a, `attempt ${i}`);
      await as({ person: stranger }, 'select integrations.end_follow($1, $2)', [a, 'unavailable']);
      await as({ person: actor }, 'select integrations.end_follow($1, $2)', [a, 'unavailable']);
    }
  });

  it('at most twenty followed claims per holder (P9002); stopping one makes room', async () => {
    const p = randomUUID();
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      ids.push((await follow({ person: p }, `SIM-C${String(i).padStart(7, '0')}`)).id);
    }
    await owner.query('delete from integrations.follow_attempt where actor_id = $1', [p]);
    assert.equal(await failure(follow({ person: p }, 'SIM-CXXXXXXX')), 'P9002');
    assert.equal((await as({ person: stranger }, 'select integrations.unfollow_claim($1) as ok', [ids[0]])).rows[0].ok, false, 'not theirs');
    assert.equal((await as({ person: p }, 'select integrations.unfollow_claim($1) as ok', [ids[0]])).rows[0].ok, true);
    assert.equal((await visible({ person: p })).length, 19);
    await follow({ person: p }, 'SIM-CXXXXXXX');
  });

  it('record_status: a new state, or an error that keeps the stored state; only for the holder or their agent', async () => {
    const { id } = await follow({ person: holder }, 'SIM-AAAA0003');
    const REC = 'select integrations.record_status($1, $2, $3, $4, $5, $6, $7, $8) as ok';
    const paid = JSON.stringify([{ status: 'received', at: '2026-12-01T09:00:00.000Z' }, { status: 'paid', at: '2026-12-10T09:00:00.000Z' }]);
    assert.equal((await as({ person: stranger }, REC, [id, 'paid', '2026-12-10T09:00:00Z', paid, 45000, 'TND', null, null])).rows[0].ok, false);
    assert.equal((await as({ person: agent, principal: holder }, REC, [id, 'paid', '2026-12-10T09:00:00Z', paid, 45000, 'TND', null, null])).rows[0].ok, true);
    assert.equal((await as({ person: holder }, REC, [id, null, null, null, null, null, null, 'unavailable'])).rows[0].ok, true);
    const row = (await owner.query('select status, amount, currency, last_error from integrations.status_subscription where id = $1', [id])).rows[0];
    assert.deepEqual(row, { status: 'paid', amount: '45000', currency: 'TND', last_error: 'unavailable' });
    assert.equal(await failure(as({ person: holder }, REC, [id, 'approved', '2026-12-10T09:00:00Z', paid, null, null, 'missing-document', null])), '23514', 'an action only with action-needed');
    assert.equal(await failure(as({ person: holder }, REC, [id, 'lost', '2026-12-10T09:00:00Z', paid, null, null, null, null])), '23514', 'unknown status');
  });

  it('record_mandate_use: the agent of an active mandate whose scope covers the action; logged; reads once per ten minutes', async () => {
    const m = await mandate(['benefits:submit']);
    assert.equal(await use(agent, m, 'benefits:read'), holder, 'submit covers read');
    assert.equal(await use(agent, m, 'benefits:read'), holder);
    assert.equal(await use(agent, m, 'benefits:submit'), holder);
    assert.equal(await use(agent, m, 'benefits:submit'), holder);
    assert.deepEqual(await events(m), ['benefits:read', 'benefits:submit', 'benefits:submit'], 'a read within ten minutes is not logged twice');
    assert.equal(await use(agent, m, 'benefits:manage'), null, 'above the scope');
    assert.equal(await use(agent, m, 'payments:read'), null, 'another domain');
    assert.equal(await use(holder, m, 'benefits:read'), null, 'the principal is not the agent');
    assert.equal(await use(stranger, m, 'benefits:read'), null, 'a stranger');
    assert.equal(await failure(use(agent, m, 'benefits:delete')), '22023', 'unknown action');
    assert.equal(await failure(use(agent, m, "benefits:read' or '1'='1")), '22023');
    assert.equal(await failure(as({ person: '' }, 'select iam.record_mandate_use($1, $2)', [m, 'benefits:read'])), '42501', 'no person');
  });

  it('record_mandate_use: nothing under a revoked, expired, not yet valid or proposed mandate', async () => {
    const revoked = await mandate(['benefits:read'], { status: 'revoked' });
    const expired = await mandate(['benefits:read'], { from: new Date(Date.now() - 40 * 86_400_000).toISOString(), to: new Date(Date.now() - 1000).toISOString() });
    const future = await mandate(['benefits:read'], { from: new Date(Date.now() + 86_400_000).toISOString(), to: new Date(Date.now() + 10 * 86_400_000).toISOString() });
    for (const m of [revoked, expired, future]) {
      assert.equal(await use(agent, m, 'benefits:read'), null);
      assert.deepEqual(await events(m), []);
    }
  });

  it('the event log still refuses an action that is neither a life-cycle event nor <domain>:<level>', async () => {
    const m = await mandate(['benefits:read']);
    assert.equal(await failure(owner.query("insert into iam.mandate_event (mandate_id, actor_id, action) values ($1, $2, 'benefits:delete')", [m, agent])), '23514');
    assert.equal(await failure(owner.query("insert into iam.mandate_event (mandate_id, actor_id, action) values ($1, $2, 'acted')", [m, agent])), 'ok');
  });
});
