import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { EICAR } from '../../common/malware-scanner';
import { loadCountryPack } from '@civora/country-packs';
import { EngineCaseStatusDirectory } from './case-status';
import type { Cases } from './cases.service';
import { dueAt, extendedDue } from './sla';
import { CASES } from './tokens';
import { ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

/**
 * Phase 6 weeks 1 and 2, end to end: the case API (P6-API1, P6-API4) on the real application, the core database as the
 * least-privilege role, case types from the verified TN country pack (synthetic), tokens signed the way Keycloak signs
 * them, organisation units and memberships in iam. Covers the citizen request flow (P6-D2), intake validation (P6-F1),
 * offices, jurisdiction routing, queues and assignment (P6-F3) decided in Cedar (P6-SEC2), the correction loop (P6-F5),
 * reason codes (P6-F6), tenant and office isolation through the API (P6-SEC1, P6-SEC3), four-eyes validation, and the
 * status page's lookup on the engine (P3-R2). Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const TRANSCRIPTION = 'CT-TN-CON-BIRTH-TRANSCRIPTION';
const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };
const INTAKE = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };

describe('cases API, end to end (Phase 6 weeks 1 to 4)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let sign: (sub: string, staff?: { tenant: string; roles: string[] }) => Promise<string>;
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const t: Record<string, string> = {};
  const person: Record<string, string> = {};
  // Organisation units in iam (created as the database owner: the org API needs a step-up the test tokens do not carry).
  const unit = { northBranch: randomUUID(), northTeam: randomUUID(), south: randomUUID(), b: randomUUID() };
  let dbUrl = '';
  let appDbUrl = '';
  // Documents (week 3): objects on the filesystem, the EICAR-only test stand-in for the scanner, an ephemeral KEK.
  const objectDir = mkdtempSync(join(tmpdir(), 'objects-'));

  before(async () => {
    dbName = `cases_e2e_${Date.now()}_${process.pid}`;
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
    appDbUrl = u.toString();

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    sign = (sub, staff) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('5m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS, OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'),
      OBJECT_STORE: 'filesystem', OBJECT_STORE_DIR: objectDir, MALWARE_SCANNER: 'eicar-test-only',
      SLA_SWEEP_SECONDS: 'off' }); // the deadline test drives the sweep itself, with a controlled clock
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
    t.southA = await sign('south-a', { tenant: tenantA, roles: ['case-handler'] });
    t.handlerB = await sign('handler-b', { tenant: tenantB, roles: ['case-handler'] });
    t.citizen = await sign('citizen-1');
    t.other = await sign('citizen-2');

    // Each person exists once they first call the core; their ids come from /v1/me.
    for (const k of ['handlerA', 'officerA', 'leadA', 'supervisorA', 'southA', 'handlerB', 'citizen']) {
      const me = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${t[k]}` } });
      person[k] = ((await me.json()) as { id: string }).id;
    }
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query(`insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values
        ($1, $5, null, 'branch', 'North branch (synthetic)'), ($2, $5, $1, 'team', 'North civil status (synthetic)'),
        ($3, $5, null, 'branch', 'South branch (synthetic)'), ($4, $6, null, 'branch', 'Branch of B (synthetic)')`,
      [unit.northBranch, unit.northTeam, unit.south, unit.b, tenantA, tenantB]);
      const m = (who: string, u: string, role: string) => owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, $3)', [person[who], u, role]);
      await m('handlerA', unit.northTeam, 'member');
      await m('officerA', unit.northTeam, 'member');
      await m('supervisorA', unit.northTeam, 'supervisor');
      await m('leadA', unit.northBranch, 'supervisor'); // supervises the team through its branch
      await m('southA', unit.south, 'member');
      await m('handlerB', unit.b, 'member');
    } finally {
      await owner.end();
    }
  });
  after(async () => {
    await app?.close();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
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
  const assignment = (id: string, token: string, expectedVersion: number, assignee?: string) =>
    call(`/v1/workspace/cases/${id}:assign`, token, { method: 'POST', body: { expectedVersion, ...(assignee ? { assignee } : {}) } });
  const queue = (token: string, q = '') => call(`/v1/workspace/queues${q}`, token);

  it('case types are public configuration from the country pack (P6-D3)', async () => {
    const r = await call('/v1/case-types');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.map((c: { code: string }) => c.code).sort(), [BIRTH, 'CT-TN-CIV-RESIDENCE', TRANSCRIPTION, 'CT-TN-EDU-ENROLMENT-ATTESTATION', 'CT-TN-SOC-AFFILIATION-ATTESTATION'].sort());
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
    const offers = (await call('/v1/case-offerings')).body as { tenantId: string; caseType: string; jurisdictions: string[] }[];
    assert.equal(offers.length, 3);
    assert.ok(offers.some((o) => o.tenantId === tenantA && o.caseType === TRANSCRIPTION));
    assert.ok(offers.every((o) => o.jurisdictions.length === 0), 'no office yet: nowhere to apply');
  });

  it('offices (P6-F3): the administrator declares organisation units of the institution and the jurisdictions they serve', async () => {
    const put = (token: string, u: string, body: unknown) => call(`/v1/workspace/offices/${u}`, token, { method: 'PUT', body });
    const office = (en: string, jurisdictions: string[], active = true) => ({ name: { ar: 'مكتب اصطناعي', fr: `Bureau ${en}`, en: `Office ${en}` }, jurisdictions, active });
    assert.equal((await put(t.handlerA!, unit.northTeam, office('north', ['TN-11']))).status, 403);
    assert.equal((await put(t.adminA!, unit.b, office('B', ['TN-11']))).status, 404, 'a unit of another institution');
    assert.equal((await put(t.adminA!, randomUUID(), office('x', ['TN-11']))).status, 404, 'no such unit');
    assert.equal((await put(t.adminA!, unit.northTeam, office('north', ['tn-11']))).status, 400);
    assert.equal((await put(t.adminA!, unit.northTeam, { ...office('north', ['TN-11']), name: { ar: 'x' } })).status, 400);
    assert.equal((await put(t.adminA!, unit.northTeam, office('north', ['TN-11', 'TN-12']))).status, 204);
    assert.equal((await put(t.adminA!, unit.south, office('south', ['TN-12', 'TN-13']))).status, 409, 'TN-12 is already served');
    assert.equal((await put(t.adminA!, unit.south, office('south', ['TN-13']))).status, 204);
    assert.equal((await put(t.adminB!, unit.b, office('B', ['TN-11']))).status, 204);
    const listed = (await call(`/v1/case-offices?tenantId=${tenantA}`)).body as { unitId: string; jurisdictions: string[] }[];
    assert.deepEqual(listed.map((o) => o.unitId).sort(), [unit.northTeam, unit.south].sort());
    const offers = (await call('/v1/case-offerings')).body as { tenantId: string; jurisdictions: string[] }[];
    assert.deepEqual(offers.find((o) => o.tenantId === tenantA)!.jurisdictions, ['TN-11', 'TN-12', 'TN-13']);
  });

  let caseId = '';
  let reference = '';
  it('a citizen applies: the intake is checked (P6-F1, P6-D2) and the case goes to the office for the jurisdiction (P6-F3)', async () => {
    const body = (extra: Record<string, unknown> = {}) => ({ tenantId: tenantA, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11', ...extra });
    const bad = await call('/v1/cases', t.citizen, { method: 'POST', body: body({ intake: { ...INTAKE, copies: 9, extra: 1 } }) });
    assert.equal(bad.status, 400);
    assert.ok(bad.body.errors.some((e: string) => /copies/.test(e)) && bad.body.errors.some((e: string) => /additional/.test(e)));
    assert.equal((await call('/v1/cases', t.citizen, { method: 'POST', body: body({ tenantId: randomUUID() }) })).status, 404);
    assert.equal((await call('/v1/cases', t.citizen, { method: 'POST', body: body({ tenantId: 'not-a-uuid' }) })).status, 400);
    assert.equal((await call('/v1/cases', t.citizen, { method: 'POST', body: body({ jurisdiction: undefined }) })).status, 400, 'where the applicant applies is required');
    assert.equal((await call('/v1/cases', t.citizen, { method: 'POST', body: body({ jurisdiction: 'TN-99' }) })).status, 404, 'no office serves it');
    assert.equal((await call('/v1/cases', t.handlerA, { method: 'POST', body: body() })).status, 403);
    // A zero byte, which PostgreSQL cannot hold, is the sender's error (doc phase-11/05).
    assert.equal((await call('/v1/cases', t.citizen, { method: 'POST', body: body({ jurisdiction: 'TN\u0000' }) })).status, 400);
    assert.equal((await call('/v1/cases', undefined, { method: 'POST', body: body() })).status, 401);
    const ok = await call('/v1/cases', t.citizen, { method: 'POST', body: body() });
    assert.equal(ok.status, 201);
    assert.match(ok.body.reference, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
    assert.equal(ok.body.publicStatus, 'received');
    assert.equal(ok.body.officeId, unit.northTeam);
    caseId = ok.body.id;
    reference = ok.body.reference;
    const mine = await call('/v1/me/cases', t.citizen);
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.map((c: { id: string }) => c.id), [caseId]);
    assert.equal((await call('/v1/me/cases', t.other)).body.length, 0);
    assert.equal((await call('/v1/me/cases', t.handlerA)).status, 403);
  });

  it('who sees what: the applicant a public view, the office\'s case staff everything, everyone else "not found" (P6-SEC1..SEC3)', async () => {
    const own = await call(`/v1/cases/${caseId}`, t.citizen);
    assert.equal(own.status, 200);
    assert.equal(own.body.publicStatus, 'received');
    assert.equal(own.body.state, undefined, 'no internal state for the applicant');
    assert.equal(own.body.assignee, undefined, 'nor who handles it');
    assert.equal(own.body.officeId, unit.northTeam, 'but where it was sent, to book an appointment there (P6-F7)');
    assert.deepEqual(own.body.transitions.map((x: { code: string }) => x.code), ['withdraw']);
    const staff = await call(`/v1/cases/${caseId}`, t.handlerA);
    assert.equal(staff.status, 200);
    assert.equal(staff.body.state, 'submitted');
    assert.equal(staff.body.queue, 'officer');
    assert.equal(staff.body.chainIntact, true);
    assert.deepEqual(staff.body.intake, INTAKE);
    assert.deepEqual([staff.body.officeId, staff.body.jurisdiction, staff.body.assignee], [unit.northTeam, 'TN-11', null]);
    assert.deepEqual(staff.body.transitions, [], 'nobody acts on an unassigned case');
    assert.equal(staff.body.canClaim, true);
    assert.equal(staff.body.canAssign, false);
    const lead = await call(`/v1/cases/${caseId}`, t.leadA);
    assert.equal(lead.status, 200, 'a supervisor of the branch sees the team\'s cases');
    assert.equal(lead.body.canAssign, true);
    assert.equal((await call(`/v1/cases/${caseId}`, t.southA)).status, 404, 'another office of the same institution');
    assert.equal((await call(`/v1/cases/${caseId}`, t.handlerB)).status, 404, 'another tenant');
    assert.equal((await call(`/v1/cases/${caseId}`, t.other)).status, 404, 'another citizen');
    assert.equal((await call(`/v1/cases/${caseId}`, t.adminA)).status, 403, 'administering the tenant is not a case role');
    assert.equal((await call('/v1/cases/not-a-uuid', t.handlerA)).status, 404);
  });

  it('the applicant sees what staff were given of their request (S11-3); a supervisor of the office sees who; nobody else', async () => {
    const reads = (token?: string) => call(`/v1/cases/${caseId}/reads`, token);
    const first = (await reads(t.citizen)).body;
    // The test before opened it once as an officer of the office and once as its supervisor; the refused ones got nothing.
    assert.deepEqual(first.entries.map((e: Record<string, unknown>) => [e.reader, e.what, e.purpose, e.times]), [[2, 'request', 'supervision', 1], [1, 'request', 'queue', 1]]);
    assert.deepEqual([first.intact, first.more], [true, false]);
    assert.ok(!JSON.stringify(first).includes(person.handlerA!) && !JSON.stringify(first).includes('readerId'), 'no name and no identifier');
    await call(`/v1/cases/${caseId}`, t.handlerA);
    await call(`/v1/cases/${caseId}`, t.citizen);
    assert.deepEqual((await reads(t.citizen)).body.entries.map((e: Record<string, unknown>) => [e.reader, e.times]), [[1, 2], [2, 1]], 'the applicant\'s own visits are not in it');
    const lead = await reads(t.leadA);
    assert.deepEqual(lead.body.entries.map((e: Record<string, unknown>) => e.readerId), [person.handlerA, person.leadA]);
    assert.deepEqual((await reads(t.leadA)).body, lead.body, 'looking at the record adds nothing to it');
    assert.deepEqual(await Promise.all([t.handlerA, t.southA, t.handlerB, t.other, t.adminA, undefined].map(async (x) => (await reads(x)).status)), [403, 404, 404, 404, 403, 401]);
    assert.equal((await call(`/v1/cases/${randomUUID()}/reads`, t.citizen)).status, 404);
  });

  it('nothing is given when it cannot be recorded (S11-3)', async () => {
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query('alter function cases.record_read(uuid, text, uuid) rename to record_read_away');
      const r = await call(`/v1/cases/${caseId}`, t.handlerA);
      assert.ok(r.status >= 500, String(r.status));
      assert.ok(!JSON.stringify(r.body).includes(INTAKE.fullName));
      assert.equal((await call(`/v1/cases/${caseId}`, t.citizen)).status, 200, 'the applicant is not a reader');
    } finally {
      await owner.query('alter function cases.record_read_away(uuid, text, uuid) rename to record_read');
      await owner.end();
    }
    assert.equal((await call(`/v1/cases/${caseId}`, t.handlerA)).status, 200);
  });

  it('queues and assignment (P6-F3): claim an unassigned case; a supervisor reassigns within the office only (Cedar W4, W5)', async () => {
    const unassigned = await queue(t.handlerA!, '?filter=unassigned');
    assert.equal(unassigned.status, 200);
    assert.deepEqual(unassigned.body.map((c: { id: string }) => c.id), [caseId]);
    assert.equal(unassigned.body[0].mine, false);
    assert.deepEqual((await queue(t.southA!)).body, [], 'another office\'s queue is empty');
    assert.deepEqual((await queue(t.handlerB!)).body, []);
    assert.equal((await queue(t.citizen!)).status, 403);
    assert.equal((await queue(t.handlerA!, '?queue=nobody')).status, 400);
    assert.equal((await assignment(caseId, t.southA!, 1)).status, 404, 'an officer of another office cannot claim it');
    assert.equal((await assignment(caseId, t.handlerA!, 1, person.officerA)).status, 403, 'an officer does not assign to someone else');
    const claimed = await assignment(caseId, t.handlerA!, 1);
    assert.equal(claimed.status, 200);
    assert.deepEqual([claimed.body.kind, claimed.body.version, claimed.body.assignee], ['claim', 2, person.handlerA]);
    assert.equal((await assignment(caseId, t.officerA!, 2)).status, 409, 'already claimed');
    assert.deepEqual((await queue(t.handlerA!, '?filter=mine')).body.map((c: { id: string; mine: boolean }) => [c.id, c.mine]), [[caseId, true]]);
    assert.deepEqual((await queue(t.handlerA!, '?filter=unassigned')).body, []);
    assert.equal((await assignment(caseId, t.supervisorA!, 2, person.southA)).status, 403, 'only to a member of the office');
    const re = await assignment(caseId, t.supervisorA!, 2, person.officerA);
    assert.equal(re.status, 200);
    assert.equal(re.body.kind, 'assign');
    assert.equal((await move(caseId, t.handlerA!, 'start-review', 3)).status, 403, 'no longer assigned');
    const back = await assignment(caseId, t.leadA!, 3, person.handlerA);
    assert.equal(back.status, 200, 'a supervisor of the branch assigns within its team');
    const full = await call(`/v1/cases/${caseId}`, t.handlerA);
    assert.equal(full.body.assignee, person.handlerA);
    assert.deepEqual(full.body.transitions.map((x: { code: string }) => x.code), ['start-review']);
    assert.deepEqual(full.body.history.filter((e: { transition: string }) => ['claim', 'assign'].includes(e.transition)).map((e: { data: { assignee: string } }) => e.data.assignee),
      [person.handlerA, person.officerA, person.handlerA]);
    assert.equal(full.body.chainIntact, true);
    const applicant = await call(`/v1/cases/${caseId}`, t.citizen);
    assert.equal(applicant.body.history.length, 1, 'assignments are internal: the applicant sees no event for them');
  });

  it('the correction loop (P6-F5) with reason codes (P6-F6); notes stay internal; stale versions are refused', async () => {
    assert.equal((await move(caseId, t.handlerB!, 'start-review', 4)).status, 404);
    assert.equal((await move(caseId, t.citizen!, 'start-review', 4)).status, 403, 'not the applicant\'s transition');
    assert.equal((await move(caseId, t.officerA!, 'start-review', 4)).status, 403, 'not the assignee');
    const r1 = await move(caseId, t.handlerA!, 'start-review', 4);
    assert.equal(r1.status, 200);
    assert.deepEqual([r1.body.version, r1.body.state, r1.body.publicStatus], [5, 'in-review', 'in-analysis']);
    assert.equal((await move(caseId, t.handlerA!, 'approve', 4)).status, 409, 'stale version');
    assert.equal((await move(caseId, t.handlerA!, 'request-correction', 5)).status, 400, 'a correction needs a reason code');
    assert.equal((await move(caseId, t.handlerA!, 'request-correction', 5, { reasonCode: 'no-record-found' })).status, 400, 'a rejection reason does not fit');
    const r2 = await move(caseId, t.handlerA!, 'request-correction', 5, { reasonCode: 'illegible-document', note: 'Internal: page 2 is blurred (synthetic).' });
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
    assert.deepEqual((await queue(t.handlerA!, '?queue=applicant&filter=mine')).body.map((c: { id: string }) => c.id), [caseId], 'waiting for the applicant');
    assert.equal((await move(caseId, t.citizen!, 'resubmit', 6, { note: 'here it is' })).status, 400, 'applicants send no notes');
    assert.equal((await move(caseId, t.citizen!, 'resubmit', 6)).status, 200);
    assert.equal((await move(caseId, t.handlerA!, 'approve', 7)).status, 200, 'the same officer continues after the correction');
    const done = await move(caseId, t.handlerA!, 'mark-delivered', 8);
    assert.equal(done.status, 200);
    assert.equal(done.body.state, 'delivered');
    assert.equal((await move(caseId, t.citizen!, 'withdraw', 9)).status, 409, 'a closed case does not move');
    assert.equal((await assignment(caseId, t.supervisorA!, 9, person.officerA)).status, 409, 'nor is it reassigned');
    const full = await call(`/v1/cases/${caseId}`, t.handlerA);
    assert.deepEqual(full.body.history.map((e: { transition: string }) => e.transition),
      ['open', 'claim', 'assign', 'assign', 'start-review', 'request-correction', 'resubmit', 'approve', 'mark-delivered']);
    assert.equal(full.body.history[5].note, 'Internal: page 2 is blurred (synthetic).');
    assert.equal(full.body.chainIntact, true);
    assert.ok(full.body.closedAt);
    assert.equal(full.body.queue, null);
    assert.equal(full.body.canClaim, false);
  });

  it('supervisor validation with four-eyes on the consular transcription', async () => {
    const opened = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: TRANSCRIPTION, jurisdiction: 'TN-12', intake: {
      childFullName: 'Synthetic Child', childBirthDate: '2026-10-01', birthCountry: 'FR', birthCity: 'Synthetic City', foreignCertificateNumber: 'SYN-0001',
      parent1Name: 'Synthetic Parent', consularPost: 'Synthetic consulate' } } });
    assert.equal(opened.status, 201);
    const id = opened.body.id as string;
    assert.equal((await assignment(id, t.leadA!, 1)).status, 200);
    assert.equal((await move(id, t.leadA!, 'start-review', 2)).status, 200);
    assert.equal((await move(id, t.leadA!, 'propose-transcription', 3)).status, 200);
    assert.equal((await call(`/v1/cases/${id}`, t.handlerA)).body.queue, 'supervisor');
    assert.deepEqual((await queue(t.supervisorA!, '?queue=supervisor')).body.map((c: { id: string }) => c.id), [id]);
    assert.equal((await move(id, t.handlerA!, 'validate', 4)).status, 403, 'an officer cannot validate');
    assert.equal((await move(id, t.leadA!, 'validate', 4)).status, 403, 'four-eyes: not one\'s own proposal');
    const v = await move(id, t.supervisorA!, 'validate', 4);
    assert.equal(v.status, 200);
    assert.equal(v.body.state, 'transcribed');
    assert.equal((await call(`/v1/cases/${id}`, t.citizen)).body.publicStatus, 'decided');
  });

  it('the status page reads the engine (P3-R2): the public status, the institution, and whose contact gets the code', async () => {
    const pool = new Pool({ connectionString: appDbUrl, max: 1 });
    try {
      const d = new EngineCaseStatusDirectory(pool);
      const v = await d.find(reference);
      assert.ok(v);
      assert.deepEqual([v.reference, v.status, v.institution, v.applicantPersonId, v.contactEmail], [reference, 'decided', INST.ar, person.citizen, '']);
      assert.deepEqual(v.institutionNames, INST);
      assert.match(v.since, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(await d.find('SYN-RC-1-00001'), null, 'not an engine reference');
      assert.equal(await d.find('0000-0000-0000'), null);
    } finally {
      await pool.end();
    }
  });

  it('documents (P6-F2, P6-SEC4): scanned first, typed by content, encrypted at rest, checked on the way out; the checklist', async () => {
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic image, not a real document '.repeat(8))]);
    const PDF = Buffer.from('%PDF-1.7\n% synthetic test file, not a real document\n%%EOF\n');
    const upload = async (id: string, token: string | undefined, documentCode: string | undefined, file?: { bytes: Buffer; name: string; type?: string }) => {
      const fd = new FormData();
      if (documentCode !== undefined) fd.append('documentCode', documentCode);
      if (file) fd.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.type ?? 'application/octet-stream' }), file.name);
      const res = await fetch(`${base}/v1/cases/${id}/documents`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: fd });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : undefined };
    };
    const download = (id: string, docId: string, token: string) => fetch(`${base}/v1/cases/${id}/documents/${docId}`, { headers: { authorization: `Bearer ${token}` } });

    const opened = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(opened.status, 201);
    const id = opened.body.id as string;
    const before = (await call(`/v1/cases/${id}`, t.citizen)).body;
    assert.equal(before.canAddDocuments, true);
    assert.deepEqual(before.checklist.items.map((i: { code: string; required: boolean; provided: number }) => [i.code, i.required, i.provided]),
      [['applicant-id', true, 0], ['proof-of-relationship', false, 0]]);
    assert.deepEqual([before.checklist.missingRequired, before.checklist.complete], [['applicant-id'], false]);

    // Who may upload, and what.
    const png = { bytes: PNG, name: '../../etc/ID card.png', type: 'image/png' };
    assert.equal((await upload(id, undefined, 'applicant-id', png)).status, 401);
    assert.equal((await upload(id, t.handlerA, 'applicant-id', png)).status, 403, 'staff do not upload for the applicant');
    assert.equal((await upload(id, t.other, 'applicant-id', png)).status, 404, 'another citizen\'s case does not exist for them');
    assert.equal((await upload(randomUUID(), t.citizen, 'applicant-id', png)).status, 404);
    assert.equal((await upload(id, t.citizen, 'birth-certificate', png)).status, 400, 'not a document of this case type');
    assert.equal((await upload(id, t.citizen, undefined, png)).status, 400);
    assert.equal((await upload(id, t.citizen, 'applicant-id')).status, 400, 'no file');
    const text = await upload(id, t.citizen, 'applicant-id', { bytes: Buffer.from('just text, named as a PDF'), name: 'id.pdf', type: 'application/pdf' });
    assert.equal(text.status, 415, 'typed by content, not by name or declared type');
    assert.equal((await upload(id, t.citizen, 'applicant-id', { ...png, name: 'id\u0007.png' })).status, 400, 'a malformed part header (control character) is refused by the parser');
    const big = await upload(id, t.citizen, 'applicant-id', { bytes: Buffer.concat([PDF, Buffer.alloc(10 * 1024 * 1024)]), name: 'big.pdf' });
    assert.equal(big.status, 413, 'at most 10 MB');

    // Malware: refused, not stored, recorded.
    const eicar = await upload(id, t.citizen, 'applicant-id', { bytes: Buffer.concat([PDF, EICAR]), name: 'id.pdf', type: 'application/pdf' });
    assert.equal(eicar.status, 422);
    const listObjects = (): string[] => {
      const out: string[] = [];
      const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) walk(p); else out.push(p); } };
      walk(objectDir);
      return out;
    };
    assert.deepEqual(listObjects(), [], 'nothing stored for a refused file, nor for the refused uploads above');

    // The store fails (full, down): 503, nothing recorded, and the applicant may try again.
    mkdirSync(join(objectDir, 'cases', tenantA), { recursive: true });
    writeFileSync(join(objectDir, 'cases', tenantA, id), 'not a directory: every write under this case fails');
    const blocked = await upload(id, t.citizen, 'applicant-id', png);
    assert.equal(blocked.status, 503, 'a failed write is a temporary refusal, not an unhandled error');
    assert.deepEqual((await call(`/v1/cases/${id}`, t.citizen)).body.documents, [], 'nothing recorded when the object was not stored');
    rmSync(join(objectDir, 'cases'), { recursive: true, force: true });

    // A clean PNG.
    const ok = await upload(id, t.citizen, 'applicant-id', png);
    assert.equal(ok.status, 201);
    assert.equal(ok.body.mediaType, 'image/png');
    assert.equal(ok.body.sizeBytes, PNG.length);
    assert.match(ok.body.sha256, /^[0-9a-f]{64}$/);
    const objects = listObjects();
    assert.equal(objects.length, 1);
    assert.ok(objects[0]!.endsWith(join(tenantA, id, ok.body.id)), 'under the tenant\'s prefix');
    const atRest = readFileSync(objects[0]!);
    assert.equal(atRest.subarray(0, 4).toString(), 'CVE1', 'sealed');
    assert.ok(!atRest.includes(PNG.subarray(0, 8)) && !atRest.includes(Buffer.from('synthetic image')), 'no plaintext at rest');

    const after = (await call(`/v1/cases/${id}`, t.citizen)).body;
    assert.deepEqual([after.checklist.missingRequired, after.checklist.complete], [[], true]);
    assert.deepEqual(after.documents.map((d: { id: string; documentCode: string }) => [d.id, d.documentCode]), [[ok.body.id, 'applicant-id']]);
    assert.ok(!('fileName' in after.documents[0]) && !('scanner' in after.documents[0]), 'the applicant\'s view is minimal');
    assert.equal(after.version, before.version, 'a document does not change the case version');
    assert.deepEqual(after.history.length, before.history.length, 'nor the public history');

    // Download: the applicant and the office's staff; nobody else.
    const mine = await download(id, ok.body.id, t.citizen!);
    assert.equal(mine.status, 200);
    assert.ok(Buffer.from(await mine.arrayBuffer()).equals(PNG));
    assert.equal(mine.headers.get('content-type'), 'image/png');
    assert.equal(mine.headers.get('content-disposition'), 'attachment; filename="applicant-id.png"', 'never the uploaded name');
    assert.equal(mine.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(mine.headers.get('cache-control'), 'no-store');
    assert.equal((await download(id, ok.body.id, t.handlerA!)).status, 200);
    for (const who of ['southA', 'handlerB', 'other'] as const) assert.equal((await download(id, ok.body.id, t[who]!)).status, 404, who);
    assert.equal((await download(id, randomUUID(), t.citizen!)).status, 404);
    // S11-21: the store cannot be read (down): "not available now" for both, and the document is there again afterwards.
    renameSync(objects[0]!, `${objects[0]!}.away`);
    mkdirSync(objects[0]!);
    for (const who of ['citizen', 'handlerA'] as const) assert.equal((await download(id, ok.body.id, t[who]!)).status, 503, `${who}: a store that fails is a temporary refusal, not an unhandled error`);
    rmSync(objects[0]!, { recursive: true });
    renameSync(`${objects[0]!}.away`, objects[0]!);
    // Counted for the alert CivoraDocumentsFailing: the upload above and these two; the scanner has not failed.
    const metrics = await (await fetch(`${base}/metrics`)).text();
    assert.match(metrics, /^civora_core_document_failures_total\{dependency="object-store"\} 3$/m);
    assert.match(metrics, /^civora_core_document_failures_total\{dependency="malware-scanner"\} 0$/m);
    assert.equal((await download(id, ok.body.id, t.citizen!)).status, 200);

    // Staff see the digest, the scanner and the cleaned file name; the history records the upload and the refusal.
    const staff = (await call(`/v1/cases/${id}`, t.handlerA)).body;
    assert.deepEqual([staff.documents[0].fileName, staff.documents[0].sha256, staff.documents[0].scanner], ['ID card.png', ok.body.sha256, 'eicar-test-only (not a scanner)']);
    const docEvents = staff.history.filter((e: { transition: string }) => e.transition.startsWith('document-'));
    assert.deepEqual(docEvents.map((e: { transition: string }) => e.transition), ['document-refused', 'document-added']);
    assert.equal(docEvents[0].data.reason, 'malware');
    assert.equal(docEvents[0].data.signature, 'Eicar-Test-Signature (test stand-in)');
    assert.equal(docEvents[1].data.sha256, ok.body.sha256);
    assert.equal(staff.chainIntact, true);

    // S11-3: a document given to staff is recorded with its kind; the applicant's own downloads are not.
    const readsOf = async () => (await call(`/v1/cases/${id}/reads`, t.citizen)).body.entries.filter((e: { what: string }) => e.what === 'document')
      .reduce((n: number, e: { times: number; documentCode: string }) => { assert.equal(e.documentCode, 'applicant-id'); return n + e.times; }, 0);
    const readBefore = await readsOf();
    assert.equal((await download(id, ok.body.id, t.handlerA!)).status, 200);
    assert.equal((await download(id, ok.body.id, t.citizen!)).status, 200);
    assert.equal((await download(id, ok.body.id, t.southA!)).status, 404);
    assert.equal(await readsOf(), readBefore + 1);

    // A stored object that was altered is not served.
    const flipped = Buffer.from(atRest);
    flipped[flipped.length - 1] ^= 0x01;
    writeFileSync(objects[0]!, flipped);
    assert.equal((await download(id, ok.body.id, t.citizen!)).status, 503);
    writeFileSync(objects[0]!, atRest);
    assert.equal((await download(id, ok.body.id, t.citizen!)).status, 200);

    // Only while submitted or waiting for the applicant (the correction loop).
    assert.equal((await assignment(id, t.handlerA!, before.version)).status, 200);
    assert.equal((await move(id, t.handlerA!, 'start-review', before.version + 1)).status, 200);
    assert.equal((await upload(id, t.citizen, 'proof-of-relationship', { bytes: PDF, name: 'p.pdf' })).status, 409, 'in review');
    assert.equal((await call(`/v1/cases/${id}`, t.citizen)).body.canAddDocuments, false);
    assert.equal((await move(id, t.handlerA!, 'request-correction', before.version + 2, { reasonCode: 'illegible-document' })).status, 200);
    const again = await upload(id, t.citizen, 'applicant-id', { bytes: PDF, name: 'id-again.pdf' });
    assert.equal(again.status, 201, 'waiting for the applicant');
    assert.equal(again.body.mediaType, 'application/pdf');
    const last = (await call(`/v1/cases/${id}`, t.citizen)).body;
    assert.equal(last.checklist.items[0].provided, 2);
    assert.equal((await move(id, t.citizen!, 'resubmit', before.version + 3)).status, 200, 'a document does not move the version the applicant read');
    assert.equal((await move(id, t.citizen!, 'withdraw', before.version + 4)).status, 200);
    assert.equal((await upload(id, t.citizen, 'applicant-id', { bytes: PDF, name: 'late.pdf' })).status, 409, 'closed');
  });

  // Last: the sweep below runs at a controlled time, which escalates every open case due by then.
  it('deadlines (P6-F4, P6-AC2): due by the pack calendar, escalated once when overdue, stopped while waiting for the applicant, moved by the wait', async () => {
    const pack = loadCountryPack('tn');
    const ct = pack.caseTypes[BIRTH]!;
    const deadline = (submittedAt: Date) => dueAt(submittedAt, ct.sla, pack.pack.calendar, pack.pack.timeZone)!;
    const cases = app.get<Cases>(CASES);
    const citizen = await sign('citizen-sla');
    const opened = await call('/v1/cases', citizen, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(opened.status, 201);
    const id = opened.body.id as string;
    const staffView = async () => (await call(`/v1/cases/${id}`, t.handlerA)).body;
    const sla = async () => (await staffView()).sla;
    const iso = (x: string) => new Date(x).toISOString(); // event data keeps microseconds
    const kinds = async (transition: string) => (await staffView()).history.filter((e: { transition: string }) => e.transition === transition);

    // Due at the end of the third working day after the day of submission, in the cell's time zone.
    const first = await staffView();
    const due = deadline(new Date(first.submittedAt));
    assert.deepEqual({ ...first.sla, dueAt: new Date(first.sla.dueAt).toISOString() }, {
      deadline: 3, unit: 'working-days', basis: 'illustrative-synthetic', calendarVerified: false, dueAt: due.toISOString(),
      pausedSince: null, overdue: false, metAt: null, escalatedAt: null,
    });
    const applicant = (await call(`/v1/cases/${id}`, citizen)).body;
    assert.equal(applicant.sla, undefined, 'illustrative deadlines are not shown to the applicant (Q6-2)');

    // The sweep escalates at the deadline, not before, and once per deadline.
    await cases.escalateDue(new Date(due.getTime() - 1000));
    assert.equal((await kinds('sla-escalated')).length, 0, 'not before the deadline');
    assert.ok((await cases.escalateDue(due)) >= 1);
    await cases.escalateDue(new Date(due.getTime() + 3_600_000));
    const escalations = await kinds('sla-escalated');
    assert.equal(escalations.length, 1, 'once per deadline');
    assert.deepEqual([escalations[0].actorKind, escalations[0].actorId, escalations[0].data.to, iso(escalations[0].data.dueAt)], ['system', null, 'supervisor', due.toISOString()]);
    assert.ok((await sla()).escalatedAt);

    // Waiting for the applicant stops the clock: not overdue, not escalated, whatever the time.
    assert.equal((await assignment(id, t.handlerA!, 1)).status, 200);
    assert.equal((await move(id, t.handlerA!, 'start-review', 2)).status, 200);
    assert.equal((await move(id, t.handlerA!, 'request-correction', 3, { reasonCode: 'illegible-document' })).status, 200);
    const paused = await sla();
    assert.ok(paused.pausedSince);
    assert.equal(paused.overdue, false);
    await cases.escalateDue(new Date(due.getTime() + 30 * 86_400_000));
    assert.equal((await kinds('sla-escalated')).length, 1, 'a stopped clock is not escalated');

    // The applicant answers a week later (the wait moved back as the database owner): the deadline moves by the
    // working days of the wait, in the same transaction as the answer, with a system event saying so.
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query("update cases.case set clock_paused_at = clock_paused_at - interval '7 days' where id = $1", [id]);
      await owner.query("update cases.task set created_at = created_at - interval '7 days' where case_id = $1 and state = 'open' and queue = 'applicant'", [id]);
      const pausedFrom = (await owner.query('select clock_paused_at from cases.case where id = $1', [id])).rows[0].clock_paused_at as Date;
      assert.equal((await move(id, citizen, 'resubmit', 4)).status, 200);
      const after = await staffView();
      const resubmitted = after.history.find((e: { transition: string }) => e.transition === 'resubmit');
      const moved = extendedDue(due, pausedFrom, new Date(resubmitted.at), ct.sla, pack.pack.calendar, pack.pack.timeZone);
      assert.ok(moved.getTime() > due.getTime());
      const extended = after.history.filter((e: { transition: string }) => e.transition === 'sla-extended');
      assert.equal(extended.length, 1);
      assert.equal(extended[0].seq, resubmitted.seq + 1, 'right after the answer');
      assert.deepEqual([extended[0].actorKind, iso(extended[0].data.previousDueAt), iso(extended[0].data.dueAt)], ['system', due.toISOString(), moved.toISOString()]);
      assert.equal(new Date(after.sla.dueAt).toISOString(), moved.toISOString());
      assert.deepEqual([after.sla.pausedSince, after.sla.escalatedAt], [null, null], 'the clock runs again; the new deadline is not escalated yet');
      assert.equal(after.chainIntact, true);

      // Overdue now (the deadline set in the past as the owner): in the overdue filter, escalated again for the new deadline.
      assert.ok(!(await queue(t.handlerA!, '?filter=overdue')).body.some((c: { id: string }) => c.id === id));
      await owner.query("update cases.case set due_at = now() - interval '1 minute' where id = $1", [id]);
      const overdue = (await queue(t.handlerA!, '?filter=overdue')).body;
      assert.ok(overdue.some((c: { id: string; sla: { overdue: boolean } }) => c.id === id && c.sla.overdue));
      assert.equal((await sla()).overdue, true);
      await cases.escalateDue();
      assert.equal((await kinds('sla-escalated')).length, 2, 'a new deadline is escalated again');
      assert.ok((await sla()).escalatedAt);
      const outbox = (await owner.query("select payload from cases.outbox where case_id = $1 and event_type = 'case.sla-escalated' order by seq", [id])).rows;
      assert.equal(outbox.length, 2);
      assert.deepEqual([outbox[0].payload.tenantId, outbox[0].payload.officeId, outbox[0].payload.caseType], [tenantA, unit.northTeam, BIRTH]);
    } finally {
      await owner.end();
    }

    // The applicant's view: no deadline, and no system events in the history.
    const seen = (await call(`/v1/cases/${id}`, citizen)).body;
    assert.equal(seen.sla, undefined);
    assert.ok(!JSON.stringify(seen.history).includes('sla-'));
    // Met or missed: closing records whether the case ended by its deadline.
    assert.equal((await move(id, t.handlerA!, 'approve', 5)).status, 200);
    assert.equal((await move(id, t.handlerA!, 'mark-delivered', 6)).status, 200);
    assert.deepEqual([(await sla()).metAt, (await sla()).overdue], [false, false]);
  });

  it('a case closed while it waits for the applicant: the wait ends and the deadline moves by it (AC1 finding, doc phase-6/08)', async () => {
    const pack = loadCountryPack('tn');
    const ct = pack.caseTypes[BIRTH]!;
    const opened = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' } });
    assert.equal(opened.status, 201);
    const id = opened.body.id as string;
    assert.equal((await assignment(id, t.handlerA!, 1)).status, 200);
    assert.equal((await move(id, t.handlerA!, 'start-review', 2)).status, 200);
    assert.equal((await move(id, t.handlerA!, 'request-correction', 3, { reasonCode: 'illegible-document' })).status, 200);
    const view = async () => (await call(`/v1/cases/${id}`, t.handlerA)).body;
    // Filed 35 days ago, deadline long past, waiting for the applicant since the day after filing (moved back as the
    // database owner). The applicant never answers; the officer closes for no response today.
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    let due: Date;
    let pausedFrom: Date;
    try {
      await owner.query("update cases.case set due_at = due_at - interval '35 days', clock_paused_at = clock_paused_at - interval '34 days' where id = $1", [id]);
      await owner.query("update cases.task set created_at = created_at - interval '34 days' where case_id = $1 and state = 'open' and queue = 'applicant'", [id]);
      const row = (await owner.query('select due_at, clock_paused_at from cases.case where id = $1', [id])).rows[0] as { due_at: Date; clock_paused_at: Date };
      [due, pausedFrom] = [row.due_at, row.clock_paused_at];
    } finally {
      await owner.end();
    }
    assert.ok(due.getTime() < Date.now() && pausedFrom.getTime() < due.getTime());
    assert.equal((await move(id, t.handlerA!, 'close-no-response', 4, { reasonCode: 'no-response-to-correction' })).status, 200);
    const after = await view();
    const closed = after.history.find((e: { transition: string }) => e.transition === 'close-no-response');
    const moved = extendedDue(due, pausedFrom, new Date(closed.at), ct.sla, pack.pack.calendar, pack.pack.timeZone);
    assert.ok(moved.getTime() > Date.now(), 'the wait counted the applicant\'s days, not the institution\'s');
    const extended = after.history.filter((e: { transition: string }) => e.transition === 'sla-extended');
    assert.equal(extended.length, 1);
    assert.equal(extended[0].seq, closed.seq + 1, 'in the same transaction as the closing');
    assert.deepEqual([new Date(extended[0].data.previousDueAt).toISOString(), new Date(extended[0].data.dueAt).toISOString()], [due.toISOString(), moved.toISOString()]);
    assert.deepEqual([after.sla.pausedSince, new Date(after.sla.dueAt).toISOString(), after.sla.metAt, after.sla.overdue], [null, moved.toISOString(), true, false]);
    assert.ok(after.closedAt);
    assert.equal(after.chainIntact, true);
    // The applicant still sees no deadline and no system event.
    const seen = (await call(`/v1/cases/${id}`, t.citizen)).body;
    assert.equal(seen.publicStatus, 'decided');
    assert.ok(!JSON.stringify(seen.history).includes('sla-'));
  });
});
