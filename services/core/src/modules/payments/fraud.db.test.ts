import { readdirSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

/**
 * Phase 8 week 6: fraud alerts (P8-SEC4; migration 1767571200000). The check counts payment attempts and the provider's
 * declines over a window, per person at an institution and per institution, and records a signal above a threshold
 * (PROPOSED pending Q8-8) with the attempts it counted (the latest 50); one signal per rule and subject per window;
 * a person is never counted across institutions; replicas checking at once record a signal once; for the system only,
 * its input checked; append-only; read by an institution's finance staff once the API has authorised them (row-level
 * security), as the application role. The role is reached with SET ROLE and never altered here (an ALTER ROLE racing
 * another test's fails). Each test uses a provider of its own, so that the checks of one never count another's attempts.
 * Synthetic data only; no provider is called. Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const FEE = 'SYNTHETIC-FEE';
const HIGH = 100_000;

interface Who { person: string; tenant?: string }
interface Hit { signal: string; rule: string; tenant_id: string; observed: number; threshold: number }

const SYSTEM: Who = { person: '' };
const code = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Thresholds high enough to stay quiet, except those given; a window of an hour. */
const limits = (x: Record<string, number> = {}): Record<string, number> => ({
  window: 3600, 'attempts-per-person': HIGH, 'declines-per-person': HIGH, 'attempts-per-institution': HIGH, 'declines-per-institution': HIGH, ...x,
});
let providers = 0;
const provider = () => `sim-fraud-${++providers}`;

describe('payments fraud alerts (Phase 8 week 6, P8-SEC4)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let dbUrl = '';
  let db: Client;

  /** One transaction as the application role (row-level security applies), with the request's settings. */
  const as = async (who: Who, sql: string, params: unknown[] = [], ledger = '', c: Client = db) => {
    await c.query('begin');
    try {
      await c.query('set local role civora_core_app');
      await c.query("select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.payments_ledger', $3, true)",
        [who.person, who.tenant ?? '', ledger]);
      const r = await c.query(sql, params);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback');
      throw e;
    }
  };
  const CHECK = 'select signal, rule, tenant_id, observed, threshold from payments.fraud_check($1, $2, $3)';
  /** The check for the system, as the core's timer runs it; the window ends a second from now unless `now`. */
  const check = async (p: string, l = limits(), now?: Date): Promise<Hit[]> =>
    (await as(SYSTEM, CHECK, [p, now ?? new Date(Date.now() + 1000), JSON.stringify(l)])).rows as Hit[];
  const dbNow = async (): Promise<number> => ((await db.query('select now() as n')).rows[0].n as Date).getTime();

  /** An attempt the person started at the institution (created), its start moved back to `startedAt` if given. */
  const attempt = async (p: string, tenant: string, payer: string, startedAt?: Date): Promise<string> => {
    const caseId = randomUUID();
    const id = (await as({ person: payer }, 'select id from payments.create_intent($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)',
      [caseId, tenant, randomUUID(), 'CT-TN-CIV-BIRTH-EXTRACT', '0.1.0', FEE, 2500, 'TND', p, 'simulated', randomUUID(), sha(`${caseId}\n${FEE}`), 1800]))
      .rows[0].id as string;
    if (startedAt) await db.query('update payments.payment_intent set created_at = $2 where id = $1', [id, startedAt]);
    return id;
  };
  /** An attempt at the provider that the provider declined (its webhook, recorded now). */
  const declined = async (p: string, tenant: string, payer: string): Promise<string> => {
    const id = await attempt(p, tenant, payer);
    const ref = `pay_${randomUUID().replace(/-/g, '')}`;
    await as({ person: payer }, 'select payments.set_redirect($1, $2, $3)', [id, ref, `https://sim-psp.example.invalid/pay/${ref}`]);
    const out = (await as(SYSTEM, 'select outcome from payments.apply_provider_event($1, $2, $3, $4, $5, $6, $7, $8)',
      [p, `evt_${randomUUID().replace(/-/g, '')}`, 'payment.failed', id, ref, 2500, 'TND', new Date()])).rows[0].outcome;
    assert.equal(out, 'applied');
    return id;
  };
  const signal = async (id: string) => (await db.query('select * from payments.fraud_signal where id = $1', [id])).rows[0];
  const counted = async (id: string) => (await db.query(
    'select intent_id, reference, case_id, state from payments.fraud_signal_payment where signal_id = $1 order by started_at desc, intent_id', [id])).rows;
  const short = (h: Hit[]) => h.map((x) => [x.rule, x.tenant_id, x.observed, x.threshold]);

  before(async () => {
    dbName = `payments_fraud_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`create database ${dbName}`);
      // The migrations grant to the application role, which exists once for the whole server: created here if missing,
      // never altered (two ALTER ROLE statements on one role at the same time fail one of them).
      try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    } finally {
      await admin.end();
    }
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' });
    db = new Client({ connectionString: dbUrl });
    await db.connect();
  });
  after(async () => {
    await db?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
    await admin.end();
  });

  it('attempts per person above the threshold: one signal, with the attempts it counted; at the threshold, none', async () => {
    const p = provider();
    const [a, x, y, z] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const xs = [await attempt(p, a, x), await attempt(p, a, x), await attempt(p, a, x)];
    await attempt(p, a, y);
    await attempt(p, a, z);
    await attempt(p, a, z);
    const hits = await check(p, limits({ 'attempts-per-person': 2 }));
    assert.deepEqual(short(hits), [['attempts-per-person', a, 3, 2]]);
    const s = await signal(hits[0]!.signal);
    assert.deepEqual([s.tenant_id, s.provider, s.rule, s.payer_id, s.observed, s.threshold], [a, p, 'attempts-per-person', x, 3, 2]);
    assert.equal((s.window_end as Date).getTime() - (s.window_start as Date).getTime(), 3600_000);
    const rows = await counted(s.id);
    assert.deepEqual(rows.map((r) => r.intent_id).sort(), [...xs].sort());
    for (const r of rows) {
      assert.match(r.reference, /^PAY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
      assert.equal(r.state, 'created');
    }
    // The institution's six attempts: above 5, not above 6.
    assert.deepEqual(short(await check(p, limits({ 'attempts-per-institution': 6 }))), []);
    const inst = await check(p, limits({ 'attempts-per-institution': 5 }));
    assert.deepEqual(short(inst), [['attempts-per-institution', a, 6, 5]]);
    assert.equal((await signal(inst[0]!.signal)).payer_id, null);
    assert.equal((await counted(inst[0]!.signal)).length, 6);
  });

  it('a signal keeps the latest 50 attempts it counted', async () => {
    const p = provider();
    const [a, x] = [randomUUID(), randomUUID()];
    const t = await dbNow();
    const oldest = [await attempt(p, a, x, new Date(t - 120_000)), await attempt(p, a, x, new Date(t - 110_000))];
    for (let i = 0; i < 50; i++) await attempt(p, a, x);
    const hits = await check(p, limits({ 'attempts-per-person': 51 }));
    assert.deepEqual(short(hits), [['attempts-per-person', a, 52, 51]]);
    const rows = await counted(hits[0]!.signal);
    assert.equal(rows.length, 50);
    for (const id of oldest) assert.ok(!rows.some((r) => r.intent_id === id), 'the two oldest attempts are not kept');
  });

  it('a person is counted at each institution apart: never across institutions, never shown to another', async () => {
    const p = provider();
    const [a, b, v] = [randomUUID(), randomUUID(), randomUUID()];
    const atA = [await attempt(p, a, v), await attempt(p, a, v)];
    const atB = [await attempt(p, b, v), await attempt(p, b, v)];
    assert.deepEqual(short(await check(p, limits({ 'attempts-per-person': 2 }))), [], 'four attempts in all, two at each');
    const hits = await check(p, limits({ 'attempts-per-person': 1 }));
    assert.deepEqual(short(hits).sort(), [['attempts-per-person', a, 2, 1], ['attempts-per-person', b, 2, 1]].sort());
    for (const h of hits) {
      const ids = (await counted(h.signal)).map((r) => r.intent_id).sort();
      assert.deepEqual(ids, [...(h.tenant_id === a ? atA : atB)].sort());
    }
  });

  it('declines per person and per institution: the attempts the provider declined in the window, and nothing else', async () => {
    const p = provider();
    const [a, u, w] = [randomUUID(), randomUUID(), randomUUID()];
    const us = [await declined(p, a, u), await declined(p, a, u), await declined(p, a, u)];
    await attempt(p, a, u);  // started, not declined
    await declined(p, a, w);
    assert.deepEqual(short(await check(p, limits({ 'declines-per-person': 3 }))), []);
    const hits = await check(p, limits({ 'declines-per-person': 2, 'declines-per-institution': 3 }));
    assert.deepEqual(short(hits), [['declines-per-person', a, 3, 2], ['declines-per-institution', a, 4, 3]]);
    const rows = await counted(hits[0]!.signal);
    assert.deepEqual(rows.map((r) => r.intent_id).sort(), [...us].sort());
    assert.ok(rows.every((r) => r.state === 'failed'));
    assert.equal((await counted(hits[1]!.signal)).length, 4);
  });

  it('one signal per rule and subject per window; the next once the last one\'s window has passed', async () => {
    const p = provider();
    const [a, x] = [randomUUID(), randomUUID()];
    const t = await dbNow();
    const ago = (s: number) => new Date(t - s * 1000);
    await attempt(p, a, x, ago(1000));
    await attempt(p, a, x, ago(990));
    await attempt(p, a, x, ago(450));
    await attempt(p, a, x, ago(440));
    const l = limits({ window: 300, 'attempts-per-person': 1 });
    const first = await check(p, l, ago(900));  // (t-1200, t-900]: the first two
    assert.deepEqual(short(first), [['attempts-per-person', a, 2, 1]]);
    assert.deepEqual(short(await check(p, l, ago(850))), [], 'the same attempts, the last signal\'s window not passed');
    assert.deepEqual(short(await check(p, l, ago(700))), [], '(t-1000, t-700]: one attempt, not above the threshold');
    const next = await check(p, l, ago(400));   // (t-700, t-400]: the last two; the first window ended at t-900
    assert.deepEqual(short(next), [['attempts-per-person', a, 2, 1]]);
    assert.notEqual(next[0]!.signal, first[0]!.signal);
    // Another rule on the same attempts is not held back by this one.
    assert.deepEqual(short(await check(p, limits({ window: 300, 'attempts-per-institution': 1 }), ago(400))), [['attempts-per-institution', a, 2, 1]]);
  });

  it('two instances checking at once record a signal once (the second waits for the first, then finds it)', async () => {
    const p = provider();
    const [a, x] = [randomUUID(), randomUUID()];
    await attempt(p, a, x);
    await attempt(p, a, x);
    const l = JSON.stringify(limits({ 'attempts-per-person': 1 }));
    const end = new Date(Date.now() + 1000);
    const c1 = new Client({ connectionString: dbUrl });
    const c2 = new Client({ connectionString: dbUrl });
    await c1.connect();
    await c2.connect();
    try {
      const pid2 = (await c2.query('select pg_backend_pid() as pid')).rows[0].pid;
      await c1.query('begin');
      await c1.query('set local role civora_core_app');
      const r1 = (await c1.query(CHECK, [p, end, l])).rows;
      const second = as(SYSTEM, CHECK, [p, end, l], '', c2);
      let waited = false;
      for (let i = 0; i < 50 && !waited; i++) {
        await sleep(100);
        waited = (await db.query("select 1 from pg_stat_activity where pid = $1 and wait_event_type = 'Lock' and wait_event = 'advisory'", [pid2])).rowCount === 1;
      }
      await c1.query('commit');
      const r2 = (await second).rows;
      assert.ok(waited, 'the second check waited for the first');
      assert.deepEqual([r1.length, r2.length], [1, 0]);
      assert.equal((await db.query('select count(*)::int as n from payments.fraud_signal where provider = $1', [p])).rows[0].n, 1);
    } finally {
      await c1.end();
      await c2.end();
    }
  });

  it('the check is for the system, and its input is checked', async () => {
    const p = provider();
    const ok = limits();
    const run = (who: Who, args: unknown[]) => code(as(who, CHECK, args));
    const soon = () => new Date(Date.now() + 1000);
    assert.equal(await run({ person: randomUUID() }, [p, soon(), JSON.stringify(ok)]), '42501');
    assert.equal(await run({ person: randomUUID(), tenant: randomUUID() }, [p, soon(), JSON.stringify(ok)]), '42501');
    assert.equal(await run({ person: '', tenant: randomUUID() }, [p, soon(), JSON.stringify(ok)]), '42501');
    assert.equal(await run(SYSTEM, [p, soon(), JSON.stringify(ok)]), 'ok');
    const bad: [string, unknown[]][] = [
      ['no provider', [null, soon(), JSON.stringify(ok)]],
      ['a provider not of its form', ['Sim Card', soon(), JSON.stringify(ok)]],
      ['no end', [p, null, JSON.stringify(ok)]],
      ['an end two days ago', [p, new Date(Date.now() - 2 * 86_400_000), JSON.stringify(ok)]],
      ['an end ten minutes ahead', [p, new Date(Date.now() + 600_000), JSON.stringify(ok)]],
      ['no limits', [p, soon(), null]],
      ['limits not an object', [p, soon(), JSON.stringify([ok])]],
      ['a threshold missing', [p, soon(), JSON.stringify({ ...ok, 'declines-per-person': undefined })]],
      ['a key of no rule', [p, soon(), JSON.stringify({ ...ok, 'attempts-per-card': 5 })]],
      ['a window below 300 s', [p, soon(), JSON.stringify({ ...ok, window: 299 })]],
      ['a window above a day', [p, soon(), JSON.stringify({ ...ok, window: 86_401 })]],
      ['a window as a string', [p, soon(), JSON.stringify({ ...ok, window: '3600' })]],
      ['a threshold of 0', [p, soon(), JSON.stringify({ ...ok, 'attempts-per-person': 0 })]],
      ['a threshold above 100000', [p, soon(), JSON.stringify({ ...ok, 'attempts-per-person': 100_001 })]],
      ['a threshold not whole', [p, soon(), JSON.stringify({ ...ok, 'attempts-per-person': 1.5 })]],
      ['a negative threshold', [p, soon(), JSON.stringify({ ...ok, 'attempts-per-person': -1 })]],
      ['a threshold as a string', [p, soon(), JSON.stringify({ ...ok, 'attempts-per-person': '10' })]],
    ];
    for (const [what, args] of bad) assert.equal(await run(SYSTEM, args), '22023', what);
    // Nobody but the application role may run it.
    const acl = (await db.query("select proacl::text[] as acl from pg_proc where proname = 'fraud_check'")).rows[0].acl as string[];
    assert.ok(!acl.some((e) => e.startsWith('=')), `not granted to PUBLIC: ${acl.join(' ')}`);
    assert.ok(acl.some((e) => e.startsWith('civora_core_app=X')), acl.join(' '));
  });

  it('finance staff read their institution\'s signals once the API authorised them; nobody else, and nobody writes them', async () => {
    const p = provider();
    const [a, b, x, y] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await attempt(p, a, x);
    await attempt(p, a, x);
    await attempt(p, b, y);
    await attempt(p, b, y);
    const hits = await check(p, limits({ 'attempts-per-person': 1 }));
    assert.equal(hits.length, 2);
    const ofA = hits.find((h) => h.tenant_id === a)!.signal;
    const staffA: Who = { person: randomUUID(), tenant: a };
    const SEE = 'select id from payments.fraud_signal where provider = $1 order by id';
    const SEE_PAYMENTS = 'select p.signal_id from payments.fraud_signal_payment p join payments.fraud_signal s on s.id = p.signal_id where s.provider = $1';
    const seen = async (who: Who, ledger: string) => (await as(who, SEE, [p], ledger)).rows.map((r) => r.id);
    const seenPayments = async (who: Who, ledger: string) => new Set((await as(who, SEE_PAYMENTS, [p], ledger)).rows.map((r) => r.signal_id));
    assert.deepEqual(await seen(staffA, a), [ofA]);
    assert.deepEqual([...await seenPayments(staffA, a)], [ofA]);
    assert.deepEqual(await seen(staffA, ''), [], 'not authorised by the API');
    assert.deepEqual([...await seenPayments(staffA, '')], []);
    assert.deepEqual(await seen(staffA, b), [], 'another institution\'s ledger');
    assert.deepEqual(await seen({ person: randomUUID() }, a), [], 'a citizen');
    assert.deepEqual(await seen({ person: '', tenant: a }, a), [], 'no person');
    // The application role reads; only the check writes.
    const row = await signal(ofA);
    assert.equal(await code(as(staffA, `insert into payments.fraud_signal (tenant_id, provider, rule, payer_id, window_start, window_end, observed, threshold, created_at)
      values ($1, $2, 'attempts-per-institution', null, now() - interval '1 hour', now(), 9, 1, now())`, [a, p], a)), '42501');
    assert.equal(await code(as(staffA, 'update payments.fraud_signal set observed = 1 where id = $1', [ofA], a)), '42501');
    assert.equal(await code(as(staffA, 'delete from payments.fraud_signal_payment where signal_id = $1', [ofA], a)), '42501');
    assert.equal((await signal(ofA)).observed, row.observed);
  });

  it('signals and their attempts are append-only, for their owner too', async () => {
    const p = provider();
    const [a, x] = [randomUUID(), randomUUID()];
    await attempt(p, a, x);
    await attempt(p, a, x);
    const [h] = await check(p, limits({ 'attempts-per-person': 1 }));
    assert.ok(h);
    assert.equal(await code(db.query('update payments.fraud_signal set observed = 99 where id = $1', [h.signal])), '55000');
    assert.equal(await code(db.query('delete from payments.fraud_signal where id = $1', [h.signal])), '55000');
    assert.equal(await code(db.query('truncate payments.fraud_signal cascade')), '55000');
    assert.equal(await code(db.query("update payments.fraud_signal_payment set state = 'succeeded' where signal_id = $1", [h.signal])), '55000');
    assert.equal(await code(db.query('delete from payments.fraud_signal_payment where signal_id = $1', [h.signal])), '55000');
    assert.equal(await code(db.query('truncate payments.fraud_signal_payment')), '55000');
    assert.equal((await counted(h.signal)).length, 2);
  });

  it('the down migration refuses while signals exist', () => {
    // Later migrations (Phase 9 onwards) are reverted first; then this one must refuse.
    const steps = readdirSync(resolve(root, 'migrations')).filter((f) => f.endsWith('.sql') && f >= '1767571200000_payments-fraud-signals.sql').length;
    assert.throws(() => execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['down', String(steps), '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations'],
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' }), /fraud signals exist/);
  });
});
