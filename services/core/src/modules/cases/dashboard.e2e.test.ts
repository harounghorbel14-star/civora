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
 * Phase 6 weeks 7-8 (P6-F9, P6-D6): the officers' and supervisors' figures, end to end on the real application and
 * database, with a known set of cases so that every figure can be checked exactly. Also the missing-document flags on
 * the queue (journey J7). Tokens signed the way Keycloak signs them; organisation units and memberships in iam.
 * Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const RESIDENCE = 'CT-TN-CIV-RESIDENCE';
const INTAKE = { fullName: 'Synthetic Person', address: '1 Synthetic Street', municipality: 'Synthetic Town', residentSince: '2015-03-01', purpose: 'administrative' };
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

describe('office figures and queue flags, end to end (Phase 6 weeks 7-8)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let dbUrl = '';
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const unit = { north: randomUUID(), south: randomUUID(), b: randomUUID() };
  const t: Record<string, string> = {};
  const person: Record<string, string> = {};
  const cases: { id: string; version: number }[] = [];

  before(async () => {
    dbName = `dashboard_e2e_${Date.now()}_${process.pid}`;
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
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    const sign = (sub: string, staff?: { tenant: string; roles: string[] }) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('5m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS, OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'),
      OBJECT_STORE: 'filesystem', OBJECT_STORE_DIR: mkdtempSync(join(tmpdir(), 'objects-')), MALWARE_SCANNER: 'eicar-test-only',
      SLA_SWEEP_SECONDS: 'off', NOTIFY_INTERVAL_MS: 'off' });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    t.admin = await sign('dash-admin', { tenant: tenantA, roles: ['tenant-admin'] });
    t.officer1 = await sign('dash-officer-1', { tenant: tenantA, roles: ['case-handler'] });
    t.officer2 = await sign('dash-officer-2', { tenant: tenantA, roles: ['officer'] });
    t.sup = await sign('dash-sup', { tenant: tenantA, roles: ['supervisor'] });
    // Supervises the office as a unit role, without the supervisor realm role: the figures, not the work per officer.
    t.unitSup = await sign('dash-unit-sup', { tenant: tenantA, roles: ['case-handler'] });
    t.south = await sign('dash-south', { tenant: tenantA, roles: ['case-handler', 'supervisor'] });
    t.staffB = await sign('dash-b', { tenant: tenantB, roles: ['case-handler', 'supervisor'] });
    t.viewer = await sign('dash-viewer', { tenant: tenantA, roles: [] });
    t.citizen = await sign('dash-citizen');
    for (const k of ['officer1', 'officer2', 'sup', 'unitSup', 'south', 'staffB', 'viewer']) {
      const me = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${t[k]}` } });
      person[k] = ((await me.json()) as { id: string }).id;
    }
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query(`insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values
        ($1, $4, null, 'branch', 'North (synthetic)'), ($2, $4, null, 'branch', 'South (synthetic)'), ($3, $5, null, 'branch', 'Of B (synthetic)')`,
      [unit.north, unit.south, unit.b, tenantA, tenantB]);
      const m = (who: string, u2: string, role: string) => owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, $3)', [person[who], u2, role]);
      await m('officer1', unit.north, 'member');
      await m('officer2', unit.north, 'member');
      await m('sup', unit.north, 'supervisor');
      await m('unitSup', unit.north, 'supervisor');
      await m('viewer', unit.north, 'member');
      await m('south', unit.south, 'supervisor');
      await m('staffB', unit.b, 'supervisor');
    } finally {
      await owner.end();
    }
    const name = (x: string) => ({ ar: `مكتب ${x}`, fr: `Bureau ${x}`, en: `${x} office` });
    assert.equal((await call(`/v1/workspace/offerings/${RESIDENCE}`, t.admin, { method: 'PUT', body: { institution: name('A'), active: true } })).status, 204);
    assert.equal((await call(`/v1/workspace/offices/${unit.north}`, t.admin, { method: 'PUT', body: { name: name('North'), jurisdictions: ['TN-11'], active: true } })).status, 204);
    assert.equal((await call(`/v1/workspace/offices/${unit.south}`, t.admin, { method: 'PUT', body: { name: name('South'), jurisdictions: ['TN-12'], active: true } })).status, 204);
  });
  after(async () => {
    await app?.close();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  async function call(path: string, token?: string, init: { method?: string; body?: unknown } = {}) {
    const res = await fetch(base + path, {
      method: init.method ?? 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as any };
  }
  const open = async (jurisdiction: string) => {
    const r = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenantA, caseType: RESIDENCE, jurisdiction, intake: INTAKE } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return { id: r.body.id as string, version: r.body.version as number };
  };
  /** Takes the steps in order, each on the version the previous one left. */
  const steps = async (c: { id: string; version: number }, token: string, list: [string, Record<string, unknown>?][]) => {
    for (const [transition, extra] of list) {
      const r = await call(`/v1/cases/${c.id}/transitions`, token, { method: 'POST', body: { transition, expectedVersion: c.version, ...(extra ?? {}) } });
      assert.equal(r.status, 200, `${transition}: ${JSON.stringify(r.body)}`);
      c.version = r.body.version;
    }
  };
  const claim = async (c: { id: string; version: number }, token: string) => {
    const r = await call(`/v1/workspace/cases/${c.id}:assign`, token, { method: 'POST', body: { expectedVersion: c.version } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    c.version = r.body.version;
  };
  /** Moves a case's deadline (as the database owner): the only way to make a deadline pass in a test without waiting. */
  const dueIn = async (id: string, days: number) => {
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try { await owner.query(`update cases.case set due_at = now() + make_interval(days => $2) where id = $1`, [id, days]); } finally { await owner.end(); }
  };

  it('the queue flags the required documents a case is missing (J7), before anyone opens it', async () => {
    const c = await open('TN-11');
    cases.push(c);
    let row = (await call('/v1/workspace/queues?filter=unassigned', t.officer1)).body.find((x: { id: string }) => x.id === c.id);
    assert.deepEqual(row.missingDocuments, ['applicant-id', 'proof-of-address']);
    const form = new FormData();
    form.append('documentCode', 'applicant-id');
    form.append('file', new Blob([PDF], { type: 'application/pdf' }), 'id.pdf');
    const up = await fetch(`${base}/v1/cases/${c.id}/documents`, { method: 'POST', headers: { authorization: `Bearer ${t.citizen}` }, body: form });
    assert.equal(up.status, 201, await up.text());
    row = (await call('/v1/workspace/queues?filter=unassigned', t.officer1)).body.find((x: { id: string }) => x.id === c.id);
    assert.deepEqual(row.missingDocuments, ['proof-of-address'], 'one provided, one still missing');
  });

  it('a known month of work: every figure, for an officer, a supervisor, and nobody else', async () => {
    // cases[0] (from the test above) stays unassigned and submitted, its deadline passed: overdue.
    await dueIn(cases[0]!.id, -1);
    const waiting = await open('TN-11');
    const issued = await open('TN-11');
    const rejected = await open('TN-11');
    const withdrawn = await open('TN-11');
    const southCase = await open('TN-12');
    await claim(waiting, t.officer1);
    await steps(waiting, t.officer1, [['start-review'], ['request-correction', { reasonCode: 'missing-identity-document' }]]);
    await dueIn(waiting.id, -1); // past, but the clock is stopped while the applicant answers: not overdue
    await claim(issued, t.officer1);
    await steps(issued, t.officer1, [['start-review'], ['issue']]); // within its deadline: met
    await claim(rejected, t.officer2);
    await steps(rejected, t.officer2, [['start-review']]);
    await dueIn(rejected.id, -1);
    await steps(rejected, t.officer2, [['reject', { reasonCode: 'residence-not-established' }]]); // after its deadline: missed
    await steps(withdrawn, t.citizen, [['withdraw']]);
    void southCase;

    const sup = await call('/v1/workspace/dashboard?days=30', t.sup);
    assert.equal(sup.status, 200, JSON.stringify(sup.body));
    assert.equal(sup.body.days, 30);
    assert.deepEqual(sup.body.offices.map((o: { officeId: string }) => o.officeId), [unit.north], 'the supervisor\'s office only');
    const n = sup.body.offices[0];
    assert.equal(n.name.fr, 'Bureau North');
    assert.deepEqual({ ...n.open, byState: undefined }, { total: 2, unassigned: 1, overdue: 1, escalated: 0, waitingApplicant: 1, byState: undefined });
    assert.deepEqual(n.open.byState.map((s: { state: string; count: number; kind: string }) => `${s.state}:${s.kind}:${s.count}`).sort(),
      ['correction-requested:waiting-applicant:1', 'submitted:open:1']);
    assert.equal(n.received, 5);
    assert.deepEqual({ total: n.closed.total, byOffice: n.closed.byOffice, withdrawn: n.closed.withdrawn }, { total: 3, byOffice: 2, withdrawn: 1 });
    assert.deepEqual(n.closed.outcomes.map((o: { state: string; byApplicant: boolean; count: number }) => `${o.state}:${o.byApplicant}:${o.count}`).sort(),
      ['issued:false:1', 'rejected:false:1', 'withdrawn:true:1']);
    assert.equal(n.processing.decided, 2, 'the office\'s decisions only: the withdrawal is not processing');
    assert.ok(n.processing.medianDays >= 0 && n.processing.medianDays < 1 && n.processing.p90Days >= n.processing.medianDays, JSON.stringify(n.processing));
    assert.deepEqual(n.deadlines, { met: 1, missed: 1, none: 0, metShare: 0.5 });
    assert.deepEqual(n.reasons.map((r: { code: string; kind: string; count: number }) => `${r.code}:${r.kind}:${r.count}`).sort(),
      ['missing-identity-document:correction:1', 'residence-not-established:rejection:1']);
    assert.equal(n.reasons.find((r: { code: string }) => r.code === 'residence-not-established').label.en.length > 0, true, 'labels from the pack');
    assert.deepEqual(n.workload.map((w: { assignee: string; open: number; overdue: number; closed: number }) => [w.assignee, w.open, w.overdue, w.closed]),
      [[person.officer1, 1, 0, 1], [person.officer2, 0, 0, 1]], 'the work per officer, for the supervisor');

    const o1 = (await call('/v1/workspace/dashboard', t.officer1)).body;
    assert.equal(o1.days, 30, 'thirty days by default');
    assert.deepEqual(o1.mine, { open: 1, overdue: 0 }, 'the officer\'s own open cases');
    assert.equal(o1.offices.length, 1);
    assert.equal(o1.offices[0].open.total, 2, 'the same office figures as the supervisor');
    assert.equal(o1.offices[0].workload, null, 'not the work of colleagues (Cedar WD2)');
    assert.equal((await call('/v1/workspace/dashboard', t.unitSup)).body.offices[0].workload, null, 'a unit supervisor without the supervisor role: no work per officer');

    const south = (await call('/v1/workspace/dashboard', t.south)).body;
    assert.deepEqual(south.offices.map((o: { officeId: string; open: { total: number } }) => [o.officeId, o.open.total]), [[unit.south, 1]], 'another office: its own figures only');
    assert.deepEqual((await call('/v1/workspace/dashboard', t.staffB)).body.offices, [], 'another institution: nothing of this one');

    assert.equal((await call('/v1/workspace/dashboard', t.citizen)).status, 403);
    assert.equal((await call('/v1/workspace/dashboard', t.viewer)).status, 403, 'a case role is needed');
    assert.equal((await call('/v1/workspace/dashboard')).status, 401);
    for (const bad of ['0', '366', 'x', '1.5']) assert.equal((await call(`/v1/workspace/dashboard?days=${bad}`, t.sup)).status, 400, bad);
    const narrow = (await call('/v1/workspace/dashboard?days=1', t.sup)).body.offices[0];
    assert.equal(narrow.received, 5, 'one day still holds today\'s cases');
  });

  it('a withdrawal while the office waits for the applicant is still the applicant\'s, not a decision (review of PR #35, CR-1)', async () => {
    const c = await open('TN-11');
    await claim(c, t.officer1);
    await steps(c, t.officer1, [['start-review'], ['request-correction', { reasonCode: 'missing-identity-document' }]]);
    // A week of waiting (moved back as the database owner), then the applicant withdraws. The withdrawal ends the wait, so
    // the deadline moves after it: the last event is the system's, not the applicant's.
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query("update cases.case set clock_paused_at = clock_paused_at - interval '7 days' where id = $1", [c.id]);
      await owner.query("update cases.task set created_at = created_at - interval '7 days' where case_id = $1 and state = 'open' and queue = 'applicant'", [c.id]);
      await steps(c, t.citizen, [['withdraw']]);
      const last = (await owner.query<{ actor_kind: string; transition: string }>(
        'select actor_kind, transition from cases.case_event where case_id = $1 order by seq desc limit 2', [c.id])).rows;
      assert.deepEqual(last.map((e) => `${e.actor_kind}:${e.transition}`), ['system:sla-extended', 'applicant:withdraw']);
    } finally { await owner.end(); }
    const n = (await call('/v1/workspace/dashboard?days=30', t.sup)).body.offices[0];
    assert.deepEqual({ total: n.closed.total, byOffice: n.closed.byOffice, withdrawn: n.closed.withdrawn }, { total: 4, byOffice: 2, withdrawn: 2 });
    assert.deepEqual(n.closed.outcomes.map((o: { state: string; byApplicant: boolean; count: number }) => `${o.state}:${o.byApplicant}:${o.count}`).sort(),
      ['issued:false:1', 'rejected:false:1', 'withdrawn:true:2']);
    assert.equal(n.processing.decided, 2, 'still the office\'s two decisions');
    assert.deepEqual(n.deadlines, { met: 1, missed: 1, none: 0, metShare: 0.5 });
  });
});
