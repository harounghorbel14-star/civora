import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { buildSite, coreFetcher, loadSnapshot } from '@civora/directory';
import { type Catalogue, verifyContent } from './catalogue.service';
import { CATALOGUE } from './tokens';

// The cell's own time zone (UTC+1): dates must reach pages unshifted (catalogueTypes in catalogue.module.ts).
// Test files run in their own process, so this changes nothing elsewhere.
process.env.TZ = 'Africa/Tunis';

/**
 * Phase 5, end to end: the editorial back office (P5-D2, P5-API3, P5-SEC1) and the public catalogue (P5-API1, P5-API4)
 * on the real application, the core and public databases as the least-privilege role, and the content key in SoftHSM
 * made by the key ceremony script (P5-SEC2). The content here is a test fixture, not a curated procedure.
 * Needs TEST_DATABASE_URL and SoftHSM 2 with OpenSC (CI: CIVORA_HSM_TESTS=required).
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const MODULE = ['/usr/lib/softhsm/libsofthsm2.so', '/usr/lib/x86_64-linux-gnu/softhsm/libsofthsm2.so'].find((p) => existsSync(p));
const hsm = !!MODULE && spawnSync('softhsm2-util', ['--version']).status === 0 && spawnSync('pkcs11-tool', ['--help']).status !== null;
const required = process.env.CIVORA_HSM_TESTS === 'required';
const skip = !adminUrl ? 'TEST_DATABASE_URL not set' : !hsm && !required ? 'SoftHSM 2 and OpenSC are not installed (CI requires them)' : false;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const OPERATOR = randomUUID();
const coreRoot = resolve(__dirname, '..', '..', '..', '..');
const repoRoot = resolve(coreRoot, '..', '..');
const ar = (a: string, f: string) => ({ ar: a, fr: f });

describe('services directory, end to end (Phase 5)', { skip }, () => {
  let app: INestApplication;
  let base: string;
  const dbs: string[] = [];
  let sign: (sub: string, staff?: { tenant: string; roles: string[] }) => Promise<string>;

  const migrate = async (dir: string, table: string): Promise<string> => {
    const name = `cat_e2e_${dir.replace(/\W/g, '')}_${Date.now()}_${process.pid}`;
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    await a.query(`create database ${name}`);
    try { await a.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    await a.query("alter role civora_core_app login nobypassrls password 'test-only-civora-core-app'");
    await a.end();
    dbs.push(name);
    const u = new URL(adminUrl as string);
    u.pathname = `/${name}`;
    execFileSync(resolve(coreRoot, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', dir, '--migration-file-language', 'sql', '--migrations-table', table, '--check-order'],
      { cwd: coreRoot, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = 'test-only-civora-core-app';
    return u.toString();
  };

  before(async () => {
    assert.ok(hsm, 'softhsm2 and opensc must be installed when CIVORA_HSM_TESTS=required');
    const dir = mkdtempSync(join(tmpdir(), 'catalogue-e2e-'));
    writeFileSync(join(dir, 'softhsm2.conf'), `directories.tokendir = ${dir}\nobjectstore.backend = file\nlog.level = ERROR\n`);
    const hsmEnv = { ...process.env, SOFTHSM2_CONF: join(dir, 'softhsm2.conf'), CIVORA_HSM_PIN: '57721566', CIVORA_HSM_SO_PIN: '69314718' };
    execFileSync(join(repoRoot, 'infra/scripts/issuer-key-ceremony.sh'), ['--module', MODULE!, '--token-label', 'civora-content', '--key-label', 'catalogue-content-1',
      '--key-id', '0c', '--kid', 'catalogue-content-1', '--out', join(dir, 'records'), '--operator', 'Test operator', '--witness', 'Test witness', '--init-token'],
      { env: hsmEnv, stdio: 'pipe' });
    const core = await migrate('migrations', 'schema_migrations');
    const pub = await migrate('migrations-public', 'schema_migrations_public');
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwks = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(jwks, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    sign = (sub, staff) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('5m').sign(privateKey);
    Object.assign(process.env, {
      CIVORA_ENV: 'test', DATABASE_URL: core, CATALOGUE_DATABASE_URL: pub, OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS, OIDC_LOCAL_JWKS_FILE: join(jwks, 'jwks.json'),
      CATALOGUE_HSM_MODULE: MODULE, CATALOGUE_SIGNING_TOKEN: 'civora-content', CATALOGUE_SIGNING_KEY_ID: '0c', CATALOGUE_SIGNING_KID: 'catalogue-content-1',
      CATALOGUE_EDITOR_TENANT: OPERATOR, SOFTHSM2_CONF: hsmEnv.SOFTHSM2_CONF, CIVORA_HSM_PIN: hsmEnv.CIVORA_HSM_PIN, CATALOGUE_INTEGRITY_SECONDS: '0',
    });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: process.env.E2E_LOG ? undefined : false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  after(async () => {
    await app?.close();
    const a = new Client({ connectionString: adminUrl });
    await a.connect();
    for (const d of dbs) await a.query(`drop database if exists ${d} with (force)`);
    await a.end();
  });

  const http = async (method: string, path: string, token?: string, json?: unknown) => {
    const r = await fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: json !== undefined ? JSON.stringify(json) : undefined });
    const t = await r.text();
    let body: any = t;
    try { body = JSON.parse(t); } catch { /* text */ }
    return { status: r.status, body };
  };
  const editorSub = `staff-${randomUUID()}`;
  const approverSub = `staff-${randomUUID()}`;
  const editor = () => sign(editorSub, { tenant: OPERATOR, roles: ['catalogue-editor'] });
  const approver = () => sign(approverSub, { tenant: OPERATOR, roles: ['catalogue-approver', 'catalogue-editor'] });
  // The approver's attestation of the human review and legal verification (doc phase-5/12); synthetic test data.
  const ATTESTED = { attestation: { sources_checked: true, legal_basis_in_force: true, review_findings_confirmed: true, note: 'Each part checked against its source; the decree is in force.' } };
  let serviceId: string;
  let sourceId: string;
  const draft = (note = 'first version') => ({
    title: ar('مضمون ولادة (اختبار)', 'Extrait de naissance (test)'), summary: ar('ملخص للهويّة', 'Résumé de démonstration'), institution: ar('بلدية', 'Municipalité'),
    change_note: note, last_verified_on: new Date().toISOString().slice(0, 10),
    requirements: [
      { kind: 'step', position: 1, text: ar('تقديم الطلب', 'Déposer la demande'), source_ids: [sourceId] },
      { kind: 'document', position: 1, text: ar('بطاقة التعريف', 'Carte d\'identité'), source_ids: [sourceId] },
      { kind: 'fee', position: 1, text: ar('معلوم', 'Frais'), amount_tnd: 2, source_ids: [sourceId] },
    ],
  });

  it('RBAC (P5-SEC1): citizens, staff of another institution and staff without the role are refused', async () => {
    const body = { code: 'TN-TST-002', slug: 'test-extract', category: 'civil-status', draft: {} };
    assert.equal((await http('POST', '/v1/admin/services', await sign(`citizen-${randomUUID()}`), body)).status, 403);
    assert.equal((await http('POST', '/v1/admin/services', await sign(`staff-${randomUUID()}`, { tenant: randomUUID(), roles: ['catalogue-editor'] }), body)).status, 403);
    assert.equal((await http('POST', '/v1/admin/services', await sign(`staff-${randomUUID()}`, { tenant: OPERATOR, roles: [] }), body)).status, 403);
    assert.equal((await http('POST', '/v1/admin/services', undefined, body)).status, 401);
  });

  it('editor drafts with a cited source and submits; the author cannot approve; another approver signs in the HSM; published (P5-D2, SEC2)', async () => {
    const s = await http('POST', '/v1/admin/sources', await editor(), { kind: 'official-page', title: 'Test source page', publisher: 'Test publisher', url: 'https://example.invalid/catalogue-e2e', language: 'fr', accessed_on: new Date().toISOString().slice(0, 10) });
    assert.equal(s.status, 201, JSON.stringify(s.body));
    sourceId = s.body.id;
    const c = await http('POST', '/v1/admin/services', await editor(), { code: 'TN-TST-002', slug: 'test-extract', category: 'civil-status', draft: draft() });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    serviceId = c.body.id;
    // The content QA checklist (P5-T1): nothing blocks; the test source is not on a .tn address, for the reviewers to confirm.
    const qa = await http('GET', `/v1/admin/services/${serviceId}/versions/1/qa`, await editor());
    assert.equal(qa.status, 200, JSON.stringify(qa.body));
    assert.deepEqual(qa.body.findings.map((f: { rule: string; severity: string }) => `${f.rule}:${f.severity}`), ['Q10:review']);
    assert.equal(qa.body.checklist.length, 12);
    assert.equal((await http('GET', `/v1/admin/services/${serviceId}/versions/1/qa`, await sign(`citizen-${randomUUID()}`))).status, 403);
    assert.equal((await http('POST', `/v1/admin/services/${serviceId}/versions/1:submit`, await editor())).status, 200);
    // The editor holding the approver role too would still be the author: four-eyes is enforced on the person.
    const selfApprove = await http('POST', `/v1/admin/services/${serviceId}/versions/1:approve`, await sign(editorSub, { tenant: OPERATOR, roles: ['catalogue-approver'] }), ATTESTED);
    assert.equal(selfApprove.status, 403, JSON.stringify(selfApprove.body));
    // No approval, and so no publication, without the approver's attestation: each check true and a note of what was verified.
    assert.equal((await http('POST', `/v1/admin/services/${serviceId}/versions/1:approve`, await approver())).status, 400, 'no attestation');
    for (const partial of [{ legal_basis_in_force: false }, { sources_checked: 'yes' }, { note: 'too short' }]) {
      const r = await http('POST', `/v1/admin/services/${serviceId}/versions/1:approve`, await approver(), { attestation: { ...ATTESTED.attestation, ...partial } });
      assert.equal(r.status, 400, JSON.stringify(partial));
    }
    assert.equal((await http('POST', `/v1/admin/services/${serviceId}/versions/1:publish`, await approver())).status, 409, 'a version in review cannot be published');
    const a = await http('POST', `/v1/admin/services/${serviceId}/versions/1:approve`, await approver(), ATTESTED);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const audit = await http('GET', '/v1/admin/services/audit', await editor());
    const approval = (audit.body as { action: string; target: string; detail: unknown }[]).find((x) => x.action === 'version-approved' && x.target === `${serviceId}/1`);
    assert.deepEqual(approval?.detail, ATTESTED, 'the editorial record keeps the attestation with the approval');
    assert.match(a.body.signature, /^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+$/);
    assert.equal((await http('GET', '/v1/services/TN-TST-002')).status, 404, 'approved is not yet published');
    assert.equal((await http('POST', `/v1/admin/services/${serviceId}/versions/1:publish`, await approver())).status, 200);
  });

  it('content QA blocks the approval (P5-T1): a fee without its amount and a French text in the Arabic field are refused with the rules named', async () => {
    const bad = draft('incomplete');
    bad.requirements = bad.requirements.map((r) => (r.kind === 'fee' ? { ...r, amount_tnd: undefined } : r)) as typeof bad.requirements;
    bad.summary = ar('Résumé sans arabe', 'Résumé sans arabe');
    const c = await http('POST', '/v1/admin/services', await editor(), { code: 'TN-TST-009', slug: 'test-qa-blocked', category: 'civil-status', draft: bad });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const qa = await http('GET', `/v1/admin/services/${c.body.id}/versions/1/qa`, await approver());
    assert.deepEqual(qa.body.findings.filter((f: { severity: string }) => f.severity === 'block').map((f: { rule: string; where: string }) => `${f.rule}:${f.where}`), ['Q05:fee 1', 'Q04:summary']);
    assert.equal((await http('POST', `/v1/admin/services/${c.body.id}/versions/1:submit`, await editor())).status, 200, 'the database\'s completeness check passes');
    const a = await http('POST', `/v1/admin/services/${c.body.id}/versions/1:approve`, await approver(), ATTESTED);
    assert.equal(a.status, 400, JSON.stringify(a.body));
    assert.equal((await http('GET', '/v1/services/TN-TST-009')).status, 404, 'not approved, not published');
    assert.equal((await http('GET', `/v1/admin/services/${c.body.id}/versions/1/qa`, await approver())).body.findings.filter((f: { severity: string }) => f.severity === 'block').length, 2,
      'the reasons stay readable on the QA route (problem responses never echo messages)');
  });

  it('the editors\' screens read the work in progress (P5-D2): worklist, one version with its draft and log, the sources; the published one is not in the list', async () => {
    const list = await http('GET', '/v1/admin/services', await editor());
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const rows = (list.body as { code: string; version: number; state: string; last_decision: string | null }[]).filter((r) => r.code.startsWith('TN-TST-'));
    assert.ok(rows.some((r) => r.code === 'TN-TST-009' && r.version === 1 && r.state === 'in-review' && r.last_decision === 'submitted'), JSON.stringify(rows));
    assert.ok(!rows.some((r) => r.code === 'TN-TST-002' && r.version === 1), 'a published version is not work in progress');
    const blocked = rows.find((r) => r.code === 'TN-TST-009') as unknown as { service_id: string };
    const v = await http('GET', `/v1/admin/services/${blocked.service_id}/versions/1`, await approver());
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(v.body.state, 'in-review');
    assert.deepEqual(v.body.missing, [], 'complete for the database (the QA is what blocks it)');
    assert.equal(v.body.draft.change_note, 'incomplete');
    assert.deepEqual(v.body.draft.requirements.map((r: { kind: string; source_ids: string[] }) => `${r.kind}:${r.source_ids.join()}`), [`document:${sourceId}`, `fee:${sourceId}`, `step:${sourceId}`]);
    assert.deepEqual(v.body.reviews.map((r: { decision: string }) => r.decision), ['submitted']);
    // The approver sends it back: it is a draft again, with the comment on the worklist and in the log.
    assert.equal((await http('POST', `/v1/admin/services/${blocked.service_id}/versions/1:request-changes`, await approver(), { comment: 'Le montant des frais manque.' })).status, 200);
    const again = (await http('GET', '/v1/admin/services', await editor())).body.find((r: { code: string }) => r.code === 'TN-TST-009');
    assert.equal(again.state, 'draft');
    assert.equal(again.last_decision, 'changes-requested');
    assert.equal(again.last_comment, 'Le montant des frais manque.');
    // The editor fixes the draft (the shape the version route gave is what PUT takes) and it reads back.
    const fixed = { ...v.body.draft, summary: ar('ملخص بالعربية', 'Résumé corrigé'),
      requirements: v.body.draft.requirements.map((r: { kind: string }) => (r.kind === 'fee' ? { ...r, amount_tnd: 2 } : r)) };
    assert.equal((await http('PUT', `/v1/admin/services/${blocked.service_id}/versions/1`, await editor(), fixed)).status, 200);
    assert.equal((await http('GET', `/v1/admin/services/${blocked.service_id}/versions/1/qa`, await editor())).body.findings.filter((f: { severity: string }) => f.severity === 'block').length, 0);
    const published = await http('GET', `/v1/admin/services/${serviceId}/versions/1`, await editor());
    assert.equal(published.body.state, 'published');
    assert.deepEqual(published.body.reviews.map((r: { decision: string }) => r.decision), ['submitted', 'approved', 'published']);
    // The sources a draft can cite.
    const sources = await http('GET', '/v1/admin/sources', await editor());
    assert.equal(sources.status, 200);
    assert.ok(sources.body.some((x: { id: string; url: string }) => x.id === sourceId && x.url === 'https://example.invalid/catalogue-e2e'));
    // Not for anyone else: a citizen, staff of another institution, staff without a catalogue role; and no such version.
    for (const who of [await sign(`citizen-${randomUUID()}`), await sign(`staff-${randomUUID()}`, { tenant: randomUUID(), roles: ['catalogue-editor'] }),
      await sign(`staff-${randomUUID()}`, { tenant: OPERATOR, roles: [] })]) {
      assert.equal((await http('GET', '/v1/admin/services', who)).status, 403);
      assert.equal((await http('GET', `/v1/admin/services/${serviceId}/versions/1`, who)).status, 403);
      assert.equal((await http('GET', '/v1/admin/sources', who)).status, 403);
    }
    assert.equal((await http('GET', `/v1/admin/services/${serviceId}/versions/99`, await editor())).status, 404);
    assert.equal((await http('GET', '/v1/admin/services', undefined)).status, 401);
  });

  it('the curated procedures (P5-D5) load as drafts through the editors\' API: sources registered once, every draft accepted, nothing blocking on the server\'s QA', async () => {
    const { loadCuration, readCuration } = await import('../../tools/load-curation');
    let root = __dirname;
    while (!existsSync(join(root, 'pnpm-workspace.yaml'))) root = dirname(root);
    const files = readCuration(join(root, 'content', 'tn', 'curation'));
    const token = await editor();
    const call = (method: string, path: string, body?: unknown) => http(method, path, token, body);
    const report = await loadCuration(files, call);
    const codes = files.flatMap((f) => f.procedures).map((p) => p.code);
    assert.deepEqual(report.refused, [], JSON.stringify(report));
    assert.deepEqual(report.created, codes);
    assert.equal(report.sources, files.flatMap((f) => f.sources).length);
    const officeCodes = files.flatMap((f) => f.offices ?? []).map((o) => o.code);
    assert.deepEqual(report.offices.created, officeCodes);
    // Loading again changes nothing: the sources keep their identifiers, the procedures and offices already exist.
    const again = await loadCuration(files, call);
    assert.deepEqual([again.created, again.existing], [[], codes]);
    assert.deepEqual([again.offices.created, again.offices.existing, again.refused], [[], officeCodes, []]);
    const offices = (await http('GET', '/v1/offices')).body as { code: string; source: { url: string } }[];
    const officialUrl = new Map(files.flatMap((f) => f.sources).map((s) => [s.key, s.url]));
    for (const o of files.flatMap((f) => f.offices ?? [])) assert.equal(offices.find((x) => x.code === o.code)?.source.url, officialUrl.get(o.source), o.code);
    const list = (await http('GET', '/v1/admin/services', await editor())).body as { code: string; service_id: string; state: string }[];
    for (const code of codes) {
      const row = list.find((r) => r.code === code);
      assert.equal(row?.state, 'draft', code);
      const qa = await http('GET', `/v1/admin/services/${row!.service_id}/versions/1/qa`, await editor());
      assert.deepEqual(qa.body.findings.filter((f: { severity: string }) => f.severity === 'block'), [], `${code}: ${JSON.stringify(qa.body.findings)}`);
      assert.equal((await http('GET', `/v1/services/${code}`)).status, 404, `${code}: a draft is not published`);
    }
    // Blocked items are never loaded.
    for (const b of files.flatMap((f) => f.blocked)) assert.ok(!list.some((r) => r.code === b.code), b.code);
  });

  it('the public page carries steps, documents, fees, sources, last verified; its signature verifies with the published key (P5-F1, SEC3)', async () => {
    const p = await http('GET', '/v1/services/test-extract');
    assert.equal(p.status, 200);
    assert.equal(p.body.code, 'TN-TST-002');
    assert.equal(p.body.steps.length, 1);
    assert.equal(p.body.fees[0].amount_tnd, 2);
    assert.equal(p.body.sources[0].url, 'https://example.invalid/catalogue-e2e');
    assert.equal(p.body.translation_review, 'pending', 'no review is claimed that was not done');
    const signed = await http('GET', '/v1/services/TN-TST-002/versions/1/content');
    const keys = await http('GET', '/v1/catalogue/keys');
    assert.equal(await verifyContent(signed.body.content, signed.body.signature, keys.body.keys[0]), true);
    assert.equal(createHash('sha256').update(signed.body.content, 'utf8').digest('base64url'), p.body.integrity.content_digest);
    assert.equal(await verifyContent(signed.body.content.replace('"amount_tnd": 2', '"amount_tnd": 20'), signed.body.signature, keys.body.keys[0]), false, 'altered content fails');
  });

  it('a second version supersedes the first; history kept (P5-F3); search finds it in Arabic and French; error reports (P5-F4)', async () => {
    assert.equal((await http('PUT', `/v1/admin/services/${serviceId}/versions/2`, await editor(), draft('fee confirmed'))).status, 200);
    await http('POST', `/v1/admin/services/${serviceId}/versions/2:submit`, await editor());
    assert.equal((await http('POST', `/v1/admin/services/${serviceId}/versions/2:request-changes`, await approver(), { comment: 'add the legal text' })).status, 200);
    await http('POST', `/v1/admin/services/${serviceId}/versions/2:submit`, await editor());
    assert.equal((await http('POST', `/v1/admin/services/${serviceId}/versions/2:approve`, await approver(), ATTESTED)).status, 200);
    await http('POST', `/v1/admin/services/${serviceId}/versions/2:publish`, await approver());
    const h = await http('GET', '/v1/services/TN-TST-002/versions');
    assert.deepEqual(h.body.map((v: { version: number; state: string }) => [v.version, v.state]), [[2, 'published'], [1, 'superseded']]);
    assert.equal((await http('GET', '/v1/services/TN-TST-002/versions/1')).body.state, 'superseded');
    assert.deepEqual((await http('GET', `/v1/services?q=${encodeURIComponent('الهوية')}`)).body.map((s: { code: string }) => s.code), ['TN-TST-002']);
    assert.deepEqual((await http('GET', '/v1/services?q=resume')).body.map((s: { code: string }) => s.code), ['TN-TST-002']);
    assert.equal((await http('GET', '/v1/services?q=resume&q=fiche')).status, 400, 'a repeated query key (an array) is refused');
    assert.equal((await http('GET', '/v1/offices?governorate=a&governorate=b')).status, 400);
    assert.equal((await http('POST', '/v1/feedback/content-errors', undefined, { service_code: 'TN-TST-002', version: 2, message: 'Le montant indiqué semble ancien.' })).status, 201);
    assert.equal((await http('POST', '/v1/feedback/content-errors', undefined, { service_code: 'TN-NOPE-1', version: 1, message: 'no such service here' })).status, 404);
  });

  it('error reports (P5-F4): only the operator\'s editors list and decide them; a version never published is refused', async () => {
    assert.equal((await http('POST', '/v1/feedback/content-errors', undefined, { service_code: 'TN-TST-002', version: 9, message: 'A version that was never published.' })).status, 404);
    assert.equal((await http('GET', '/v1/admin/content-errors', await sign(`citizen-${randomUUID()}`))).status, 403);
    assert.equal((await http('GET', '/v1/admin/content-errors', await sign(`staff-${randomUUID()}`, { tenant: randomUUID(), roles: ['catalogue-editor'] }))).status, 403);
    assert.equal((await http('GET', '/v1/admin/content-errors')).status, 401);
    assert.equal((await http('GET', '/v1/admin/content-errors?status=closed', await editor())).status, 400);
    const open = await http('GET', '/v1/admin/content-errors', await editor());
    assert.equal(open.status, 200, JSON.stringify(open.body));
    const report = (open.body as { id: string; code: string; version: number; message: string }[]).find((r) => r.code === 'TN-TST-002' && r.version === 2);
    assert.ok(report && report.message.includes('montant'), 'the report sent earlier in this run');
    assert.deepEqual(Object.keys(report!).sort(), ['code', 'created_at', 'handled_at', 'id', 'message', 'note', 'slug', 'status', 'version'], 'nothing about the reader');
    assert.equal((await http('POST', `/v1/admin/content-errors/${report!.id}:accept`, await editor(), { note: 'x' })).status, 400, 'a note of 3 characters at least');
    const ok = await http('POST', `/v1/admin/content-errors/${report!.id}:accept`, await editor(), { note: 'Corrected in the next version.' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await http('POST', `/v1/admin/content-errors/${report!.id}:reject`, await editor())).status, 409, 'decided once');
    assert.equal((await http('POST', `/v1/admin/content-errors/${randomUUID()}:reject`, await editor())).status, 404);
    assert.equal((await http('POST', `/v1/admin/content-errors/${report!.id}:maybe`, await editor())).status, 404);
    const accepted = (await http('GET', '/v1/admin/content-errors?status=accepted', await editor())).body as { id: string; note: string }[];
    assert.deepEqual(accepted.map((r) => [r.id, r.note]), [[report!.id, 'Corrected in the next version.']]);
  });

  it('offices (P5-F2): editors register them from a source; the list carries the source and the exact date, in the cell\'s time zone', async () => {
    const office = { code: 'tunis-e2e-office', name: ar('مكتب اختبار', 'Bureau de test'), institution: ar('بلدية', 'Municipalité'), governorate: 'Tunis',
      address: ar('عنوان تجريبي', 'Adresse de test'), latitude: 36.8, longitude: 10.18, hours: ar('8:00–17:00', '8 h – 17 h'), source_id: sourceId, last_verified_on: '2026-11-22' };
    assert.equal((await http('POST', '/v1/admin/offices', await sign(`citizen-${randomUUID()}`), office)).status, 403);
    assert.equal((await http('POST', '/v1/admin/offices', await sign(`staff-${randomUUID()}`, { tenant: randomUUID(), roles: ['catalogue-editor'] }), office)).status, 403);
    assert.equal((await http('POST', '/v1/admin/offices', await editor(), { ...office, latitude: 48.85, longitude: 2.35 })).status, 400, 'outside Tunisia');
    assert.equal((await http('POST', '/v1/admin/offices', await editor(), { ...office, source_id: 'not-a-uuid' })).status, 400);
    const r = await http('POST', '/v1/admin/offices', await editor(), office);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal((await http('POST', '/v1/admin/offices', await editor(), office)).status, 409, 'an office code is registered once');
    const list = (await http('GET', '/v1/offices?governorate=Tunis')).body as Record<string, any>[];
    assert.ok(list.every((o) => o.governorate === 'Tunis'));
    const mine = list.filter((o) => o.code === office.code);
    assert.equal(mine.length, 1);
    assert.equal(mine[0]!.id, r.body.id);
    assert.equal(mine[0]!.last_verified_on, '2026-11-22', 'the date as stored, not the day before');
    assert.equal(mine[0]!.source.url, 'https://example.invalid/catalogue-e2e');
    assert.match(mine[0]!.source.accessed_on, /^\d{4}-\d{2}-\d{2}$/);
  });

  it('the static public pages built from this core: signatures from the HSM verified, every published version, nothing else (P5-D3, A2)', async () => {
    const snap = await loadSnapshot(coreFetcher(base));
    assert.deepEqual(snap.services.map((s) => [s.current.content.code, s.versions.map((v) => v.content.version)]), [['TN-TST-002', [2, 1]]]);
    const page = (await http('GET', '/v1/services/TN-TST-002')).body;
    assert.equal(snap.services[0]!.current.digest, page.integrity.content_digest, 'the page shows the digest of the signed bytes');
    assert.equal(snap.services[0]!.current.kid, 'catalogue-content-1');
    const { files } = buildSite(snap, { origin: 'https://www.civora-cell.invalid' });
    const fr = files.get('fr/services/test-extract/index.html')!;
    assert.match(fr, /<h1>Extrait de naissance \(test\)<\/h1>/);
    assert.match(fr, /<a href="https:\/\/example\.invalid\/catalogue-e2e" rel="external noopener noreferrer"/, 'the cited source, as a link');
    assert.ok(fr.includes(`<code dir="ltr">${page.integrity.content_digest}</code>`));
    assert.ok(files.has('ar/services/test-extract/v/1/index.html') && files.has('fr/offices/index.html'));
    assert.match(files.get('fr/offices/index.html')!, /Bureau de test/);
    assert.match(fr, new RegExp(`Dernière vérification le ${new Intl.DateTimeFormat('fr-TN', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${page.last_verified_on}T12:00:00Z`))}`));
  });

  it('integrity monitor (P5-SEC3): the signed versions verify in the HSM key; a row changed in the database is found and reported', async () => {
    const monitor = app.get<Catalogue>(CATALOGUE).integrity(() => undefined);
    const clean = await monitor.runOnce();
    assert.deepEqual([clean.checked, clean.signatures, clean.failures.length, clean.published], [2, 2, 0, 1]);
    assert.equal(clean.medianAgeDays, 0, 'verified today');
    // Behind the editorial workflow's back: the owner changes the published fee directly.
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbs[1]}`;
    const owner = new Client({ connectionString: u.toString() });
    await owner.connect();
    try {
      await owner.query("update catalogue.requirement set amount_tnd = 20 where service_id = $1 and version = 2 and kind = 'fee'", [serviceId]);
      const tampered = await monitor.runOnce();
      assert.deepEqual(tampered.failures, [{ code: 'TN-TST-002', version: 2, reason: 'digest' }]);
      const metrics = await (await fetch(`${base}/metrics`)).text();
      assert.match(metrics, /^civora_catalogue_integrity_failures 1$/m);
      assert.match(metrics, /^civora_catalogue_integrity_signatures_checked 1$/m, 'the untouched version still verified');
    } finally {
      await owner.query("update catalogue.requirement set amount_tnd = 2 where service_id = $1 and version = 2 and kind = 'fee'", [serviceId]);
      await owner.end();
    }
    assert.equal((await monitor.runOnce()).failures.length, 0, 'restored');
  });
  it('every editorial change is attributable (P5-SEC1): sources, services, drafts saved, workflow decisions and report decisions, with who and when; not for others', async () => {
    const r = await http('GET', '/v1/admin/services/audit', await approver());
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rows = r.body as { at: string; actor: string; action: string; target: string; detail: Record<string, unknown> | null }[];
    const actions = new Set(rows.map((x) => x.action));
    for (const a of ['source-registered', 'office-registered', 'service-created', 'draft-saved', 'version-submitted', 'version-approved', 'version-published', 'version-changes-requested', 'error-report-decided']) {
      assert.ok(actions.has(a), `${a} is in the record: ${[...actions].join(', ')}`);
    }
    assert.ok(rows.every((x) => /^[0-9a-f-]{36}$/.test(x.actor) && !Number.isNaN(Date.parse(x.at))), 'every entry names its actor and its time');
    assert.ok(rows.some((x) => x.action === 'source-registered' && x.detail?.url === 'https://example.invalid/catalogue-e2e'), 'the source registered at the start is in the record with its address');
    assert.ok(rows.some((x) => x.action === 'version-changes-requested' && x.detail?.comment === 'Le montant des frais manque.'), 'a request for changes keeps its comment');
    const times = rows.map((x) => Date.parse(x.at));
    assert.deepEqual(times, [...times].sort((a, b) => b - a), 'newest first');
    for (const who of [await sign(`citizen-${randomUUID()}`), await sign(`staff-${randomUUID()}`, { tenant: OPERATOR, roles: [] })]) {
      assert.equal((await http('GET', '/v1/admin/services/audit', who)).status, 403);
    }
  });
});
