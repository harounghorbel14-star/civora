import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { PAYMENT_PROVIDER, type PaymentProvider, PaymentRequestRejected } from '../integrations/public-api';

/**
 * Phase 8 week 6: chaos tests of paying a fee (P8-AC1, P8-T2; docs/phase-8/01 §5), on the real application, as the
 * least-privilege database role, with the SIMULATED card provider (founder decision P8-DEC1 (a)): no money moves and no
 * provider is contacted. Synthetic data only.
 *
 * Each seed opens cases of three citizens at a new institution, then runs rounds in which every case does one randomly
 * chosen thing, all cases at once:
 *   - two to four payment requests at the same moment, with a shared new Idempotency-Key, keys used before, or new keys;
 *     sometimes after a provider timeout was set up (before or after the payment is recorded) or a status check or
 *     cancellation that times out. A fault is met by whichever call comes next, of any case;
 *   - the same request again, with the last key;
 *   - the citizen on the provider's page: approves (sometimes with a webhook that reports another amount) or is declined;
 *   - the citizen paying on the page of an earlier attempt, left open in another tab;
 *   - the citizen paying in every tab at once, one for each page the case ever had (CIVORA closes a page at the
 *     provider before it starts another attempt, so at most one of them can take the payment);
 *   - CIVORA's clock passing an attempt's expiry while the provider's page is still open;
 *   - the citizen coming back after that, starting again in a new tab, and paying in every tab;
 *   - that, racing a payment on the page and a new attempt (which must close the page first);
 *   - the provider delivering webhooks it held back, in any order;
 *   - reading the payment and the case's fees.
 * Each webhook the provider sends is delivered at once, twice at once, later (out of order), never, altered (refused,
 * delivered later), or signed outside the time window (refused, delivered later). A busy database (503) gets it again.
 *
 * When the rounds end, the provider delivers what it held back. Then:
 *   - CIVORA holds at most one success per case and fee, and no second charge (P8-AC1);
 *   - the simulated provider's ledger charged each case's fee at most once, each charge is of an intent of these
 *     cases, and every success CIVORA holds was charged;
 *   - reconciliation (P8-D4) of the days concerned lists only the charges whose webhook was lost or refused, each as
 *     `charge-not-recorded` and applied, and all of them;
 *   - after it, every charge is a success with one receipt for the fee's amount, and reconciling again matches.
 * Every answer of the API is one it documents for the case; a 500 fails the run.
 *
 * The seed fixes each case's choices; the interleaving of concurrent requests depends on timing. A failure names the
 * seed and prints what was done to the case concerned. PAYMENTS_CHAOS_SEEDS (comma-separated integers) and
 * PAYMENTS_CHAOS_ROUNDS change the runs.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const INTAKE = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };
const FEE = 'SYNTHETIC-FEE';
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };
const OFFICE = { ar: 'مكتب اصطناعي', fr: 'Bureau synthétique', en: 'Synthetic office' };
const SEEDS = (process.env.PAYMENTS_CHAOS_SEEDS ?? '11,23,37').split(',').map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
const ROUNDS = Math.max(1, Number(process.env.PAYMENTS_CHAOS_ROUNDS ?? 16) || 16);
/** Eight cases each, and one more for the first citizen: under the database's 20 open cases per applicant and institution. */
const CASES_PER_CITIZEN = 8;
const CITIZENS_PER_SEED = 3;

/** What the API may answer a payment request under these faults (docs/phase-8/01 §3). Anything else fails the run. */
const PAY_ANSWERS = new Set(['201', '200', '409 payment-open', '409 fee-already-paid', '409 payment-under-review', '409', '503']);
/** What it may answer a webhook the provider signed: never `duplicate-payment` (a second charge) nor `unknown-intent`. */
const WEBHOOK_ANSWERS = new Set(['200 applied', '200 no-change', '200 duplicate-event', '503']);
/** A webhook reporting another amount than the one charged is refused (P8-SEC3), unless its event was received before. */
const WRONG_AMOUNT_ANSWERS = new Set(['200 amount-mismatch', '200 duplicate-event', '503']);
/** The states of a fee's payment (as the database's payment_intent_paid_once index counts them). */
const PAID = new Set(['succeeded', 'refund-pending', 'refunded', 'partially-refunded']);
const CREATE_FAULTS = ['timeout-before-record', 'timeout-after-record'] as const;

type Webhook = { body: Buffer; headers: Record<string, string> };
type SimPayment = { providerRef: string; intentId: string; amount: number; merchant: string; state: string; chargedOn: string | null };
/** The simulated gateway behind the adapter (test support: the adapter keeps it private). */
interface Gateway {
  failNextCreate(f: (typeof CREATE_FAULTS)[number]): void;
  failNextStatus(): void;
  clearFaults(): void;
  payments: Map<string, SimPayment>;
  complete(ref: string, outcome: 'approve' | 'decline', faults?: { reportedAmount?: number }): Webhook;
  sign(body: Buffer, at: Date): Webhook;
}
type Difference = { kind: string; resolution: string; intentId: string | null; outcome: string | null };

/** mulberry32: a small seeded generator, so that a seed replays the same choices. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return {
    next,
    int,
    chance: (p: number) => next() < p,
    pick: <T>(xs: readonly T[]): T => xs[int(xs.length)]!,
    weighted<K extends string>(w: Record<K, number>): K {
      const entries = Object.entries(w) as [K, number][];
      let x = next() * entries.reduce((s, [, n]) => s + n, 0);
      for (const [k, n] of entries) {
        x -= n;
        if (x < 0) return k;
      }
      return entries[entries.length - 1]![0];
    },
    shuffle<T>(xs: T[]): T[] {
      for (let i = xs.length - 1; i > 0; i -= 1) {
        const j = int(i + 1);
        [xs[i], xs[j]] = [xs[j]!, xs[i]!];
      }
      return xs;
    },
  };
}
type Rng = ReturnType<typeof rng>;

/** A case and what was done to it (printed when the run fails). */
interface CaseRun { id: string; citizen: string; r: Rng; keys: string[]; log: string[] }
/** A webhook the provider sent; `wrongAmount` when it reports another amount than the one charged (injected). */
interface Sent { w: Webhook; wrongAmount: boolean; run: CaseRun }

class Tally {
  private readonly counts = new Map<string, number>();
  add(k: string): void {
    this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
  }
  toString(): string {
    return [...this.counts].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k} ${n}`).join(', ');
  }
}

/** Waits for all, then throws the first failure: no request is left running behind a failed one. */
async function all<T>(ps: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(ps);
  const bad = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (bad) throw bad.reason;
  return settled.map((s) => (s as PromiseFulfilledResult<T>).value);
}

describe('payments under faults: no fee is charged twice (Phase 8 week 6, P8-AC1, P8-T2)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let owner: Pool;
  let sign: (sub: string, staff?: { tenant: string; roles: string[] }) => Promise<string>;

  before(async () => {
    dbName = `payments_chaos_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    await admin.query(`alter role civora_core_app login nobypassrls password '${appPw}'`);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    owner = new Pool({ connectionString: u.toString(), max: 4 });
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'chaos', alg: 'ES256', use: 'sig' }] }));
    // A new token for each request: a payment needs a recent sign-in (auth_time), and a run can take minutes.
    sign = (sub, staff) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}),
      auth_time: Math.floor(Date.now() / 1000), acr: '1' })
      .setProtectedHeader({ alg: 'ES256', kid: 'chaos' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('10m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS,
      OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'), SLA_SWEEP_SECONDS: 'off', PAYMENTS_MODE: 'simulated',
      PAYMENTS_SIM_WEBHOOK_SECRET: randomBytes(32).toString('base64url'), PAYMENTS_RETURN_URL: 'https://app.civora.example.invalid/payments',
      PAYMENTS_SIM_PAGE_URL: 'http://127.0.0.1:9/sim-psp',
      // Reconciliation runs only when the test asks for it: what it finds is checked against what was lost.
      PAYMENTS_RECONCILIATION_CHECK_SECONDS: '0' });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  after(async () => {
    await app?.close();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  const call = async (path: string, token?: string, init: { method?: string; body?: unknown; key?: string } = {}) => {
    const res = await fetch(base + path, {
      method: init.method ?? 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(init.key ? { 'idempotency-key': init.key } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
  };
  const provider = () => app.get<PaymentProvider>(PAYMENT_PROVIDER, { strict: false });
  const gateway = () => (provider() as unknown as { gateway: Gateway }).gateway;
  /** The provider delivers a webhook: its exact bytes and headers, no user token. */
  const deliver = async (w: Webhook) => {
    const res = await fetch(`${base}/v1/webhooks/payments/simulated-card`, { method: 'POST', headers: w.headers, body: w.body });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
  };
  /** People exist in iam once they have called /v1/me. */
  const registered = async (token: string) => assert.equal((await call('/v1/me', token)).status, 200);
  const today = () => new Date().toISOString().slice(0, 10);

  /** A new institution that offers the case type, with an office serving the jurisdiction, and its finance staff. */
  const institution = async (label: string) => {
    const tenant = randomUUID();
    const admin = () => sign(`chaos-admin-${label}`, { tenant, roles: ['tenant-admin'] });
    const finance = () => sign(`chaos-finance-${label}`, { tenant, roles: ['finance'] });
    await registered(await admin());
    await registered(await finance());
    const offer = await call(`/v1/workspace/offerings/${BIRTH}`, await admin(), { method: 'PUT', body: { institution: INST, active: true } });
    assert.equal(offer.status, 204, JSON.stringify(offer.body));
    const unit = randomUUID();
    await owner.query("insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values ($1, $2, null, 'branch', 'Chaos office (synthetic)')", [unit, tenant]);
    const office = await call(`/v1/workspace/offices/${unit}`, await admin(), { method: 'PUT', body: { name: OFFICE, jurisdictions: ['TN-11'], active: true } });
    assert.equal(office.status, 204, JSON.stringify(office.body));
    return { tenant, finance };
  };
  const openCase = async (citizen: string, tenant: string): Promise<string> => {
    const r = await call('/v1/cases', await sign(citizen), { method: 'POST', body: { tenantId: tenant, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const intentsOf = async (caseId: string) => (await owner.query<{ id: string; state: string }>(
    'select id, state from payments.payment_intent where case_id = $1 order by created_at, id', [caseId])).rows;
  /** CIVORA's clock has passed the attempt's expiry; the provider's page is still open (it closes 30 minutes on). */
  const expireInCivora = (id: string) => owner.query(
    "update payments.payment_intent set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' where id = $1", [id]);

  const chaos = async (seed: number): Promise<string> => {
    const g = gateway();
    g.clearFaults();
    const tally = new Tally();
    const held: Sent[] = [];
    const failed = (c: CaseRun | null, message: string) =>
      new assert.AssertionError({ message: `seed ${seed}: ${message}${c ? `\nwhat was done to case ${c.id}:\n${c.log.join('\n')}` : ''}` });
    const inst = await institution(`s${seed}`);
    const citizens = Array.from({ length: CITIZENS_PER_SEED }, (_, i) => `chaos-${seed}-${'abc'[i]}`);
    for (const c of citizens) await registered(await sign(c));
    const runOf = async (citizen: string, n: number): Promise<CaseRun> =>
      ({ id: await openCase(citizen, inst.tenant), citizen, r: rng(seed * 1009 + n), keys: [], log: [] });
    const runs: CaseRun[] = [];
    for (const [i, c] of citizens.entries()) for (let n = 0; n < CASES_PER_CITIZEN; n += 1) runs.push(await runOf(c, i * CASES_PER_CITIZEN + n));

    const payOnce = async (c: CaseRun, key: string) => {
      const res = await call('/v1/payment-intents', await sign(c.citizen), { method: 'POST', body: { caseId: c.id, feeCode: FEE }, key });
      const code = typeof res.body?.code === 'string' ? res.body.code as string : undefined;
      const answer = code ? `${res.status} ${code}` : String(res.status);
      tally.add(`pay ${answer}`);
      c.log.push(`  pay, key ${key.slice(0, 8)}: ${answer}${res.status < 300 ? ` (${String(res.body.id).slice(0, 8)}, ${res.body.state})` : ''}`);
      if (!PAY_ANSWERS.has(answer)) throw failed(c, `a payment request was answered ${answer}: ${JSON.stringify(res.body)}`);
      if (res.status === 503 && res.headers.get('retry-after') !== '5') throw failed(c, 'a 503 without Retry-After');
      if (code === 'payment-open' && !/^\/v1\/payment-intents\/[0-9a-f-]{36}$/.test(res.headers.get('location') ?? '')) {
        throw failed(c, 'payment-open without the open payment in Location');
      }
      if (res.status < 300 && res.body.caseId !== c.id) throw failed(c, `a payment of another case: ${JSON.stringify(res.body)}`);
      return res;
    };
    const payMany = async (c: CaseRun) => {
      if (c.r.chance(0.25)) {
        const f = c.r.pick(CREATE_FAULTS);
        g.failNextCreate(f);
        tally.add(`fault ${f}`);
        c.log.push(`  fault set up: ${f}`);
      }
      if (c.r.chance(0.15)) {
        g.failNextStatus();
        tally.add('fault status-timeout');
        c.log.push('  fault set up: status-timeout');
      }
      const shared = randomUUID();
      const keys = Array.from({ length: 2 + c.r.int(3) }, () => {
        const x = c.r.next();
        if (x < 0.4) return shared;
        if (x < 0.7 && c.keys.length) return c.r.pick(c.keys);
        return randomUUID();
      });
      for (const k of keys) if (!c.keys.includes(k)) c.keys.push(k);
      await all(keys.map((k) => payOnce(c, k)));
    };

    /** The provider delivers a webhook; its answer must be one the API documents. A busy database gets it again later. */
    const deliverChecked = async (s: Sent, w: Webhook) => {
      const res = await deliver(w);
      const answer = res.status === 200 ? `200 ${res.body.outcome}` : String(res.status);
      tally.add(`webhook answer ${answer}`);
      s.run.log.push(`    webhook delivered: ${answer}`);
      if (!(s.wrongAmount ? WRONG_AMOUNT_ANSWERS : WEBHOOK_ANSWERS).has(answer)) {
        throw failed(s.run, `a webhook${s.wrongAmount ? ' reporting another amount' : ''} was answered ${answer}: ${JSON.stringify(res.body)}`);
      }
      if (res.status === 503) held.push(s);
    };
    const send = async (c: CaseRun, s: Sent) => {
      const how = c.r.weighted({ now: 35, twice: 15, later: 20, never: 10, altered: 10, stale: 10 });
      tally.add(`webhook ${how}`);
      c.log.push(`    webhook: ${how}`);
      if (how === 'now') return deliverChecked(s, s.w);
      if (how === 'twice') {
        await all([deliverChecked(s, s.w), deliverChecked(s, s.w)]);
        return undefined;
      }
      if (how === 'later') {
        held.push(s);
        return undefined;
      }
      if (how === 'never') return undefined;
      // Refused and nothing of it kept (401); the provider delivers the true one later.
      const bad = how === 'altered'
        ? { body: Buffer.from(s.w.body.toString().replace(/"amount":(\d+)/, (_, n: string) => `"amount":${Number(n) + 1}`)), headers: s.w.headers }
        : g.sign(s.w.body, new Date(Date.now() - 10 * 60_000));
      const res = await deliver(bad);
      tally.add(`webhook answer (${how}) ${res.status}`);
      if (res.status !== 401) throw failed(c, `an ${how} webhook was answered ${res.status}: ${JSON.stringify(res.body)}`);
      held.push(s);
      return undefined;
    };
    /** The provider delivers webhooks it held back, in any order, each signed when it is sent (as a provider does). */
    const flush = async (r: Rng, every: boolean) => {
      const take = r.shuffle(held.splice(0, held.length));
      const now = every ? take : take.slice(0, r.int(take.length + 1));
      held.push(...take.slice(now.length));
      await all(now.map((s) => deliverChecked(s, g.sign(s.w.body, new Date()))));
    };
    const pagesOf = async (c: CaseRun) => {
      const ids = new Set((await intentsOf(c.id)).map((i) => i.id));
      return [...g.payments.values()].filter((p) => ids.has(p.intentId));
    };
    /** The citizen on the provider's page. A charged page only sends its success again (same event); a closed one refuses. */
    const onPage = async (c: CaseRun, p: SimPayment, approve: boolean, wrongAmount: boolean) => {
      const was = p.state;
      let w: Webhook;
      try {
        w = g.complete(p.providerRef, approve ? 'approve' : 'decline', wrongAmount ? { reportedAmount: p.amount + 100 } : {});
      } catch (e) {
        if (!(e instanceof PaymentRequestRejected)) throw e;
        tally.add('page closed');
        c.log.push(`  page of ${p.intentId.slice(0, 8)}: closed, nothing charged`);
        return;
      }
      const reported = (JSON.parse(w.body.toString()) as { data: { amount: number } }).data.amount;
      const what = was === 'charged' ? 'charged before, its success sent again' : approve ? 'charged' : 'declined';
      tally.add(`page ${what}`);
      c.log.push(`  page of ${p.intentId.slice(0, 8)}: ${what}${reported !== p.amount ? ', another amount reported' : ''}`);
      await send(c, { w, wrongAmount: reported !== p.amount, run: c });
    };

    const act = async (c: CaseRun, round: number) => {
      const what = c.r.weighted({ pay: 18, retry: 6, page: 16, 'old-page': 8, tabs: 8, 'come-back': 10, expire: 8, race: 12, flush: 10, read: 4 });
      c.log.push(`round ${round}: ${what}`);
      tally.add(`action ${what}`);
      if (what === 'pay') return payMany(c);
      if (what === 'retry') {
        if (!c.keys.length) return payMany(c);
        await payOnce(c, c.keys[c.keys.length - 1]!);
        return undefined;
      }
      if (what === 'page') {
        const pages = await pagesOf(c);
        if (!pages.length) return undefined;
        // Declined more often than not: the fee stays unpaid longer, and the next attempt has an earlier page to close.
        const approve = c.r.chance(0.4);
        return onPage(c, c.r.pick(pages), approve, approve && c.r.chance(0.1));
      }
      if (what === 'old-page') {
        // A page of an earlier attempt, still open in another tab: closed at the provider before a later attempt started.
        const latest = (await intentsOf(c.id)).at(-1)?.id;
        const older = (await pagesOf(c)).filter((p) => p.intentId !== latest);
        if (!older.length) return undefined;
        return onPage(c, c.r.pick(older), true, c.r.chance(0.1));
      }
      if (what === 'tabs') {
        // A tab on every page the case ever had, and the citizen pays in all of them at once.
        const pages = c.r.shuffle(await pagesOf(c));
        if (!pages.length) return payMany(c);
        await all(pages.map((p) => onPage(c, p, true, false)));
        return undefined;
      }
      if (what === 'expire' || what === 'race' || what === 'come-back') {
        const open = new Set((await intentsOf(c.id)).filter((i) => i.state === 'created' || i.state === 'pending').map((i) => i.id));
        const pages = (await pagesOf(c)).filter((p) => open.has(p.intentId));
        if (!pages.length) return what === 'race' ? payMany(c) : undefined;
        const target = c.r.pick(pages);
        await expireInCivora(target.intentId);
        c.log.push(`  ${target.intentId.slice(0, 8)} past its expiry in CIVORA, its page still open`);
        if (what === 'expire') return undefined;
        if (what === 'come-back') {
          // The new attempt must have the earlier page closed first: then only one of the tabs can take the payment.
          const key = randomUUID();
          c.keys.push(key);
          await payOnce(c, key);
          const tabs = c.r.shuffle(await pagesOf(c));
          await all(tabs.map((p) => onPage(c, p, true, false)));
          return undefined;
        }
        // A new attempt must have the page closed at the provider first; the citizen pays on it meanwhile.
        const key = randomUUID();
        c.keys.push(key);
        const delay = c.r.int(20);
        const wrongAmount = c.r.chance(0.1);
        await all<unknown>([(async () => {
          await sleep(delay);
          await onPage(c, target, true, wrongAmount);
        })(), payOnce(c, key)]);
        return undefined;
      }
      if (what === 'flush') return flush(c.r, false);
      const token = await sign(c.citizen);
      const ids = (await intentsOf(c.id)).map((i) => i.id);
      if (ids.length) {
        const one = await call(`/v1/payment-intents/${c.r.pick(ids)}`, token);
        if (one.status !== 200) throw failed(c, `reading a payment was answered ${one.status}`);
      }
      const fees = await call(`/v1/cases/${c.id}/payments`, token);
      if (fees.status !== 200) throw failed(c, `reading the case's payments was answered ${fees.status}`);
      return undefined;
    };

    // One payment taken at the provider whose webhook never reaches CIVORA, in a case left out of the rounds:
    // reconciliation has at least one charge to find.
    const forced = await runOf(citizens[0]!, 999);
    const first = await payOnce(forced, randomUUID());
    if (first.status !== 201) throw failed(forced, `the first payment was answered ${first.status}`);
    g.complete([...g.payments.values()].find((p) => p.intentId === first.body.id)!.providerRef, 'approve');
    forced.log.push('  page: charged; its webhook is lost');

    for (let round = 1; round <= ROUNDS; round += 1) {
      await all(runs.map((c) => act(c, round)));
      g.clearFaults();
    }
    // The provider delivers what it held back, until CIVORA takes it.
    const r = rng(seed);
    for (let pass = 1; held.length && pass <= 5; pass += 1) await flush(r, true);
    if (held.length) throw failed(null, `${held.length} webhooks still not taken after five deliveries`);

    // --- What happened, from both sides ---
    const cases = [...runs, forced];
    const caseIds = cases.map((c) => c.id);
    const runOfCase = (id: string) => cases.find((c) => c.id === id) ?? null;
    type Row = { id: string; case_id: string; fee_code: string; state: string; amount: string; second_charge: boolean };
    const intents = async () => new Map((await owner.query<Row>(
      'select id, case_id, fee_code, state, amount, second_charge from payments.payment_intent where case_id = any($1)', [caseIds])).rows.map((x) => [x.id, x]));
    const recorded = await intents();
    const merchant = provider().merchant(inst.tenant);
    const charged = [...g.payments.values()].filter((p) => p.merchant === merchant && p.state === 'charged');
    const amounts = new Set([...recorded.values()].map((i) => Number(i.amount)));
    assert.equal(amounts.size, 1, `seed ${seed}: every attempt is for the pack's fee`);
    const fee = [...amounts][0]!;
    // The provider's ledger: each charge is of an intent of these cases, for the fee, and no fee was charged twice.
    const perFee = new Map<string, string[]>();
    for (const p of charged) {
      const i = recorded.get(p.intentId);
      if (!i) throw failed(null, `the provider charged ${p.providerRef} for no intent of these cases`);
      if (p.amount !== fee) throw failed(runOfCase(i.case_id), `the provider charged ${p.amount}, not the fee ${fee}`);
      perFee.set(`${i.case_id} ${i.fee_code}`, [...(perFee.get(`${i.case_id} ${i.fee_code}`) ?? []), i.id]);
    }
    for (const [k, ids] of perFee) {
      if (ids.length > 1) throw failed(runOfCase(k.split(' ')[0]!), `P8-AC1: the fee ${k} was charged ${ids.length} times (${ids.join(', ')})`);
    }
    // CIVORA: no second charge, at most one success per case and fee, and every success was charged at the provider.
    const chargedIds = new Set(charged.map((p) => p.intentId));
    const successes = new Map<string, number>();
    for (const i of recorded.values()) {
      if (i.state === 'duplicate' || i.second_charge) throw failed(runOfCase(i.case_id), `intent ${i.id} is a second charge`);
      if (!PAID.has(i.state)) continue;
      if (!chargedIds.has(i.id)) throw failed(runOfCase(i.case_id), `intent ${i.id} is ${i.state} with no charge at the provider`);
      successes.set(`${i.case_id} ${i.fee_code}`, (successes.get(`${i.case_id} ${i.fee_code}`) ?? 0) + 1);
    }
    for (const [k, n] of successes) if (n > 1) throw failed(runOfCase(k.split(' ')[0]!), `${n} successes for the fee ${k}`);

    // --- Reconciliation finds exactly the charges CIVORA had not recorded (their webhook lost or refused) ---
    const unrecorded = charged.filter((p) => !PAID.has(recorded.get(p.intentId)!.state)).map((p) => p.intentId).sort();
    assert.ok(unrecorded.includes(first.body.id), `seed ${seed}: the charge whose webhook was lost is not recorded yet`);
    const days = [...new Set([...charged.map((p) => p.chargedOn!), today()])].sort();
    const found: Difference[] = [];
    for (const day of days) {
      const res = await call('/v1/admin/reconciliation', await inst.finance(), { method: 'POST', body: { day } });
      assert.equal(res.status, 200, `seed ${seed}: ${JSON.stringify(res.body)}`);
      found.push(...(res.body.batch.differenceList as Difference[]));
    }
    for (const d of found) {
      assert.deepEqual([d.kind, d.resolution, d.outcome], ['charge-not-recorded', 'applied', 'applied'], `seed ${seed}: ${JSON.stringify(d)}`);
    }
    assert.deepEqual(found.map((d) => d.intentId).sort(), unrecorded, `seed ${seed}: reconciliation applied other charges than those not recorded`);
    // Every charge is now the fee's one success, with one receipt for its amount; reconciling again matches.
    const afterwards = await intents();
    for (const p of charged) assert.equal(afterwards.get(p.intentId)!.state, 'succeeded', `seed ${seed}: intent ${p.intentId}`);
    assert.equal([...afterwards.values()].filter((i) => PAID.has(i.state)).length, charged.length, `seed ${seed}: a success without a charge`);
    const receipts = (await owner.query<{ intent_id: string; amount: string; second_charge: boolean }>(
      "select intent_id, amount, second_charge from payments.receipt where kind = 'payment' and case_id = any($1)", [caseIds])).rows;
    assert.deepEqual(receipts.map((x) => x.intent_id).sort(), [...chargedIds].sort(), `seed ${seed}: one receipt per charge`);
    for (const x of receipts) assert.deepEqual([Number(x.amount), x.second_charge], [fee, false], `seed ${seed}: receipt of ${x.intent_id}`);
    for (const day of days) {
      const again = await call('/v1/admin/reconciliation', await inst.finance(), { method: 'POST', body: { day } });
      assert.equal(again.body.batch?.state, 'matched', `seed ${seed}, ${day}: ${JSON.stringify(again.body)}`);
    }
    return `seed ${seed}: ${cases.length} cases, ${afterwards.size} attempts, ${charged.length} fees charged once each, `
      + `${unrecorded.length} found by reconciliation; ${tally}`;
  };

  for (const seed of SEEDS) {
    it(`seed ${seed}: ${ROUNDS} rounds of concurrent requests, provider faults and webhooks lost, repeated, late, altered or stale`, async (t) => {
      t.diagnostic(await chaos(seed));
    });
  }
});
