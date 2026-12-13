import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';

/**
 * Phase 8 weeks 1 to 4: the payments schema (P8-DB1, P8-DB2) as the least-privilege application role. Idempotency keys per
 * payer, one open attempt and at most one success per fee (P8-AC1) under concurrent requests, expiry, the provider's
 * redirect, row-level security, append-only history and the outbox; the provider's events and the state machine (week 2).
 * Synthetic data only; no provider is called here.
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

describe('payments schema (Phase 8 weeks 1 and 2, P8-DB1, P8-DB2, P8-A3, P8-AC1)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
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
  const args = (caseId: string, key: string, x: { fee?: string; amount?: number; ttl?: number; digestOf?: string; mode?: string } = {}) =>
    [caseId, tenant, office, 'CT-TN-CIV-BIRTH-EXTRACT', '0.1.0', x.fee ?? FEE, x.amount ?? 2500, 'TND', 'simulated-card', x.mode ?? 'simulated', key,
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

  it('an open payment past its expiry is not replaced on CIVORA\'s clock alone (P8004); once the provider says it expired, the next one starts', async () => {
    const caseId = randomUUID();
    const old = await create(citizen, caseId, randomUUID(), { ttl: 60 });
    await owner.query("update payments.payment_intent set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1", [old.id]);
    // Week 2 (migration 1766880000000): the earlier attempt's id, for the API to ask the provider; for any payer.
    assert.deepEqual(await failure(create(citizen, caseId, randomUUID())), { code: 'P8004', hint: old.id });
    assert.deepEqual(await failure(create(other, caseId, randomUUID())), { code: 'P8004', hint: old.id });
    assert.equal((await intent(old.id)).state, 'created');
    await as(app, { person: '' }, 'select * from payments.apply_provider_status($1, $2, $3, $4, $5, $6)', ['simulated-card', old.id, null, 'none', null, null]);
    const next = await create(citizen, caseId, randomUUID());
    assert.equal(next.created, true);
    assert.equal((await intent(old.id)).state, 'expired');
    assert.equal((await intent(next.id)).state, 'created');
    const kinds = (await owner.query('select kind, source, actor_id, provider from payments.payment_event where intent_id = $1 order by seq', [old.id])).rows;
    assert.deepEqual(kinds, [{ kind: 'created', source: 'api', actor_id: citizen.person, provider: null },
      { kind: 'expired', source: 'reconciliation', actor_id: null, provider: 'simulated-card' }]);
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

  it('the simulated provider\'s page may be plain http to this machine; no other mode and no other http address (migration 1767096000000)', async () => {
    const SET = 'select version, state from payments.set_redirect($1, $2, $3)';
    for (const url of ['http://sim-psp.example.invalid/pay/pay_l', 'http://127.0.0.2/pay/pay_l', 'http://localhost.example/pay/pay_l',
      'http://127.0.0.1@evil.example/pay/pay_l', 'http://127.0.0.1']) {
      const i = await create(citizen, randomUUID(), randomUUID());
      assert.equal((await failure(as(app, citizen, SET, [i.id, 'pay_l', url]))).code, '23514', url);
    }
    for (const url of ['http://127.0.0.1:43210/sim-psp/pay/pay_l', 'http://localhost/sim-psp/pay/pay_l']) {
      const i = await create(citizen, randomUUID(), randomUUID());
      assert.deepEqual((await as(app, citizen, SET, [i.id, `pay_l${i.id.slice(0, 8)}`, url])).rows[0], { version: 2, state: 'pending' }, url);
    }
    const sandbox = await create(citizen, randomUUID(), randomUUID(), { mode: 'sandbox' });
    assert.equal((await failure(as(app, citizen, SET, [sandbox.id, 'pay_s', 'http://127.0.0.1:43210/sim-psp/pay/pay_s']))).code, '23514', 'sandbox: https only');
    assert.deepEqual((await as(app, citizen, SET, [sandbox.id, 'pay_s', 'https://sandbox.example.invalid/pay/pay_s'])).rows[0], { version: 2, state: 'pending' });
  });

  it('at most one successful payment per case and fee (P8-AC1): a paid fee refuses a new attempt, and the index refuses a second success', async () => {
    const caseId = randomUUID();
    const a = await create(citizen, caseId, randomUUID());
    await owner.query("update payments.payment_intent set state = 'succeeded', provider_ref = 'pay_a', paid_at = now() where id = $1", [a.id]);
    assert.equal((await failure(create(citizen, caseId, randomUUID()))).code, 'P8002');
    // Even written directly by the owner, a second success of the same fee is refused by the database.
    await owner.query("update payments.payment_intent set state = 'expired', paid_at = null where id = $1", [a.id]);
    const b = await create(citizen, caseId, randomUUID());
    await owner.query("update payments.payment_intent set state = 'succeeded', provider_ref = 'pay_a', paid_at = now() where id = $1", [a.id]);
    const twice = await failure(owner.query("update payments.payment_intent set state = 'succeeded', provider_ref = 'pay_b', paid_at = now() where id = $1", [b.id]));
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

  it('week 3 (P8-F1): staff read the payments of the one case the API authorised, in their own institution only; a payer\'s view does not widen', async () => {
    const caseId = randomUUID();
    const i = await create(citizen, caseId, randomUUID());
    const read = async (who: Who, authorised: string) => {
      await app.query('begin');
      try {
        await app.query(`${SETTINGS}, set_config('app.payments_case', $3, true)`, [...settings(who), authorised]);
        const intents = (await app.query('select id from payments.payment_intent where case_id = $1', [caseId])).rowCount;
        const events = (await app.query('select seq from payments.payment_event where intent_id = $1', [i.id])).rowCount;
        return [intents, events];
      } finally {
        await app.query('rollback');
      }
    };
    assert.deepEqual(await read(staff, caseId), [1, 1]);
    // Without the API's decision, or for another case, nothing; the case's institution is checked again.
    assert.deepEqual(await read(staff, ''), [0, 0]);
    assert.deepEqual(await read(staff, randomUUID()), [0, 0]);
    assert.deepEqual(await read({ person: staff.person, tenant: randomUUID() }, caseId), [0, 0]);
    // A citizen (no tenant) reads only what they paid, whatever case is named.
    assert.deepEqual(await read(other, caseId), [0, 0]);
    assert.deepEqual(await read(citizen, caseId), [1, 1]);
    // Staff change nothing through it.
    assert.equal((await failure((async () => {
      await app.query('begin');
      try {
        await app.query(`${SETTINGS}, set_config('app.payments_case', $3, true)`, [...settings(staff), caseId]);
        await app.query("update payments.payment_intent set state = 'succeeded' where id = $1", [i.id]);
      } finally {
        await app.query('rollback');
      }
    })())).code, '42501');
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

  // --- Week 2: the provider's events and the state machine (migrations 1766793600000 and 1766880000000; P8-A3, P8-A4, P8-SEC3, P8-T2, P8-AC1) ---
  const PROVIDER: Who = { person: '' };
  const SET_REDIRECT = 'select version, state from payments.set_redirect($1, $2, $3)';
  const APPLY = 'select outcome, intent, intent_state from payments.apply_provider_event($1, $2, $3, $4, $5, $6, $7, $8)';
  const STATUS = 'select outcome, intent, intent_state, cancelled from payments.apply_provider_status($1, $2, $3, $4, $5, $6)';
  type Answer = { state: string; ref?: string | null; amount?: number | null; currency?: string | null; provider?: string };
  const statusArgs = (id: string, a: Answer) => [a.provider ?? 'simulated-card', id, a.ref ?? null, a.state,
    a.amount !== undefined ? a.amount : a.state === 'charged' ? 2500 : null, a.currency !== undefined ? a.currency : a.state === 'charged' ? 'TND' : null];
  /** The provider's final answer about an attempt, as the API applies it (docs/phase-8/01 §2.3). */
  const answer = async (id: string, a: Answer, who: Who = PROVIDER) =>
    (await as(app, who, STATUS, statusArgs(id, a))).rows[0] as { outcome: string; intent: string | null; intent_state: string | null; cancelled: string[] };
  const evt = () => `evt_${randomUUID().replace(/-/g, '')}`;
  const payRef = () => `pay_${randomUUID().replace(/-/g, '')}`;
  type Ev = { kind?: string; event?: string; amount?: number; currency?: string; provider?: string; ref?: string };
  const applyArgs = (id: string, ref: string, x: Ev = {}) =>
    [x.provider ?? 'simulated-card', x.event ?? evt(), x.kind ?? 'payment.succeeded', id, x.ref ?? ref, x.amount ?? 2500, x.currency ?? 'TND', new Date()];
  const apply = async (id: string, ref: string, x: Ev = {}, who: Who = PROVIDER) =>
    (await as(app, who, APPLY, applyArgs(id, ref, x))).rows[0] as { outcome: string; intent: string | null; intent_state: string | null };
  /** An intent at the provider (pending), as after POST /v1/payment-intents. */
  const atProvider = async (caseId = randomUUID()) => {
    const i = await create(citizen, caseId, randomUUID());
    const ref = payRef();
    await as(app, citizen, SET_REDIRECT, [i.id, ref, `https://sim-psp.example.invalid/pay/${ref}`]);
    return { id: i.id, ref, caseId };
  };
  const history = async (id: string) =>
    (await owner.query('select kind, source, state, provider_event_id is not null as "hasEvent", amount::integer as amount from payments.payment_event where intent_id = $1 order by seq', [id])).rows;
  const outbox = async (id: string) => (await owner.query('select event_type from payments.outbox where intent_id = $1 order by seq', [id])).rows.map((r) => r.event_type);
  const expire = (id: string) => owner.query("update payments.payment_intent set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1", [id]);

  it('week 2: a verified success moves a pending intent to succeeded; the same event again changes nothing (P8-A4)', async () => {
    const p = await atProvider();
    const event = evt();
    assert.deepEqual(await apply(p.id, p.ref, { event }), { outcome: 'applied', intent: p.id, intent_state: 'succeeded' });
    const row = await intent(p.id);
    assert.equal(row.state, 'succeeded');
    assert.ok(row.paid_at instanceof Date);
    assert.deepEqual(await apply(p.id, p.ref, { event }), { outcome: 'duplicate-event', intent: p.id, intent_state: 'succeeded' });
    // The same success under another event id (the provider reports it again): recorded, nothing moves, no outbox entry.
    assert.equal((await apply(p.id, p.ref)).outcome, 'no-change');
    assert.deepEqual((await history(p.id)).map((e) => [e.kind, e.source, e.state, e.hasEvent]), [
      ['created', 'api', 'created', false], ['sent-to-provider', 'api', 'pending', false],
      ['succeeded', 'provider', 'succeeded', true], ['no-change', 'provider', 'succeeded', true]]);
    assert.deepEqual(await outbox(p.id), ['payment.created', 'payment.sent-to-provider', 'payment.succeeded']);
    // Paid: no new attempt of this fee.
    assert.equal((await failure(create(citizen, p.caseId, randomUUID()))).code, 'P8002');
  });

  it('week 2: an amount or currency other than the intent\'s is recorded and refused (P8-SEC3); the intent does not move', async () => {
    const p = await atProvider();
    assert.deepEqual(await apply(p.id, p.ref, { amount: 1 }), { outcome: 'amount-mismatch', intent: p.id, intent_state: 'pending' });
    assert.equal((await apply(p.id, p.ref, { currency: 'EUR' })).outcome, 'amount-mismatch');
    assert.equal((await intent(p.id)).state, 'pending');
    assert.equal((await intent(p.id)).paid_at, null);
    const h = await history(p.id);
    assert.deepEqual(h.slice(2).map((e) => [e.kind, e.state, e.amount]), [['amount-mismatch', 'pending', 1], ['amount-mismatch', 'pending', 2500]]);
    const payloads = (await owner.query("select payload from payments.outbox where intent_id = $1 and event_type = 'payment.amount-mismatch' order by seq", [p.id])).rows;
    assert.deepEqual(payloads.map((r) => [r.payload.amount, r.payload.reportedAmount, r.payload.reportedCurrency]), [[2500, 1, 'TND'], [2500, 2500, 'EUR']]);
    // The right amount afterwards is applied.
    assert.equal((await apply(p.id, p.ref)).outcome, 'applied');
  });

  it('week 2: an unknown intent, another provider or another payment\'s reference changes and records nothing', async () => {
    const p = await atProvider();
    const q = await atProvider();
    const before = (await owner.query('select count(*)::int as n from payments.payment_event')).rows[0].n;
    assert.deepEqual(await apply(randomUUID(), p.ref), { outcome: 'unknown-intent', intent: null, intent_state: null });
    assert.equal((await apply(p.id, p.ref, { provider: 'other-psp' })).outcome, 'unknown-intent');
    assert.equal((await apply(p.id, p.ref, { ref: q.ref })).outcome, 'unknown-intent');
    assert.equal((await apply(p.id, p.ref, { ref: payRef() })).outcome, 'unknown-intent');
    assert.equal((await owner.query('select count(*)::int as n from payments.payment_event')).rows[0].n, before);
    assert.equal((await intent(p.id)).state, 'pending');
  });

  it('week 2: the provider recorded the payment but its answer was lost: the success takes the reference from the event', async () => {
    const i = await create(citizen, randomUUID(), randomUUID());
    const ref = payRef();
    assert.deepEqual(await apply(i.id, ref), { outcome: 'applied', intent: i.id, intent_state: 'succeeded' });
    assert.equal((await intent(i.id)).provider_ref, ref);
  });

  it('week 2: a late success on an expired attempt is accepted while the fee is unpaid, and closes the open attempt that replaced it; that one\'s own success is then a duplicate', async () => {
    const caseId = randomUUID();
    const a = await atProvider(caseId);
    await expire(a.id);
    // The provider said a's page had expired before b started; its success arrives anyway (it contradicts that answer).
    assert.equal((await answer(a.id, { state: 'expired', ref: a.ref })).outcome, 'applied');
    const b = await atProvider(caseId);
    assert.equal((await intent(a.id)).state, 'expired');
    const applied = (await as(app, PROVIDER, 'select outcome, intent, intent_state, cancelled from payments.apply_provider_event($1, $2, $3, $4, $5, $6, $7, $8)',
      applyArgs(a.id, a.ref))).rows[0];
    // b is closed here, and its id returned so that the API closes its page at the provider too.
    assert.deepEqual(applied, { outcome: 'applied', intent: a.id, intent_state: 'succeeded', cancelled: [b.id] });
    assert.equal((await intent(b.id)).state, 'cancelled');
    assert.deepEqual((await history(b.id)).at(-1), { kind: 'cancelled', source: 'system', state: 'cancelled', hasEvent: false, amount: 2500 });
    assert.deepEqual((await outbox(b.id)).at(-1), 'payment.cancelled');
    // The citizen was already on b's page and paid there too: a second charge of a paid fee, owed back (refunds: week 4).
    assert.deepEqual(await apply(b.id, b.ref), { outcome: 'duplicate-payment', intent: b.id, intent_state: 'duplicate' });
    assert.ok((await intent(b.id)).paid_at instanceof Date);
    assert.equal((await owner.query("select count(*)::int as n from payments.payment_intent where case_id = $1 and state = 'succeeded'", [caseId])).rows[0].n, 1);
  });

  it('week 2: a failure moves only an open attempt; a failure never undoes a success; a decline then an approval (in either order) ends succeeded', async () => {
    const p = await atProvider();
    assert.deepEqual(await apply(p.id, p.ref, { kind: 'payment.failed' }), { outcome: 'applied', intent: p.id, intent_state: 'failed' });
    assert.deepEqual(await outbox(p.id), ['payment.created', 'payment.sent-to-provider', 'payment.failed']);
    // Declined, but the provider's page may still take another try: a new attempt waits for the provider's answer.
    assert.deepEqual(await failure(create(citizen, p.caseId, randomUUID())), { code: 'P8004', hint: p.id });
    assert.deepEqual(await answer(p.id, { state: 'cancelled', ref: p.ref }), { outcome: 'applied', intent: p.id, intent_state: 'cancelled', cancelled: [] });
    const again = await create(citizen, p.caseId, randomUUID());
    assert.equal(again.created, true);
    // The same payment approved after its decline anyway: the success still applies, and closes the new attempt.
    assert.equal((await apply(p.id, p.ref)).outcome, 'applied');
    assert.equal((await intent(again.id)).state, 'cancelled');
    // Reordered: the success arrives first, the earlier decline afterwards changes nothing.
    const q = await atProvider();
    assert.equal((await apply(q.id, q.ref)).outcome, 'applied');
    assert.deepEqual(await apply(q.id, q.ref, { kind: 'payment.failed' }), { outcome: 'no-change', intent: q.id, intent_state: 'succeeded' });
    // A failure on an expired attempt changes nothing either.
    const r = await atProvider();
    await expire(r.id);
    await answer(r.id, { state: 'expired', ref: r.ref });
    await create(citizen, r.caseId, randomUUID());
    assert.equal((await apply(r.id, r.ref, { kind: 'payment.failed' })).outcome, 'no-change');
    assert.equal((await intent(r.id)).state, 'expired');
  });

  it('week 2: twenty concurrent deliveries of one event apply it once', async () => {
    const p = await atProvider();
    const event = evt();
    const clients = await connect(20);
    try {
      const out = await together(clients, clients.map(() => PROVIDER), APPLY, clients.map(() => applyArgs(p.id, p.ref, { event })));
      const outcomes = out.map((r) => (r.status === 'fulfilled' ? r.value.rows[0].outcome : `error ${(r.reason as { code?: string }).code}`)).sort();
      assert.deepEqual(outcomes, ['applied', ...Array(19).fill('duplicate-event')]);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    assert.equal((await owner.query('select count(*)::int as n from payments.payment_event where intent_id = $1 and source = $2', [p.id, 'provider'])).rows[0].n, 1);
  });

  it('week 2: successes of two attempts of one fee at the same time: one succeeded, the other duplicate (P8-AC1)', async () => {
    const caseId = randomUUID();
    const a = await atProvider(caseId);
    await expire(a.id);
    await answer(a.id, { state: 'expired', ref: a.ref });
    const b = await atProvider(caseId);
    const clients = await connect(2);
    try {
      const out = await together(clients, [PROVIDER, PROVIDER], APPLY, [applyArgs(a.id, a.ref), applyArgs(b.id, b.ref)]);
      assert.deepEqual(out.map((r) => (r.status === 'fulfilled' ? r.value.rows[0].outcome : 'error')).sort(), ['applied', 'duplicate-payment']);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    const states = (await owner.query('select state from payments.payment_intent where case_id = $1 order by state', [caseId])).rows.map((r) => r.state);
    assert.deepEqual(states, ['duplicate', 'succeeded']);
  });

  it('week 2: only for the provider; inputs are checked; a card number\'s shape is never an event id or reference (P8-SEC1)', async () => {
    const p = await atProvider();
    assert.equal((await failure(apply(p.id, p.ref, {}, citizen))).code, '42501');
    assert.equal((await failure(apply(p.id, p.ref, {}, staff))).code, '42501');
    assert.equal((await failure(apply(p.id, p.ref, { kind: 'refund.succeeded' }))).code, '22023');
    assert.equal((await failure(apply(p.id, p.ref, { event: '4111111111111111' }))).code, '22023');
    assert.equal((await failure(apply(p.id, p.ref, { ref: '4111111111111111' }))).code, '22023');
    assert.equal((await failure(apply(p.id, p.ref, { amount: 0 }))).code, '22023');
    assert.equal((await failure(apply(p.id, p.ref, { currency: 'tnd' }))).code, '22023');
    assert.equal((await intent(p.id)).state, 'pending');
    // The application role cannot write a state or an event directly.
    assert.equal((await failure(app.query("update payments.payment_intent set state = 'succeeded' where id = $1", [p.id]))).code, '42501');
    assert.equal((await failure(owner.query("update payments.payment_intent set state = 'succeeded', provider_ref = $2 where id = $1", [p.id, p.ref]))).code, '23514');
  });

  it('week 2 (P8-AC1): the provider says an unsettled attempt was charged: it succeeds (source reconciliation) and the fee is paid', async () => {
    const p = await atProvider();
    await expire(p.id);
    assert.deepEqual(await failure(create(citizen, p.caseId, randomUUID())), { code: 'P8004', hint: p.id });
    assert.deepEqual(await answer(p.id, { state: 'charged', ref: p.ref }), { outcome: 'applied', intent: p.id, intent_state: 'succeeded', cancelled: [] });
    assert.ok((await intent(p.id)).paid_at instanceof Date);
    assert.deepEqual((await history(p.id)).at(-1), { kind: 'succeeded', source: 'reconciliation', state: 'succeeded', hasEvent: false, amount: 2500 });
    assert.equal((await outbox(p.id)).at(-1), 'payment.succeeded');
    assert.equal((await failure(create(citizen, p.caseId, randomUUID()))).code, 'P8002');
    // Asked again, or its webhook arriving afterwards: nothing changes; a status read is not recorded.
    const events = (await history(p.id)).length;
    assert.equal((await answer(p.id, { state: 'charged', ref: p.ref })).outcome, 'no-change');
    assert.equal((await answer(p.id, { state: 'expired', ref: p.ref })).outcome, 'no-change');
    assert.equal((await history(p.id)).length, events);
    assert.equal((await apply(p.id, p.ref)).outcome, 'no-change');
  });

  it('week 2 (P8-AC1): a payment recorded at the provider whose answer was lost is found by its intent id; its reference is taken from the answer', async () => {
    const i = await create(citizen, randomUUID(), randomUUID());
    await expire(i.id);
    const ref = payRef();
    assert.equal((await answer(i.id, { state: 'charged', ref })).outcome, 'applied');
    assert.equal((await intent(i.id)).provider_ref, ref);
  });

  it('week 2 (P8-AC1): an answer that contradicts CIVORA\'s record is refused, and the fee stays blocked for a person to resolve', async () => {
    const p = await atProvider();
    const q = await atProvider();
    await expire(p.id);
    // Charged with another amount: recorded (reconciliation) and alerted on; the attempt stays unsettled.
    assert.deepEqual(await answer(p.id, { state: 'charged', ref: p.ref, amount: 2400 }), { outcome: 'amount-mismatch', intent: p.id, intent_state: 'pending', cancelled: [] });
    const last = (await owner.query('select kind, source, amount::int, provider_event_id from payments.payment_event where intent_id = $1 order by seq desc limit 1', [p.id])).rows[0];
    assert.deepEqual(last, { kind: 'amount-mismatch', source: 'reconciliation', amount: 2400, provider_event_id: null });
    assert.equal((await owner.query("select payload from payments.outbox where intent_id = $1 and event_type = 'payment.amount-mismatch'", [p.id])).rows[0].payload.reportedAmount, 2400);
    assert.equal((await failure(create(citizen, p.caseId, randomUUID()))).code, 'P8004');
    // No payment at the provider, for an intent it gave a reference to; another reference; another payment's reference; another provider.
    assert.equal((await answer(p.id, { state: 'none' })).outcome, 'unknown-intent');
    assert.equal((await answer(p.id, { state: 'expired', ref: payRef() })).outcome, 'unknown-intent');
    const fresh = await create(citizen, randomUUID(), randomUUID());
    assert.equal((await answer(fresh.id, { state: 'charged', ref: q.ref })).outcome, 'unknown-intent');
    assert.equal((await answer(p.id, { state: 'expired', ref: p.ref, provider: 'other-psp' })).outcome, 'unknown-intent');
    assert.equal((await answer(randomUUID(), { state: 'none' })).outcome, 'unknown-intent');
    assert.equal((await intent(p.id)).state, 'pending');
    assert.equal((await intent(fresh.id)).provider_ref, null);
  });

  it('week 2 (P8-AC1): only a final answer, only for the system; at most one unsettled attempt per fee even for the owner', async () => {
    const p = await atProvider();
    assert.equal((await failure(answer(p.id, { state: 'expired', ref: p.ref }, citizen))).code, '42501');
    assert.equal((await failure(answer(p.id, { state: 'expired', ref: p.ref }, staff))).code, '42501');
    for (const bad of [{ state: 'awaiting', ref: p.ref }, { state: 'declined', ref: p.ref }, { state: 'charged', ref: p.ref, amount: null },
      { state: 'charged', ref: null }, { state: 'charged', ref: p.ref, currency: 'tnd' }, { state: 'charged', ref: p.ref, amount: 0 },
      { state: 'none', ref: p.ref }, { state: 'expired', ref: p.ref, amount: 2500 }, { state: 'expired', ref: '4111111111111111' }]) {
      assert.equal((await failure(answer(p.id, bad))).code, '22023', JSON.stringify(bad));
    }
    assert.equal((await failure(app.query('select payments.settle_success(i, null, now(), \'provider\', \'x\', null, 1, \'TND\', null) from payments.payment_intent i where id = $1', [p.id]))).code, '42501');
    assert.equal((await intent(p.id)).state, 'pending');
    // A declined attempt and a new one of the same fee cannot both be unsettled, whoever writes them.
    await owner.query("update payments.payment_intent set state = 'failed' where id = $1", [p.id]);
    const r = await create(citizen, randomUUID(), randomUUID());
    const twice = await failure(owner.query('update payments.payment_intent set case_id = $2 where id = $1', [r.id, p.caseId]));
    assert.equal(twice.code, '23505');
  });

  // --- Week 4: receipts and refunds started by the institution (migration 1767139200000; P8-F2, P8-F3, P8-DB3) ---
  const staffB: Who = { person: randomUUID(), tenant };
  /** As a member of staff, with the case the API authorised (Cedar) in the transaction. */
  const asStaff = async (who: Who, caseId: string, sql: string, params: unknown[] = []) => {
    await app.query('begin');
    try {
      await app.query(`${SETTINGS}, set_config('app.payments_case', $3, true)`, [...settings(who), caseId]);
      const r = await app.query(sql, params);
      await app.query('commit');
      return r;
    } catch (e) {
      await app.query('rollback');
      throw e;
    }
  };
  const REQUEST = 'select id, created, state from payments.request_refund($1, $2, $3, $4, $5, $6)';
  const refundDigest = (intentId: string, amount: number, reason: string) => createHash('sha256').update(`${intentId}\n${amount}\n${reason}`).digest('hex');
  type Req = { amount?: number; reason?: string; key?: string; above?: number; digestOf?: number };
  const request = async (who: Who, p: { id: string; caseId: string }, x: Req = {}) => {
    const amount = x.amount ?? 1000;
    const reason = x.reason ?? 'institution-decision';
    return (await asStaff(who, p.caseId, REQUEST, [p.id, amount, reason, x.key ?? randomUUID(), refundDigest(p.id, x.digestOf ?? amount, reason), x.above ?? 0]))
      .rows[0] as { id: string; created: boolean; state: string };
  };
  const decide = async (who: Who, caseId: string, refundId: string, approve: boolean) =>
    (await asStaff(who, caseId, 'select state, version from payments.decide_refund($1, $2)', [refundId, approve])).rows[0] as { state: string; version: number };
  const sent = async (refundId: string, ref = `rfd_${randomUUID().replace(/-/g, '')}`) =>
    (await as(app, PROVIDER, 'select outcome, refund_state from payments.refund_sent($1, $2)', [refundId, ref])).rows[0] as { outcome: string; refund_state: string };
  const REFUND_EVENT = 'select outcome, refund, refund_state, intent_state from payments.apply_refund_event($1, $2, $3, $4, $5, $6, $7, $8, $9)';
  type RefEv = Ev & { refund?: string; intent?: string };
  const refundEvent = async (p: { id: string; ref: string }, refundId: string, x: RefEv = {}, who: Who = PROVIDER) =>
    (await as(app, who, REFUND_EVENT, [x.provider ?? 'simulated-card', x.event ?? evt(), x.kind ?? 'refund.succeeded', x.intent ?? p.id, x.refund ?? refundId,
      x.ref ?? p.ref, x.amount ?? 1000, x.currency ?? 'TND', new Date()])).rows[0] as { outcome: string; refund: string | null; refund_state: string | null; intent_state: string | null };
  const refund = async (id: string) => (await owner.query('select * from payments.refund where id = $1', [id])).rows[0];
  const receipts = async (intentId: string) =>
    (await owner.query('select * from payments.receipt where intent_id = $1 order by number', [intentId])).rows;
  const lastNumber = async (t = tenant) => Number((await owner.query('select coalesce(max(number), 0) as n from payments.receipt where tenant_id = $1', [t])).rows[0].n);
  /** A payment the provider charged (succeeded). */
  const paid = async (caseId = randomUUID()) => {
    const p = await atProvider(caseId);
    assert.equal((await apply(p.id, p.ref)).outcome, 'applied');
    return p;
  };

  it('week 4 (P8-F2): every charge has its receipt, written with it and numbered without gaps per institution; a rolled-back payment takes no number', async () => {
    const before = await lastNumber();
    // A success that is rolled back (the transaction fails after it): no receipt, no number used.
    const q = await atProvider();
    await app.query('begin');
    await app.query(SETTINGS, settings(PROVIDER));
    assert.equal((await app.query(APPLY, applyArgs(q.id, q.ref))).rows[0].outcome, 'applied');
    await app.query('rollback');
    assert.equal((await receipts(q.id)).length, 0);
    const p = await paid();
    const [r] = await receipts(p.id);
    assert.equal(Number(r.number), before + 1, 'the next number: the rolled-back payment took none');
    const i = await intent(p.id);
    assert.deepEqual([r.kind, r.intent_reference, Number(r.amount), r.currency, r.payer_id, r.case_id, r.fee_code, r.provider_ref, r.mode, r.second_charge,
      r.refund_id, r.refers_to], ['payment', i.reference, 2500, 'TND', citizen.person, p.caseId, FEE, p.ref, 'simulated', false, null, null]);
    assert.equal(r.moved_at.getTime(), i.paid_at.getTime());
    // q's success, applied now, takes the number after.
    assert.equal((await apply(q.id, q.ref)).outcome, 'applied');
    assert.equal(Number((await receipts(q.id))[0].number), before + 2);
    // A success reported again changes nothing: still one receipt.
    assert.equal((await apply(p.id, p.ref)).outcome, 'no-change');
    assert.equal((await receipts(p.id)).length, 1);
    // Another institution numbers its own receipts from 1.
    const t2 = randomUUID();
    const c = randomUUID();
    const o = (await as(app, citizen, CREATE, [c, t2, office, 'CT-TN-CIV-BIRTH-EXTRACT', '0.1.0', FEE, 2500, 'TND', 'simulated-card', 'simulated', randomUUID(), digest(c, FEE), 1800])).rows[0];
    assert.equal((await apply(o.id, payRef())).outcome, 'applied');
    assert.equal(Number((await receipts(o.id))[0].number), 1);
    // Append-only, even for the owner; the application role writes none directly.
    assert.equal((await failure(owner.query('update payments.receipt set amount = 1 where id = $1', [r.id]))).code, '55000');
    assert.equal((await failure(owner.query('delete from payments.receipt where id = $1', [r.id]))).code, '55000');
    assert.equal((await failure(as(app, citizen, 'insert into payments.receipt_book values ($1, 99)', [randomUUID()]))).code, '42501');
  });

  it('week 4 (P8-F2): the payer reads their receipts; staff only for the case the API authorised in their institution', async () => {
    const p = await paid();
    const [r] = await receipts(p.id);
    const read = async (who: Who, authorised = '') => {
      await app.query('begin');
      try {
        await app.query(`${SETTINGS}, set_config('app.payments_case', $3, true)`, [...settings(who), authorised]);
        return (await app.query('select id from payments.receipt where id = $1', [r.id])).rowCount;
      } finally {
        await app.query('rollback');
      }
    };
    assert.equal(await read(citizen), 1);
    assert.equal(await read(other), 0);
    assert.equal(await read(other, p.caseId), 0);
    assert.equal(await read(staff, p.caseId), 1);
    assert.equal(await read(staff), 0);
    assert.equal(await read(staff, randomUUID()), 0);
    assert.equal(await read({ person: staff.person, tenant: randomUUID() }, p.caseId), 0);
    // Staff find the case of a receipt, payment or refund of their own institution, nothing else; citizens cannot ask.
    const caseOf = async (who: Who, kind: string, id: string) => (await as(app, who, 'select case_id, requested_by from payments.staff_case_of($1, $2)', [kind, id])).rows;
    assert.deepEqual(await caseOf(staff, 'receipt', r.id), [{ case_id: p.caseId, requested_by: null }]);
    assert.deepEqual(await caseOf(staff, 'intent', p.id), [{ case_id: p.caseId, requested_by: null }]);
    assert.deepEqual(await caseOf({ person: staff.person, tenant: randomUUID() }, 'receipt', r.id), []);
    assert.equal((await failure(caseOf(citizen, 'receipt', r.id))).code, '42501');
    assert.equal((await failure(caseOf(staff, 'case', r.id))).code, '22023');
  });

  it('week 4 (P8-F3): above the threshold a refund waits for a second member of staff, never the one who asked (four eyes); the provider\'s webhook settles it with a receipt', async () => {
    const p = await paid();
    const key = randomUUID();
    const r = await request(staff, p, { key });
    assert.deepEqual([r.created, r.state], [true, 'awaiting-approval']);
    assert.match((await refund(r.id)).reference, /^RFD-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal((await intent(p.id)).state, 'succeeded', 'nothing moves until it is approved');
    // The same key and request: the same refund. The same key with another request: refused.
    assert.deepEqual(await request(staff, p, { key }), { id: r.id, created: false, state: 'awaiting-approval' });
    assert.equal((await failure(request(staff, p, { key, amount: 999 }))).code, 'P8001');
    // One open refund per payment.
    assert.equal((await failure(request(staffB, p))).code, 'P8005');
    // Four eyes: the person who asked cannot approve or reject it.
    assert.equal((await failure(decide(staff, p.caseId, r.id, true))).code, '42501');
    assert.equal((await failure(decide(staff, p.caseId, r.id, false))).code, '42501');
    assert.deepEqual(await decide(staffB, p.caseId, r.id, true), { state: 'approved', version: 2 });
    assert.equal((await failure(decide(staffB, p.caseId, r.id, true))).code, '55000', 'decided once');
    assert.equal((await intent(p.id)).state, 'refund-pending');
    const row = await refund(r.id);
    assert.deepEqual([row.requested_by, row.decided_by, row.needs_approval], [staff.person, staffB.person, true]);
    // The system sends it; staff and citizens cannot.
    const toSend = (await as(app, PROVIDER, 'select refund, intent, provider, provider_ref, amount::int as amount, currency from payments.refunds_to_send($1, 10)', [r.id])).rows;
    assert.deepEqual(toSend, [{ refund: r.id, intent: p.id, provider: 'simulated-card', provider_ref: p.ref, amount: 1000, currency: 'TND' }]);
    assert.equal((await failure(as(app, staff, 'select * from payments.refunds_to_send(null, 10)'))).code, '42501');
    const rfdRef = `rfd_${randomUUID().replace(/-/g, '')}`;
    assert.deepEqual(await sent(r.id, rfdRef), { outcome: 'sent', refund_state: 'pending' });
    assert.deepEqual(await sent(r.id, rfdRef), { outcome: 'no-change', refund_state: 'pending' });
    assert.equal((await failure(sent(r.id))).code, '22023', 'another reference for the same refund');
    // The provider confirms: partly refunded, with a refund receipt that refers to the payment's.
    const event = evt();
    assert.deepEqual(await refundEvent(p, r.id, { event }), { outcome: 'applied', refund: r.id, refund_state: 'succeeded', intent_state: 'partially-refunded' });
    assert.equal(Number((await intent(p.id)).refunded_amount), 1000);
    const [pay, back] = await receipts(p.id);
    assert.deepEqual([back.kind, Number(back.amount), back.refund_id, back.refers_to, back.refund_reference, Number(back.number) > Number(pay.number)],
      ['refund', 1000, r.id, pay.id, row.reference, true]);
    assert.deepEqual(await refundEvent(p, r.id, { event }), { outcome: 'duplicate-event', refund: r.id, refund_state: 'succeeded', intent_state: 'partially-refunded' });
    assert.equal((await refundEvent(p, r.id)).outcome, 'no-change');
    assert.equal((await receipts(p.id)).length, 2);
    // Up to the threshold, no second person: approved at once. Its failure puts the payment back where it was.
    const r2 = await request(staff, p, { amount: 1500, above: 1500 });
    assert.equal(r2.state, 'approved');
    assert.equal((await refund(r2.id)).needs_approval, false);
    assert.equal((await intent(p.id)).state, 'refund-pending');
    await sent(r2.id);
    assert.deepEqual(await refundEvent(p, r2.id, { kind: 'refund.failed', amount: 1500 }), { outcome: 'applied', refund: r2.id, refund_state: 'failed', intent_state: 'partially-refunded' });
    assert.equal((await receipts(p.id)).length, 2, 'no receipt for a refund that failed');
    // Never more than what is left; all of it: refunded; then nothing more.
    assert.equal((await failure(request(staff, p, { amount: 1501 }))).code, 'P8006');
    const r3 = await request(staff, p, { amount: 1500 });
    await decide(staffB, p.caseId, r3.id, true);
    // The webhook before the provider's answer reached the API: applied; the answer then only records its reference.
    assert.equal((await refundEvent(p, r3.id, { amount: 1500 })).intent_state, 'refunded');
    assert.deepEqual(await sent(r3.id), { outcome: 'recorded', refund_state: 'succeeded' });
    const i = await intent(p.id);
    assert.deepEqual([i.state, Number(i.refunded_amount)], ['refunded', 2500]);
    assert.equal((await failure(request(staff, p, { amount: 1 }))).code, '55000');
    assert.equal((await failure(create(citizen, p.caseId, randomUUID()))).code, 'P8002', 'a refunded fee is not paid again (proposed default, Q8-5)');
    assert.deepEqual((await history(p.id)).slice(3).map((e) => [e.kind, e.state, e.amount]), [
      ['refund-requested', 'succeeded', 1000], ['refund-approved', 'refund-pending', 1000], ['refund-sent', 'refund-pending', 1000],
      ['refund-succeeded', 'partially-refunded', 1000], ['no-change', 'partially-refunded', 1000],
      ['refund-requested', 'refund-pending', 1500], ['refund-sent', 'refund-pending', 1500], ['refund-failed', 'partially-refunded', 1500],
      ['refund-requested', 'partially-refunded', 1500], ['refund-approved', 'refund-pending', 1500], ['refund-succeeded', 'refunded', 1500]]);
    assert.deepEqual((await outbox(p.id)).slice(3), ['payment.refund-requested', 'payment.refund-approved', 'payment.refund-sent', 'payment.refund-succeeded',
      'payment.refund-requested', 'payment.refund-sent', 'payment.refund-failed', 'payment.refund-requested', 'payment.refund-approved', 'payment.refund-succeeded']);
    const payload = (await owner.query("select payload from payments.outbox where intent_id = $1 and event_type = 'payment.refund-succeeded' order by seq limit 1", [p.id])).rows[0].payload;
    assert.deepEqual([payload.refundId, payload.refundAmount, payload.refundReference, payload.refundState, payload.amount], [r.id, 1000, row.reference, 'succeeded', 2500]);
    assert.equal(payload.requestedBy, undefined, 'no staff identity in the outbox');
  });

  it('week 4 (P8-F3, P8-AC1): a second charge is refunded as one; its refund never counts as the fee\'s payment', async () => {
    const caseId = randomUUID();
    const a = await atProvider(caseId);
    await expire(a.id);
    assert.equal((await answer(a.id, { state: 'expired', ref: a.ref })).outcome, 'applied');
    const b = await atProvider(caseId);
    assert.equal((await apply(a.id, a.ref)).outcome, 'applied');
    assert.equal((await apply(b.id, b.ref)).outcome, 'duplicate-payment');
    assert.equal((await intent(b.id)).second_charge, true);
    assert.equal((await receipts(b.id))[0].second_charge, true, 'money the institution holds has its receipt');
    // The reason must fit the payment.
    assert.equal((await failure(request(staff, b, { reason: 'institution-decision', amount: 2500 }))).code, '22023');
    assert.equal((await failure(request(staff, a, { reason: 'second-charge', amount: 2500 }))).code, '22023');
    const r = await request(staff, b, { reason: 'second-charge', amount: 2500 });
    await decide(staffB, caseId, r.id, true);
    assert.equal((await intent(b.id)).state, 'refund-pending');
    await sent(r.id);
    assert.equal((await refundEvent(b, r.id, { amount: 2500 })).intent_state, 'refunded');
    // The fee is still paid once, by a; b, refunded, is still a second charge.
    const rows = (await owner.query('select id, state, second_charge from payments.payment_intent where case_id = $1 order by created_at', [caseId])).rows;
    assert.deepEqual(rows, [{ id: a.id, state: 'succeeded', second_charge: false }, { id: b.id, state: 'refunded', second_charge: true }]);
    assert.equal((await failure(create(citizen, caseId, randomUUID()))).code, 'P8002');
    assert.equal((await failure(owner.query('update payments.payment_intent set second_charge = false where id = $1', [b.id]))).code, '23505',
      'the paid-once index still holds');
  });

  it('week 4 (P8-F3): staff only, for the case the API authorised, in their institution; rejected refunds; what the provider cannot know of is refused', async () => {
    const p = await paid();
    assert.equal((await failure(request(citizen, p))).code, '42501');
    assert.equal((await failure(asStaff(staff, '', REQUEST, [p.id, 1000, 'institution-decision', randomUUID(), refundDigest(p.id, 1000, 'institution-decision'), 0]))).code, '42704');
    assert.equal((await failure(request({ person: staff.person, tenant: randomUUID() }, p))).code, '42704');
    for (const bad of [{ amount: 0 }, { amount: 10000001 }, { reason: 'goodwill' }, { above: -1 }]) {
      assert.equal((await failure(request(staff, p, bad))).code, '22023', JSON.stringify(bad));
    }
    const r = await request(staff, p);
    assert.equal((await failure(decide(staffB, randomUUID(), r.id, true))).code, '42704', 'not the case the API authorised');
    assert.equal((await failure(decide({ person: staffB.person, tenant: randomUUID() }, p.caseId, r.id, true))).code, '42704');
    assert.deepEqual((await as(app, staffB, 'select case_id, requested_by from payments.staff_case_of($1, $2)', ['refund', r.id])).rows,
      [{ case_id: p.caseId, requested_by: staff.person }]);
    assert.equal((await decide(staffB, p.caseId, r.id, false)).state, 'rejected');
    assert.equal((await intent(p.id)).state, 'succeeded');
    // The provider names a refund that was never sent, or one of another payment: nothing recorded.
    const n = (await owner.query('select count(*)::int as n from payments.payment_event where intent_id = $1', [p.id])).rows[0].n;
    assert.equal((await refundEvent(p, r.id)).outcome, 'unknown-refund');
    assert.equal((await refundEvent(p, randomUUID())).outcome, 'unknown-refund');
    const q = await paid();
    assert.equal((await refundEvent(q, r.id)).outcome, 'unknown-refund');
    assert.equal((await refundEvent(p, r.id, { ref: q.ref })).outcome, 'unknown-refund');
    assert.equal((await owner.query('select count(*)::int as n from payments.payment_event where intent_id = $1', [p.id])).rows[0].n, n);
    // A refund webhook is for the provider only; inputs are checked; a payment event is not a refund event.
    assert.equal((await failure(refundEvent(p, r.id, {}, staff))).code, '42501');
    assert.equal((await failure(refundEvent(p, r.id, { kind: 'payment.succeeded' }))).code, '22023');
    assert.equal((await failure(refundEvent(p, r.id, { event: '4111111111111111' }))).code, '22023');
    // Another amount than the refund's: recorded, refused, nothing moves.
    const r2 = await request(staff, p, { above: 5000 });
    await sent(r2.id);
    assert.equal((await refundEvent(p, r2.id, { amount: 999 })).outcome, 'amount-mismatch');
    assert.deepEqual([(await refund(r2.id)).state, (await intent(p.id)).state], ['pending', 'refund-pending']);
    // The provider refused the refund outright (its answer to the API): failed, and the payment back where it was.
    const q2 = await request(staff, q, { above: 5000 });
    assert.deepEqual((await as(app, PROVIDER, 'select outcome, refund_state from payments.refund_refused($1)', [q2.id])).rows[0], { outcome: 'refused', refund_state: 'failed' });
    assert.equal((await intent(q.id)).state, 'succeeded');
    assert.equal((await failure(as(app, staff, 'select * from payments.refund_refused($1)', [q2.id]))).code, '42501');
    // Four eyes holds even for the owner; staff change nothing directly.
    assert.equal((await failure(owner.query('update payments.refund set decided_by = requested_by, decided_at = now() where id = $1', [r.id]))).code, '23514');
    assert.equal((await failure(asStaff(staff, p.caseId, "update payments.refund set state = 'succeeded' where id = $1", [r2.id]))).code, '42501');
    // The payer sees their refunds through their payment; another citizen does not.
    assert.equal((await as(app, citizen, 'select id from payments.refund where intent_id = $1', [p.id])).rowCount, 2);
    assert.equal((await as(app, other, 'select id from payments.refund where intent_id = $1', [p.id])).rowCount, 0);
  });

  it('week 4 (P8-F3): ten concurrent refund requests of one payment with different keys make exactly one; the others are refused (P8005)', async () => {
    const p = await paid();
    const clients = await connect(10);
    try {
      const who = clients.map((_, k) => (k % 2 ? staff : staffB));
      await Promise.all(clients.map(async (c, k) => { await c.query('begin'); await c.query(`${SETTINGS}, set_config('app.payments_case', $3, true)`, [...settings(who[k]!), p.caseId]); }));
      const results = await Promise.allSettled(clients.map((c) => c.query(REQUEST, [p.id, 1000, 'institution-decision', randomUUID(), refundDigest(p.id, 1000, 'institution-decision'), 0]).then(
        async (r) => { await c.query('commit'); return r; }, async (e) => { await c.query('rollback'); throw e; })));
      assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
      assert.deepEqual([...new Set(results.filter((x) => x.status === 'rejected').map((x) => ((x as PromiseRejectedResult).reason as { code: string }).code))], ['P8005']);
      assert.equal((await owner.query('select count(*)::int as n from payments.refund where intent_id = $1', [p.id])).rows[0].n, 1);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });
});
