import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { PAYMENT_PROVIDER, type PaymentProvider, type SettlementLine } from '../integrations/public-api';
import type { Payments } from './payments.service';
import { PAYMENTS } from './tokens';
import { ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

/**
 * Phase 8 week 1, end to end: paying a case fee through the API (P8-API1, P8-API2) on the real application, as the
 * least-privilege database role, with tokens signed the way Keycloak signs them and the SIMULATED card provider
 * (founder decision P8-DEC1 (a)): no money moves, no provider is contacted. The amount comes from the pack's fee, the
 * Idempotency-Key finds the same payment, a second attempt while one is open is refused, a provider timeout is
 * retried without a second charge, and nobody else sees the payment. Synthetic data only.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const INTAKE = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };
const FEE = 'SYNTHETIC-FEE';
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };

describe('payments API, end to end (Phase 8 weeks 1 to 6)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let dbUrl = '';
  const tenant = randomUUID();
  const tenantB = randomUUID();
  const t: Record<string, string> = {};
  const person: Record<string, string> = {};

  before(async () => {
    dbName = `payments_e2e_${Date.now()}_${process.pid}`;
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
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    const now = () => Math.floor(Date.now() / 1000);
    const sign = (sub: string, x: { staff?: { tenant: string; roles: string[] }; authTime?: number | null } = {}) =>
      new SignJWT({ typ: 'Bearer', ...(x.staff ? { tenant_id: x.staff.tenant, realm_access: { roles: x.staff.roles } } : {}),
        ...(x.authTime === null ? {} : { auth_time: x.authTime ?? now(), acr: '1' }) })
        .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(x.staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
        .setIssuedAt().setExpirationTime('10m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS,
      OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'), SLA_SWEEP_SECONDS: 'off', PAYMENTS_MODE: 'simulated',
      // Week 6: the fraud check runs only when a test asks for it (its timer would check at its own moment).
      PAYMENTS_FRAUD_CHECK_SECONDS: '0',
      PAYMENTS_SIM_WEBHOOK_SECRET: randomBytes(32).toString('base64url'), PAYMENTS_RETURN_URL: 'https://app.civora.example.invalid/payments',
      // As in the nightly harness: the simulated page served by the core itself, on plain http to this machine (the
      // port here is never called: the tests reach the page through \`base\`). Migration 1767096000000.
      PAYMENTS_SIM_PAGE_URL: 'http://127.0.0.1:9/sim-psp' });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    t.citizen = await sign('pay-citizen-1');
    t.other = await sign('pay-citizen-2');
    t.payer = await sign('pay-citizen-3');
    // Week 4: their own citizens (opening cases is rate-limited per person).
    t.buyer = await sign('pay-citizen-4');
    t.buyer2 = await sign('pay-citizen-5');
    t.stale = await sign('pay-citizen-1', { authTime: now() - 3600 });
    t.noAuthTime = await sign('pay-citizen-1', { authTime: null });
    t.officer = await sign('pay-officer', { staff: { tenant, roles: ['case-handler'] } });
    t.admin = await sign('pay-admin', { staff: { tenant, roles: ['tenant-admin'] } });
    t.supervisor = await sign('pay-supervisor', { staff: { tenant, roles: ['supervisor'] } });
    // Week 4: a second supervisor of the office, for refunds that need a second person (four eyes).
    t.supervisor2 = await sign('pay-supervisor-2', { staff: { tenant, roles: ['supervisor'] } });
    t.south = await sign('pay-south-officer', { staff: { tenant, roles: ['case-handler'] } });
    t.officerB = await sign('pay-officer-b', { staff: { tenant: tenantB, roles: ['case-handler'] } });
    // Week 5 (P8-D4): the institution's finance staff (a realm role), another institution's, and a citizen of their own.
    t.finance = await sign('pay-finance', { staff: { tenant, roles: ['finance'] } });
    t.financeStale = await sign('pay-finance', { staff: { tenant, roles: ['finance'] }, authTime: now() - 3600 });
    t.financeB = await sign('pay-finance-b', { staff: { tenant: tenantB, roles: ['finance'] } });
    t.recon = await sign('pay-citizen-6');
    // People exist in iam once they have called /v1/me (as in the cases and appointments tests).
    for (const k of ['citizen', 'other', 'payer', 'buyer', 'buyer2', 'officer', 'admin', 'supervisor', 'supervisor2', 'south', 'officerB', 'finance', 'financeB', 'recon']) {
      const me = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${t[k]}` } });
      assert.equal(me.status, 200);
      person[k] = ((await me.json()) as { id: string }).id;
    }
    // The institution offers the case type.
    const offer = await fetch(`${base}/v1/workspace/offerings/${BIRTH}`, { method: 'PUT',
      headers: { authorization: `Bearer ${t.admin}`, 'content-type': 'application/json' }, body: JSON.stringify({ institution: INST, active: true }) });
    assert.equal(offer.status, 204);
    // An office of the institution serving the jurisdiction the cases are opened in.
    const unit = randomUUID();
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query("insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values ($1, $2, null, 'branch', 'Payments office (synthetic)')", [unit, tenant]);
      // Week 3: staff of the office, its supervisor, staff of another office of the institution, staff of another institution.
      const south = randomUUID();
      const unitB = randomUUID();
      await owner.query(`insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values
        ($1, $2, null, 'branch', 'South office (synthetic)'), ($3, $4, null, 'branch', 'Office of B (synthetic)')`, [south, tenant, unitB, tenantB]);
      const m = (who: string, u: string, role: string) => owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, $3)', [person[who], u, role]);
      await m('officer', unit, 'member');
      await m('supervisor', unit, 'supervisor');
      await m('supervisor2', unit, 'supervisor');
      await m('south', south, 'member');
      await m('officerB', unitB, 'member');
    } finally {
      await owner.end();
    }
    const office = await fetch(`${base}/v1/workspace/offices/${unit}`, { method: 'PUT',
      headers: { authorization: `Bearer ${t.admin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: { ar: 'مكتب اصطناعي', fr: 'Bureau synthétique', en: 'Synthetic office' }, jurisdictions: ['TN-11'], active: true }) });
    assert.equal(office.status, 204);
  });
  after(async () => {
    await app?.close();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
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
  const pay = (token: string, body: unknown, key?: string) => call('/v1/payment-intents', token, { method: 'POST', body, key });
  const newCase = async (token = t.citizen!): Promise<string> => {
    const r = await call('/v1/cases', token, { method: 'POST', body: { tenantId: tenant, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  type Webhook = { body: Buffer; headers: Record<string, string> };
  const gateway = () => (app.get<PaymentProvider>(PAYMENT_PROVIDER, { strict: false }) as unknown as {
    gateway: { failNextCreate(f: string): void; failNextStatus(): void; payments: Map<string, { providerRef: string; intentId: string; amount: number }>;
      complete(ref: string, outcome: 'approve' | 'decline', faults?: { reportedAmount?: number }): Webhook; sign(body: Buffer, at: Date): Webhook;
      charges(): Map<string, number> } }).gateway;
  const refOf = (intentId: string) => [...gateway().payments.values()].find((p) => p.intentId === intentId)!.providerRef;
  /** The provider delivers a webhook: its exact bytes and headers, no user token. */
  const deliver = async (w: Webhook, provider = 'simulated-card') => {
    const res = await fetch(`${base}/v1/webhooks/payments/${provider}`, { method: 'POST', headers: w.headers, body: w.body });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };
  const events = async (id: string) => (await call(`/v1/payment-intents/${id}`, t.citizen)).body.events as { kind: string; source: string; state: string }[];
  const stateOf = async (id: string, token = t.citizen) => (await call(`/v1/payment-intents/${id}`, token)).body.state as string;
  /** CIVORA's clock has passed the intent's expiry (the provider's page closes at the same time; here it is still open). */
  const expireInCivora = async (id: string, state?: string) => {
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query("update payments.payment_intent set created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour', state = coalesce($2, state) where id = $1",
        [id, state ?? null]);
    } finally {
      await owner.end();
    }
  };
  const intentsOf = async (caseId: string) => {
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      return (await owner.query('select id, state from payments.payment_intent where case_id = $1 order by created_at', [caseId])).rows as { id: string; state: string }[];
    } finally {
      await owner.end();
    }
  };

  it('week 6 (self-review S8-1): each count a payment alert reads is there at 0 from the start, so that the alert sees the first event', async () => {
    // The first test of the file: nothing has been paid, refunded or reconciled by a person yet. The schedule's first
    // round (five seconds after the start) may have reconciled a day already: its runs are only required to be there.
    const metrics = await (await fetch(`${base}/metrics`)).text();
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const series = (name: string, labels: Record<string, string>, value = '0') => assert.match(metrics,
      new RegExp(`^${esc(`${name}{${Object.entries({ provider: 'simulated-card', ...labels }).map(([k, v]) => `${k}="${v}"`).join(',')}}`)} ${value}$`, 'm'),
      `${name} ${JSON.stringify(labels)}`);
    for (const outcome of ['applied', 'duplicate-payment', 'no-change', 'amount-mismatch', 'duplicate-event', 'unknown-intent']) {
      series('civora_payment_webhooks_total', { outcome });
    }
    for (const reason of ['signature', 'stale', 'malformed', 'unsupported']) series('civora_payment_webhooks_rejected_total', { reason });
    for (const outcome of ['applied', 'duplicate-payment', 'no-change', 'amount-mismatch', 'unknown-intent', 'unavailable']) {
      series('civora_payment_attempt_checks_total', { outcome });
    }
    for (const outcome of ['applied', 'no-change', 'amount-mismatch', 'duplicate-event', 'unknown-refund']) {
      series('civora_payment_refund_webhooks_total', { outcome });
    }
    for (const outcome of ['sent', 'refused', 'unavailable']) series('civora_payment_refunds_sent_total', { outcome });
    for (const outcome of ['matched', 'differences', 'already-done', 'failed', 'unavailable']) {
      series('civora_payment_reconciliation_runs_total', { source: 'staff', outcome });
      series('civora_payment_reconciliation_runs_total', { source: 'schedule', outcome }, '\\d+');
    }
    for (const kind of ['charge-without-intent', 'charge-not-recorded', 'charge-amount-differs', 'charge-without-line', 'refund-without-record',
      'refund-not-recorded', 'refund-amount-differs', 'refund-without-line', 'line-repeated']) {
      for (const resolution of ['open', 'applied']) series('civora_payment_reconciliation_differences_total', { kind, resolution });
    }
    // Only the configured provider's: nothing for a provider that is not configured.
    assert.doesNotMatch(metrics, /civora_payment_webhooks_total\{provider="unknown"/);
  });

  it('a citizen pays a fee of their open case: the amount is the pack\'s fee, never the client\'s; the provider\'s page is returned', async () => {
    const caseId = await newCase();
    const key = randomUUID();
    const r = await pay(t.citizen!, { caseId, feeCode: FEE, amount: 1, currency: 'EUR' }, key);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const i = r.body;
    assert.equal(i.caseId, caseId);
    assert.equal(i.feeCode, FEE);
    assert.equal(i.amount, 2500);
    assert.equal(i.currency, 'TND');
    assert.equal(i.minorUnits, 3);
    assert.equal(i.state, 'pending');
    assert.equal(i.simulated, true);
    assert.equal(i.provider, 'simulated-card');
    assert.equal(i.fee.basis, 'illustrative-synthetic');
    assert.match(i.fee.label.en, /illustrative/);
    assert.match(i.reference, /^PAY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.match(i.redirectUrl, /^http:\/\/127\.0\.0\.1:9\/sim-psp\/pay\/pay_[A-Za-z0-9_-]+$/);
    // The provider was asked for the pack's amount.
    const charged = [...gateway().payments.values()].filter((p) => p.intentId === i.id);
    assert.deepEqual(charged.map((p) => p.amount), [2500]);

    // The same key and request: the same payment (200), nothing new at the provider.
    const again = await pay(t.citizen!, { caseId, feeCode: FEE }, key);
    assert.equal(again.status, 200);
    assert.equal(again.body.id, i.id);
    assert.equal([...gateway().payments.values()].filter((p) => p.intentId === i.id).length, 1);
    // The same key with another request: 422.
    const reused = await pay(t.citizen!, { caseId: await newCase(), feeCode: FEE }, key);
    assert.equal(reused.status, 422);
    assert.equal(reused.body.code, 'idempotency-key-reused');
    // Another key while this one is open: 409 with the open payment to resume.
    const second = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'payment-open');
    assert.equal(second.headers.get('location'), `/v1/payment-intents/${i.id}`);

    const got = await call(`/v1/payment-intents/${i.id}`, t.citizen);
    assert.equal(got.status, 200);
    assert.deepEqual(got.body.events.map((e: { kind: string }) => e.kind), ['created', 'sent-to-provider']);
    const mine = await call('/v1/me/payments', t.citizen);
    assert.ok((mine.body as { id: string }[]).some((x) => x.id === i.id));
  });

  it('a recent sign-in, an Idempotency-Key and a valid request are required; only the applicant pays; nobody else reads the payment', async () => {
    const caseId = await newCase();
    const stale = await pay(t.stale!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(stale.status, 401);
    assert.match(stale.headers.get('www-authenticate') ?? '', /insufficient_user_authentication/);
    assert.equal((await pay(t.noAuthTime!, { caseId, feeCode: FEE }, randomUUID())).status, 401);
    assert.equal((await pay(t.citizen!, { caseId, feeCode: FEE })).status, 400, 'no Idempotency-Key');
    assert.equal((await pay(t.citizen!, { caseId, feeCode: FEE }, 'not-a-uuid')).status, 400);
    assert.equal((await pay(t.citizen!, { caseId: 'x', feeCode: FEE }, randomUUID())).status, 400);
    assert.equal((await pay(t.citizen!, { caseId, feeCode: 'no such fee' }, randomUUID())).status, 400);
    assert.equal((await pay(t.citizen!, { caseId, feeCode: 'NO-SUCH-FEE' }, randomUUID())).status, 404);
    assert.equal((await pay(t.other!, { caseId, feeCode: FEE }, randomUUID())).status, 404, 'another person\'s case');
    assert.equal((await pay(t.citizen!, { caseId: randomUUID(), feeCode: FEE }, randomUUID())).status, 404);
    assert.equal((await pay(t.officer!, { caseId, feeCode: FEE }, randomUUID())).status, 403, 'staff');
    assert.equal((await call('/v1/payment-intents', undefined, { method: 'POST', body: { caseId, feeCode: FEE }, key: randomUUID() })).status, 401);

    const mine = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(mine.status, 201);
    assert.equal((await call(`/v1/payment-intents/${mine.body.id}`, t.other)).status, 404);
    assert.equal((await call(`/v1/payment-intents/${mine.body.id}`, t.officer)).status, 403);
    assert.equal((await call(`/v1/payment-intents/${mine.body.id}`)).status, 401);
    assert.equal((await call('/v1/payment-intents/not-a-uuid', t.citizen)).status, 404);
    assert.equal(((await call('/v1/me/payments', t.other)).body as unknown[]).length, 0);
  });

  it('ten concurrent attempts at one fee with different keys: one payment, nine refused (P8-AC1)', async () => {
    const caseId = await newCase();
    const res = await Promise.all(Array.from({ length: 10 }, () => pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID())));
    assert.deepEqual(res.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409, 409, 409, 409, 409]);
    const id = res.find((r) => r.status === 201)!.body.id;
    assert.equal([...gateway().payments.values()].filter((p) => p.intentId === id).length, 1);
    assert.ok(res.filter((r) => r.status === 409).every((r) => r.body.code === 'payment-open' && r.headers.get('location') === `/v1/payment-intents/${id}`));
    // Once it has succeeded (the provider's webhook), the fee is paid: 409 fee-already-paid.
    assert.equal((await deliver(gateway().complete(refOf(id), 'approve'))).body.outcome, 'applied');
    const paid = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(paid.status, 409);
    assert.equal(paid.body.code, 'fee-already-paid');
    assert.equal(paid.headers.get('location'), null);
  });

  it('the provider times out after recording the payment: 503, then the retry with the same key finds that payment, not a second one', async () => {
    const caseId = await newCase();
    const key = randomUUID();
    gateway().failNextCreate('timeout-after-record');
    const first = await pay(t.citizen!, { caseId, feeCode: FEE }, key);
    assert.equal(first.status, 503);
    assert.equal(first.headers.get('retry-after'), '5');
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      const rows = (await owner.query('select id, state from payments.payment_intent where case_id = $1', [caseId])).rows;
      assert.deepEqual(rows.map((r) => r.state), ['created']);
      const retry = await pay(t.citizen!, { caseId, feeCode: FEE }, key);
      assert.equal(retry.status, 200);
      assert.equal(retry.body.id, rows[0].id);
      assert.equal(retry.body.state, 'pending');
      assert.equal([...gateway().payments.values()].filter((p) => p.intentId === rows[0].id).length, 1);
      // Before recording: nothing at the provider, then the retry makes the payment once.
      const caseId2 = await newCase();
      const key2 = randomUUID();
      gateway().failNextCreate('timeout-before-record');
      assert.equal((await pay(t.citizen!, { caseId: caseId2, feeCode: FEE }, key2)).status, 503);
      const retry2 = await pay(t.citizen!, { caseId: caseId2, feeCode: FEE }, key2);
      assert.equal(retry2.status, 200);
      assert.equal([...gateway().payments.values()].filter((p) => p.intentId === retry2.body.id).length, 1);
    } finally {
      await owner.end();
    }
  });

  it('a closed case is not paid for', async () => {
    const caseId = await newCase();
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query('update cases."case" set closed_at = now() where id = $1', [caseId]);
    } finally {
      await owner.end();
    }
    assert.equal((await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID())).status, 409);
  });

  // --- Week 2: the provider's webhooks (P8-API2, P8-A3, P8-A4, P8-SEC2, P8-SEC3, P8-T2) ---

  it('week 2: a signed success moves the payment to succeeded; delivered again it changes nothing; the citizen sees it paid', async () => {
    const caseId = await newCase();
    const r = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(r.status, 201);
    const w = gateway().complete(refOf(r.body.id), 'approve');
    assert.deepEqual(await deliver(w), { status: 200, body: { received: true, outcome: 'applied' } });
    assert.deepEqual(await deliver(w), { status: 200, body: { received: true, outcome: 'duplicate-event' } });
    // The provider's page completed again: the same success webhook, the same event id.
    assert.equal((await deliver(gateway().complete(refOf(r.body.id), 'approve'))).body.outcome, 'duplicate-event');
    const i = (await call(`/v1/payment-intents/${r.body.id}`, t.citizen)).body;
    assert.equal(i.state, 'succeeded');
    assert.match(i.paidAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(i.redirectUrl, null);
    assert.deepEqual(i.events.map((e: { kind: string; source: string }) => `${e.kind}/${e.source}`), ['created/api', 'sent-to-provider/api', 'succeeded/provider']);
    assert.equal(gateway().charges().get(r.body.id), 1);
    // The metrics carry the provider and the outcome only.
    const metrics = await (await fetch(`${base}/metrics`)).text();
    assert.match(metrics, /civora_payment_webhooks_total\{provider="simulated-card",outcome="applied"\} [1-9]/);
    assert.match(metrics, /civora_payment_webhooks_total\{provider="simulated-card",outcome="duplicate-event"\} [1-9]/);
  });

  it('week 2: an altered body, a wrong or missing signature, a stale one, an unknown provider or a body that is not a webhook is refused and nothing is kept', async () => {
    const caseId = await newCase();
    const r = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    const ref = refOf(r.body.id);
    const good = gateway().complete(ref, 'approve');
    const json = JSON.parse(good.body.toString('utf8'));
    // The body changed after signing (a lower amount): the signature no longer matches.
    const altered = Buffer.from(JSON.stringify({ ...json, data: { ...json.data, amount: 1 } }));
    assert.equal((await deliver({ body: altered, headers: good.headers })).status, 401);
    assert.equal((await deliver({ body: good.body, headers: { 'content-type': 'application/json' } })).status, 401);
    const wrong = good.headers['x-sim-signature']!.replace(/v1=[0-9a-f]/, (m) => (m.endsWith('0') ? 'v1=1' : 'v1=0'));
    assert.equal((await deliver({ body: good.body, headers: { ...good.headers, 'x-sim-signature': wrong } })).status, 401);
    // Signed by the provider, but ten minutes ago: outside the five-minute window (a replay).
    assert.equal((await deliver(gateway().sign(good.body, new Date(Date.now() - 600_000)))).status, 401);
    assert.equal((await deliver(good, 'another-psp')).status, 404);
    // Signed, but not a webhook of this provider; or holding something shaped like a card number (P8-SEC1).
    assert.equal((await deliver(gateway().sign(Buffer.from('{"hello":"world"}'), new Date()))).status, 400);
    const card = Buffer.from(JSON.stringify({ ...json, note: '4111 1111 1111 1111' }));
    assert.equal((await deliver(gateway().sign(card, new Date()))).status, 400);
    // A refund event (week 4) naming a refund CIVORA never made: verified, nothing applied or kept.
    const refund = Buffer.from(JSON.stringify({ ...json, type: 'refund.succeeded', data: { ...json.data, refund: randomUUID() } }));
    assert.deepEqual((await deliver(gateway().sign(refund, new Date()))).body, { received: true, outcome: 'unknown-refund' });
    // Not JSON at all.
    const text = await fetch(`${base}/v1/webhooks/payments/simulated-card`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'hello' });
    assert.equal(text.status, 400);
    // Nothing of these was kept: the payment is still pending, its history unchanged; the real webhook still applies.
    assert.deepEqual((await events(r.body.id)).map((e) => e.kind), ['created', 'sent-to-provider']);
    assert.equal((await deliver(good)).body.outcome, 'applied');
    const metrics = await (await fetch(`${base}/metrics`)).text();
    for (const reason of ['signature', 'stale', 'malformed']) {
      assert.match(metrics, new RegExp(`civora_payment_webhooks_rejected_total\\{provider="simulated-card",reason="${reason}"\\} [1-9]`));
    }
    assert.match(metrics, /civora_payment_refund_webhooks_total\{provider="simulated-card",outcome="unknown-refund"\} [1-9]/);
    assert.match(metrics, /civora_payment_webhooks_rejected_total\{provider="unknown",reason="unknown-provider"\} [1-9]/);
  });

  it('week 2: the provider reports another amount than the payment\'s: recorded and refused, the payment stays pending (P8-SEC3)', async () => {
    const caseId = await newCase();
    const r = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    const w = gateway().complete(refOf(r.body.id), 'approve', { reportedAmount: 1 });
    assert.deepEqual(await deliver(w), { status: 200, body: { received: true, outcome: 'amount-mismatch' } });
    const i = (await call(`/v1/payment-intents/${r.body.id}`, t.citizen)).body;
    assert.equal(i.state, 'pending');
    assert.equal(i.paidAt, null);
    assert.deepEqual(i.events.at(-1), { seq: 3, at: i.events.at(-1).at, kind: 'amount-mismatch', source: 'provider', state: 'pending' });
    assert.equal((await deliver(w)).body.outcome, 'duplicate-event');
    assert.match(await (await fetch(`${base}/metrics`)).text(), /civora_payment_webhooks_total\{provider="simulated-card",outcome="amount-mismatch"\} [1-9]/);
  });

  it('week 2: a decline fails the payment and a new attempt pays the fee; reordered events of one payment end in its success', async () => {
    const caseId = await newCase();
    const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal((await deliver(gateway().complete(refOf(a.body.id), 'decline'))).body.outcome, 'applied');
    assert.equal((await call(`/v1/payment-intents/${a.body.id}`, t.citizen)).body.state, 'failed');
    const b = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(b.status, 201);
    assert.equal(b.body.state, 'pending');
    // a's page could still take another try: it was closed at the provider before b started (P8-AC1).
    assert.equal(await stateOf(a.body.id), 'cancelled');
    assert.deepEqual((await events(a.body.id)).map((e) => `${e.kind}/${e.source}`),
      ['created/api', 'sent-to-provider/api', 'failed/provider', 'cancelled/reconciliation']);
    assert.throws(() => gateway().complete(refOf(a.body.id), 'approve'), /cancelled/);
    // b is declined, then approved on the provider's page; the provider delivers the approval first.
    const declined = gateway().complete(refOf(b.body.id), 'decline');
    const approved = gateway().complete(refOf(b.body.id), 'approve');
    assert.equal((await deliver(approved)).body.outcome, 'applied');
    assert.equal((await deliver(declined)).body.outcome, 'no-change');
    assert.equal((await call(`/v1/payment-intents/${b.body.id}`, t.citizen)).body.state, 'succeeded');
    assert.equal((await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID())).body.code, 'fee-already-paid');
  });

  it('week 2 (P8-AC1): paid on the provider\'s page while its webhook is late: the next attempt asks the provider first, finds it paid, and charges nothing twice', async () => {
    const caseId = await newCase();
    const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    // The citizen pays on a's page; the provider's webhook is held up.
    const held = gateway().complete(refOf(a.body.id), 'approve');
    await expireInCivora(a.body.id);
    const b = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(b.status, 409);
    assert.equal(b.body.code, 'fee-already-paid');
    assert.equal(await stateOf(a.body.id), 'succeeded');
    assert.deepEqual((await events(a.body.id)).map((e) => `${e.kind}/${e.source}`), ['created/api', 'sent-to-provider/api', 'succeeded/reconciliation']);
    assert.deepEqual((await intentsOf(caseId)).map((r) => r.state), ['succeeded']);
    // The webhook arrives afterwards: nothing changes.
    assert.equal((await deliver(held)).body.outcome, 'no-change');
    assert.equal(gateway().charges().get(a.body.id), 1);
    assert.match(await (await fetch(`${base}/metrics`)).text(), /civora_payment_attempt_checks_total\{provider="simulated-card",outcome="applied"\} [1-9]/);
  });

  it('week 2 (P8-AC1): an expired attempt whose page is still open is closed at the provider before the next starts; it can no longer be paid', async () => {
    const caseId = await newCase();
    const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    await expireInCivora(a.body.id);
    const b = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(b.status, 201);
    assert.equal(await stateOf(a.body.id), 'cancelled');
    assert.throws(() => gateway().complete(refOf(a.body.id), 'approve'), /cancelled/);
    assert.equal((await deliver(gateway().complete(refOf(b.body.id), 'approve'))).body.outcome, 'applied');
    assert.equal(gateway().charges().get(a.body.id) ?? 0, 0);
    assert.equal(gateway().charges().get(b.body.id), 1);
  });

  it('week 2 (P8-AC1): the provider does not answer about the earlier attempt: nothing starts (503); asked again, it starts once', async () => {
    const caseId = await newCase();
    const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    await expireInCivora(a.body.id);
    const key = randomUUID();
    gateway().failNextStatus();
    const first = await pay(t.citizen!, { caseId, feeCode: FEE }, key);
    assert.equal(first.status, 503);
    assert.equal(first.headers.get('retry-after'), '5');
    assert.equal(first.body.code, undefined, 'the earlier attempt\'s id is never given');
    assert.deepEqual((await intentsOf(caseId)).map((r) => r.state), ['pending']);
    const retry = await pay(t.citizen!, { caseId, feeCode: FEE }, key);
    assert.equal(retry.status, 201);
    assert.deepEqual((await intentsOf(caseId)).map((r) => r.state), ['cancelled', 'pending']);
    assert.match(await (await fetch(`${base}/metrics`)).text(), /civora_payment_attempt_checks_total\{provider="simulated-card",outcome="unavailable"\} [1-9]/);
  });

  it('week 2 (P8-AC1): a late success closes the attempt that replaced it, at the provider too; if that one was paid first, it is recorded as a duplicate', async () => {
    // An attempt closed in CIVORA while its page was still open (as before this check existed): its success arrives late.
    const caseId = await newCase();
    const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    await expireInCivora(a.body.id, 'expired');
    const b = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal(b.status, 201);
    assert.equal((await deliver(gateway().complete(refOf(a.body.id), 'approve'))).body.outcome, 'applied');
    assert.equal(await stateOf(b.body.id), 'cancelled');
    assert.equal((await call(`/v1/payment-intents/${b.body.id}`, t.citizen)).body.redirectUrl, null);
    // b's page was closed at the provider as well: it cannot be paid.
    assert.throws(() => gateway().complete(refOf(b.body.id), 'approve'), /cancelled/);
    assert.equal(gateway().charges().get(b.body.id) ?? 0, 0);

    // Again, but b's page was paid before the late success (its webhook held up): closing it finds the charge.
    const case2 = await newCase();
    const c = await pay(t.citizen!, { caseId: case2, feeCode: FEE }, randomUUID());
    await expireInCivora(c.body.id, 'expired');
    const d = await pay(t.citizen!, { caseId: case2, feeCode: FEE }, randomUUID());
    const heldD = gateway().complete(refOf(d.body.id), 'approve');
    assert.equal((await deliver(gateway().complete(refOf(c.body.id), 'approve'))).body.outcome, 'applied');
    assert.equal(await stateOf(d.body.id), 'duplicate');
    assert.equal((await deliver(heldD)).body.outcome, 'no-change');
    const mine = (await call('/v1/me/payments', t.citizen)).body as { caseId: string; state: string }[];
    assert.deepEqual(mine.filter((p) => p.caseId === case2).map((p) => p.state).sort(), ['duplicate', 'succeeded']);
    assert.match(await (await fetch(`${base}/metrics`)).text(), /civora_payment_attempt_checks_total\{provider="simulated-card",outcome="duplicate-payment"\} [1-9]/);
  });

  it('week 2: the provider recorded the payment but its answer was lost; its webhook pays the intent, and the retry with the same key answers it paid', async () => {
    const caseId = await newCase();
    const key = randomUUID();
    gateway().failNextCreate('timeout-after-record');
    assert.equal((await pay(t.citizen!, { caseId, feeCode: FEE }, key)).status, 503);
    const pending = [...gateway().payments.values()].filter((p) => p.amount === 2500);
    const intentId = pending.at(-1)!.intentId;
    assert.equal((await deliver(gateway().complete(refOf(intentId), 'approve'))).body.outcome, 'applied');
    const retry = await pay(t.citizen!, { caseId, feeCode: FEE }, key);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.id, intentId);
    assert.equal(retry.body.state, 'succeeded');
    assert.equal(gateway().charges().get(intentId), 1);
  });

  type Fee = { code: string; status: string; canPay: boolean; amount: number; intentId: string | null; reference: string | null; paidAt: string | null; label: unknown };
  type Change = { intentId: string; kind: string; state: string; source?: string; feeCode: string; reference: string };
  const casePayments = (caseId: string, token?: string) => call(`/v1/cases/${caseId}/payments`, token);

  it('week 3 (P8-F1): the applicant sees the fees of their case, where each stands and whether they can pay it, and the changes that matter to them', async () => {
    const caseId = await newCase();
    let v = await casePayments(caseId, t.citizen);
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(v.body.caseId, caseId);
    assert.equal(v.body.currency, 'TND');
    assert.equal(v.body.minorUnits, 3);
    assert.equal(v.body.simulated, true);
    const unpaid = (v.body.fees as Fee[]).find((f) => f.code === FEE)!;
    assert.deepEqual([unpaid.status, unpaid.canPay, unpaid.amount, unpaid.intentId], ['unpaid', true, 2500, null]);
    assert.ok(unpaid.label, 'the fee\'s label comes from the pack');
    assert.deepEqual(v.body.history, []);

    const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    v = await casePayments(caseId, t.citizen);
    assert.deepEqual((v.body.fees as Fee[]).filter((f) => f.code === FEE).map((f) => [f.status, f.canPay, f.intentId]), [['in-progress', false, a.body.id]]);
    assert.equal((await deliver(gateway().complete(refOf(a.body.id), 'decline'))).body.outcome, 'applied');
    v = await casePayments(caseId, t.citizen);
    assert.deepEqual((v.body.fees as Fee[]).filter((f) => f.code === FEE).map((f) => [f.status, f.canPay]), [['declined', true]]);

    const b = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal((await deliver(gateway().complete(refOf(b.body.id), 'approve'))).body.outcome, 'applied');
    v = await casePayments(caseId, t.citizen);
    const paid = (v.body.fees as Fee[]).find((f) => f.code === FEE)!;
    assert.deepEqual([paid.status, paid.canPay, paid.intentId, paid.reference], ['paid', false, b.body.id, b.body.reference]);
    assert.match(paid.paidAt!, /^\d{4}-\d{2}-\d{2}T/);
    // Not the hand-over to the provider, and no source: what happened to each attempt, in order.
    const h = v.body.history as Change[];
    assert.deepEqual(h.map((e) => `${e.intentId === a.body.id ? 'a' : 'b'}:${e.kind}`),
      ['a:created', 'a:failed', 'a:cancelled', 'b:created', 'b:succeeded']);
    assert.ok(h.every((e) => e.source === undefined && e.feeCode === FEE));
  });

  it('week 3 (P8-F1): staff of the office that holds the case, and its supervisor, see every change and its source (Cedar payment:view); nobody else sees anything', async () => {
    const caseId = await newCase();
    const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal((await deliver(gateway().complete(refOf(a.body.id), 'approve'))).body.outcome, 'applied');
    for (const who of ['officer', 'supervisor']) {
      const v = await casePayments(caseId, t[who]);
      assert.equal(v.status, 200, `${who}: ${JSON.stringify(v.body)}`);
      const fee = (v.body.fees as Fee[]).find((f) => f.code === FEE)!;
      assert.deepEqual([fee.status, fee.canPay, fee.intentId], ['paid', false, a.body.id], who);
      assert.deepEqual((v.body.history as Change[]).map((e) => `${e.kind}/${e.source}`), ['created/api', 'sent-to-provider/api', 'succeeded/provider'], who);
    }
    // Another office of the institution, its administrator (no office), another institution, another citizen: as if there were no case.
    for (const who of ['south', 'admin', 'officerB', 'other']) {
      const v = await casePayments(caseId, t[who]);
      assert.equal(v.status, 404, `${who}: ${JSON.stringify(v.body)}`);
      assert.equal(JSON.stringify(v.body).includes(a.body.reference), false, who);
    }
    assert.equal((await casePayments(randomUUID(), t.officer)).status, 404);
    assert.equal((await casePayments('not-a-case', t.citizen)).status, 404);
    assert.equal((await casePayments(caseId)).status, 401);
    // Staff still do not start or read a payment by its id: they read the case's payments.
    assert.equal((await call(`/v1/payment-intents/${a.body.id}`, t.officer)).status, 403);
  });

  it('week 3 (P8-F1): a closed case\'s unpaid fee is shown but cannot be paid', async () => {
    const caseId = await newCase();
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query('update cases."case" set closed_at = now() where id = $1', [caseId]);
    } finally {
      await owner.end();
    }
    const v = await casePayments(caseId, t.citizen);
    assert.equal(v.status, 200);
    assert.deepEqual((v.body.fees as Fee[]).filter((f) => f.code === FEE).map((f) => [f.status, f.canPay]), [['unpaid', false]]);
  });

  // --- Week 3: the simulated provider's page (served by the core in simulated mode only; docs/phase-8/01 §4.2) ---
  const page = async (redirectUrl: string, lang = 'en') => {
    const res = await fetch(`${base}${new URL(redirectUrl).pathname}?lang=${lang}`);
    return { status: res.status, headers: res.headers, html: await res.text() };
  };
  const submit = async (redirectUrl: string, form: Record<string, string>) => {
    const res = await fetch(`${base}${new URL(redirectUrl).pathname}`, { method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    return { status: res.status, location: res.headers.get('location'), html: await res.text() };
  };
  const tokenOf = (html: string) => /name="token" value="([^"]+)"/.exec(html)![1]!;

  it('week 3: the simulated page says it is a simulation, asks for no card, and its approval reaches CIVORA as a signed webhook; the citizen is sent back', async () => {
    process.env.PAYMENTS_SIM_WEBHOOK_URL = `${base}/v1/webhooks/payments/simulated-card`;
    try {
      const caseId = await newCase();
      const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
      const shown = await page(a.body.redirectUrl, 'ar');
      assert.equal(shown.status, 200);
      assert.match(shown.headers.get('content-type')!, /^text\/html/);
      const csp = shown.headers.get('content-security-policy')!;
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /form-action 'self' https:\/\/app\.civora\.example\.invalid/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.doesNotMatch(csp, /script-src|unsafe-inline/);
      assert.equal(shown.headers.get('cache-control'), 'no-store');
      assert.match(shown.html, /<html lang="ar" dir="rtl">/);
      assert.match(shown.html, /محاكاة/);
      assert.match(shown.html, /SIMULATED-MERCHANT-/);
      // No field but the hidden token and language: no card number, expiry or code can be typed here (P8-SEC1).
      assert.deepEqual([...shown.html.matchAll(/<input [^>]*type="([^"]+)"/g)].map((m) => m[1]), ['hidden', 'hidden']);
      assert.doesNotMatch(shown.html, /<script/);
      // Without the page's token, nothing happens.
      assert.equal((await submit(a.body.redirectUrl, { outcome: 'approve', token: 'x', lang: 'en' })).status, 400);
      assert.equal(await stateOf(a.body.id), 'pending');

      const declined = await submit(a.body.redirectUrl, { outcome: 'decline', token: tokenOf(shown.html), lang: 'en' });
      assert.equal(declined.status, 303);
      assert.equal(declined.location, `https://app.civora.example.invalid/payments/${a.body.id}`);
      assert.equal(await stateOf(a.body.id), 'failed');
      // Declined: the same page can be tried again until it closes.
      const again = await page(a.body.redirectUrl);
      assert.match(again.html, /The last try was declined/);
      const approved = await submit(a.body.redirectUrl, { outcome: 'approve', token: tokenOf(again.html), lang: 'en' });
      assert.equal(approved.status, 303);
      assert.equal(await stateOf(a.body.id), 'succeeded');
      assert.equal(gateway().charges().get(a.body.id), 1);
      const fee = ((await casePayments(caseId, t.citizen)).body.fees as Fee[]).find((f) => f.code === FEE)!;
      assert.equal(fee.status, 'paid');
      // Paid: the page shows it, with a way back and no form.
      const after = await page(a.body.redirectUrl, 'fr');
      assert.match(after.html, /Ce paiement a été approuvé/);
      assert.doesNotMatch(after.html, /<form/);
    } finally {
      delete process.env.PAYMENTS_SIM_WEBHOOK_URL;
    }
  });

  it('week 3: a page CIVORA closed charges nothing; unknown pages are not found', async () => {
    process.env.PAYMENTS_SIM_WEBHOOK_URL = `${base}/v1/webhooks/payments/simulated-card`;
    try {
      const caseId = await newCase();
      const a = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
      const first = await page(a.body.redirectUrl);
      assert.equal((await submit(a.body.redirectUrl, { outcome: 'decline', token: tokenOf(first.html), lang: 'en' })).status, 303);
      // A new attempt closes a's page at the provider first (P8-AC1).
      const b = await pay(t.citizen!, { caseId, feeCode: FEE }, randomUUID());
      assert.equal(b.status, 201);
      const closed = await submit(a.body.redirectUrl, { outcome: 'approve', token: tokenOf(first.html), lang: 'en' });
      assert.equal(closed.status, 409);
      assert.match(closed.html, /This payment page is closed\. Nothing was charged\./);
      assert.equal(gateway().charges().get(a.body.id), undefined);
      assert.equal(await stateOf(a.body.id), 'cancelled');
      assert.equal((await fetch(`${base}/sim-psp/pay/pay_unknownunknownunknown`)).status, 404);
      assert.equal((await fetch(`${base}/sim-psp/pay/${encodeURIComponent('<script>')}`)).status, 404);
    } finally {
      delete process.env.PAYMENTS_SIM_WEBHOOK_URL;
    }
  });

  it('week 3: the payer hears that their payment was declined, then received, in their inbox and in their language; nobody else does', async () => {
    type Item = { title: string; text: string; event: string; about: { kind: string; id: string }; delivery: Record<string, string> };
    const inbox = async (token: string, lang: string) => (await call(`/v1/me/notifications?lang=${lang}`, token)).body as { items: Item[] };
    const until = async <T>(found: () => Promise<T | undefined>): Promise<T> => {
      const start = Date.now();
      for (;;) {
        const v = await found();
        if (v !== undefined) return v;
        if (Date.now() - start > 30_000) throw new Error('not seen within 30 s');
        await new Promise((r) => setTimeout(r, 200));
      }
    };
    // Their own citizen: opening cases is rate-limited per person, and this file opens many as `citizen`.
    const caseId = await newCase(t.payer);
    const a = await pay(t.payer!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal((await deliver(gateway().complete(refOf(a.body.id), 'decline'))).body.outcome, 'applied');
    const declined = await until(async () => (await inbox(t.payer!, 'en')).items.find((i) => i.about.id === a.body.id && i.event === 'payment.failed'));
    assert.equal(declined.about.kind, 'payment');
    assert.equal(declined.title, 'Your payment did not go through');
    assert.ok(declined.text.includes(a.body.reference), declined.text);
    assert.match(declined.text, /TND\s2\.500/);
    assert.equal((await deliver(gateway().complete(refOf(a.body.id), 'approve'))).body.outcome, 'applied');
    const received = await until(async () => (await inbox(t.payer!, 'fr')).items.find((i) => i.about.id === a.body.id && i.event === 'payment.succeeded'));
    assert.equal(received.title, 'Votre paiement est reçu');
    assert.match(received.text, /2,500\s?DT/);
    // Only what the payer should hear: not the hand-over to the provider; and nobody else's inbox has it.
    assert.deepEqual((await inbox(t.payer!, 'ar')).items.filter((i) => i.about.id === a.body.id).map((i) => i.event).sort(), ['payment.failed', 'payment.succeeded']);
    assert.equal((await inbox(t.other!, 'fr')).items.some((i) => i.about.id === a.body.id), false);
  });

  // --- Week 4: receipts and refunds started by the institution (P8-F2, P8-F3; migration 1767139200000) ---
  type Refund = { id: string; reference: string; state: string; amount: number; needsApproval: boolean; receiptId: string | null; requestedByMe?: boolean;
    canDecide?: boolean };
  const refundOf = (intentId: string, token: string | undefined, body: unknown, key = randomUUID()) =>
    call(`/v1/payment-intents/${intentId}/refunds`, token, { method: 'POST', body, key });
  const decision = (refundId: string, token: string | undefined, d: string) => call(`/v1/payment-refunds/${refundId}/decision`, token, { method: 'POST', body: { decision: d } });
  const sentWebhooks = () => (gateway() as unknown as { sent: Webhook[] }).sent;
  /** A fee paid by `who` on a new case of theirs. */
  const paidCase = async (who: string) => {
    const caseId = await newCase(t[who]);
    const a = await pay(t[who]!, { caseId, feeCode: FEE }, randomUUID());
    assert.equal((await deliver(gateway().complete(refOf(a.body.id), 'approve'))).body.outcome, 'applied');
    return { caseId, id: a.body.id as string, reference: a.body.reference as string };
  };

  it('week 4 (P8-F2): the payer reads the receipt of their payment; staff of the office that holds the case too; nobody else', async () => {
    const p = await paidCase('buyer');
    const v = await call(`/v1/payment-intents/${p.id}`, t.buyer);
    const receiptId = v.body.receiptId as string;
    assert.match(receiptId, /^[0-9a-f-]{36}$/);
    const r = await call(`/v1/receipts/${receiptId}`, t.buyer);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual([r.body.kind, r.body.intentReference, r.body.amount, r.body.currency, r.body.minorUnits, r.body.feeCode, r.body.caseId, r.body.prototype,
      r.body.simulated, r.body.secondCharge], ['payment', p.reference, 2500, 'TND', 3, FEE, p.caseId, true, true, false]);
    assert.ok(Number.isInteger(r.body.number) && r.body.number >= 1);
    assert.ok(r.body.fee?.label?.en, 'the fee as the case type names it');
    assert.equal(JSON.stringify(r.body).includes('payerId'), false, 'no person id on the receipt');
    assert.ok(((await call('/v1/me/receipts', t.buyer)).body as { id: string }[]).some((x) => x.id === receiptId));
    // Staff of the office (Cedar payment:view) read it through the case; another office, institution or citizen: 404.
    for (const who of ['officer', 'supervisor']) assert.equal((await call(`/v1/receipts/${receiptId}`, t[who])).status, 200, who);
    for (const who of ['south', 'admin', 'officerB', 'other']) assert.equal((await call(`/v1/receipts/${receiptId}`, t[who])).status, 404, who);
    assert.equal((await call(`/v1/receipts/${randomUUID()}`, t.buyer)).status, 404);
    assert.equal((await call(`/v1/receipts/${receiptId}`)).status, 401);
    // The case's payments show it too.
    const fee = ((await casePayments(p.caseId, t.buyer)).body.fees as Fee[]).find((f) => f.code === FEE) as Fee & { receiptId: string };
    assert.equal(fee.receiptId, receiptId);
  });

  it('week 4 (P8-F3): a supervisor starts a refund, a second supervisor approves it, the provider\'s signed webhook settles it with a refund receipt; four eyes holds', async () => {
    const p = await paidCase('buyer2');
    // The case's officer may see the payments but not refund them (WP2: supervisors); another office: as if there were no payment.
    assert.equal((await refundOf(p.id, t.officer, { amount: 1000, reason: 'institution-decision' })).status, 403);
    assert.equal((await refundOf(p.id, t.south, { amount: 1000, reason: 'institution-decision' })).status, 404);
    assert.equal((await refundOf(p.id, t.officerB, { amount: 1000, reason: 'institution-decision' })).status, 404);
    assert.equal((await refundOf(p.id, t.buyer2, { amount: 1000, reason: 'institution-decision' })).status, 403);
    // Inputs: an Idempotency-Key, a whole amount, a known reason, one that fits the payment, within what was paid.
    assert.equal((await call(`/v1/payment-intents/${p.id}/refunds`, t.supervisor, { method: 'POST', body: { amount: 1000, reason: 'institution-decision' } })).status, 400);
    for (const body of [{ amount: '1000', reason: 'institution-decision' }, { amount: 10.5, reason: 'institution-decision' }, { amount: 1000, reason: 'goodwill' },
      { amount: 1000, reason: 'second-charge' }]) {
      assert.equal((await refundOf(p.id, t.supervisor, body)).status, 400, JSON.stringify(body));
    }
    const above = await refundOf(p.id, t.supervisor, { amount: 2501, reason: 'institution-decision' });
    assert.deepEqual([above.status, above.body.code], [422, 'refund-above-remaining']);
    const key = randomUUID();
    const asked = await refundOf(p.id, t.supervisor, { amount: 1000, reason: 'institution-decision' }, key);
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const rf = asked.body as Refund;
    assert.deepEqual([rf.state, rf.needsApproval, rf.requestedByMe, rf.canDecide], ['awaiting-approval', true, true, false]);
    assert.match(rf.reference, /^RFD-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.deepEqual([(await refundOf(p.id, t.supervisor, { amount: 1000, reason: 'institution-decision' }, key)).status], [200]);
    assert.equal((await refundOf(p.id, t.supervisor, { amount: 999, reason: 'institution-decision' }, key)).status, 422);
    const second = await refundOf(p.id, t.supervisor2, { amount: 500, reason: 'institution-decision' });
    assert.deepEqual([second.status, second.body.code], [409, 'refund-open']);
    // Nothing moved for the payer: the institution's deliberation is its own.
    const before = await call(`/v1/payment-intents/${p.id}`, t.buyer2);
    assert.deepEqual([before.body.state, before.body.refunds], ['succeeded', []]);
    // Four eyes: the supervisor who asked cannot decide (Cedar FWP2, and the database); the officer neither.
    assert.equal((await decision(rf.id, t.supervisor, 'approve')).status, 403);
    assert.equal((await decision(rf.id, t.officer, 'approve')).status, 403);
    assert.equal((await decision(rf.id, t.south, 'approve')).status, 404);
    assert.equal((await decision(rf.id, t.supervisor2, 'maybe')).status, 400);
    const staffView = await casePayments(p.caseId, t.supervisor2);
    const charge = (staffView.body.charges as { intentId: string; refundable: number; canRefund: boolean; refunds: Refund[] }[]).find((c) => c.intentId === p.id)!;
    assert.deepEqual([charge.refundable, charge.canRefund, charge.refunds.map((x) => [x.id, x.canDecide, x.requestedByMe])], [0, false, [[rf.id, true, false]]]);
    assert.equal(staffView.body.refundApprovalAbove, 0, 'the proposed default: every refund needs a second person');
    const approved = await decision(rf.id, t.supervisor2, 'approve');
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    // Sent to the provider at once: it took the refund (pending until its webhook).
    assert.equal(approved.body.state, 'pending');
    assert.equal((await decision(rf.id, t.supervisor2, 'approve')).status, 409, 'decided once');
    assert.equal(await stateOf(p.id, t.buyer2), 'refund-pending');
    // The provider's signed refund webhook: applied once.
    const w = sentWebhooks()[sentWebhooks().length - 1]!;
    assert.equal(JSON.parse(w.body.toString()).data.refund, rf.id);
    assert.deepEqual((await deliver(w)).body, { received: true, outcome: 'applied' });
    assert.deepEqual((await deliver(w)).body, { received: true, outcome: 'duplicate-event' });
    const after = await call(`/v1/payment-intents/${p.id}`, t.buyer2);
    assert.deepEqual([after.body.state, after.body.refundedAmount], ['partially-refunded', 1000]);
    const shown = (after.body.refunds as Refund[])[0]!;
    assert.deepEqual([shown.id, shown.state, shown.amount], [rf.id, 'succeeded', 1000]);
    assert.equal((shown as Record<string, unknown>).requestedBy, undefined, 'no staff identity for the payer');
    const rr = await call(`/v1/receipts/${shown.receiptId}`, t.buyer2);
    assert.deepEqual([rr.status, rr.body.kind, rr.body.amount, rr.body.refersTo, rr.body.refundReference], [200, 'refund', 1000, after.body.receiptId, rf.reference]);
    assert.deepEqual((after.body.events as { kind: string }[]).map((e) => e.kind).filter((k) => k.startsWith('refund-')), ['refund-succeeded']);
    // The rest, by the other supervisor asking this time: refunded, and the fee shows so.
    const rest = await refundOf(p.id, t.supervisor2, { amount: 1500, reason: 'institution-decision' });
    assert.equal(rest.body.state, 'awaiting-approval');
    assert.equal((await decision(rest.body.id, t.supervisor2, 'approve')).status, 403);
    assert.equal((await decision(rest.body.id, t.supervisor, 'approve')).body.state, 'pending');
    assert.equal((await deliver(sentWebhooks()[sentWebhooks().length - 1]!)).body.outcome, 'applied');
    assert.equal(await stateOf(p.id, t.buyer2), 'refunded');
    const fee = ((await casePayments(p.caseId, t.buyer2)).body.fees as Fee[]).find((f) => f.code === FEE)!;
    assert.deepEqual([fee.status, fee.canPay, (fee as Fee & { refundedAmount: number }).refundedAmount], ['refunded', false, 2500]);
    assert.equal((await refundOf(p.id, t.supervisor, { amount: 1, reason: 'institution-decision' })).status, 409);
  });

  it('week 4 (P8-F3): a rejected refund changes nothing for the payer; a refund webhook for it is not applied', async () => {
    const p = await paidCase('buyer');
    const asked = await refundOf(p.id, t.supervisor, { amount: 2500, reason: 'institution-decision' });
    const rejected = await decision(asked.body.id, t.supervisor2, 'reject');
    assert.deepEqual([rejected.status, rejected.body.state], [200, 'rejected']);
    assert.equal(await stateOf(p.id, t.buyer), 'succeeded');
    assert.deepEqual((await call(`/v1/payment-intents/${p.id}`, t.buyer)).body.refunds, []);
    // The provider cannot know of a refund that was never sent: a signed webhook naming it is accepted but not applied.
    const body = Buffer.from(JSON.stringify({ id: `evt_${randomUUID().replace(/-/g, '')}`, type: 'refund.succeeded', created: new Date().toISOString(),
      data: { payment: refOf(p.id), order: p.id, amount: 2500, currency: 'TND', refund: asked.body.id } }));
    assert.deepEqual((await deliver(gateway().sign(body, new Date()))).body, { received: true, outcome: 'unknown-refund' });
    assert.equal(await stateOf(p.id, t.buyer), 'succeeded');
    // A new request after the rejection is possible.
    assert.equal((await refundOf(p.id, t.supervisor2, { amount: 2500, reason: 'institution-decision' })).status, 201);
  });

  it('week 4: the payer hears of a refund that was made, in their language, with the refund\'s amount; not of the institution\'s deliberation', async () => {
    type Item = { title: string; text: string; event: string; about: { kind: string; id: string } };
    const inbox = async (token: string, lang: string) => (await call(`/v1/me/notifications?lang=${lang}`, token)).body as { items: Item[] };
    const until = async <T>(found: () => Promise<T | undefined>): Promise<T> => {
      const start = Date.now();
      for (;;) {
        const v = await found();
        if (v !== undefined) return v;
        if (Date.now() - start > 30_000) throw new Error('not seen within 30 s');
        await new Promise((r) => setTimeout(r, 200));
      }
    };
    const p = await paidCase('payer');
    const asked = await refundOf(p.id, t.supervisor, { amount: 1000, reason: 'institution-decision' });
    assert.equal((await decision(asked.body.id, t.supervisor2, 'approve')).body.state, 'pending');
    assert.equal((await deliver(sentWebhooks()[sentWebhooks().length - 1]!)).body.outcome, 'applied');
    const told = await until(async () => (await inbox(t.payer!, 'en')).items.find((i) => i.about.id === p.id && i.event === 'payment.refund-succeeded'));
    assert.equal(told.title, 'A refund was made to you');
    assert.ok(told.text.includes(p.reference), told.text);
    assert.match(told.text, /TND\s1\.000/);
    const events = (await inbox(t.payer!, 'fr')).items.filter((i) => i.about.id === p.id).map((i) => i.event).sort();
    assert.deepEqual(events, ['payment.refund-succeeded', 'payment.succeeded']);
  });

  // --- Week 5 (P8-D4, P8-API4, P8-T3): reconciliation with the provider's settlement ---
  type Batch = { id: string; settlementDate: string; state: string; source: string; current: boolean; differences: number; openDifferences: number;
    lineCount: number; simulated: boolean; requestedBy: string | null; payments: { expected: number; found: number }; refunds: { expected: number; found: number };
    differenceList?: { kind: string; resolution: string; intentId: string | null; intentReference: string | null; outcome: string | null;
      expected: { amount: number } | null; found: { amount: number } | null }[] };
  const today = () => new Date().toISOString().slice(0, 10);
  const run = (token: string | undefined, day: unknown) => call('/v1/admin/reconciliation', token, { method: 'POST', body: { day } });
  const settlementEdit = (edit: ((lines: SettlementLine[]) => SettlementLine[]) | null) => {
    (gateway() as unknown as { settlementEdit: typeof edit }).settlementEdit = edit;
  };

  it('week 5 (P8-D4): finance staff reconcile a day: what the provider charged without telling CIVORA is applied; what is wrong is listed for a person', async () => {
    // Paid on the provider's page; its webhook never reaches CIVORA.
    const caseId = await newCase(t.recon);
    const lost = await pay(t.recon!, { caseId, feeCode: FEE }, randomUUID());
    gateway().complete(refOf(lost.body.id), 'approve');
    assert.equal(await stateOf(lost.body.id, t.recon), 'pending');
    const first = await run(t.finance, today());
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.outcome, 'reconciled');
    const b1 = first.body.batch as Batch;
    assert.deepEqual([b1.settlementDate, b1.source, b1.current, b1.simulated, b1.requestedBy], [today(), 'staff', true, true, person.finance]);
    const applied = b1.differenceList!.find((d) => d.intentId === lost.body.id)!;
    assert.deepEqual([applied.kind, applied.resolution, applied.outcome, applied.intentReference], ['charge-not-recorded', 'applied', 'applied', lost.body.reference]);
    assert.equal(b1.payments.found, b1.lineCount - b1.refunds.found);
    // CIVORA's record holds the provider's word: paid, with its receipt; the payer sees it paid.
    const got = await call(`/v1/payment-intents/${lost.body.id}`, t.recon);
    assert.equal(got.body.state, 'succeeded');
    assert.ok(got.body.receiptId);
    assert.ok((got.body.events as { kind: string; source: string }[]).some((e) => e.kind === 'succeeded' && e.source === 'reconciliation'));

    // A wrong file (the provider's mistake, injected): a charge missing, another for a different amount. Listed open; nothing moves.
    const p = await paidCase('recon');
    const q = await paidCase('recon');
    settlementEdit((lines) => lines.filter((l) => l.intentId !== p.id).map((l) => (l.intentId === q.id && l.kind === 'payment' ? { ...l, amount: l.amount + 500 } : l)));
    try {
      const second = await run(t.finance, today());
      assert.equal(second.status, 200, JSON.stringify(second.body));
      const b2 = second.body.batch as Batch;
      const mine = b2.differenceList!.filter((d) => d.intentId === p.id || d.intentId === q.id).map((d) => [d.intentId, d.kind, d.resolution, d.expected?.amount ?? null,
        d.found?.amount ?? null]);
      assert.deepEqual(mine, [[q.id, 'charge-amount-differs', 'open', 2500, 3000], [p.id, 'charge-without-line', 'open', 2500, null]]);
      assert.ok(b2.openDifferences >= 2);
      assert.equal(await stateOf(p.id, t.recon), 'succeeded');
      assert.equal(await stateOf(q.id, t.recon), 'succeeded');
      // The list: both batches of the day, the newer one current.
      const list = await call('/v1/admin/reconciliation', t.finance);
      assert.equal(list.status, 200);
      const day = (list.body as Batch[]).filter((x) => x.settlementDate === today());
      assert.deepEqual(day.slice(0, 2).map((x) => [x.id, x.current]), [[b2.id, true], [b1.id, false]]);
      const report = await call(`/v1/admin/reconciliation/${b1.id}`, t.finance);
      assert.deepEqual([report.status, report.body.current, report.body.id], [200, false, b1.id]);
    } finally {
      settlementEdit(null);
    }
    // The provider's true file: the day matches again.
    const third = await run(t.finance, today());
    assert.equal((third.body.batch as Batch).state, 'matched', JSON.stringify((third.body.batch as Batch).differenceList));
  });

  it('week 5 (P8-API4): only the institution\'s finance staff (Cedar), with a recent sign-in to run; days checked; a provider without a file → 503, a refused file → 502', async () => {
    const mineId = ((await call('/v1/admin/reconciliation', t.finance)).body as Batch[])[0]!.id;
    for (const k of ['officer', 'supervisor', 'admin', 'citizen']) {
      assert.equal((await call('/v1/admin/reconciliation', t[k])).status, 403, k);
      assert.equal((await call(`/v1/admin/reconciliation/${mineId}`, t[k])).status, 403, k);
      assert.equal((await run(t[k], today())).status, 403, k);
    }
    assert.equal((await call('/v1/admin/reconciliation')).status, 401);
    // Another institution's finance staff: their own (empty) ledger; this one's batch is not found.
    assert.deepEqual((await call('/v1/admin/reconciliation', t.financeB)).body, []);
    assert.equal((await call(`/v1/admin/reconciliation/${mineId}`, t.financeB)).status, 404);
    assert.equal((await call('/v1/admin/reconciliation/not-a-uuid', t.finance)).status, 404);
    // Running needs a recent sign-in.
    const stale = await run(t.financeStale, today());
    assert.equal(stale.status, 401);
    assert.match(stale.headers.get('www-authenticate') ?? '', /insufficient_user_authentication/);
    const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    for (const d of ['2026-13-01', '2026-02-30', 'yesterday', 20261212, null, new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10), ago(91)]) {
      assert.equal((await run(t.finance, d)).status, 400, String(d));
    }
    assert.equal((await call('/v1/admin/reconciliation?from=2026-01-01&to=2026-12-31', t.finance)).status, 400, 'more than 92 days');
    assert.equal((await call('/v1/admin/reconciliation?from=x', t.finance)).status, 400);
    // Days that do not exist: refused, never taken for others (2026-02-30 is not 2026-03-02) nor a server error.
    for (const q of ['to=2026-13-01', 'from=2026-12-32&to=2027-01-05', 'from=2026-02-30&to=2026-03-05', 'to=2026-00-10']) {
      assert.equal((await call(`/v1/admin/reconciliation?${q}`, t.finance)).status, 400, q);
    }
    const empty = await run(t.finance, ago(90));
    assert.deepEqual([empty.status, (empty.body.batch as Batch).state], [200, 'matched']);
    // The provider gives no file: nothing is written, try later.
    settlementEdit(() => { throw new Error('the provider is down'); });
    try {
      const down = await run(t.finance, today());
      assert.equal(down.status, 503);
      assert.ok(down.headers.get('retry-after'));
      // A file the database refuses (a card number's shape where a reference goes): 502, nothing reconciled.
      settlementEdit((lines) => lines.map((l, i) => (i === 0 ? { ...l, providerRef: '4111111111111111' } : l)));
      assert.equal((await run(t.finance, today())).status, 502);
    } finally {
      settlementEdit(null);
    }
  });

  it('week 5 (P8-D4): the schedule reconciles each ended day of an institution once', async () => {
    const payments = app.get<Payments>(PAYMENTS, { strict: false });
    // The days the schedule owes: each day from the institution's first payment to today, in the provider's time zone
    // (UTC). Today's alone, unless the suite runs just after midnight UTC: expireInCivora ages payments by two hours,
    // which then fall on yesterday, a day with payments too.
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    let first: string;
    try {
      first = (await owner.query<{ d: string }>("select to_char(min(created_at) at time zone 'UTC', 'YYYY-MM-DD') as d from payments.payment_intent where provider = 'simulated-card'")).rows[0]!.d;
    } finally {
      await owner.end();
    }
    const owed: string[] = [];
    for (let d = today(); d >= first; d = new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)) owed.push(d);
    assert.ok(owed.length === 1 || owed.length === 2, JSON.stringify(owed));
    const tomorrow = new Date(Date.now() + 86_400_000);
    assert.equal(await payments.reconcileDue(0, tomorrow), owed.length);
    assert.equal(await payments.reconcileDue(0, tomorrow), 0);
    // Not before the day has ended (and its file is complete): today is not reconciled by the schedule today.
    assert.equal(await payments.reconcileDue(0, new Date()), 0);
    const scheduled = ((await call('/v1/admin/reconciliation', t.finance)).body as Batch[]).filter((x) => x.source === 'schedule');
    assert.deepEqual(scheduled.map((x) => [x.settlementDate, x.current, x.requestedBy]), owed.map((d) => [d, true, null]));
  });

  // --- Week 6 (P8-SEC4): payment alerts; the thresholds are PROPOSED pending Q8-8 ---
  interface Alert {
    id: string; rule: string; subject: string; provider: string; window: { start: string; end: string }; observed: number; threshold: number;
    thresholdProposed: boolean; createdAt: string; payments: { intentId: string; reference: string; caseId: string; state: string; startedAt: string }[];
  }
  const quiet = { window: 3600, 'attempts-per-person': 100_000, 'declines-per-person': 100_000, 'attempts-per-institution': 100_000,
    'declines-per-institution': 100_000 };
  const dayFrom = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

  it('week 6 (P8-SEC4): above a threshold the check records an alert, once a window; the institution\'s finance staff read it with the attempts counted, never the person', async () => {
    const payments = app.get<Payments>(PAYMENTS, { strict: false });
    payments.fraudCheckStarted();
    let metrics = await (await fetch(`${base}/metrics`)).text();
    for (const rule of ['attempts-per-person', 'declines-per-person', 'attempts-per-institution', 'declines-per-institution']) {
      assert.match(metrics, new RegExp(`civora_payment_fraud_signals_total\\{provider="simulated-card",rule="${rule}"\\} 0\n`), rule);
    }
    assert.equal(await payments.fraudCheck(quiet), 0, 'nothing above thresholds this high');
    // This run's attempts at the institution in the last hour: more than one.
    assert.ok(await payments.fraudCheck({ ...quiet, 'attempts-per-institution': 1 }) >= 1);
    assert.equal(await payments.fraudCheck({ ...quiet, 'attempts-per-institution': 1 }), 0, 'one alert per rule and institution per window');
    metrics = await (await fetch(`${base}/metrics`)).text();
    assert.match(metrics, /civora_payment_fraud_signals_total\{provider="simulated-card",rule="attempts-per-institution"\} [1-9]/);
    assert.match(metrics, /civora_payment_fraud_last_check_timestamp_seconds\{provider="simulated-card"\} \d{10}\n/);
    const list = await call('/v1/admin/payment-alerts', t.finance);
    assert.equal(list.status, 200);
    const alerts = list.body as Alert[];
    assert.equal(alerts.length, 1);
    const a = alerts[0]!;
    assert.deepEqual([a.rule, a.subject, a.provider, a.threshold, a.thresholdProposed], ['attempts-per-institution', 'institution', 'simulated-card', 1, true]);
    assert.ok(a.observed > 1);
    assert.equal(a.payments.length, Math.min(a.observed, 50));
    assert.equal(Date.parse(a.window.end) - Date.parse(a.window.start), 3_600_000);
    for (const x of a.payments) {
      assert.match(x.reference, /^PAY-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
      assert.ok(Date.parse(x.startedAt) > Date.parse(a.window.start) && Date.parse(x.startedAt) <= Date.parse(a.window.end));
    }
    // Per person: whoever started more than one attempt in the hour. An alert shows their attempts, never who they are.
    assert.ok(await payments.fraudCheck({ ...quiet, 'attempts-per-person': 1 }) >= 1);
    const all = (await call('/v1/admin/payment-alerts', t.finance)).body as Alert[];
    assert.ok(all.some((x) => x.subject === 'person' && x.rule === 'attempts-per-person' && x.observed > 1 && x.payments.length > 1));
    const text = JSON.stringify(all);
    for (const k of Object.keys(person)) assert.ok(!text.includes(person[k]!), `the alerts do not name ${k}`);
    assert.ok(!/payer/i.test(text));
  });

  it('week 6 (P8-SEC4): only the institution\'s finance staff read its payment alerts (Cedar payment-alerts:view); days checked', async () => {
    for (const k of ['officer', 'supervisor', 'admin', 'citizen', 'payer']) assert.equal((await call('/v1/admin/payment-alerts', t[k])).status, 403, k);
    assert.equal((await call('/v1/admin/payment-alerts')).status, 401);
    const mine = (await call('/v1/admin/payment-alerts', t.finance)).body as Alert[];
    assert.ok(mine.length >= 2);
    // Another institution's finance staff: their own alerts, none of this one's.
    const theirs = await call('/v1/admin/payment-alerts', t.financeB);
    assert.equal(theirs.status, 200);
    assert.ok(!(theirs.body as Alert[]).some((x) => mine.some((y) => y.id === x.id)));
    for (const q of ['from=2026-01-01&to=2026-12-31', 'from=x', 'to=2026-13-01', 'from=2026-02-30&to=2026-03-05', `from=${dayFrom(0)}&to=2000-01-01`]) {
      assert.equal((await call(`/v1/admin/payment-alerts?${q}`, t.finance)).status, 400, q);
    }
    // The days recorded on: none days ago, all of them around today.
    assert.deepEqual((await call(`/v1/admin/payment-alerts?from=${dayFrom(-6)}&to=${dayFrom(-4)}`, t.finance)).body, []);
    const around = (await call(`/v1/admin/payment-alerts?from=${dayFrom(-1)}&to=${dayFrom(1)}`, t.finance)).body as Alert[];
    assert.deepEqual(around.map((x) => x.id), mine.map((x) => x.id));
  });
});
