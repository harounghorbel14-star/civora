import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';

/**
 * Phase 8 week 1: the payments schema (P8-DB1, P8-DB2) as the least-privilege application role. Idempotency keys per
 * payer, one open attempt and at most one success per fee (P8-AC1) under concurrent requests, expiry, the provider's
 * redirect, row-level security, append-only history and the outbox. Synthetic data only; no provider is called here.
 * Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const FEE = 'SYNTHETIC-FEE';

interface Who { person: string; tenant?: string }
const SETTINGS = "select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true)";
const settings = (w: Who) => [w.person, w.tenant ?? ''];
const failure = async (p: Promise<unknown>): Promise<{ code: string; hint?: string }> => {
  try { await p; return { code: 'ok' }; } catch (e) { const x = e as { code?: string; hint?: string }; return { code: x.code ?? String(e), hint: x.hint }; }
};
const digest = (caseId: string, fee: string) => createHash('sha256').update(`${caseId}\n${fee}`).digest('hex');

describe('payments schema (Phase 8 week 1, P8-DB1, P8-DB2)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let appUrl = '';
  let app: Client;
  let owner: Client;
  const tenant = randomUUID();
  const office = randomUUID();
  const citizen: Who = { person: randomUUID() };
  const other: Who = { person: randomUUID() };
  const staff: Who = { person: randomUUID(), tenant };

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
  const CREATE = 'select id, created from payments.create_intent($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)';
  const args = (caseId: string, key: string, x: { fee?: string; amount?: number; ttl?: number; digestOf?: string } = {}) =>
    [caseId, tenant, office, 'CT-TN-CIV-BIRTH-EXTRACT', '0.1.0', x.fee ?? FEE, x.amount ?? 2500, 'TND', 'simulated-card', 'simulated', key,
      digest(x.digestOf ?? caseId, x.fee ?? FEE), x.ttl ?? 1800];
  const create = (who: Who, caseId: string, key: string, x: Parameters<typeof args>[2] = {}, c: Client = app) =>
    as(c, who, CREATE, args(caseId, key, x)).then((r) => r.rows[0] as { id: string; created: boolean });
  const intent = async (id: string) => (await owner.query('select * from payments.payment_intent where id = $1', [id])).rows[0];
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
    dbName = `payments_db_${Date.now()}_${process.pid}`;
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

  it('a citizen starts a payment; the same key and request find the same intent; the same key with another request is refused (P8001)', async () => {
    const caseId = randomUUID();
    const key = randomUUID();
    const first = await create(citizen, caseId, key);
    assert.equal(first.created, true);
    const row = await intent(first.id);
    assert.equal(row.state, 'created');
    assert.equal(Number(row.amount), 2500);
    assert.equal(row.currency, 'TND');
    assert.equal(row.payer_id, citizen.person);
    assert.match(row.reference, /^PAY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    const again = await create(citizen, caseId, key);
    assert.deepEqual(again, { id: first.id, created: false });
    // Another fee, or the same fee of another case, with the same key: refused, nothing made.
    assert.equal((await failure(create(citizen, caseId, key, { fee: 'OTHER-FEE' }))).code, 'P8001');
    assert.equal((await failure(create(citizen, randomUUID(), key))).code, 'P8001');
    // Keys are per payer: another person's identical key is theirs (and their own case).
    const theirs = await create(other, randomUUID(), key);
    assert.equal(theirs.created, true);
    assert.notEqual(theirs.id, first.id);
    const events = (await owner.query('select seq, kind, source, actor_id, state from payments.payment_event where intent_id = $1 order by seq', [first.id])).rows;
    assert.deepEqual(events, [{ seq: 1, kind: 'created', source: 'api', actor_id: citizen.person, state: 'created' }]);
  });

  it('only a citizen, for themself, starts a payment; the inputs are checked', async () => {
    assert.equal((await failure(create(staff, randomUUID(), randomUUID()))).code, '42501');
    assert.equal((await failure(as(app, { person: '' }, CREATE, args(randomUUID(), randomUUID())))).code, '42501');
    assert.equal((await failure(create(citizen, randomUUID(), randomUUID(), { amount: 0 }))).code, '23514');
    assert.equal((await failure(create(citizen, randomUUID(), randomUUID(), { amount: 10_000_001 }))).code, '23514');
    assert.equal((await failure(create(citizen, randomUUID(), randomUUID(), { fee: 'lower-case' }))).code, '23514');
    assert.equal((await failure(create(citizen, randomUUID(), randomUUID(), { ttl: 30 }))).code, '22023');
  });

  it('while a payment of a fee is open a second one is refused (P8003), with the open one\'s id for its payer only', async () => {
    const caseId = randomUUID();
    const open = await create(citizen, caseId, randomUUID());
    const second = await failure(create(citizen, caseId, randomUUID()));
    assert.equal(second.code, 'P8003');
    assert.equal(second.hint, open.id);
    const stranger = await failure(create(other, caseId, randomUUID()));
    assert.equal(stranger.code, 'P8003');
    assert.equal(stranger.hint, undefined);
    // Another fee of the same case is its own payment.
    assert.equal((await create(citizen, caseId, randomUUID(), { fee: 'OTHER-FEE' })).created, true);
  });

  it('an open payment past its expiry is marked expired when the next one starts, with an event and an outbox entry', async () => {
    const caseId = randomUUID();
    const old = await create(citizen, caseId, randomUUID(), { ttl: 60 });
    await owner.query("update payments.payment_intent set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1", [old.id]);
    const next = await create(citizen, caseId, randomUUID());
    assert.equal(next.created, true);
    assert.equal((await intent(old.id)).state, 'expired');
    assert.equal((await intent(next.id)).state, 'created');
    const kinds = (await owner.query('select kind, source, actor_id from payments.payment_event where intent_id = $1 order by seq', [old.id])).rows;
    assert.deepEqual(kinds, [{ kind: 'created', source: 'api', actor_id: citizen.person }, { kind: 'expired', source: 'system', actor_id: null }]);
    const out = (await owner.query("select event_type from payments.outbox where intent_id = $1 order by seq", [old.id])).rows.map((r) => r.event_type);
    assert.deepEqual(out, ['payment.created', 'payment.expired']);
  });

  it('the provider\'s reference and page move the intent to pending; a retry with the same reference changes nothing', async () => {
    const caseId = randomUUID();
    const i = await create(citizen, caseId, randomUUID());
    const SET = 'select version, state from payments.set_redirect($1, $2, $3)';
    assert.equal((await failure(as(app, other, SET, [i.id, 'pay_x', 'https://sim-psp.example.invalid/pay/pay_x']))).code, '42704');
    assert.equal((await failure(as(app, staff, SET, [i.id, 'pay_x', 'https://sim-psp.example.invalid/pay/pay_x']))).code, '42501');
    assert.equal((await failure(as(app, citizen, SET, [i.id, 'pay_x', 'http://sim-psp.example.invalid/pay/pay_x']))).code, '23514');
    // A card number's shape is never a provider's reference (P8-SEC1).
    assert.equal((await failure(as(app, citizen, SET, [i.id, '4111111111111111', 'https://sim-psp.example.invalid/pay/x']))).code, '23514');
    const r = (await as(app, citizen, SET, [i.id, 'pay_x', 'https://sim-psp.example.invalid/pay/pay_x'])).rows[0];
    assert.deepEqual(r, { version: 2, state: 'pending' });
    assert.deepEqual((await as(app, citizen, SET, [i.id, 'pay_x', 'https://sim-psp.example.invalid/pay/pay_x'])).rows[0], { version: 2, state: 'pending' });
    assert.equal((await failure(as(app, citizen, SET, [i.id, 'pay_y', 'https://sim-psp.example.invalid/pay/pay_y']))).code, '55000');
    // Still open: a second attempt is refused.
    assert.equal((await failure(create(citizen, caseId, randomUUID()))).code, 'P8003');
  });

  it('at most one successful payment per case and fee (P8-AC1): a paid fee refuses a new attempt, and the index refuses a second success', async () => {
    const caseId = randomUUID();
    const a = await create(citizen, caseId, randomUUID());
    await owner.query("update payments.payment_intent set state = 'succeeded', provider_ref = 'pay_a' where id = $1", [a.id]);
    assert.equal((await failure(create(citizen, caseId, randomUUID()))).code, 'P8002');
    // Even written directly by the owner, a second success of the same fee is refused by the database.
    await owner.query("update payments.payment_intent set state = 'expired' where id = $1", [a.id]);
    const b = await create(citizen, caseId, randomUUID());
    await owner.query("update payments.payment_intent set state = 'succeeded', provider_ref = 'pay_a' where id = $1", [a.id]);
    const twice = await failure(owner.query("update payments.payment_intent set state = 'succeeded', provider_ref = 'pay_b' where id = $1", [b.id]));
    assert.equal(twice.code, '23505');
  });

  it('twenty concurrent attempts at the same fee with different keys make exactly one intent; the others are refused (P8003)', async () => {
    const caseId = randomUUID();
    const clients = await connect(20);
    try {
      const res = await together(clients, clients.map(() => citizen), CREATE, clients.map(() => args(caseId, randomUUID())));
      const ok = res.filter((r) => r.status === 'fulfilled');
      const refused = res.filter((r) => r.status === 'rejected').map((r) => ((r as PromiseRejectedResult).reason as { code?: string }).code);
      assert.equal(ok.length, 1);
      assert.deepEqual([...new Set(refused)], ['P8003']);
      assert.equal(Number((await owner.query('select count(*) from payments.payment_intent where case_id = $1', [caseId])).rows[0].count), 1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('twenty concurrent requests with the same key make one intent and all twenty get it', async () => {
    const caseId = randomUUID();
    const key = randomUUID();
    const clients = await connect(20);
    try {
      const res = await together(clients, clients.map(() => citizen), CREATE, clients.map(() => args(caseId, key)));
      assert.ok(res.every((r) => r.status === 'fulfilled'), JSON.stringify(res.filter((r) => r.status === 'rejected')));
      const rows = res.map((r) => (r as PromiseFulfilledResult<{ rows: { id: string; created: boolean }[] }>).value.rows[0]!);
      assert.equal(new Set(rows.map((r) => r.id)).size, 1);
      assert.equal(rows.filter((r) => r.created).length, 1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  it('row-level security: the payer reads their own; another citizen and staff read nothing; direct writes and the outbox are refused', async () => {
    const i = await create(citizen, randomUUID(), randomUUID());
    const read = (who: Who) => as(app, who, 'select id from payments.payment_intent where id = $1', [i.id]).then((r) => r.rowCount);
    const readEvents = (who: Who) => as(app, who, 'select seq from payments.payment_event where intent_id = $1', [i.id]).then((r) => r.rowCount);
    assert.equal(await read(citizen), 1);
    assert.equal(await readEvents(citizen), 1);
    assert.equal(await read(other), 0);
    assert.equal(await readEvents(other), 0);
    assert.equal(await read(staff), 0);
    assert.equal((await failure(as(app, citizen, "update payments.payment_intent set state = 'succeeded' where id = $1", [i.id]))).code, '42501');
    assert.equal((await failure(as(app, citizen, 'insert into payments.payment_event (intent_id, seq, at, kind, source, state) values ($1, 9, now(), \'expired\', \'system\', \'expired\')', [i.id]))).code, '42501');
    assert.equal((await failure(as(app, citizen, 'select * from payments.outbox'))).code, '42501');
    assert.equal((await failure(as(app, citizen, 'select payments.log_change(i, 9, now(), \'expired\', \'system\', null) from payments.payment_intent i where id = $1', [i.id]))).code, '42501');
  });

  it('the history is append-only, even for the owner', async () => {
    const i = await create(citizen, randomUUID(), randomUUID());
    assert.equal((await failure(owner.query("update payments.payment_event set kind = 'expired' where intent_id = $1", [i.id]))).code, '55000');
    assert.equal((await failure(owner.query('delete from payments.payment_event where intent_id = $1', [i.id]))).code, '55000');
    assert.equal((await failure(owner.query('truncate payments.payment_event cascade'))).code, '55000');
  });

  it('the relay claims the outbox through its functions; the payload holds references and amounts only', async () => {
    const caseId = randomUUID();
    const i = await create(citizen, caseId, randomUUID());
    const claimed = (await app.query('select id, event_type, aggregate_id, seq, payload from payments.claim_outbox(1000, 30)')).rows
      .filter((r) => r.aggregate_id === i.id);
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].event_type, 'payment.created');
    assert.deepEqual(Object.keys(claimed[0].payload).sort(),
      ['amount', 'at', 'caseId', 'currency', 'feeCode', 'intentId', 'officeId', 'payerId', 'reference', 'seq', 'state', 'tenantId']);
    // Claimed: not handed out again within the lease.
    assert.equal((await app.query('select id from payments.claim_outbox(1000, 30)')).rows.filter((r) => r.id === claimed[0].id).length, 0);
    assert.equal((await app.query('select payments.outbox_published($1::bigint[]) as n', [[claimed[0].id]])).rows[0].n, 1);
    assert.equal((await app.query('select payments.outbox_published($1::bigint[]) as n', [[claimed[0].id]])).rows[0].n, 0);
  });
});
