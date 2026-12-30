import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { buildManifest, type CaseTransition, type CaseType, loadCountryPack } from '@civora/country-packs';
import { ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

/**
 * Phase 6 acceptance AC1 (doc phase-6/08 §3): case types are configuration, not code. The core is started on a temporary
 * copy of the TN country pack to which a fourth case type is added as a JSON file only (fixtures/, synthetic, written by
 * this test and never part of the pack). Then, for every case type the core loaded, every transition is taken from every
 * state it leaves, through the API, by the actor the case type names; the citizen's status, the clock stop, the reasons,
 * the history and the checklist follow the case type's own data. The planner and the checks below read the case type:
 * nothing in this file, the core or the policies is written for a particular case type (the first test checks the
 * sources). Synthetic data only. Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const STAFF = 'https://keycloak.test/realms/civora-staff';
const CITIZENS = 'https://keycloak.test/realms/civora-citizens';
const root = resolve(__dirname, '..', '..', '..', '..');
const repo = resolve(root, '..', '..');
const FOURTH = 'CT-TN-SYN-PUBLIC-EVENT';
const INST = { ar: 'مؤسسة اصطناعية', fr: 'Institution synthétique', en: 'Synthetic institution' };

/** A value the intake schema accepts for one field, read from the schema (enum, type, pattern, lengths, bounds). */
function sample(name: string, s: Record<string, unknown>): unknown {
  if (Array.isArray(s.enum)) return s.enum[0];
  if (s.type === 'integer' || s.type === 'number') return typeof s.minimum === 'number' ? s.minimum : 1;
  if (s.type === 'boolean') return true;
  if (s.type === 'string') {
    const fits = (c: string) => (typeof s.pattern !== 'string' || new RegExp(s.pattern).test(c))
      && c.length >= (typeof s.minLength === 'number' ? s.minLength : 0) && c.length <= (typeof s.maxLength === 'number' ? s.maxLength : 1e6);
    const c = ['2000-01-15', 'FR', 'SYNTH0001', '2026-2027', `Synthetic ${name}`].find(fits);
    if (c !== undefined) return c;
  }
  throw new Error(`no synthetic sample for ${name}: ${JSON.stringify(s)}`);
}
function intakeOf(ct: CaseType): Record<string, unknown> {
  const props = (ct.intake.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (ct.intake.required ?? []) as string[];
  return Object.fromEntries(required.map((k) => [k, sample(k, props[k]!)]));
}

/** The shortest sequence of transitions from a state to one that satisfies `goal`; null when there is none. */
function shortest(ct: CaseType, from: string, goal: (state: string) => boolean): CaseTransition[] | null {
  const prev = new Map<string, { state: string; tr: CaseTransition } | null>([[from, null]]);
  const queue = [from];
  while (queue.length) {
    const s = queue.shift()!;
    if (goal(s)) {
      const path: CaseTransition[] = [];
      for (let k = s, p = prev.get(k); p; k = p.state, p = prev.get(k)) path.unshift(p.tr);
      return path;
    }
    for (const tr of ct.transitions) if (tr.from.includes(s) && !prev.has(tr.to)) { prev.set(tr.to, { state: s, tr }); queue.push(tr.to); }
  }
  return null;
}

/** One path per (transition, state it leaves): reach that state, take the transition, then reach a final state. */
function plan(ct: CaseType): { covers: string; path: CaseTransition[] }[] {
  const final = (s: string) => ct.states.find((x) => x.code === s)?.kind === 'final';
  const out: { covers: string; path: CaseTransition[] }[] = [];
  for (const tr of ct.transitions) {
    for (const f of tr.from) {
      const head = shortest(ct, ct.initial, (s) => s === f);
      const tail = final(tr.to) ? [] : shortest(ct, tr.to, final);
      assert.ok(head && tail, `${ct.code}: no path through ${tr.code} from ${f}`);
      out.push({ covers: `${tr.code}@${f}`, path: [...head, tr, ...tail] });
    }
  }
  return out;
}

/** Source files under a directory (tests and fixtures excluded). */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === 'node_modules' || f === 'dist' || f === 'fixtures' || f === '.next' ? [] : sources(p);
    return /\.(ts|tsx|cedar|json)$/.test(f) && !/\.test\.ts$/.test(f) ? [p] : [];
  });
}

describe('AC1: case types are configuration, not code (Phase 6 week 9)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let app: INestApplication;
  let base: string;
  let dbName: string;
  const tenant = randomUUID();
  const office = randomUUID();
  const t: Record<string, string> = {};
  const packs = mkdtempSync(join(tmpdir(), 'packs-'));
  const objectDir = mkdtempSync(join(tmpdir(), 'objects-'));
  let types: CaseType[] = [];

  before(async () => {
    // The temporary pack: the TN pack as it is, plus one case type file and its line in the list; the manifest rebuilt.
    cpSync(resolve(repo, 'packages', 'country-packs', 'tn'), join(packs, 'tn'), { recursive: true });
    copyFileSync(join(root, 'src', 'modules', 'cases', 'fixtures', `${FOURTH}.json`), join(packs, 'tn', 'case-types', `${FOURTH}.json`));
    const packFile = join(packs, 'tn', 'country-pack.json');
    const pack = JSON.parse(readFileSync(packFile, 'utf8')) as { caseTypes: string[] };
    pack.caseTypes.push(FOURTH);
    writeFileSync(packFile, JSON.stringify(pack, null, 2) + '\n');
    buildManifest(join(packs, 'tn'));
    types = Object.values(loadCountryPack('tn', packs).caseTypes);

    dbName = `cases_ac1_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-core-app';
    await ensureAppRole(admin, appPw);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    const dbUrl = u.toString();
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' });
    u.username = 'civora_core_app';
    u.password = appPw;

    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const dir = mkdtempSync(join(tmpdir(), 'jwks-'));
    writeFileSync(join(dir, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'ac1', alg: 'ES256', use: 'sig' }] }));
    const sign = (sub: string, staff?: { roles: string[] }) => new SignJWT({ typ: 'Bearer', ...(staff ? { tenant_id: tenant, realm_access: { roles: staff.roles } } : {}) })
      .setProtectedHeader({ alg: 'ES256', kid: 'ac1' }).setIssuer(staff ? STAFF : CITIZENS).setAudience('civora-core').setSubject(sub)
      .setIssuedAt().setExpirationTime('15m').sign(privateKey);
    Object.assign(process.env, { CIVORA_ENV: 'test', DATABASE_URL: u.toString(), OIDC_ISSUER_STAFF: STAFF, OIDC_ISSUER_CITIZENS: CITIZENS,
      OIDC_LOCAL_JWKS_FILE: join(dir, 'jwks.json'), OBJECT_STORE: 'filesystem', OBJECT_STORE_DIR: objectDir, MALWARE_SCANNER: 'eicar-test-only',
      SLA_SWEEP_SECONDS: 'off', COUNTRY_PACK: 'tn', COUNTRY_PACKS_DIR: packs });
    const { createApp } = await import('../../app.factory');
    app = await createApp({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;

    t.admin = await sign('ac1-admin', { roles: ['tenant-admin'] });
    t.officer = await sign('ac1-officer', { roles: ['case-handler'] });
    t.supervisor = await sign('ac1-supervisor', { roles: ['supervisor'] });
    t.citizen = await sign('ac1-citizen');
    const person: Record<string, string> = {};
    for (const k of ['officer', 'supervisor', 'citizen']) {
      person[k] = ((await (await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${t[k]}` } })).json()) as { id: string }).id;
    }
    const owner = new Client({ connectionString: dbUrl });
    await owner.connect();
    try {
      await owner.query(`insert into iam.org_unit (id, tenant_id, parent_id, kind, name) values ($1, $2, null, 'branch', 'Office (synthetic)')`, [office, tenant]);
      await owner.query('insert into iam.membership (person_id, org_unit_id, role) values ($1, $3, \'member\'), ($2, $3, \'supervisor\')', [person.officer, person.supervisor, office]);
    } finally {
      await owner.end();
    }
    const put = await call(`/v1/workspace/offices/${office}`, t.admin, { method: 'PUT', body: { name: { ar: 'مكتب اصطناعي', fr: 'Bureau synthétique', en: 'Synthetic office' }, jurisdictions: ['TN-11'], active: true } });
    assert.equal(put.status, 204, JSON.stringify(put.body));
  });
  after(async () => {
    await app?.close();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
    await admin.end();
    for (const d of [packs, objectDir]) rmSync(d, { recursive: true, force: true });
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
  const tokenOf = (actor: string) => (actor === 'applicant' ? t.citizen : actor === 'officer' ? t.officer : t.supervisor)!;

  it('no source of the core, its policies or the web app names a case type (the OpenAPI example aside)', () => {
    const found: string[] = [];
    for (const dir of [join(root, 'src'), resolve(repo, 'packages', 'policies'), resolve(repo, 'apps', 'web', 'app'), resolve(repo, 'apps', 'web', 'lib'), resolve(repo, 'apps', 'web', 'server')]) {
      for (const f of sources(dir)) {
        readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
          if (/CT-[A-Z]{2}-[A-Z0-9]+-[A-Z0-9-]+/.test(line) && !/@ApiProperty\(\{ example: 'CT-/.test(line)) found.push(`${relative(repo, f)}:${i + 1}`);
        });
      }
    }
    assert.deepEqual(found, []);
  });

  it('the core serves the case types of the temporary pack, the fixture included; the real pack does not have it', async () => {
    const r = await call('/v1/case-types');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.map((c: { code: string }) => c.code).sort(), types.map((c) => c.code).sort());
    const real = Object.keys(loadCountryPack('tn').caseTypes);
    assert.equal(types.length, real.length + 1);
    assert.ok(r.body.some((c: { code: string; form?: unknown }) => c.code === FOURTH && c.form), 'the fixture comes with its form labels');
    assert.ok(!real.includes(FOURTH), 'the fixture is not in the pack');
    for (const ct of types) {
      assert.equal((await call(`/v1/workspace/offerings/${ct.code}`, t.admin, { method: 'PUT', body: { institution: INST, active: true } })).status, 204, ct.code);
    }
  });

  it('every case type checks its own intake: a required answer missing, or an undeclared one, is refused', async () => {
    for (const ct of types) {
      const intake = intakeOf(ct);
      const missing = Object.fromEntries(Object.entries(intake).slice(1));
      for (const bad of [missing, { ...intake, undeclaredField: 'x' }]) {
        const r = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenant, caseType: ct.code, jurisdiction: 'TN-11', intake: bad } });
        assert.equal(r.status, 400, `${ct.code}: ${JSON.stringify(r.body)}`);
      }
    }
  });

  const covered = new Map<string, Set<string>>();
  it('every transition of every case type, from every state it leaves, runs end to end by the actor the case type names', async () => {
    let cases = 0;
    let steps = 0;
    for (const ct of types) {
      const seen = new Set<string>();
      covered.set(ct.code, seen);
      const negativeDone = new Set<string>();
      for (const { path } of plan(ct)) {
        const opened = await call('/v1/cases', t.citizen, { method: 'POST', body: { tenantId: tenant, caseType: ct.code, jurisdiction: 'TN-11', intake: intakeOf(ct) } });
        assert.equal(opened.status, 201, `${ct.code}: ${JSON.stringify(opened.body)}`);
        const id = opened.body.id as string;
        cases++;
        let view = (await call(`/v1/cases/${id}`, t.officer)).body;
        assert.deepEqual(view.checklist.items.map((i: { code: string; required: boolean }) => [i.code, i.required]), ct.documents.map((d) => [d.code, d.required]), `${ct.code}: the checklist is the case type's`);
        assert.deepEqual([view.sla.deadline, view.sla.unit], [ct.sla.deadline, ct.sla.unit], `${ct.code}: the deadline is the case type's`);
        const claim = await call(`/v1/workspace/cases/${id}:assign`, t.officer, { method: 'POST', body: { expectedVersion: view.version } });
        assert.equal(claim.status, 200, `${ct.code}: claim ${JSON.stringify(claim.body)}`);
        let state = ct.initial;
        for (const tr of path) {
          view = (await call(`/v1/cases/${id}`, t.officer)).body;
          const reason = tr.reason ? ct.reasonCodes.find((r) => r.kind === tr.reason)!.code : undefined;
          const body = { transition: tr.code, expectedVersion: view.version, ...(reason ? { reasonCode: reason } : {}) };
          if (!negativeDone.has(tr.code)) {
            negativeDone.add(tr.code);
            // Somebody else than the actor the case type names is refused, and nothing changes.
            const other = tr.actor === 'applicant' ? t.officer! : t.citizen!;
            assert.equal((await call(`/v1/cases/${id}/transitions`, other, { method: 'POST', body })).status, 403, `${ct.code}: ${tr.code} by another actor`);
            if (tr.actor === 'supervisor') assert.equal((await call(`/v1/cases/${id}/transitions`, t.officer, { method: 'POST', body })).status, 403, `${ct.code}: ${tr.code} by an officer`);
            if (tr.reason) {
              const { reasonCode: _r, ...noReason } = body as typeof body & { reasonCode?: string };
              assert.equal((await call(`/v1/cases/${id}/transitions`, tokenOf(tr.actor), { method: 'POST', body: noReason })).status, 400, `${ct.code}: ${tr.code} without its reason`);
            }
            assert.equal((await call(`/v1/cases/${id}`, t.officer)).body.version, view.version, `${ct.code}: a refused step changes nothing`);
          }
          const r = await call(`/v1/cases/${id}/transitions`, tokenOf(tr.actor), { method: 'POST', body });
          assert.equal(r.status, 200, `${ct.code}: ${tr.code} from ${state}: ${JSON.stringify(r.body)}`);
          seen.add(`${tr.code}@${state}`);
          steps++;
          state = tr.to;
          const def = ct.states.find((s) => s.code === state)!;
          const mine = (await call(`/v1/cases/${id}`, t.citizen)).body;
          assert.equal(mine.publicStatus, def.publicStatus, `${ct.code}: the citizen sees the status the case type gives ${state}`);
          const staffView = (await call(`/v1/cases/${id}`, t.officer)).body;
          // The applicant's answer carries the public status only; staff see the state.
          assert.equal(tr.actor === 'applicant' ? r.body.state : r.body.state ?? null, tr.actor === 'applicant' ? undefined : tr.to, `${ct.code}: ${tr.code} answer`);
          assert.equal(staffView.state, tr.to, `${ct.code}: ${tr.code} leads to ${tr.to}`);
          assert.equal(!!staffView.sla.pausedSince, def.kind === 'waiting-applicant', `${ct.code}: the clock stops only while waiting for the applicant (${state})`);
          assert.equal(!!staffView.closedAt, def.kind === 'final', `${ct.code}: closed only in a final state (${state})`);
        }
        const end = (await call(`/v1/cases/${id}`, t.officer)).body;
        const history = end.history.map((e: { transition: string }) => e.transition);
        assert.deepEqual(history.slice(-path.length), path.map((tr) => tr.code), `${ct.code}: the history is the path taken`);
        assert.equal(history[0], 'open');
        assert.equal(end.chainIntact, true);
      }
      const expected = ct.transitions.flatMap((tr) => tr.from.map((f) => `${tr.code}@${f}`)).sort();
      assert.deepEqual([...seen].filter((s) => expected.includes(s)).sort(), expected, `${ct.code}: every transition from every state`);
    }
    // Printed for the record (doc phase-6/08 §3).
    console.log(`# AC1: ${types.length} case types, ${cases} cases, ${steps} transitions taken; ${[...covered].map(([k, v]) => `${k} ${v.size}`).join(', ')}`);
  });
});
