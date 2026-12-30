import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { ensureAppRole } from '../../../common/app-role.test.helper';
import { dropTestDatabase } from '../../../common/drop-database.test.helper';

/**
 * Phase 9 week 2 (P9-F1, P9-F2; docs/phase-9/05 §1 to §4): the changes CIVORA saw of a followed claim, who is told (the
 * claims outbox), the scheduled read and the fund's callbacks, as the least-privilege application role. Synthetic data
 * only; no fund is called here. Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..', '..');

interface Who { person: string; principal?: string }
const SETTINGS = "select set_config('app.person_id', $1, true), set_config('app.integrations_principal', $2, true)";
const failure = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};
const step = (status: string, at: string) => ({ status, at });
const RECEIVED = [step('received', '2026-12-01T09:00:00.000Z')];
const REVIEW = [...RECEIVED, step('under-review', '2026-12-04T09:00:00.000Z')];
const ACTION = [...REVIEW, step('action-needed', '2026-12-08T09:00:00.000Z')];
const PAID = [...REVIEW, step('approved', '2026-12-09T09:00:00.000Z'), step('paid', '2026-12-12T09:00:00.000Z')];
const last = (h: { status: string; at: string }[]) => h[h.length - 1]!;

describe('claim changes, notifications, scheduled read and callbacks (Phase 9 week 2, P9-F1, P9-F2)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let dbUrl: string;
  let app: Client;
  let owner: Client;
  const holder = randomUUID();
  const agent = randomUUID();
  const stranger = randomUUID();
  let mandateId: string;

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
  /** The service's own calls (the scheduled read, a callback): no person in the settings. */
  const system = async (sql: string, params: unknown[] = []) => {
    await app.query('begin');
    try {
      const r = await app.query(sql, params);
      await app.query('commit');
      return r;
    } catch (e) {
      await app.query('rollback');
      throw e;
    }
  };
  const follow = async (who: Who, reference: string, mandate: string | null = null, history = RECEIVED) => {
    await app.query('begin');
    try {
      await app.query(SETTINGS, [who.person, who.principal ?? '']);
      const attempt = (await app.query<{ a: string }>('select integrations.begin_follow() as a')).rows[0]!.a;
      const r = await app.query('select id, created from integrations.follow_claim($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
        [attempt, mandate, 'sim-fund', 'simulated-fund', 'simulated', reference, `${reference}.h`, last(history).status, last(history).at,
          JSON.stringify(history), null, null, null]);
      await app.query('commit');
      return r.rows[0] as { id: string; created: boolean };
    } catch (e) {
      await app.query('rollback');
      throw e;
    }
  };
  const REC = 'select integrations.record_status($1, $2, $3, $4, $5, $6, $7, $8, $9) as ok';
  const state = (history: { status: string; at: string }[], x: { amount?: number; currency?: string; action?: string } = {}) =>
    [last(history).status, last(history).at, JSON.stringify(history), x.amount ?? null, x.currency ?? null, x.action ?? null];
  const READ = 'select integrations.record_read($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) as o';
  const changes = async (id: string) => (await owner.query('select status, action, source from integrations.status_change where subscription_id = $1 order by id', [id])).rows;
  const outbox = async (id: string) => (await owner.query('select seq, payload from integrations.outbox where subscription_id = $1 order by id', [id])).rows;

  before(async () => {
    dbName = `p9_changes_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    await ensureAppRole(admin, appPw);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' });
    owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    await owner.query('insert into iam.person (id) values ($1), ($2), ($3)', [holder, agent, stranger]);
    mandateId = (await owner.query(`insert into iam.mandate (principal_id, agent_id, scopes, status, valid_from, expires_at, accepted_at)
      values ($1, $2, '{benefits:submit}', 'active', now() - interval '1 day', now() + interval '30 days', now()) returning id`, [holder, agent])).rows[0].id;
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

  it('following records the first state as a change seen on follow, and tells nobody; following again with the same state adds nothing', async () => {
    const { id } = await follow({ person: holder }, 'SIM-CHNG0001');
    assert.deepEqual(await changes(id), [{ status: 'received', action: null, source: 'follow' }]);
    await follow({ person: holder }, 'SIM-CHNG0001');
    assert.equal((await changes(id)).length, 1);
    assert.deepEqual(await outbox(id), []);
  });

  it('a new status from a refresh is a change, told to the holder; to the agent who followed it too when the API says so; never the handle', async () => {
    const own = await follow({ person: holder }, 'SIM-CHNG0002');
    assert.equal((await as({ person: holder }, REC, [own.id, ...state(REVIEW), null, true])).rows[0].ok, true);
    const o1 = await outbox(own.id);
    assert.equal(o1.length, 1, 'the holder followed it: told once, whatever notify_agent says');
    assert.deepEqual(o1[0].payload, { subscriptionId: own.id, fund: 'sim-fund', reference: 'SIM-CHNG0002', status: 'under-review', previousStatus: 'received',
      statusAt: '2026-12-04T09:00:00+00:00', holderId: holder, seq: 2, recipientId: holder, role: 'holder' });

    const theirs = await follow({ person: agent, principal: holder }, 'SIM-CHNG0003', mandateId);
    assert.equal((await as({ person: holder }, REC, [theirs.id, ...state(REVIEW), null, true])).rows[0].ok, true);
    const o2 = await outbox(theirs.id);
    assert.deepEqual(o2.map((r) => [r.payload.role, r.payload.recipientId, r.seq]), [['holder', holder, 2], ['agent', agent, 2]]);
    assert.ok(!JSON.stringify(o2).includes('.h"'), 'no handle in a payload');
    // The API decided the agent is no longer told (their mandate no longer covers it).
    assert.equal((await as({ person: holder }, REC, [theirs.id, ...state(ACTION, { action: 'missing-document' }), null, false])).rows[0].ok, true);
    assert.deepEqual((await outbox(theirs.id)).slice(2).map((r) => r.payload.role), ['holder']);
    assert.deepEqual((await changes(theirs.id)).map((c) => `${c.source}:${c.status}:${c.action ?? ''}`),
      ['follow:received:', 'refresh:under-review:', 'refresh:action-needed:missing-document']);
  });

  it('the same answer changes nothing; an older one (a late callback) changes nothing; another action asked for is a change, told again', async () => {
    const { id } = await follow({ person: holder }, 'SIM-CHNG0004', null, ACTION);
    await as({ person: holder }, REC, [id, ...state(ACTION), null, false]);
    assert.equal((await system(READ, [id, 'read', ...state(ACTION), null, false])).rows[0].o, 'unchanged');
    assert.equal((await system(READ, [id, 'callback', ...state(REVIEW), null, false])).rows[0].o, 'older');
    assert.equal((await owner.query('select status from integrations.status_subscription where id = $1', [id])).rows[0].status, 'action-needed');
    assert.equal((await system(READ, [id, 'callback', ...state(ACTION, { action: 'contact-fund' }), null, false])).rows[0].o, 'changed');
    const o = await outbox(id);
    assert.deepEqual(o.map((r) => [r.payload.status, r.payload.previousStatus, r.payload.action]), [['action-needed', 'action-needed', 'contact-fund']]);
    assert.deepEqual((await changes(id)).map((c) => c.source), ['follow', 'callback'], 'the refresh with the same answer added nothing');
  });

  it('row security: the holder, and their agent once the API set the principal after the mandate check, read the changes; nobody else; nobody once the claim is no longer followed', async () => {
    const { id } = await follow({ person: holder }, 'SIM-CHNG0005');
    await as({ person: holder }, REC, [id, ...state(PAID, { amount: 125000, currency: 'TND' }), null, false]);
    const read = (who: Who) => as(who, 'select status, amount from integrations.status_change where subscription_id = $1 order by id', [id]).then((r) => r.rows);
    assert.deepEqual(await read({ person: holder }), [{ status: 'received', amount: null }, { status: 'paid', amount: '125000' }]);
    assert.equal((await read({ person: agent, principal: holder })).length, 2);
    assert.deepEqual(await read({ person: agent }), []);
    assert.deepEqual(await read({ person: stranger }), []);
    assert.equal((await as({ person: holder }, 'select integrations.unfollow_claim($1) as ok', [id])).rows[0].ok, true);
    assert.deepEqual(await read({ person: holder }), []);
  });

  it('append-only and closed: no update or delete even by the owner; the application role cannot write changes, read the outbox, or apply a state directly', async () => {
    const { id } = await follow({ person: holder }, 'SIM-CHNG0006');
    assert.equal(await failure(owner.query('update integrations.status_change set status = $2 where subscription_id = $1', [id, 'paid'])), '42501');
    assert.equal(await failure(owner.query('delete from integrations.status_change where subscription_id = $1', [id])), '42501');
    assert.equal(await failure(owner.query('truncate integrations.status_change')), '42501');
    assert.equal(await failure(as({ person: holder }, "insert into integrations.status_change (subscription_id, person_id, status, status_at, source) values ($1, $2, 'paid', now(), 'refresh')", [id, holder])), '42501');
    assert.equal(await failure(as({ person: holder }, 'select * from integrations.outbox')), '42501');
    assert.equal(await failure(as({ person: holder }, 'select * from integrations.callback_event')), '42501');
    assert.equal(await failure(as({ person: holder }, "select integrations.apply_state($1, 'refresh', 'paid', now(), '[]', null, null, null, true, true)", [id])), '42501');
    assert.equal(await failure(system(READ, [id, 'refresh', ...state(REVIEW), null, false])), '22023', 'record_read takes only read and callback');
  });

  it('the scheduled read takes claims not checked for a while, not ended, paid or rejected, once per lease, oldest check first', async () => {
    const a = await follow({ person: holder }, 'SIM-READ0001');
    const b = await follow({ person: holder }, 'SIM-READ0002');
    const paid = await follow({ person: holder }, 'SIM-READ0003', null, PAID);
    const ended = await follow({ person: holder }, 'SIM-READ0004');
    await as({ person: holder }, 'select integrations.unfollow_claim($1)', [ended.id]);
    await owner.query("update integrations.status_subscription set checked_at = now() - interval '7 hours' where id = any($1)", [[a.id, paid.id, ended.id]]);
    await owner.query("update integrations.status_subscription set checked_at = now() - interval '8 hours' where id = $1", [b.id]);
    const due = async () => (await system('select id, handle from integrations.claim_due_reads($1, $2, $3)', [50, 21600, 120])).rows
      .filter((r) => [a.id, b.id, paid.id, ended.id].includes(r.id)).map((r) => r.id);
    assert.deepEqual(await due(), [b.id, a.id]);
    assert.deepEqual(await due(), [], 'leased');
    assert.equal((await system(READ, [a.id, 'read', ...state(REVIEW), null, false])).rows[0].o, 'changed');
    assert.equal((await system(READ, [b.id, 'read', null, null, null, null, null, null, 'unavailable', false])).rows[0].o, 'error');
    assert.equal((await owner.query('select last_error, read_claimed_until from integrations.status_subscription where id = $1', [b.id])).rows[0].last_error, 'unavailable');
    await owner.query("update integrations.status_subscription set read_claimed_until = now() - interval '1 second' where id = $1", [b.id]);
    assert.deepEqual(await due(), [b.id], 'an error keeps the claim due; a change makes it checked');
    assert.equal((await system(READ, [ended.id, 'read', ...state(REVIEW), null, false])).rows[0].o, 'not-found');
    assert.deepEqual((await outbox(a.id)).map((r) => r.payload.status), ['under-review'], 'the scheduled read tells the holder');
  });

  it('callbacks: applied once per event id, to the claims with that fund and handle; event ids are forgotten after 30 days', async () => {
    const { id } = await follow({ person: holder }, 'SIM-CALL0001');
    assert.deepEqual((await system('select id from integrations.callback_targets($1, $2)', ['sim-fund', 'SIM-CALL0001.h'])).rows.map((r) => r.id), [id]);
    assert.deepEqual((await system('select id from integrations.callback_targets($1, $2)', ['other-fund', 'SIM-CALL0001.h'])).rows, []);
    const accept = (e: string) => system('select integrations.accept_callback($1, $2) as ok', ['simulated-fund', e]).then((r) => r.rows[0].ok as boolean);
    assert.equal(await accept('evt-call-0001'), true);
    assert.equal(await accept('evt-call-0001'), false);
    await system('select integrations.callback_applied($1, $2, $3)', ['simulated-fund', 'evt-call-0001', 1]);
    assert.equal((await owner.query("select claims from integrations.callback_event where event_id = 'evt-call-0001'")).rows[0].claims, 1);
    assert.equal(await failure(accept('x')), '23514', 'an event id is 8 to 128 safe characters');
    await owner.query("update integrations.callback_event set received_at = now() - interval '31 days' where event_id = 'evt-call-0001'");
    assert.equal(await accept('evt-call-0002'), true);
    assert.equal(await accept('evt-call-0001'), true, 'forgotten after 30 days (PROPOSED)');
  });

  it('the outbox is relayed through claim_outbox and outbox_published, with a lease, as the application role', async () => {
    const { id } = await follow({ person: holder }, 'SIM-OUTB0001');
    await as({ person: holder }, REC, [id, ...state(REVIEW), null, false]);
    const claim = async () => (await system('select id, event_type, aggregate_id, seq from integrations.claim_outbox(1000, 30)')).rows.filter((r) => r.aggregate_id === id);
    const got = await claim();
    assert.deepEqual(got.map((r) => [r.event_type, r.seq]), [['claim.status-changed', 2]]);
    assert.deepEqual(await claim(), [], 'leased');
    assert.equal((await system('select integrations.outbox_published($1::bigint[]) as n', [got.map((r) => r.id)])).rows[0].n, 1);
    assert.equal((await owner.query('select count(*)::int as n from integrations.outbox where subscription_id = $1 and published_at is null', [id])).rows[0].n, 0);
  });

  it('going below week 2 is refused while changes exist (nothing is lost)', () => {
    // Down to below week 2's first migration, however many came after it (all in one transaction: a refusal undoes the rest).
    const files = readdirSync(resolve(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
    const steps = files.length - files.indexOf('1767830400000_integrations-claim-changes.sql');
    assert.ok(steps >= 2 && steps < files.length);
    assert.throws(() => execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['down', String(steps), '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' }));
  });
});
