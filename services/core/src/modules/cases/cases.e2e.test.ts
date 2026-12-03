import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';

/**
 * Phase 6 week 1, end to end: the case API (P6-API1, P6-API4) on the real application, the core database as the
 * least-privilege role, case types from the verified TN country pack (synthetic), tokens signed the way Keycloak signs
 * them. Covers the citizen request flow (P6-D2), intake validation (P6-F1), the correction loop (P6-F5), reason codes
 * (P6-F6), tenant isolation through the API (P6-SEC1, P6-SEC3) and four-eyes validation. Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const TRANSCRIPTION = 'CT-TN-CON-BIRTH-TRANSCRIPTION';
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };
const INTAKE = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };

describe('cases API, end to end (Phase 6 week 1)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let sign: (sub: string, staff?: { tenant: string; roles: string[] }) => Promise<string>;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const t: Record<string, string> = {};

  before(async () => {
    dbName = `cases_e2e_${Date.now()}_${process.pid}`;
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
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    sign = (sub, staff) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('5m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS, OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json') });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    t.adminA = await sign('admin-a', { tenant: tenantA, roles: ['tenant-admin'] });
    t.adminB = await sign('admin-b', { tenant: tenantB, roles: ['tenant-admin'] });
    t.handlerA = await sign('handler-a', { tenant: tenantA, roles: ['case-handler'] });
    t.officerA = await sign('officer-a', { tenant: tenantA, roles: ['officer'] });
    t.leadA = await sign('lead-a', { tenant: tenantA, roles: ['case-handler', 'supervisor'] });
    t.supervisorA = await sign('supervisor-a', { tenant: tenantA, roles: ['supervisor'] });
    t.handlerB = await sign('handler-b', { tenant: tenantB, roles: ['case-handler'] });
    t.citizen = await sign('citizen-1');
    t.other = await sign('citizen-2');
  });
  after(async () => {
    await app?.close();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  const call = async (path: string, token?: string, init: { method?: string; body?: unknown } = {}) => {
    const res = await fetch(base + path, {
      method: init.method ?? 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  };
  const move = (id: string, token: string, transition: string, expectedVersion: number, extra: Record<string, unknown> = {}) =>
    call(`/v1/cases/${id}/transitions`, token, { method: 'POST', body: { transition, expectedVersion, ...extra } });

  it('case types are public configuration from the country pack (P6-D3)', async () => {
    const r = await call('/v1/case-types');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.map((c: { code: string }) => c.code).sort(), [BIRTH, 'CT-TN-CIV-RESIDENCE', TRANSCRIPTION].sort());
    for (const c of r.body) assert.equal(c.status, 'synthetic-development-only');
    assert.deepEqual((await call('/v1/case-offerings')).body, []);
  });

  it('only a tenant administrator offers a case type, with a valid name, for a case type the pack has', async () => {
    const put = (token: string, ct: string, body: unknown) => call(`/v1/workspace/offerings/${ct}`, token, { method: 'PUT', body });
    assert.equal((await put(t.handlerA!, BIRTH, { institution: INST, active: true })).status, 403);
    assert.equal((await put(t.citizen!, BIRTH, { institution: INST, active: true })).status, 403);
    assert.equal((await put(t.adminA!, 'CT-TN-CIV-NONE', { institution: INST, active: true })).status, 404);
    assert.equal((await put(t.adminA!, BIRTH, { institution: { ar: 'x' }, active: true })).status, 400);
    assert.equal((await put(t.adminA!, BIRTH, { institution: INST, active: 'yes' })).status, 400);
    for (const ct of [BIRTH, TRANSCRIPTION]) assert.equal((await put(t.adminA!, ct, { institution: INST, active: true })).status, 204);
    assert.equal((await put(t.adminB!, BIRTH, { institution: INST, active: true })).status, 204);
    const offers = (await call('/v1/case-offerings')).body as { tenantId: string; caseType: string }[];
    assert.equal(offers.length, 3);
    assert.ok(offers.some((o) => o.tenantId === tenantA && o.caseType === TRANSCRIPTION));
  });

  let caseId = '';
  it('a citizen applies: the intake is checked against the case type\'s schema (P6-F1, P6-D2)', async () => {
    const bad = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: { ...INTAKE, copies: 9, extra: 1 } } });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.errors.some((e: string) => /copies/.test(e)) && bad.body.errors.some((e: string) => /additional/.test(e)));
    assert.equal((await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: randomUUID(), caseType: BIRTH, intake: INTAKE } })).status, 404);
    assert.equal((await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: 'not-a-uuid', caseType: BIRTH, intake: INTAKE } })).status, 400);
    assert.equal((await call('/v1/cases', t.handlerA, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE } })).status, 403);
    assert.equal((await call('/v1/cases', undefined, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE } })).status, 401);
    const ok = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE } });
    assert.equal(ok.status, 201);
    assert.match(ok.body.reference, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal(ok.body.publicStatus, 'received');
    caseId = ok.body.id;
    const mine = await call('/v1/me/cases', t.citizen);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.map((c: { id: string }) => c.id), [caseId]);
    assert.equal((await call('/v1/me/cases', t.other)).body.length, 0);
    assert.equal((await call('/v1/me/cases', t.handlerA)).status, 403);
  });

  it('who sees what: the applicant a public view, the tenant\'s case staff everything, everyone else "not found" (P6-SEC1, P6-SEC3)', async () => {
    const own = await call(`/v1/cases/${caseId}`, t.citizen);
    assert.equal(own.status, 200);
    assert.equal(own.body.publicStatus, 'received');
    assert.equal(own.body.state, undefined, 'no internal state for the applicant');
    assert.deepEqual(own.body.transitions.map((x: { code: string }) => x.code), ['withdraw']);
    const staff = await call(`/v1/cases/${caseId}`, t.handlerA);
    assert.equal(staff.status, 200);
    assert.equal(staff.body.state, 'submitted');
    assert.equal(staff.body.queue, 'officer');
    assert.equal(staff.body.chainIntact, true);
    assert.deepEqual(staff.body.intake, INTAKE);
    assert.deepEqual(staff.body.transitions.map((x: { code: string }) => x.code), ['start-review']);
    assert.equal((await call(`/v1/cases/${caseId}`, t.handlerB)).status, 404, 'another tenant');
    assert.equal((await call(`/v1/cases/${caseId}`, t.other)).status, 404, 'another citizen');
    assert.equal((await call(`/v1/cases/${caseId}`, t.adminA)).status, 403, 'administering the tenant is not a case role');
    assert.equal((await call('/v1/cases/not-a-uuid', t.handlerA)).status, 404);
  });

  it('the correction loop (P6-F5) with reason codes (P6-F6); notes stay internal; stale versions are refused', async () => {
    assert.equal((await move(caseId, t.handlerB!, 'start-review', 1)).status, 404);
    assert.equal((await move(caseId, t.citizen!, 'start-review', 1)).status, 403, 'not the applicant\'s transition');
    const r1 = await move(caseId, t.handlerA!, 'start-review', 1);
    assert.equal(r1.status, 200);
    assert.deepEqual([r1.body.version, r1.body.state, r1.body.publicStatus], [2, 'in-review', 'in-analysis']);
    assert.equal((await move(caseId, t.officerA!, 'approve', 1)).status, 409, 'stale version');
    assert.equal((await move(caseId, t.handlerA!, 'request-correction', 2)).status, 400, 'a correction needs a reason code');
    assert.equal((await move(caseId, t.handlerA!, 'request-correction', 2, { reasonCode: 'no-record-found' })).status, 400, 'a rejection reason does not fit');
    const r2 = await move(caseId, t.officerA!, 'request-correction', 2, { reasonCode: 'illegible-document', note: 'Internal: page 2 is blurred (synthetic).' });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.publicStatus, 'information-requested');
    const seen = await call(`/v1/cases/${caseId}`, t.citizen);
    assert.equal(seen.body.publicStatus, 'information-requested');
    const last = seen.body.history.at(-1);
    assert.equal(last.reasonCode, 'illegible-document');
    assert.equal(last.reason.fr, 'Document illisible');
    assert.ok(!JSON.stringify(seen.body).includes('Internal:'), 'the note is not shown to the applicant');
    assert.ok(!JSON.stringify(seen.body).includes('actorId'), 'nor who acted');
    assert.deepEqual(seen.body.transitions.map((x: { code: string }) => x.code), ['resubmit', 'withdraw']);
    assert.equal((await move(caseId, t.citizen!, 'resubmit', 3, { note: 'here it is' })).status, 400, 'applicants send no notes');
    assert.equal((await move(caseId, t.citizen!, 'resubmit', 3)).status, 200);
    assert.equal((await move(caseId, t.handlerA!, 'approve', 4)).status, 200);
    const done = await move(caseId, t.handlerA!, 'mark-delivered', 5);
    assert.equal(done.status, 200);
    assert.equal(done.body.state, 'delivered');
    assert.equal((await move(caseId, t.citizen!, 'withdraw', 6)).status, 409, 'a closed case does not move');
    const full = await call(`/v1/cases/${caseId}`, t.handlerA);
    assert.deepEqual(full.body.history.map((e: { transition: string }) => e.transition), ['open', 'start-review', 'request-correction', 'resubmit', 'approve', 'mark-delivered']);
    assert.equal(full.body.history[2].note, 'Internal: page 2 is blurred (synthetic).');
    assert.equal(full.body.chainIntact, true);
    assert.ok(full.body.closedAt);
    assert.equal(full.body.queue, null);
  });

  it('supervisor validation with four-eyes on the consular transcription', async () => {
    const opened = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: TRANSCRIPTION, intake: {
      childFullName: 'Synthetic Child', childBirthDate: '2026-10-01', birthCountry: 'FR', birthCity: 'Synthetic City', foreignCertificateNumber: 'SYN-0001',
      parent1Name: 'Synthetic Parent', consularPost: 'Synthetic consulate' } } });
    assert.equal(opened.status, 201);
    const id = opened.body.id as string;
    assert.equal((await move(id, t.leadA!, 'start-review', 1)).status, 200);
    assert.equal((await move(id, t.leadA!, 'propose-transcription', 2)).status, 200);
    assert.equal((await call(`/v1/cases/${id}`, t.handlerA)).body.queue, 'supervisor');
    assert.equal((await move(id, t.handlerA!, 'validate', 3)).status, 403, 'an officer cannot validate');
    assert.equal((await move(id, t.leadA!, 'validate', 3)).status, 403, 'four-eyes: not one\'s own proposal');
    const v = await move(id, t.supervisorA!, 'validate', 3);
    assert.equal(v.status, 200);
    assert.equal(v.body.state, 'transcribed');
    assert.equal((await call(`/v1/cases/${id}`, t.citizen)).body.publicStatus, 'decided');
  });
});
