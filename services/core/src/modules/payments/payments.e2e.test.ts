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
import { PAYMENT_PROVIDER, type PaymentProvider } from '../integrations/public-api';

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

describe('payments API, end to end (Phase 8 week 1)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let dbUrl = '';
  const tenant = randomUUID();
  const t: Record<string, string> = {};

  before(async () => {
    dbName = `payments_e2e_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    await admin.query(`alter role civora_core_app login nobypassrls password '${appPw}'`);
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
      PAYMENTS_SIM_WEBHOOK_SECRET: randomBytes(32).toString('base64url'), PAYMENTS_RETURN_URL: 'https://app.civora.example.invalid/payments' });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    t.citizen = await sign('pay-citizen-1');
    t.other = await sign('pay-citizen-2');
    t.stale = await sign('pay-citizen-1', { authTime: now() - 3600 });
    t.noAuthTime = await sign('pay-citizen-1', { authTime: null });
    t.officer = await sign('pay-officer', { staff: { tenant, roles: ['case-handler'] } });
    t.admin = await sign('pay-admin', { staff: { tenant, roles: ['tenant-admin'] } });
    // People exist in iam once they have called /v1/me (as in the cases and appointments tests).
    for (const k of ['citizen', 'other', 'officer', 'admin']) assert.equal((await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${t[k]}` } })).status, 200);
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
  const pay = (token: string, body: unknown, key?: string) => call('/v1/payment-intents', token, { method: 'POST', body, key });
  const newCase = async (token = t.citizen!): Promise<string> => {
    const r = await call('/v1/cases', token, { method: 'POST', body: { tenantId: tenant, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id as string;
  };
  const gateway = () => (app.get<PaymentProvider>(PAYMENT_PROVIDER, { strict: false }) as unknown as {
    gateway: { failNextCreate(f: string): void; payments: Map<string, { intentId: string; amount: number }> } }).gateway;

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
    assert.match(i.redirectUrl, /^https:\/\/sim-psp\.example\.invalid\/pay\/pay_[A-Za-z0-9_-]+$/);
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
    // Once it has succeeded (webhooks are week 2: set here by the database owner), the fee is paid: 409 fee-already-paid.
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query("update payments.payment_intent set state = 'succeeded' where id = $1", [id]);
    } finally {
      await owner.end();
    }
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
});
