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
import { ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';
import { flagOverrides } from '../../flags/flags.module';
import { readProposal, readReview } from './drafts';

/**
 * Phase 10 work package 12, part b (P10-WAI, ADR-026): an officer asks an AI agent for a draft on one document, the
 * agent reads and proposes as itself, the officer reviews. The real application, database and policies; synthetic
 * tokens and documents. The database parts run only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const INTAKE = { relationship: 'self', fullName: 'Synthetic Person', birthDate: '1990-01-31', birthMunicipality: 'Synthetic Town', copies: 1, delivery: 'pickup' };
const PDF = Buffer.from('%PDF-1.7\n% synthetic test file, not a real document\n%%EOF\n');
const field = (name: string, value: string | null, over: Record<string, unknown> = {}) => ({ name, value, level: 'agreed', candidates: value ? [value] : [], reasons: [], ...over });
const PROPOSAL = {
  type: 'identity-card', typeLevel: 'agreed', instructionsSuspected: false, dropped: 1, model: { sha256: 'a'.repeat(64), templates: ['workspace.classify@1', 'workspace.extract@1'] },
  fields: [field('document_number', '99123456'), field('family_name', 'Ben Salah'), field('given_name', null, { level: 'check', candidates: ['Leïla', 'Lila'], reasons: ['differ'] })],
};

describe('what an agent may say, and how an officer answers (P10-WAI)', () => {
  it('a closed form: no other key, no text that disguises itself, no "agreed" with a doubt', () => {
    assert.deepEqual(readProposal(PROPOSAL), PROPOSAL);
    const f = (over: Record<string, unknown>) => ({ ...PROPOSAL, fields: [{ ...PROPOSAL.fields[0], ...over }] });
    for (const [why, body] of [
      ['a recommendation', { ...PROPOSAL, recommendation: 'accept the request' }], ['a decision in a field', f({ decision: 'eligible' })], ['not an object', 'accept'],
      ['two lines', f({ value: 'Ben\nSalah' })], ['a direction override', f({ value: 'Ben\u202eSalah' })], ['too long', f({ value: 'x'.repeat(201) })],
      ['agreed without a value', f({ value: null })], ['agreed with a reason', f({ reasons: ['differ'] })], ['agreed in a doubtful kind', { ...PROPOSAL, typeLevel: 'check' }],
      ['agreed under instructions', { ...PROPOSAL, instructionsSuspected: true }], ['a field twice', { ...PROPOSAL, fields: [PROPOSAL.fields[0], PROPOSAL.fields[0]] }],
      ['a sentence as a reason', f({ level: 'check', reasons: ['the person is not entitled'] })],
    ] as const) assert.throws(() => readProposal(body), /draft:/, why);
  });
  it('a verdict on every field, and no value', () => {
    assert.deepEqual(readReview({ outcome: 'accepted', fields: { a: 'accepted', b: 'corrected' } }, ['a', 'b']), { outcome: 'accepted', fields: { a: 'accepted', b: 'corrected' } });
    for (const bad of [{ outcome: 'accepted', fields: { a: 'accepted' } }, { outcome: 'accepted', fields: { a: 'accepted', b: 'Ben Salah' } }, { outcome: 'rejected', fields: { a: 'accepted', b: 'rejected' } },
      { outcome: 'decided', fields: { a: 'accepted', b: 'accepted' } }, { outcome: 'accepted', fields: { a: 'accepted', b: 'accepted' }, note: 'x' }]) assert.throws(() => readReview(bad, ['a', 'b']), /draft:/);
  });
  it('the switch can be turned on in dev and test only', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'flags-')), 'f.json');
    writeFileSync(file, '{}');
    assert.deepEqual(flagOverrides({ CIVORA_ENV: 'test', CORE_FLAG_OVERRIDES_FILE: file }), {});
    for (const e of ['staging', 'pilot', 'production', undefined]) assert.throws(() => flagOverrides({ CIVORA_ENV: e, CORE_FLAG_OVERRIDES_FILE: file }), /dev and test/);
  });
});

describe('drafts by an AI agent, end to end (P10-WAI, ADR-026)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  let owner: Client;
  const tenantA = randomUUID(); // the assistant's switch is on
  const tenantB = randomUUID(); // off, as in the pack
  const unitA = randomUUID();
  const unitB = randomUUID();
  const t: Record<string, string> = {};
  const person: Record<string, string> = {};

  before(async () => {
    dbName = `drafts_e2e_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    await ensureAppRole(admin, 'test-only-civora-core-app');
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    owner = new Client({ connectionString: u.toString() });
    await owner.connect();
    u.username = 'civora_core_app';
    u.password = 'test-only-civora-core-app';

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'e2e', alg: 'ES256', use: 'sig' }] }));
    writeFileSync(join(dir, 'flags.json'), JSON.stringify({ [tenantA]: { 'ai.workspace-assistant.enabled': true } }));
    const sign = (sub: string, staff?: { tenant: string; roles: string[] }, extra: Record<string, unknown> = {}) =>
      new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: staff.tenant, realm_access: { roles: staff.roles } } : {}), ...extra })
        .setProtectedHeader({ alg: 'ES256', kid: 'e2e' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS, OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'),
      OBJECT_STORE: 'filesystem', OBJECT_STORE_DIR: mkdtempSync(join(tmpdir(), 'objects-')), MALWARE_SCANNER: 'eicar-test-only', SLA_SWEEP_SECONDS: 'off', CORE_FLAG_OVERRIDES_FILE: join(dir, 'flags.json') });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    const A = (roles: string[]) => ({ tenant: tenantA, roles });
    for (const [k, staff] of Object.entries({ adminA: A(['tenant-admin']), adminB: { tenant: tenantB, roles: ['tenant-admin'] }, officer: A(['officer']), colleague: A(['officer']),
      lead: A(['officer', 'supervisor']), officerB: { tenant: tenantB, roles: ['officer'] } })) t[k] = await sign(k, staff);
    t.citizen = await sign('citizen');
    const AGENT = 'ai-agent-workspace-assistant';
    t.agent = await sign('agent-a', A([AGENT, 'default-roles-civora-staff']));
    t.agentB = await sign('agent-b', { tenant: tenantB, roles: [AGENT] });
    t.otherAgent = await sign('agent-x', A(['ai-agent-other']));
    t.agentOfficer = await sign('agent-o', A([AGENT, 'officer']));
    t.twoAgents = await sign('agent-2', A([AGENT, 'ai-agent-other']));
    t.boundAgent = await sign('agent-d', A([AGENT]), { typ: 'DPoP', cnf: { jkt: 'A'.repeat(43) } });
    for (const k of ['officer', 'colleague', 'lead', 'officerB']) person[k] = (await call('/v1/me', t[k])).body.id;
    await owner.query(`insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values ($1, $2, null, 'branch', 'A (synthetic)'), ($3, $4, null, 'branch', 'B (synthetic)')`, [unitA, tenantA, unitB, tenantB]);
    for (const [who, unit, role] of [['officer', unitA, 'member'], ['colleague', unitA, 'member'], ['lead', unitA, 'supervisor'], ['officerB', unitB, 'member']] as const) {
      await owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, $3)', [person[who], unit, role]);
    }
    const INST = { ar: 'بلدية اصطناعية', fr: 'Commune synthétique', en: 'Synthetic municipality' };
    for (const [adm, unit] of [['adminA', unitA], ['adminB', unitB]] as const) {
      assert.equal((await call(`/v1/workspace/offerings/${BIRTH}`, t[adm], 'PUT', { institution: INST, active: true })).status, 204);
      assert.equal((await call(`/v1/workspace/offices/${unit}`, t[adm], 'PUT', { name: INST, jurisdictions: ['TN-11'], active: true })).status, 204);
    }
  });
  after(async () => {
    await app?.close();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
    await admin.end();
    delete process.env.CORE_FLAG_OVERRIDES_FILE;
  });

  const call = async (path: string, token?: string, method = 'GET', body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
    return { status: res.status, body: parsed };
  };
  /** A case with one document, assigned to `who`. */
  const aCase = async (who: string, tenant = tenantA) => {
    const id = (await call('/v1/cases', t.citizen, 'POST', { tenantId: tenant, caseType: BIRTH, intake: INTAKE, jurisdiction: 'TN-11' })).body.id as string;
    const fd = new FormData();
    fd.append('documentCode', 'applicant-id');
    fd.append('file', new Blob([new Uint8Array(PDF)], { type: 'application/pdf' }), 'id.pdf');
    const up = await fetch(`${base}/v1/cases/${id}/documents`, { method: 'POST', headers: { authorization: `Bearer ${t.citizen}` }, body: fd });
    const doc = ((await up.json()) as { id: string }).id;
    assert.equal((await call(`/v1/workspace/cases/${id}:assign`, t[who], 'POST', { expectedVersion: 1 })).status, 200);
    return { id, doc };
  };
  const ask = (c: { id: string; doc: string }, who: string) => call(`/v1/workspace/cases/${c.id}/documents/${c.doc}/drafts`, t[who], 'POST');
  const history = async (id: string) => (await call(`/v1/cases/${id}`, t.officer)).body as { chainIntact: boolean; version: number; history: { transition: string; actorKind: string; actorId: string | null; data: Record<string, unknown> | null }[] };

  it('the whole path: asked, read, proposed, reviewed; every act in the intact history, no value left behind', async () => {
    const c = await aCase('officer');
    const asked = await ask(c, 'officer');
    assert.equal(asked.status, 201, JSON.stringify(asked.body));
    const draft = asked.body.id as string;
    assert.equal((await ask(c, 'officer')).status, 409, 'one pending request per document');

    const list = (await call('/v1/agent/drafts', t.agent)).body.drafts;
    assert.deepEqual(list.map((d: object) => Object.keys(d).sort()), [['documentCode', 'id', 'mediaType', 'requestedAt', 'sizeBytes']], 'no case, person or value in the list');
    assert.equal((await call(`/v1/agent/drafts/${draft}/proposal`, t.agent, 'POST', PROPOSAL)).status, 409, 'nothing is proposed on a document that was not read');
    const res = await fetch(`${base}/v1/agent/drafts/${draft}/document`, { headers: { authorization: `Bearer ${t.agent}` } });
    assert.deepEqual([res.status, res.headers.get('x-document-code'), res.headers.get('cache-control')], [200, 'applicant-id', 'no-store']);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(PDF));
    await call(`/v1/agent/drafts/${draft}/document`, t.agent);
    assert.equal((await call(`/v1/agent/drafts/${draft}/proposal`, t.agent, 'POST', { ...PROPOSAL, decision: 'accept' })).status, 400);
    assert.equal((await call(`/v1/agent/drafts/${draft}/proposal`, t.agent, 'POST', PROPOSAL)).status, 204);
    assert.equal((await call(`/v1/agent/drafts/${draft}/proposal`, t.agent, 'POST', PROPOSAL)).status, 404, 'once');
    assert.equal((await call(`/v1/agent/drafts/${draft}/document`, t.agent)).status, 404, 'answered: the document is closed to the agent again');
    assert.deepEqual((await call('/v1/agent/drafts', t.agent)).body.drafts, []);

    // S10-13: the digest the history keeps for good holds random bytes, so the values cannot be found again by trying them all.
    const digest = async () => (await owner.query(`select encode(proposal_sha256, 'hex') as kept, encode(sha256(convert_to(proposal::text, 'UTF8')), 'hex') as plain,
      encode(sha256(proposal_salt || convert_to(proposal::text, 'UTF8')), 'hex') as salted, proposal_salt as salt from cases.draft_request where id = $1`, [draft])).rows[0];
    const waiting = await digest();
    assert.ok(waiting.kept === waiting.salted && waiting.kept !== waiting.plain, 'while it waits, the digest proves what was proposed');
    const seen = (await call(`/v1/workspace/cases/${c.id}/drafts`, t.colleague)).body;
    assert.deepEqual([seen.available, seen.canRequest, seen.canReview, seen.drafts[0].state, seen.drafts[0].proposal], [true, false, false, 'proposed', PROPOSAL]);
    const verdict = { outcome: 'accepted', fields: { document_number: 'accepted', family_name: 'corrected', given_name: 'rejected' } };
    const review = (who: string, body: unknown = verdict) => call(`/v1/workspace/cases/${c.id}/drafts/${draft}:review`, t[who], 'POST', body);
    assert.equal((await review('colleague')).status, 403);
    assert.equal((await review('lead')).status, 403, 'a supervisor who does not have the case');
    assert.equal((await review('agent')).status, 401);
    assert.equal((await review('officer', { outcome: 'accepted', fields: { document_number: 'accepted' } })).status, 400);
    assert.equal((await review('officer')).status, 200);
    assert.equal((await review('officer')).status, 409, 'once');

    const after = await digest();
    assert.deepEqual([after.kept, after.salt], [waiting.kept, null], 'the random bytes go with the values');
    const h = await history(c.id);
    assert.equal(h.chainIntact, true);
    assert.equal(h.version, 2, 'a draft is not a step: only the claim moved the version');
    const acts = h.history.filter((e) => e.transition.startsWith('draft-'));
    assert.deepEqual(acts.map((e) => [e.transition, e.actorKind, e.actorId]), [['draft-requested', 'officer', person.officer], ['draft-document-read', 'system', null],
      ['draft-proposed', 'system', null], ['draft-reviewed', 'officer', person.officer]]);
    for (const e of acts.slice(1)) assert.deepEqual([e.data!.agent, e.data!.onBehalfOf, e.data!.draftId], ['workspace-assistant', person.officer, draft]);
    assert.deepEqual([acts[3]!.data!.outcome, acts[3]!.data!.fields, acts[3]!.data!.proposalSha256 === acts[2]!.data!.proposalSha256], ['accepted', verdict.fields, true]);
    const stored = JSON.stringify((await owner.query('select r.*, (select jsonb_agg(e.data) from cases.case_event e where e.case_id = r.case_id) as events from cases.draft_request r where id = $1', [draft])).rows);
    for (const v of ['99123456', 'Ben Salah', 'Leïla']) assert.ok(!stored.includes(v), `${v} is still stored`);
    const applicant = JSON.stringify((await call(`/v1/cases/${c.id}`, t.citizen)).body);
    assert.ok(!/draft|agent|assistant/.test(applicant), 'the applicant\'s view says nothing of it');
    // S11-3: but the applicant can see that the assistant read the document, and that a colleague opened the draft.
    const reads = (await call(`/v1/cases/${c.id}/reads`, t.citizen)).body.entries.map((e: Record<string, unknown>) => [e.what, e.documentCode, e.purpose, e.reader === null]);
    assert.ok(reads.some((e: unknown[]) => JSON.stringify(e) === JSON.stringify(['document', 'applicant-id', 'assistant', true])), JSON.stringify(reads));
    assert.ok(reads.some((e: unknown[]) => JSON.stringify(e) === JSON.stringify(['draft', null, 'colleague', false])), JSON.stringify(reads));
  });

  it('who may ask: the officer who has the case, where the switch is on, for a document of that case', async () => {
    const c = await aCase('officer');
    const other = await aCase('officer');
    assert.equal((await ask(c, 'colleague')).status, 403);
    assert.equal((await ask(c, 'lead')).status, 403);
    assert.equal((await ask(c, 'officerB')).status, 404, 'another institution');
    assert.equal((await ask(c, 'citizen')).status, 403);
    assert.equal((await ask(c, 'agent')).status, 401);
    assert.equal((await ask({ id: c.id, doc: other.doc }, 'officer')).status, 404);
    assert.equal((await call(`/v1/workspace/cases/${c.id}/drafts`, t.officerB)).status, 404);
    const b = await aCase('officerB', tenantB);
    assert.equal((await ask(b, 'officerB')).status, 503, 'the switch is off, as in the pack');
  });

  it('an agent\'s token opens the agents\' routes only, and only an agent\'s token opens them; no person is created for it', async () => {
    const c = await aCase('officer');
    const before = (await owner.query('select count(*)::int as n from iam.person')).rows[0].n;
    for (const [path, method, body] of [['/v1/me', 'GET'], [`/v1/cases/${c.id}`, 'GET'], [`/v1/cases/${c.id}/documents/${c.doc}`, 'GET'], ['/v1/workspace/queues', 'GET'],
      [`/v1/cases/${c.id}/transitions`, 'POST', { transition: 'accept', expectedVersion: 2 }], [`/v1/workspace/cases/${c.id}:assign`, 'POST', { expectedVersion: 2 }]] as const) {
      for (const who of ['agent', 'agentOfficer', 'twoAgents', 'otherAgent']) assert.equal((await call(path, t[who], method, body)).status, 401, `${who} ${method} ${path}`);
    }
    for (const who of ['officer', 'citizen', 'adminA', 'agentOfficer', 'twoAgents', 'boundAgent']) assert.equal((await call('/v1/agent/drafts', t[who])).status, 401, who);
    assert.equal((await call('/v1/agent/drafts')).status, 401);
    for (const authorization of ['', 'Bearer', 'Bearer ', 'Bearer short', `Basic ${t.agent}`, `DPoP ${t.agent}`, `bearer ${t.agent}`, `Bearer ${t.agent} x`, `Bearer ${t.agent!.slice(0, -4)}AAAA`, `Bearer ${'x'.repeat(40)}`]) {
      const res = await fetch(`${base}/v1/agent/drafts`, { headers: { authorization } });
      assert.equal(res.status, 401, authorization.slice(0, 20));
      assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer .*invalid_token/);
    }
    assert.equal((await owner.query('select count(*)::int as n from iam.person')).rows[0].n, before);
  });

  it('another agent, or the same agent of another institution, finds nothing', async () => {
    const draft = (await ask(await aCase('officer'), 'officer')).body.id;
    for (const who of ['otherAgent', 'agentB']) {
      assert.deepEqual((await call('/v1/agent/drafts', t[who])).body.drafts, []);
      assert.equal((await call(`/v1/agent/drafts/${draft}/document`, t[who])).status, 404);
      assert.equal((await call(`/v1/agent/drafts/${draft}/failure`, t[who], 'POST', { code: 'no-text' })).status, 404);
    }
    assert.equal((await call('/v1/agent/drafts/not-a-uuid/document', t.agent)).status, 404);
  });

  it('the agent\'s reach ends with the officer\'s: the case reassigned, the officer out of the office, the time over', async () => {
    const reassigned = await aCase('officer');
    const d1 = (await ask(reassigned, 'officer')).body.id;
    assert.equal((await call(`/v1/workspace/cases/${reassigned.id}:assign`, t.lead, 'POST', { expectedVersion: 2, assignee: person.colleague })).status, 200);
    assert.equal((await call(`/v1/agent/drafts/${d1}/document`, t.agent)).status, 404);

    const left = await aCase('officer');
    const d2 = (await ask(left, 'officer')).body.id;
    await owner.query('delete from iam.membership where person_id = $1', [person.officer]);
    try {
      assert.equal((await call(`/v1/agent/drafts/${d2}/document`, t.agent)).status, 404);
    } finally {
      await owner.query(`insert into iam.membership (person_id, org_unit_id, role) values ($1, $2, 'member')`, [person.officer, unitA]);
    }
    assert.equal((await call(`/v1/agent/drafts/${d2}/document`, t.agent)).status, 200, 'back in the office');
    await owner.query(`update cases.draft_request set expires_at = now() - interval '1 second' where id = $1`, [d2]);
    assert.equal((await call(`/v1/agent/drafts/${d2}/proposal`, t.agent, 'POST', PROPOSAL)).status, 404);
    assert.equal((await ask(left, 'officer')).status, 201, 'a lapsed request does not stop a new one');
  });

  it('a failure is a code; a proposal nobody reviews loses its values', async () => {
    const c = await aCase('officer');
    const d1 = (await ask(c, 'officer')).body.id;
    await call(`/v1/agent/drafts/${d1}/document`, t.agent);
    assert.equal((await call(`/v1/agent/drafts/${d1}/failure`, t.agent, 'POST', { code: 'The person is ill' })).status, 400);
    assert.equal((await call(`/v1/agent/drafts/${d1}/failure`, t.agent, 'POST', { code: 'no-text' })).status, 204);
    const d2 = (await ask(c, 'officer')).body.id;
    await call(`/v1/agent/drafts/${d2}/document`, t.agent);
    assert.equal((await call(`/v1/agent/drafts/${d2}/proposal`, t.agent, 'POST', PROPOSAL)).status, 204);
    await owner.query(`update cases.draft_request set expires_at = now() - interval '1 second' where id = $1`, [d2]);
    const read = async () => (await call(`/v1/workspace/cases/${c.id}/drafts`, t.officer)).body.drafts.map((d: { state: string; failure: string; proposal: unknown }) => [d.state, d.failure, d.proposal]);
    assert.deepEqual(await read(), [['failed', 'expired', null], ['failed', 'no-text', null]], 'not shown, even before the sweep');
    await owner.query('select cases.lapse_drafts(500)');
    assert.equal((await owner.query('select proposal from cases.draft_request where id = $1', [d2])).rows[0].proposal, null);
    assert.deepEqual(await read(), [['failed', 'expired', null], ['failed', 'no-text', null]]);
  });

  it('four-eyes: a draft a colleague asks for does not let a supervisor confirm their own step', async () => {
    // The rule is the database's, so the steps are taken there, as the application role's functions take them.
    const c = await aCase('lead');
    const as = async (who: string, actors: string, supervised: string, sql: string, args: unknown[]) => {
      await owner.query('begin');
      try {
        await owner.query(`select set_config('app.person_id', $1, true), set_config('app.tenant_id', $2, true), set_config('app.case_actors', $3, true), set_config('app.case_units', $4, true), set_config('app.case_supervised', $5, true)`,
          [person[who], tenantA, actors, unitA, supervised]);
        await owner.query(sql, args);
        await owner.query('commit');
      } catch (e) { await owner.query('rollback'); throw e; }
    };
    const row = async () => (await owner.query('select version, state, public_status from cases.case where id = $1', [c.id])).rows[0];
    const step = async (who: string, actor: string, supervised = '') => {
      const r = await row();
      await as(who, actor, supervised, 'select * from cases.apply_transition($1, $2, $3, $4, $5, $5, $6, false, null, null, $7)', [c.id, r.version, actor, 'synthetic-step', r.state, r.public_status, 'officer']);
    };
    await step('lead', 'officer');
    await assert.rejects(step('lead', 'supervisor', unitA), /four-eyes/);
    assert.equal((await call(`/v1/workspace/cases/${c.id}:assign`, t.lead, 'POST', { expectedVersion: (await row()).version, assignee: person.officer })).status, 200);
    assert.equal((await ask(c, 'officer')).status, 201);
    await assert.rejects(step('lead', 'supervisor', unitA), /four-eyes/, 'the draft request is not a step');
  });

  it('the application role writes drafts through the functions only', async () => {
    const u = new URL(process.env.DATABASE_URL as string);
    const appRole = new Client({ connectionString: u.toString() });
    await appRole.connect();
    try {
      for (const sql of [`update cases.draft_request set state = 'accepted'`, 'delete from cases.draft_request', `select cases.officer_case('${randomUUID()}')`]) await assert.rejects(appRole.query(sql), /permission denied/, sql);
      assert.equal((await appRole.query('select * from cases.draft_request')).rowCount, 0, 'no caller, no rows');
    } finally { await appRole.end(); }
  });
});
