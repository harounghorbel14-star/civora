import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';

/**
 * Phase 8 week 5: reconciliation with the provider's settlement (P8-D4, P8-DB4, P8-T3, P8-AC2; migration
 * 1767398400000) as the least-privilege application role. Each kind of difference; what reconciliation applies (the
 * provider's word that was missing and agrees) and what it leaves for a person; a line that comes a day late; the
 * schedule reconciles a day once; row-level security on the institution and the API's authorisation; append-only;
 * and randomized files with injected differences, every one of which must be found and nothing else (P8-AC2).
 * Synthetic data only; no provider is called here. Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const FEE = 'SYNTHETIC-FEE';
const PROVIDER_NAME = 'simulated-card';

interface Who { person: string; tenant?: string }
interface Inst { tenant: string; office: string; staff: Who; staffB: Who }
interface Paid { id: string; ref: string; caseId: string }
interface Line { providerRef: string; intentId: string; kind: 'payment' | 'refund'; refundId?: string; amount: number; currency: string; settledOn: string }
interface Run { batch: string; outcome: string; state: string; differences: number; open_differences: number; kinds: Record<string, number>; cancelled: string[] }

const SETTINGS = "select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true)";
const settings = (w: Who) => [w.person, w.tenant ?? ''];
const failure = async (p: Promise<unknown>): Promise<{ code: string }> => {
  try { await p; return { code: 'ok' }; } catch (e) { const x = e as { code?: string }; return { code: x.code ?? String(e) }; }
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const at = (d: string, hms: string) => new Date(`${d}T${hms}Z`);
const payRef = () => `pay_${randomUUID().replace(/-/g, '')}`;
const evt = () => `evt_${randomUUID().replace(/-/g, '')}`;

/** A small seeded generator, so that a failing random file can be run again (mulberry32). */
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('payments reconciliation (Phase 8 week 5, P8-D4, P8-DB4, P8-T3, P8-AC2)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName: string;
  let appUrl = '';
  let app: Client;
  let owner: Client;
  const citizen: Who = { person: randomUUID() };
  const SYSTEM: Who = { person: '' };
  const D1 = day(-1);
  const D2 = day(-2);

  const as = async (c: Client, who: Who, sql: string, params: unknown[] = [], extra?: [string, string]) => {
    await c.query('begin');
    try {
      await c.query(SETTINGS, settings(who));
      if (extra) await c.query('select set_config($1, $2, true)', extra);
      const r = await c.query(sql, params);
      await c.query('commit');
      return r;
    } catch (e) {
      await c.query('rollback');
      throw e;
    }
  };
  const institution = (): Inst => {
    const tenant = randomUUID();
    return { tenant, office: randomUUID(), staff: { person: randomUUID(), tenant }, staffB: { person: randomUUID(), tenant } };
  };
  const CREATE = 'select id from payments.create_intent($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)';
  /** An intent the citizen started (created; the provider's answer not yet recorded). */
  const started = async (i: Inst, caseId = randomUUID(), amount = 2500): Promise<string> =>
    (await as(app, citizen, CREATE, [caseId, i.tenant, i.office, 'CT-TN-CIV-BIRTH-EXTRACT', '0.1.0', FEE, amount, 'TND', PROVIDER_NAME, 'simulated',
      randomUUID(), sha(`${caseId}\n${FEE}`), 1800])).rows[0].id;
  /** An intent at the provider (pending). */
  const atProvider = async (i: Inst, caseId = randomUUID(), amount = 2500): Promise<Paid> => {
    const id = await started(i, caseId, amount);
    const ref = payRef();
    await as(app, citizen, 'select payments.set_redirect($1, $2, $3)', [id, ref, `https://sim-psp.example.invalid/pay/${ref}`]);
    return { id, ref, caseId };
  };
  const APPLY = 'select outcome from payments.apply_provider_event($1, $2, $3, $4, $5, $6, $7, $8)';
  /** A payment the provider charged at `when` (its webhook's time), as CIVORA recorded it. */
  const paid = async (i: Inst, when: Date, amount = 2500, caseId = randomUUID()): Promise<Paid> => {
    const p = await atProvider(i, caseId, amount);
    assert.equal((await as(app, SYSTEM, APPLY, [PROVIDER_NAME, evt(), 'payment.succeeded', p.id, p.ref, amount, 'TND', when])).rows[0].outcome, 'applied');
    return p;
  };
  const refundDigest = (intentId: string, amount: number, reason: string) => sha(`${intentId}\n${amount}\n${reason}`);
  /** A refund staff asked for: approved at once (under the threshold) unless `approval`, then awaiting a second person. */
  const requested = async (i: Inst, p: Paid, amount = 1000, approval = false): Promise<string> => {
    await app.query('begin');
    try {
      await app.query(`${SETTINGS}, set_config('app.payments_case', $3, true)`, [...settings(i.staff), p.caseId]);
      const r = await app.query('select id from payments.request_refund($1, $2, $3, $4, $5, $6)',
        [p.id, amount, 'institution-decision', randomUUID(), refundDigest(p.id, amount, 'institution-decision'), approval ? 0 : 1_000_000]);
      await app.query('commit');
      return r.rows[0].id;
    } catch (e) {
      await app.query('rollback');
      throw e;
    }
  };
  /** A refund sent to the provider (pending), as the API's sender does. */
  const sentRefund = async (i: Inst, p: Paid, amount = 1000): Promise<string> => {
    const r = await requested(i, p, amount);
    assert.equal((await as(app, SYSTEM, 'select outcome from payments.refund_sent($1, $2)', [r, `rfd_${randomUUID().replace(/-/g, '')}`])).rows[0].outcome, 'sent');
    return r;
  };
  /** A refund the provider confirmed at `when` (its webhook's time). */
  const refunded = async (i: Inst, p: Paid, when: Date, amount = 1000): Promise<string> => {
    const r = await sentRefund(i, p, amount);
    const out = (await as(app, SYSTEM, 'select outcome from payments.apply_refund_event($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [PROVIDER_NAME, evt(), 'refund.succeeded', p.id, r, p.ref, amount, 'TND', when])).rows[0].outcome;
    assert.equal(out, 'applied');
    return r;
  };
  const payLine = (p: { id: string; ref: string }, on: string, amount = 2500, currency = 'TND'): Line =>
    ({ providerRef: p.ref, intentId: p.id, kind: 'payment', amount, currency, settledOn: on });
  const refundLine = (p: { id: string; ref: string }, refundId: string, on: string, amount = 1000, currency = 'TND'): Line =>
    ({ providerRef: p.ref, intentId: p.id, kind: 'refund', refundId, amount, currency, settledOn: on });
  const RECONCILE = 'select batch, outcome, state, differences, open_differences, kinds, cancelled from payments.reconcile($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)';
  type RunOpts = { source?: 'schedule' | 'staff'; by?: string | null; tz?: string; currency?: string; who?: Who; provider?: string; digest?: string; c?: Client };
  const reconcileArgs = (i: Inst, on: string, lines: unknown, x: RunOpts = {}) => {
    const source = x.source ?? 'staff';
    return [i.tenant, x.provider ?? PROVIDER_NAME, 'simulated', on, x.tz ?? 'UTC', x.currency ?? 'TND', JSON.stringify(lines),
      x.digest ?? sha(JSON.stringify(lines)), source, x.by !== undefined ? x.by : source === 'staff' ? i.staff.person : null];
  };
  const reconcile = async (i: Inst, on: string, lines: unknown, x: RunOpts = {}): Promise<Run> =>
    (await as(x.c ?? app, x.who ?? SYSTEM, RECONCILE, reconcileArgs(i, on, lines, x))).rows[0] as Run;
  const batch = async (id: string) => (await owner.query('select * from payments.reconciliation_batch where id = $1', [id])).rows[0];
  const differences = async (id: string) => (await owner.query(
    'select seq, kind, resolution, line_seq, intent_id, intent_reference, refund_id, refund_reference, provider_ref, expected_amount::int, found_amount::int, outcome ' +
    'from payments.reconciliation_difference where batch_id = $1 order by seq', [id])).rows;
  const intent = async (id: string) => (await owner.query('select * from payments.payment_intent where id = $1', [id])).rows[0];
  const refund = async (id: string) => (await owner.query('select * from payments.refund where id = $1', [id])).rows[0];

  before(async () => {
    dbName = `payments_recon_${Date.now()}_${process.pid}`;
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

  it('a file that agrees with CIVORA\'s record: matched, the totals agree, nothing for a person; a charge of another day is not expected', async () => {
    const i = institution();
    const a = await paid(i, at(D1, '08:15:00'));
    const b = await paid(i, at(D1, '23:59:59'), 4000);
    const r = await refunded(i, a, at(D1, '12:00:00'), 1000);
    await paid(i, at(D2, '23:59:59'));  // the day before: not expected on D1
    await paid(i, new Date());           // today: not expected on D1
    const run = await reconcile(i, D1, [payLine(a, D1), payLine(b, D1, 4000), refundLine(a, r, D1, 1000)]);
    assert.deepEqual({ ...run, batch: undefined }, { batch: undefined, outcome: 'reconciled', state: 'matched', differences: 0, open_differences: 0, kinds: {}, cancelled: [] });
    const row = await batch(run.batch);
    assert.deepEqual(
      [row.tenant_id, row.provider, row.mode, row.time_zone, row.currency, row.source, row.requested_by, row.line_count, row.state],
      [i.tenant, PROVIDER_NAME, 'simulated', 'UTC', 'TND', 'staff', i.staff.person, 3, 'matched']);
    assert.deepEqual([row.payments_expected, Number(row.payments_expected_amount), row.payments_found, Number(row.payments_found_amount)], [2, 6500, 2, 6500]);
    assert.deepEqual([row.refunds_expected, Number(row.refunds_expected_amount), row.refunds_found, Number(row.refunds_found_amount)], [1, 1000, 1, 1000]);
    const lines = (await owner.query('select seq, kind, intent_id, refund_id from payments.reconciliation_line where batch_id = $1 order by seq', [run.batch])).rows;
    assert.deepEqual(lines, [
      { seq: 1, kind: 'payment', intent_id: a.id, refund_id: null },
      { seq: 2, kind: 'payment', intent_id: b.id, refund_id: null },
      { seq: 3, kind: 'refund', intent_id: a.id, refund_id: r },
    ]);
    // Nothing moved in CIVORA's record.
    assert.deepEqual([(await intent(a.id)).state, (await intent(b.id)).state, (await refund(r)).state], ['partially-refunded', 'succeeded', 'succeeded']);
  });

  it('the provider\'s word that was missing and agrees is applied (source reconciliation), with its receipt; listed as applied', async () => {
    const i = institution();
    // The provider charged an attempt CIVORA still holds pending (its webhook never came).
    const p = await atProvider(i);
    // The provider recorded a payment whose answer never reached CIVORA: no reference yet; matched by CIVORA's intent id.
    const lostId = await started(i);
    const lost = { id: lostId, ref: payRef() };
    // A late charge of an expired attempt whose fee another attempt has paid since: a second charge (duplicate).
    const caseId = randomUUID();
    const old = await atProvider(i, caseId);
    await owner.query("update payments.payment_intent set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1", [old.id]);
    await as(app, SYSTEM, 'select payments.apply_provider_status($1, $2, $3, $4, $5, $6)', [PROVIDER_NAME, old.id, old.ref, 'expired', null, null]);
    const fresh = await paid(i, at(D1, '09:00:00'), 2500, caseId);
    // A refund CIVORA sent whose confirmation never came.
    const q = await paid(i, at(D2, '10:00:00'));
    const rq = await sentRefund(i, q, 700);
    const run = await reconcile(i, D1, [payLine(p, D1), payLine(lost, D1), payLine(old, D1), payLine(fresh, D1), refundLine(q, rq, D1, 700)]);
    assert.equal(run.state, 'differences');
    assert.deepEqual(run.kinds, { 'charge-not-recorded:applied': 3, 'refund-not-recorded:applied': 1 });
    assert.equal(run.open_differences, 0);
    const diffs = await differences(run.batch);
    assert.deepEqual(diffs.map((d) => [d.kind, d.resolution, d.intent_id, d.refund_id, d.outcome]), [
      ['charge-not-recorded', 'applied', p.id, null, 'applied'],
      ['charge-not-recorded', 'applied', lost.id, null, 'applied'],
      ['charge-not-recorded', 'applied', old.id, null, 'duplicate-payment'],
      ['refund-not-recorded', 'applied', q.id, rq, 'applied'],
    ]);
    assert.match(diffs[0].intent_reference, /^PAY-/);
    assert.match(diffs[3].refund_reference, /^RFD-/);
    // CIVORA's record now holds the provider's word.
    const [ip, il, io, iq] = await Promise.all([intent(p.id), intent(lost.id), intent(old.id), intent(q.id)]);
    assert.deepEqual([ip.state, il.state, il.provider_ref, io.state, iq.state, Number(iq.refunded_amount)],
      ['succeeded', 'succeeded', lost.ref, 'duplicate', 'partially-refunded', 700]);
    assert.equal((await refund(rq)).state, 'succeeded');
    // (A status read, as for the expired attempt above, is also recorded with source reconciliation: only this run's events here.)
    const src = (await owner.query("select intent_id, kind, source from payments.payment_event where intent_id = any($1) and source = 'reconciliation' " +
      'and at >= (select created_at from payments.reconciliation_batch where id = $2) order by intent_id, seq', [[p.id, lost.id, old.id, q.id], run.batch])).rows;
    assert.equal(src.length, 4, JSON.stringify(src));
    assert.deepEqual(src.map((e) => e.kind).sort(), ['duplicate', 'refund-succeeded', 'succeeded', 'succeeded']);
    // Receipts and notifications, as after a webhook.
    const receipts = (await owner.query('select intent_id, kind from payments.receipt where intent_id = any($1) order by intent_id, kind', [[p.id, lost.id, q.id]])).rows;
    assert.equal(receipts.filter((x) => x.intent_id === p.id).length, 1);
    assert.equal(receipts.filter((x) => x.intent_id === lost.id).length, 1);
    assert.deepEqual(receipts.filter((x) => x.intent_id === q.id).map((x) => x.kind), ['payment', 'refund']);
    const outbox = (await owner.query("select event_type, payload->>'source' as source from payments.outbox where intent_id = $1 order by seq desc limit 1", [p.id])).rows[0];
    assert.deepEqual(outbox, { event_type: 'payment.succeeded', source: 'reconciliation' });
    // Applied once: the same file again finds everything matched (the second charge is matched as charged).
    const again = await reconcile(i, D1, [payLine(p, D1), payLine(lost, D1), payLine(old, D1), payLine(fresh, D1), refundLine(q, rq, D1, 700)]);
    assert.equal(again.state, 'matched');
  });

  it('every other difference is left for a person, by intent, refund and provider reference; nothing in CIVORA\'s record moves', async () => {
    const i = institution();
    // Payments of the day before, so that only what is listed below is expected on D1.
    const [d, e, f, g, h] = [await paid(i, at(D2, '10:00:00')), await paid(i, at(D2, '10:01:00')), await paid(i, at(D2, '10:02:00')),
      await paid(i, at(D2, '10:03:00')), await paid(i, at(D2, '10:04:00'))];
    const pending = await atProvider(i);
    const euro = await atProvider(i);
    const missing = await paid(i, at(D1, '14:00:00'));
    const repeated = await paid(i, at(D1, '15:00:00'));
    const awaiting = await requested(i, e, 500, true);           // waits for a second person: never sent
    const toldFailed = await sentRefund(i, f, 600);
    await as(app, SYSTEM, 'select payments.apply_refund_event($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [PROVIDER_NAME, evt(), 'refund.failed', f.id, toldFailed, f.ref, 600, 'TND', at(D1, '09:00:00')]);
    const other = await refunded(i, g, at(D1, '11:00:00'), 800);
    const unlisted = await refunded(i, h, at(D1, '12:00:00'), 900);
    const strangerRef = payRef();
    const unknownRefund = randomUUID();
    const lines: Line[] = [
      { providerRef: strangerRef, intentId: randomUUID(), kind: 'payment', amount: 1500, currency: 'TND', settledOn: D1 },  // 1 charge-without-intent
      payLine(pending, D1, 2600),                                                                                       // 2 charge-amount-differs
      payLine(euro, D1, 2500, 'EUR'),                                                                                   // 3 charge-amount-differs (currency)
      payLine(repeated, D1),                                                                                            // 4 matched
      payLine(repeated, D1),                                                                                            // 5 line-repeated
      refundLine(d, unknownRefund, D1, 300),                                                                            // 6 refund-without-record
      refundLine(e, awaiting, D1, 500),                                                                                 // 7 refund-not-recorded (open)
      refundLine(f, toldFailed, D1, 600),                                                                               // 8 refund-not-recorded (open)
      refundLine(g, other, D1, 850),                                                                                    // 9 refund-amount-differs
    ];
    const run = await reconcile(i, D1, lines);
    assert.deepEqual(run.kinds, {
      'charge-without-intent:open': 1, 'charge-amount-differs:open': 2, 'line-repeated:open': 1, 'refund-without-record:open': 1,
      'refund-not-recorded:open': 2, 'refund-amount-differs:open': 1, 'charge-without-line:open': 1, 'refund-without-line:open': 1,
    });
    assert.deepEqual([run.differences, run.open_differences, run.state], [10, 10, 'differences']);
    const diffs = await differences(run.batch);
    assert.deepEqual(diffs.map((x) => [x.kind, x.line_seq, x.intent_id, x.refund_id, x.provider_ref, x.expected_amount, x.found_amount]), [
      ['charge-without-intent', 1, null, null, strangerRef, null, 1500],
      ['charge-amount-differs', 2, pending.id, null, pending.ref, 2500, 2600],
      ['charge-amount-differs', 3, euro.id, null, euro.ref, 2500, 2500],
      ['line-repeated', 5, repeated.id, null, repeated.ref, 2500, 2500],
      ['refund-without-record', 6, d.id, null, d.ref, null, 300],
      ['refund-not-recorded', 7, e.id, awaiting, e.ref, 500, 500],
      ['refund-not-recorded', 8, f.id, toldFailed, f.ref, 600, 600],
      ['refund-amount-differs', 9, g.id, other, g.ref, 800, 850],
      ['charge-without-line', null, missing.id, null, missing.ref, 2500, null],
      ['refund-without-line', null, h.id, unlisted, null, 900, null],
    ]);
    assert.ok(diffs.every((x) => x.resolution === 'open' && x.outcome === null));
    // Totals: expected is CIVORA's day (repeated + missing; the two refunds confirmed on D1); found is the file (in TND).
    const row = await batch(run.batch);
    assert.deepEqual([row.payments_expected, Number(row.payments_expected_amount), row.payments_found, Number(row.payments_found_amount)], [2, 5000, 5, 9100]);
    assert.deepEqual([row.refunds_expected, Number(row.refunds_expected_amount), row.refunds_found, Number(row.refunds_found_amount)], [2, 1700, 4, 2250]);
    // Nothing moved.
    assert.deepEqual([(await intent(pending.id)).state, (await intent(euro.id)).state, (await refund(awaiting)).state, (await refund(toldFailed)).state],
      ['pending', 'pending', 'awaiting-approval', 'failed']);
    assert.equal((await owner.query("select count(*)::int as n from payments.payment_event where source = 'reconciliation' and intent_id = any($1)",
      [[d.id, e.id, f.id, g.id, h.id, pending.id, euro.id, missing.id, repeated.id]])).rows[0].n, 0);
    // Settled with the provider (here: the provider's corrected file), the next batch of the day shows it gone; the first stays as it was.
    const corrected = [payLine(repeated, D1), payLine(missing, D1), refundLine(g, other, D1, 800), refundLine(h, unlisted, D1, 900)];
    const next = await reconcile(i, D1, corrected);
    assert.equal(next.state, 'matched');
    assert.equal((await batch(run.batch)).difference_count, 10);
  });

  it('a line a day late is matched on the day it is listed, and no longer counted missing on the day before', async () => {
    const i = institution();
    const late = await paid(i, at(D2, '23:59:30'));
    const first = await reconcile(i, D2, []);
    assert.deepEqual(first.kinds, { 'charge-without-line:open': 1 });
    const next = await reconcile(i, D1, [payLine(late, D1)]);
    assert.equal(next.state, 'matched');
    assert.equal((await batch(next.batch)).payments_expected, 1);
    // Run again, D2 finds the charge listed in D1's current file.
    const again = await reconcile(i, D2, []);
    assert.equal(again.state, 'matched');
    assert.equal((await batch(again.batch)).payments_expected, 0);
    // The provider's day runs in its time zone: 23:59:30 UTC on D2 is 00:59:30 on D1 in Africa/Tunis (UTC+1).
    const j = institution();
    const tz = await paid(j, at(D2, '23:59:30'));
    assert.equal((await reconcile(j, D1, [payLine(tz, D1)], { tz: 'Africa/Tunis' })).state, 'matched');
    assert.deepEqual((await reconcile(j, D2, [], { tz: 'Africa/Tunis' })).kinds, {});
  });

  it('the schedule reconciles a day once, even when two runs start together; staff may run it again (a new batch, the latest current)', async () => {
    const i = institution();
    const p = await paid(i, at(D1, '10:00:00'));
    const clients = await Promise.all([0, 1].map(async () => { const c = new Client({ connectionString: appUrl }); await c.connect(); return c; }));
    try {
      const runs = await Promise.all(clients.map((c) => reconcile(i, D1, [payLine(p, D1)], { source: 'schedule', c })));
      assert.deepEqual(runs.map((r) => r.outcome).sort(), ['already-done', 'reconciled']);
      assert.equal(runs[0]!.batch, runs[1]!.batch);
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
    const third = await reconcile(i, D1, [payLine(p, D1)], { source: 'schedule' });
    assert.equal(third.outcome, 'already-done');
    const staffRun = await reconcile(i, D1, [payLine(p, D1)]);
    assert.equal(staffRun.outcome, 'reconciled');
    assert.notEqual(staffRun.batch, third.batch);
    const rows = (await owner.query('select source from payments.reconciliation_batch where tenant_id = $1 order by created_at', [i.tenant])).rows;
    assert.deepEqual(rows.map((r) => r.source), ['schedule', 'staff']);
  });

  it('only for the system; a file not of that day, a card number\'s shape or a bad input is refused (22023) and nothing is written', async () => {
    const i = institution();
    const p = await paid(i, at(D1, '10:00:00'));
    const good = payLine(p, D1);
    assert.equal((await failure(reconcile(i, D1, [good], { who: citizen }))).code, '42501');
    assert.equal((await failure(reconcile(i, D1, [good], { who: i.staff }))).code, '42501');
    const bad: Array<[string, unknown, RunOpts?]> = [
      ['a day that has not started', [], undefined],
      ['another day\'s line', [{ ...good, settledOn: D2 }]],
      ['a card number as the reference', [{ ...good, providerRef: '4111111111111111' }]],
      ['an amount of nothing', [{ ...good, amount: 0 }]],
      ['an amount as text', [{ ...good, amount: '2500' }]],
      ['a fractional amount', [{ ...good, amount: 25.5 }]],
      ['a lower-case currency', [{ ...good, currency: 'tnd' }]],
      ['a refund without its id', [{ ...good, kind: 'refund' }]],
      ['a payment with a refund id', [{ ...good, refundId: randomUUID() }]],
      ['an intent id that is not one', [{ ...good, intentId: 'x' }]],
      ['another kind', [{ ...good, kind: 'chargeback' }]],
      ['not a list', { lines: [good] }],
      ['a line that is not an object', ['x']],
      ['an unknown time zone', [good], { tz: 'Mars/Olympus' }],
      ['a digest that is not one', [good], { digest: 'abc' }],
      ['staff without who asked', [good], { by: null }],
      ['the schedule with who asked', [good], { source: 'schedule', by: randomUUID() }],
      ['a provider that is not one', [good], { provider: 'X' }],
    ];
    for (const [what, lines, x] of bad) {
      const on = what === 'a day that has not started' ? day(2) : D1;
      assert.equal((await failure(reconcile(i, on, lines, x))).code, '22023', what);
    }
    assert.equal((await failure(reconcile(i, D1, Array.from({ length: 50_001 }, () => good)))).code, '22023');
    assert.equal((await owner.query('select count(*)::int as n from payments.reconciliation_batch where tenant_id = $1', [i.tenant])).rows[0].n, 0);
    // The application role writes nothing directly.
    assert.equal((await failure(app.query("insert into payments.reconciliation_batch (tenant_id) values ($1)", [i.tenant]))).code, '42501');
    assert.equal((await failure(as(app, SYSTEM, 'select payments.add_difference(null, 1, null, null, null, null, null, null, null, null, null, null, null)'))).code, '42501');
  });

  it('row-level security: the institution\'s finance staff, once the API authorised them, read its batches, lines and differences; nobody else', async () => {
    const i = institution();
    const j = institution();
    const p = await paid(i, at(D1, '10:00:00'));
    const run = await reconcile(i, D1, [payLine(p, D1), payLine(p, D1)]);
    const read = async (who: Who, ledger: string | null) => {
      const extra: [string, string] | undefined = ledger ? ['app.payments_ledger', ledger] : undefined;
      const b = (await as(app, who, 'select id from payments.reconciliation_batch where id = $1', [run.batch], extra)).rowCount;
      const l = (await as(app, who, 'select seq from payments.reconciliation_line where batch_id = $1', [run.batch], extra)).rowCount;
      const d = (await as(app, who, 'select seq from payments.reconciliation_difference where batch_id = $1', [run.batch], extra)).rowCount;
      return [b, l, d];
    };
    assert.deepEqual(await read(i.staff, i.tenant), [1, 2, 1]);
    assert.deepEqual(await read(i.staff, null), [0, 0, 0]);          // not authorised by the API
    assert.deepEqual(await read(i.staff, j.tenant), [0, 0, 0]);      // authorised for another institution
    assert.deepEqual(await read(j.staff, j.tenant), [0, 0, 0]);      // another institution's staff
    assert.deepEqual(await read(j.staff, i.tenant), [0, 0, 0]);      // ... even naming this one
    assert.deepEqual(await read(citizen, i.tenant), [0, 0, 0]);
    assert.deepEqual(await read(SYSTEM, i.tenant), [0, 0, 0]);
    // Read, never written: not even the institution's finance staff.
    assert.equal((await failure(as(app, i.staff, 'update payments.reconciliation_difference set resolution = $1 where batch_id = $2', ['applied', run.batch],
      ['app.payments_ledger', i.tenant]))).code, '42501');
  });

  it('batches, lines and differences are append-only, even for the owner', async () => {
    const i = institution();
    const p = await paid(i, at(D1, '10:00:00'));
    const run = await reconcile(i, D1, [payLine(p, D1, 9)]);
    for (const t of ['reconciliation_batch', 'reconciliation_line', 'reconciliation_difference']) {
      const key = t === 'reconciliation_batch' ? 'id' : 'batch_id';
      assert.equal((await failure(owner.query(`update payments.${t} set ${key} = ${key} where ${key} = $1`, [run.batch]))).code, '55000', t);
      assert.equal((await failure(owner.query(`delete from payments.${t} where ${key} = $1`, [run.batch]))).code, '55000', t);
      assert.equal((await failure(owner.query(`truncate payments.${t} cascade`))).code, '55000', t);
    }
  });

  it('the schedule finds the institutions with payments at the provider whose day it has not reconciled; for the system only', async () => {
    const i = institution();
    await started(i);
    const due = async (on: string) => (await as(app, SYSTEM, 'select tenant_id from payments.reconciliation_due($1, $2, $3)', [PROVIDER_NAME, on, 'UTC'])).rows.map((r) => r.tenant_id);
    assert.ok((await due(day(0))).includes(i.tenant));
    assert.ok(!(await due(D1)).includes(i.tenant));                 // nothing started by the end of D1
    assert.ok(!(await as(app, SYSTEM, 'select tenant_id from payments.reconciliation_due($1, $2, $3)', ['other-provider', day(0), 'UTC'])).rows
      .some((r) => r.tenant_id === i.tenant));
    await reconcile(i, day(0), [], { source: 'schedule' });
    assert.ok(!(await due(day(0))).includes(i.tenant));
    assert.equal((await failure(as(app, i.staff, 'select * from payments.reconciliation_due($1, $2, $3)', [PROVIDER_NAME, day(0), 'UTC']))).code, '42501');
  });

  it('P8-AC2: randomized files with injected differences: every injected difference is found, with its kind and reference, and nothing else', async () => {
    type Expect = { kind: string; ref: string };
    const key = (x: Expect) => `${x.kind}|${x.ref}`;
    let injected = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const rand = prng(seed * 7919);
      const pick = <T>(xs: T[]): T => xs.splice(Math.floor(rand() * xs.length), 1)[0]!;
      const i = institution();
      // CIVORA's record of D1: 10 to 15 charges at random times and amounts, a refund on about a third of them.
      const n = 10 + Math.floor(rand() * 6);
      const charges: Array<Paid & { amount: number }> = [];
      for (let k = 0; k < n; k++) {
        const amount = 500 + Math.floor(rand() * 20_000);
        const secs = Math.floor(rand() * 86_400);
        const when = new Date(at(D1, '00:00:00').getTime() + secs * 1000);
        charges.push({ ...(await paid(i, when, amount)), amount });
      }
      const refunds: Array<{ p: Paid; id: string; amount: number }> = [];
      for (const c of charges) {
        if (rand() < 0.35) {
          const amount = 1 + Math.floor(rand() * (c.amount - 1));
          refunds.push({ p: c, id: await refunded(i, c, at(D1, '23:00:00'), amount), amount });
        }
      }
      // The provider's true file, then the differences injected into it, each on its own line.
      const payLines = charges.map((c) => payLine(c, D1, c.amount));
      const refLines = refunds.map((r) => refundLine(r.p, r.id, D1, r.amount));
      const expect: Expect[] = [];
      const freePay = [...payLines.keys()];
      const freeRef = [...refLines.keys()];
      const drop = new Set<Line>();
      const extra: Line[] = [];
      const kinds = ['drop-payment', 'amount-payment', 'unknown-payment', 'repeat-payment', 'drop-refund', 'amount-refund', 'unknown-refund', 'pending-charged'];
      const count = 2 + Math.floor(rand() * 5);
      for (let k = 0; k < count; k++) {
        const kind = kinds[Math.floor(rand() * kinds.length)]!;
        if (kind === 'drop-payment' && freePay.length) {
          const l = payLines[pick(freePay)]!;
          drop.add(l);
          expect.push({ kind: 'charge-without-line', ref: l.intentId });
        } else if (kind === 'amount-payment' && freePay.length) {
          const l = payLines[pick(freePay)]!;
          l.amount += 1 + Math.floor(rand() * 500);
          expect.push({ kind: 'charge-amount-differs', ref: l.intentId });
        } else if (kind === 'repeat-payment' && freePay.length) {
          const l = payLines[pick(freePay)]!;
          extra.push({ ...l });
          expect.push({ kind: 'line-repeated', ref: l.intentId });
        } else if (kind === 'unknown-payment') {
          const l: Line = { providerRef: payRef(), intentId: randomUUID(), kind: 'payment', amount: 1 + Math.floor(rand() * 9999), currency: 'TND', settledOn: D1 };
          extra.push(l);
          expect.push({ kind: 'charge-without-intent', ref: l.providerRef });
        } else if (kind === 'drop-refund' && freeRef.length) {
          const l = refLines[pick(freeRef)]!;
          drop.add(l);
          expect.push({ kind: 'refund-without-line', ref: l.refundId! });
        } else if (kind === 'amount-refund' && freeRef.length) {
          const l = refLines[pick(freeRef)]!;
          l.amount += 1;
          expect.push({ kind: 'refund-amount-differs', ref: l.refundId! });
        } else if (kind === 'unknown-refund') {
          const c = charges[Math.floor(rand() * charges.length)]!;
          const l = refundLine(c, randomUUID(), D1, 1 + Math.floor(rand() * 100));
          extra.push(l);
          expect.push({ kind: 'refund-without-record', ref: l.refundId! });
        } else if (kind === 'pending-charged') {
          const p = await atProvider(i);
          extra.push(payLine(p, D1));
          expect.push({ kind: 'charge-not-recorded', ref: p.id });
        }
      }
      const file = [...payLines, ...refLines].filter((l) => !drop.has(l)).concat(extra);
      // The provider's file is in no particular order.
      for (let k = file.length - 1; k > 0; k--) { const m = Math.floor(rand() * (k + 1)); [file[k], file[m]] = [file[m]!, file[k]!]; }
      const run = await reconcile(i, D1, file);
      const found = (await owner.query(
        'select d.kind, coalesce(d.refund_id::text, case when d.kind = \'refund-without-record\' then l.refund_ref::text end, d.intent_id::text, d.provider_ref) as ref ' +
        'from payments.reconciliation_difference d left join payments.reconciliation_line l on l.batch_id = d.batch_id and l.seq = d.line_seq where d.batch_id = $1',
        [run.batch])).rows.map((r) => key({ kind: r.kind, ref: r.ref })).sort();
      assert.deepEqual(found, expect.map(key).sort(), `seed ${seed}`);
      assert.equal(run.differences, expect.length, `seed ${seed}`);
      assert.equal(run.open_differences, expect.filter((x) => x.kind !== 'charge-not-recorded').length, `seed ${seed}`);
      injected += expect.length;
      // Once the provider's true file is given, the day matches.
      const truth = [...charges.map((c) => payLine(c, D1, c.amount)), ...refunds.map((r) => refundLine(r.p, r.id, D1, r.amount)),
        ...extra.filter((l) => l.kind === 'payment' && expect.some((x) => x.kind === 'charge-not-recorded' && x.ref === l.intentId))];
      assert.equal((await reconcile(i, D1, truth)).state, 'matched', `seed ${seed}`);
    }
    assert.ok(injected >= 12, `only ${injected} differences were injected`);
  });
});
