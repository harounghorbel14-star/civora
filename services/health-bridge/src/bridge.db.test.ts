import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { HealthPolicyEngine } from '@civora/policies';
import { calculateJwkThumbprint, createLocalJWKSet, exportJWK, generateKeyPair, type JWK, jwtVerify, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { SimulatedEid } from './auth/eid';
import { KeycloakVerifier } from './auth/keycloak';
import { OwnTokens } from './auth/own-tokens';
import type { Caller } from './auth/keycloak';
import { HealthBridge, Problem } from './bridge';
import type { BridgeConfig } from './config';
import { Repository } from './db/repository';
import { keyService } from './keys';
import { LocalKeys } from './keys/key-service';
import { declareLogBreak, endConsentsAfterRestore, rewrapFields } from './maintenance';
import { FhirStoreError, MemoryStore } from './fhir/store';
import { createBridgeServer } from './http';
import { LIMITS, RateLimiter } from './rate-limit';
import { HttpRecordSource } from './source/record-source';
import { capability as sourceCapability, startSimulatedSource } from './source/simulated-source';
import { clinicalMarkers, patientOf, RECORDS, type FhirResource } from './source/synthetic-records';

/**
 * Phase 7 end to end, through HTTP, on a real PostgreSQL (the health schema as civora_health_app), the SIMULATED record
 * source in-process and an in-memory FHIR store with the Medplum store's contract. Synthetic data only (P7-DEC1).
 * Covers J6 (consent, access request, scoped reads, emergency access, review), founder conditions P7-C3 (the emergency
 * dataset includes a MedicationStatement-only medicine), P7-C4 (fine-grained authorisation), P7-C5 (hash chain, signed
 * checkpoints, tamper detection), P7-C6 (patient isolation), P7-AC2 (every access in the patient's log) and P7-AC3 (no
 * clinical content in the bridge's database or the FHIR store). Runs only with TEST_DATABASE_URL.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const pkg = resolve(__dirname, '..', '..');
const ISS_C = 'http://kc.test/realms/civora-citizens';
const ISS_S = 'http://kc.test/realms/civora-staff';
const CLINIC_A = randomUUID();
const CLINIC_B = randomUUID();
const SUPERVISOR_TENANT = randomUUID();
const ALL_TYPES = ['AllergyIntolerance', 'MedicationRequest', 'MedicationStatement', 'Condition'];

/** The FHIR store, which can be made unreachable (P7-DB1: a revocation never waits for it). */
class FlakyStore extends MemoryStore {
  down = false;
  override async createConsent(...a: Parameters<MemoryStore['createConsent']>): Promise<string> {
    if (this.down) throw new FhirStoreError('down', 503);
    return super.createConsent(...a);
  }
  override async setConsentInactive(id: string): Promise<void> {
    if (this.down) throw new FhirStoreError('down', 503);
    return super.setConsentInactive(id);
  }
}

interface Res { status: number; body: Record<string, any>; headers: Headers }

/**
 * P7-T1: with FHIR_SAMPLES_DIR set, every FHIR body the bridge answers in these tests, every resource it writes to the
 * FHIR store, the source's synthetic records and its capability are written there, one JSON file each, for the official
 * HL7 FHIR validator (infra/tests/fhir-conformance/run.sh, CI job "fhir conformance").
 */
const SAMPLES = process.env.FHIR_SAMPLES_DIR;
let sampleSeq = 0;
const sampleShapes = new Set<string>();
const VOLATILE = new Set(['id', 'fullUrl', 'reference', 'value', 'data', 'recorded', 'dateTime', 'timestamp', 'start', 'end', 'when', 'name', 'text', 'total']);
function sample(name: string, resource: unknown): void {
  if (!SAMPLES) return;
  // Only a FHIR resource is written (a JSON object naming its resource type), into the directory the run chose.
  const type = (resource as { resourceType?: unknown } | null)?.resourceType;
  if (typeof resource !== 'object' || Array.isArray(resource) || typeof type !== 'string' || !/^[A-Z][A-Za-z]{1,63}$/.test(type)) return;
  // One file per shape: the same resource with other ids, times or values adds nothing to the validator's run.
  const shape = JSON.stringify(resource, (k, v) => (VOLATILE.has(k) && typeof v !== 'object' ? '*' : v));
  if (sampleShapes.has(shape)) return;
  sampleShapes.add(shape);
  mkdirSync(SAMPLES, { recursive: true });
  const slug = name.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120);
  writeFileSync(join(SAMPLES, `${String(++sampleSeq).padStart(3, '0')}-${slug}.json`), JSON.stringify(resource, null, 2));
}

describe('health-bridge end to end (Phase 7)', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let owner: Client;
  let app: Client;
  let pool: Pool;
  let source: Server;
  let server: Server;
  let base = '';
  let tmp = '';
  let bridge: HealthBridge;
  let cfg: BridgeConfig;
  let repo: Repository;
  let tokens: OwnTokens;
  let eid: SimulatedEid;
  let kcKey: CryptoKey;
  let dpopKey: { privateKey: CryptoKey; jwk: JWK; jkt: string };
  let ownJwks: { keys: JWK[] };
  const store = new FlakyStore();
  let offsetMs = 0;
  const clock = { now: () => new Date(Date.now() + offsetMs) };

  const kc = async (o: { realm: 'citizens' | 'staff'; sub: string; roles?: string[]; tenant?: string; practitionerId?: string; authAgo?: number; jkt?: string; azp?: string }): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      typ: o.jkt ? 'DPoP' : 'Bearer', azp: o.azp ?? 'civora-test', realm_access: { roles: o.roles ?? [] }, auth_time: now - (o.authAgo ?? 10), acr: '1',
      ...(o.tenant ? { tenant_id: o.tenant } : {}), ...(o.practitionerId ? { practitioner_id: o.practitionerId } : {}), ...(o.jkt ? { cnf: { jkt: o.jkt } } : {}),
    }).setProtectedHeader({ alg: 'ES256', kid: 'kc-test', typ: 'JWT' }).setIssuer(o.realm === 'citizens' ? ISS_C : ISS_S).setAudience('civora-health')
      .setSubject(o.sub).setIssuedAt(now).setExpirationTime(now + 300).sign(kcKey);
  };
  const proof = async (method: string, path: string, token: string): Promise<string> => new SignJWT({
    htm: method, htu: base + path, ath: createHash('sha256').update(token, 'ascii').digest('base64url'), jti: randomUUID(),
  }).setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: dpopKey.jwk }).setIssuedAt().sign(dpopKey.privateKey);

  const call = async (method: string, path: string, o: { token?: string; scheme?: string; body?: unknown; headers?: Record<string, string>; dpop?: string } = {}): Promise<Res> => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.token) headers.authorization = `${o.scheme ?? 'Bearer'} ${o.token}`;
    if (o.dpop) headers.dpop = o.dpop;
    if (o.body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(base + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    const text = await r.text();
    if (text && r.headers.get('content-type')?.startsWith('application/fhir+json')) sample(`bridge-${r.status}-${method}${path}`, JSON.parse(text));
    return { status: r.status, body: text ? JSON.parse(text) : {}, headers: r.headers };
  };

  // People (all synthetic).
  const P1 = { realm: 'citizens' as const, sub: `cit-${randomUUID()}` };   // linked to 99000001
  const P2 = { realm: 'citizens' as const, sub: `cit-${randomUUID()}` };   // linked to 99000002
  const DR_KARIM = { realm: 'staff' as const, sub: randomUUID(), roles: ['clinician'], tenant: CLINIC_A, practitionerId: 'PR-99000101' };
  const DR_LEILA = { realm: 'staff' as const, sub: randomUUID(), roles: ['clinician'], tenant: CLINIC_B, practitionerId: 'PR-99000102' };
  const DR_SAMI = { realm: 'staff' as const, sub: randomUUID(), roles: ['clinician'], tenant: CLINIC_A, practitionerId: 'PR-99000103' };   // licence suspended
  const DR_UNREGISTERED = { realm: 'staff' as const, sub: randomUUID(), roles: ['clinician'], tenant: CLINIC_B, practitionerId: 'PR-99000104' };
  const RECEPTION = { realm: 'staff' as const, sub: randomUUID(), roles: ['case-handler'], tenant: CLINIC_A };
  const SUPERVISOR = { realm: 'staff' as const, sub: randomUUID(), roles: ['health-supervisor'], tenant: SUPERVISOR_TENANT };
  const OTHER_SUPERVISOR = { realm: 'staff' as const, sub: randomUUID(), roles: ['health-supervisor'], tenant: CLINIC_A };

  // PR-1: the SIMULATED national eID, as the bridge's relying-party code sees it. It checks the client's secret and the
  // PKCE verifier against the challenge of the authorization URL, and signs ID tokens with the nonce of the attempt.
  const EID_ISS = 'http://eid.test/realms/sim-national-eid';
  const EID_SECRET = randomBytes(16).toString('hex');
  let eidKey: CryptoKey;
  let eidJwks: { keys: JWK[] };
  const eidCodes = new Map<string, { nonce: string; challenge: string; nid: string; loa: string; badNonce?: boolean }>();
  /** The person authenticates at the eID as `nid`; returns what the eID sends back to the app's callback. */
  const eidAuthenticate = (authorizationUrl: string, nid: string, o: { loa?: string; badNonce?: boolean } = {}): { code: string; state: string } => {
    const q = new URL(authorizationUrl).searchParams;
    assert.equal(q.get('client_id'), 'civora-health-eid');
    assert.equal(q.get('prompt'), 'login');
    assert.equal(q.get('code_challenge_method'), 'S256');
    const code = randomBytes(16).toString('base64url');
    eidCodes.set(code, { nonce: q.get('nonce')!, challenge: q.get('code_challenge')!, nid, loa: o.loa ?? 'substantial', badNonce: o.badNonce });
    return { code, state: q.get('state')! };
  };
  const eidFetch = (async (url: string | URL, init?: RequestInit): Promise<Response> => {
    assert.equal(String(url), `${EID_ISS}/protocol/openid-connect/token`);
    const basic = Buffer.from(`civora-health-eid:${EID_SECRET}`).toString('base64');
    if ((init?.headers as Record<string, string>).authorization !== `Basic ${basic}`) return new Response('{"error":"invalid_client"}', { status: 401 });
    const b = new URLSearchParams(String(init?.body));
    const c = eidCodes.get(b.get('code') ?? '');
    eidCodes.delete(b.get('code') ?? '');
    if (!c || createHash('sha256').update(b.get('code_verifier') ?? '').digest('base64url') !== c.challenge) return new Response('{"error":"invalid_grant"}', { status: 400 });
    const now = Math.floor(clock.now().getTime() / 1000);
    const idToken = await new SignJWT({ nonce: c.badNonce ? 'another-nonce' : c.nonce, auth_time: now - 5, loa: c.loa, national_id: c.nid, typ: 'ID', azp: 'civora-health-eid' })
      .setProtectedHeader({ alg: 'ES256', kid: 'eid-test' }).setIssuer(EID_ISS).setAudience('civora-health-eid').setSubject(randomUUID())
      .setIssuedAt(now).setExpirationTime(now + 60).sign(eidKey);
    return new Response(JSON.stringify({ id_token: idToken, token_type: 'Bearer' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  let consent: Record<string, any> = {};
  let scopedToken = '';
  let emergency: Record<string, any> = {};

  before(async () => {
    dbName = `health_db_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    const appPw = 'test-only-civora-health-app';
    try { await admin.query('create role civora_health_app login nobypassrls'); } catch { /* exists */ }
    await admin.query(`alter role civora_health_app login nobypassrls password '${appPw}'`);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    execFileSync(resolve(pkg, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: pkg, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    owner = new Client({ connectionString: u.toString() });
    await owner.connect();
    u.username = 'civora_health_app';
    u.password = appPw;
    app = new Client({ connectionString: u.toString() });
    await app.connect();
    pool = new Pool({ connectionString: u.toString(), max: 5 });

    tmp = mkdtempSync(join(tmpdir(), 'health-bridge-test-'));
    const k = await generateKeyPair('ES256', { extractable: true });
    kcKey = k.privateKey;
    writeFileSync(join(tmp, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(k.publicKey)), kid: 'kc-test', alg: 'ES256', use: 'sig' }] }));
    const d = await generateKeyPair('ES256', { extractable: true });
    const djwk = await exportJWK(d.publicKey);
    dpopKey = { privateKey: d.privateKey, jwk: djwk, jkt: await calculateJwkThumbprint(djwk, 'sha256') };

    const secret = randomBytes(24).toString('hex');
    source = await startSimulatedSource(0, secret, '127.0.0.1');
    const sourceUrl = `http://127.0.0.1:${(source.address() as AddressInfo).port}`;
    cfg = {
      env: 'test', port: 0, metricsPort: 0, tls: null, databaseUrl: u.toString(), issuers: { citizens: ISS_C, staff: ISS_S }, jwksUrls: {}, localJwksFile: join(tmp, 'jwks.json'),
      audience: 'civora-health', publicUrls: [], dpopRequiredClients: new Set(['civora-clinic']), selfIssuer: 'http://health.test',
      keys: { kind: 'files', signingKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, signingKeyId: 'health-test', fieldKey: randomBytes(32) }, sourceUrl, sourceSecret: secret,
      medplum: null, supervisorTenant: SUPERVISOR_TENANT, stepUpMaxAge: 300, emergencyMinutes: 30, identityConfirmSeconds: 0, tokenMinutes: 15, reviewHours: 72, syntheticLinks: true, gatewaySecret: null,
      eid: { issuer: EID_ISS, internalUrl: null, clientId: 'civora-health-eid', clientSecret: EID_SECRET, redirectUri: 'http://app.test/health/eid/callback', maxAuthAgeSeconds: 600 },
    };
    const e = await generateKeyPair('ES256', { extractable: true });
    eidKey = e.privateKey;
    eidJwks = { keys: [{ ...(await exportJWK(e.publicKey)), kid: 'eid-test', alg: 'ES256', use: 'sig' }] };
    eid = new SimulatedEid(cfg.eid!, { keys: createLocalJWKSet(eidJwks), fetch: eidFetch, now: () => clock.now().getTime() });
    repo = new Repository(pool);
    const keys = keyService(cfg.keys);
    tokens = new OwnTokens(keys, cfg.selfIssuer);
    ownJwks = await tokens.jwks();
    bridge = new HealthBridge(cfg, repo, new HttpRecordSource(sourceUrl, secret), store, HealthPolicyEngine.load(), tokens, keys, clock, eid);
    // This suite tests the bridge's rules, with many emergency accesses by one clinician in a few seconds: the per-person
    // limits are raised here and tested on their own (unit.test.ts, "per-person limits at the HTTP layer"); the journeys
    // run with the real limits.
    const roomy = Object.fromEntries(Object.keys(LIMITS).map((k) => [k, { max: 1_000_000, windowMs: 60_000 }])) as typeof LIMITS;
    server = createBridgeServer({ cfg, bridge, repo, verifier: new KeycloakVerifier(cfg.issuers, cfg.jwksUrls, cfg.audience, cfg.localJwksFile), tokens, keys, log: () => undefined, limiter: new RateLimiter(roomy) });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    for (const [key, resource] of store.resources) sample(`store-${key.split('/')[0]}`, resource);
    for (const r of RECORDS) sample(`source-${r.resourceType}-${r.id}`, r);
    sample('source-CapabilityStatement', sourceCapability());
    await new Promise((r) => server?.close(r));
    await new Promise((r) => source?.close(r));
    await pool?.end();
    await app?.end();
    await owner?.end();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`drop database if exists ${dbName} with (force)`);
    await admin.end();
  });

  it('answers health checks, publishes its keys and its FHIR capability without a token', async () => {
    assert.equal((await call('GET', '/health/live')).status, 200);
    assert.equal((await call('GET', '/health/ready')).status, 200);
    const jwks = await call('GET', '/.well-known/jwks.json');
    assert.equal(jwks.body.keys[0].kty, 'EC');
    assert.equal(jwks.body.keys[0].d, undefined);
    const cap = await call('GET', '/fhir/R4/metadata');
    assert.equal(cap.body.resourceType, 'CapabilityStatement');
    assert.equal(cap.headers.get('cache-control'), 'no-store');
    assert.equal((await call('GET', '/v1/health/me')).status, 401);
    assert.equal((await call('GET', '/nowhere')).status, 404);
  });

  it('links a citizen account to a synthetic record once, and only by a synthetic national id', async () => {
    const t1 = await kc(P1);
    assert.deepEqual((await call('GET', '/v1/health/me', { token: t1 })).body.linked, false);
    assert.equal((await call('POST', '/v1/health/link', { token: t1, body: { nationalId: '12345678' } })).status, 400);
    assert.equal((await call('POST', '/v1/health/link', { token: t1, body: { nationalId: '99009999' } })).status, 404);
    assert.equal((await call('POST', '/v1/health/link', { token: t1, body: { nationalId: '99000001' } })).status, 201);
    assert.equal((await call('POST', '/v1/health/link', { token: t1, body: { nationalId: '99000004' } })).status, 409);
    // The same record cannot be linked to a second account.
    const other = await kc({ realm: 'citizens', sub: `cit-${randomUUID()}` });
    assert.equal((await call('POST', '/v1/health/link', { token: other, body: { nationalId: '99000001' } })).status, 409);
    assert.equal((await call('POST', '/v1/health/link', { token: await kc(P2), body: { nationalId: '99000002' } })).status, 201);
    // A staff token is not a patient.
    assert.equal((await call('POST', '/v1/health/link', { token: await kc(DR_KARIM), body: { nationalId: '99000003' } })).status, 403);
    // The link says how it was made, and the patient sees it in their log.
    assert.equal((await call('GET', '/v1/health/me', { token: t1 })).body.link.method, 'synthetic');
    const log = (await call('GET', '/v1/health/access-log', { token: t1 })).body.entries as { action: string; outcome: string }[];
    assert.ok(log.some((x) => x.action === 'account-linked' && x.outcome === 'allowed'));
  });

  it('PR-1: links an account through the national eID (simulated): verified, bound to the account, once, no identifier kept', async () => {
    const P3 = { realm: 'citizens' as const, sub: `cit-${randomUUID()}` };
    const t3 = await kc(P3);
    const me = (await call('GET', '/v1/health/me', { token: t3 })).body;
    assert.equal(me.linked, false);
    assert.equal(me.eidLinks, true);
    assert.equal((await call('POST', '/v1/health/link/eid', { token: t3, body: { locale: 'de' } })).status, 400);
    assert.equal((await call('POST', '/v1/health/link/eid', { token: await kc(DR_KARIM), body: {} })).status, 403);
    const start = await call('POST', '/v1/health/link/eid', { token: t3, body: { locale: 'ar' } });
    assert.equal(start.status, 201);
    assert.equal(new URL(start.body.authorizationUrl).searchParams.get('ui_locales'), 'ar');
    const back = eidAuthenticate(start.body.authorizationUrl, '99000003');
    const done = `/v1/health/link/eid/${start.body.id}:complete`;
    // Another account cannot complete it, nor can a wrong state.
    assert.equal((await call('POST', done, { token: await kc(P2), body: back })).status, 404);
    assert.equal((await call('POST', done, { token: t3, body: { ...back, state: randomBytes(32).toString('base64url') } })).status, 404);
    assert.equal((await call('POST', done, { token: t3, body: { code: back.code } })).status, 400);
    const ok = await call('POST', done, { token: t3, body: back });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.method, 'eid-simulated');
    assert.equal(ok.body.loa, 'substantial');
    assert.ok(!JSON.stringify(ok.body).includes('99000003'));
    // Used once.
    assert.equal((await call('POST', done, { token: t3, body: back })).status, 404);
    const linked = (await call('GET', '/v1/health/me', { token: t3 })).body;
    assert.equal(linked.link.method, 'eid-simulated');
    assert.equal(linked.link.loa, 'substantial');
    // A keyed digest of the national identifier, never the identifier.
    const row = (await owner.query("select nid_digest, method from health.patient_link where source_patient_id = 'sim-99000003'")).rows[0];
    assert.match(row.nid_digest, /^[0-9a-f]{64}$/);
    assert.notEqual(row.nid_digest, createHash('sha256').update('99000003').digest('hex'));
    const attempts = (await owner.query('select row_to_json(a)::text as j from health.link_attempt a')).rows.map((r) => r.j as string).join('\n');
    assert.ok(!attempts.includes('99000003'));
    assert.equal((await call('POST', '/v1/health/link/eid', { token: t3, body: {} })).body.code, 'already-linked');
    // The same national identity cannot link a second account; the record's patient sees the refused attempt.
    const P4 = { realm: 'citizens' as const, sub: `cit-${randomUUID()}` };
    const t4 = await kc(P4);
    const s4 = await call('POST', '/v1/health/link/eid', { token: t4, body: {} });
    const conflict = await call('POST', `/v1/health/link/eid/${s4.body.id}:complete`, { token: t4, body: eidAuthenticate(s4.body.authorizationUrl, '99000003') });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'record-linked-elsewhere');
    const log = (await call('GET', '/v1/health/access-log', { token: t3 })).body.entries as { action: string; outcome: string; reason: string | null }[];
    assert.ok(log.some((x) => x.action === 'account-linked' && x.outcome === 'allowed'));
    assert.ok(log.some((x) => x.action === 'account-linked' && x.outcome === 'refused' && x.reason === 'record-linked-elsewhere'));
    // An eID answer that fails verification (another nonce) links nothing; no record for the identity: nothing either.
    const s5 = await call('POST', '/v1/health/link/eid', { token: t4, body: {} });
    const bad = await call('POST', `/v1/health/link/eid/${s5.body.id}:complete`, { token: t4, body: eidAuthenticate(s5.body.authorizationUrl, '99000005', { badNonce: true }) });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.code, 'eid-rejected');
    const s6 = await call('POST', '/v1/health/link/eid', { token: t4, body: {} });
    const none = await call('POST', `/v1/health/link/eid/${s6.body.id}:complete`, { token: t4, body: eidAuthenticate(s6.body.authorizationUrl, '99009999') });
    assert.equal(none.body.code, 'no-record');
    assert.equal((await call('GET', '/v1/health/me', { token: t4 })).body.linked, false);
    // Five attempts an hour per account.
    for (let i = 0; i < 2; i++) assert.equal((await call('POST', '/v1/health/link/eid', { token: t4, body: {} })).status, 201);
    const sixth = await call('POST', '/v1/health/link/eid', { token: t4, body: {} });
    assert.equal(sixth.status, 429);
    assert.equal(sixth.body.code, 'too-many-link-attempts');
  });

  it('J6 step 1: a patient grants a consent after a recent sign-in, with a signed receipt and a FHIR Consent', async () => {
    const body = { practitionerId: 'PR-99000101', resourceTypes: ['AllergyIntolerance', 'MedicationRequest'], hours: 24 };
    const stale = await call('POST', '/v1/health/consents', { token: await kc({ ...P1, authAgo: 3600 }), body });
    assert.equal(stale.status, 401);
    assert.equal(stale.body.code, 'step-up-required');
    assert.match(stale.headers.get('www-authenticate') ?? '', /insufficient_user_authentication/);
    const underMandate = await call('POST', '/v1/health/consents', { token: await kc(P1), body, headers: { 'x-civora-acting-under-mandate': 'm-1' } });
    assert.equal(underMandate.status, 403);
    assert.equal(underMandate.body.code, 'no-mandate-for-health');
    assert.equal((await call('POST', '/v1/health/consents', { token: await kc(P1), body: { ...body, practitionerId: 'PR-99000103' } })).body.code, 'licence-not-active');
    assert.equal((await call('POST', '/v1/health/consents', { token: await kc(P1), body: { ...body, resourceTypes: ['Observation'] } })).status, 400);
    assert.equal((await call('POST', '/v1/health/consents', { token: await kc(P1), body: { ...body, hours: 24 * 31 } })).status, 400);
    // While the FHIR store is unreachable, no consent is made (nothing half-recorded).
    store.down = true;
    const down = await call('POST', '/v1/health/consents', { token: await kc(P1), body }).finally(() => { store.down = false; });
    assert.equal(down.status, 503);
    assert.equal((await owner.query('select count(*)::int n from health.access_grant')).rows[0].n, 0);

    const r = await call('POST', '/v1/health/consents', { token: await kc(P1), body });
    assert.equal(r.status, 201);
    consent = r.body;
    assert.equal(consent.status, 'active');
    assert.equal(consent.practitionerName, 'Dr Karim Synthetic');
    assert.match(consent.patientCode, /^[A-HJ-NP-Z2-9]{10}$/);
    const { payload, protectedHeader } = await jwtVerify(consent.receipt, createLocalJWKSet(ownJwks), { issuer: 'http://health.test' });
    assert.equal(protectedHeader.typ, 'civora-consent-receipt+jwt');
    assert.equal(payload.grant, consent.id);
    assert.deepEqual(payload.resourceTypes, ['AllergyIntolerance', 'MedicationRequest']);
    const fhirConsent = store.resources.get(`Consent/${consent.fhirConsentId}`)!;
    assert.equal(fhirConsent.status, 'active');
    assert.equal(await store.count('Provenance'), 1);
    const listed = await call('GET', '/v1/health/consents', { token: await kc(P1) });
    assert.equal(listed.body.consents.length, 1);
    // The code is shown once (finding PR-6): not in the list, and not in clear anywhere in the database's grant row.
    assert.equal(listed.body.consents[0].patientCode, undefined);
    const row = (await owner.query('select * from health.access_grant where id = $1', [consent.id])).rows[0] as Record<string, unknown>;
    assert.match(String(row.patient_code_hash), /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(row).includes(consent.patientCode));
  });

  it('J6 steps 2-3: the named clinician gets a scoped token; others are refused, and every refusal is logged', async () => {
    const ask = (who: Parameters<typeof kc>[0], body: unknown) => kc(who).then((t) => call('POST', '/v1/health/access-requests', { token: t, body }));
    assert.equal((await ask(DR_LEILA, { patientCode: consent.patientCode })).body.code, 'no-consent');
    assert.equal((await ask(DR_SAMI, { patientCode: consent.patientCode })).body.code, 'licence');
    assert.equal((await ask(DR_KARIM, { patientCode: 'ZZZZZZZZZZ' })).body.code, 'unknown-patient');
    assert.equal((await ask(DR_KARIM, { patientCode: consent.patientCode, resourceTypes: ['Condition'] })).body.code, 'types-not-granted');
    assert.equal((await ask(RECEPTION, { patientCode: consent.patientCode })).body.code, 'not-a-clinician');
    assert.equal((await ask(P1, { patientCode: consent.patientCode })).body.code, 'staff-only');
    assert.equal((await ask(DR_KARIM, { patientCode: consent.patientCode, purpose: 'HMARKT' })).status, 400);

    const ok = await ask(DR_KARIM, { patientCode: consent.patientCode });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.patient, 'sim-99000001');
    assert.equal(ok.body.scope, 'patient/AllergyIntolerance.rs patient/MedicationRequest.rs');
    assert.ok(ok.body.expires_in <= 15 * 60);
    scopedToken = ok.body.access_token;
    const refused = await owner.query(`select refusal, count(*)::int n from health.access_request where outcome = 'refused' group by refusal order by refusal`);
    assert.deepEqual(refused.rows.map((x) => x.refusal), ['licence', 'no-consent', 'types-not-granted', 'unknown-patient']);
    // The patient is told that the clinic was given access.
    const notices = await call('GET', '/v1/health/notices', { token: await kc(P1) });
    assert.ok(notices.body.notices.some((n: { kind: string }) => n.kind === 'access-granted'));
  });

  it('J6 step 4: the FHIR proxy reads only the consented types of the consented patient (P7-C4, P7-C6)', async () => {
    const t = scopedToken;
    const allergies = await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000001', { token: t });
    assert.equal(allergies.status, 200);
    assert.equal(allergies.body.resourceType, 'Bundle');
    assert.equal(allergies.body.total, 2);
    // S7-11: a self link naming the search as understood (the accepted parameters, a bare patient id).
    assert.match(allergies.body.link[0].url as string, /\/fhir\/R4\/AllergyIntolerance\?patient=sim-99000001$/);
    assert.equal(allergies.body.link[0].relation, 'self');
    for (const e of allergies.body.entry as { resource: FhirResource }[]) assert.equal(patientOf(e.resource), 'sim-99000001');
    const one = await call('GET', '/fhir/R4/AllergyIntolerance/sim-99000001-al-1', { token: t });
    assert.equal(one.status, 200);
    assert.equal(one.body.code.coding[0].code, '91936005');
    // Another patient: by search and by id.
    const other = await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000004', { token: t });
    assert.equal(other.status, 403);
    assert.equal(other.body.resourceType, 'OperationOutcome');
    assert.equal((await call('GET', '/fhir/R4/AllergyIntolerance/sim-99000004-al-1', { token: t })).status, 404);
    // A type the patient did not consent to, and the patient's demographics.
    assert.equal((await call('GET', '/fhir/R4/Condition?patient=sim-99000001', { token: t })).body.issue[0].details.text, 'not-in-scope');
    assert.equal((await call('GET', '/fhir/R4/Patient/sim-99000001', { token: t })).status, 403);
    // No writes and no export (P7-SEC3).
    assert.equal((await call('POST', '/fhir/R4/AllergyIntolerance', { token: t, body: { resourceType: 'AllergyIntolerance' } })).status, 405);
    assert.equal((await call('DELETE', '/fhir/R4/AllergyIntolerance/sim-99000001-al-1', { token: t })).status, 405);
    assert.equal((await call('GET', '/fhir/R4/Patient/sim-99000001/$everything', { token: t })).body.issue[0].details.text, 'export-refused');
    assert.equal((await call('GET', '/fhir/R4/$export', { token: t })).status, 403);
    assert.equal((await call('GET', '/fhir/R4/Binary/x1', { token: t })).status, 403);
    // Unsupported search parameters (e.g. _include, chaining) are refused rather than ignored.
    assert.equal((await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000001&_include=*', { token: t })).status, 400);
    // A Keycloak token is not a FHIR token; no token at all.
    assert.equal((await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000001', { token: await kc(DR_KARIM) })).status, 401);
    assert.equal((await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000001')).status, 401);
    // A token signed by anybody else.
    const forged = await new SignJWT({ scope: 'patient/Condition.rs', patient: 'sim-99000001', purpose: 'TREAT' }).setProtectedHeader({ alg: 'ES256', typ: 'at+jwt' })
      .setIssuer('http://health.test').setAudience('http://health.test/fhir/R4').setSubject('PR-99000101').setJti(randomUUID()).setIssuedAt().setExpirationTime('5m').sign(kcKey);
    assert.equal((await call('GET', '/fhir/R4/Condition?patient=sim-99000001', { token: forged })).status, 401);
  });

  it('isolates patients: nobody sees or changes another patient\'s consents, log or notices (P7-C6)', async () => {
    const t2 = await kc(P2);
    assert.equal((await call('POST', `/v1/health/consents/${consent.id}:revoke`, { token: t2 })).status, 404);
    assert.equal((await call('GET', '/v1/health/consents', { token: t2 })).body.consents.length, 0);
    // P2's log holds P2's own link only: nothing of P1's.
    assert.deepEqual(((await call('GET', '/v1/health/access-log', { token: t2 })).body.entries as { action: string }[]).map((e) => e.action), ['account-linked']);
    const n1 = (await call('GET', '/v1/health/notices', { token: await kc(P1) })).body.notices[0];
    assert.equal((await call('POST', `/v1/health/notices/${n1.id}/read`, { token: t2 })).status, 404);
    assert.equal((await call('POST', `/v1/health/notices/${n1.id}/read`, { token: await kc(P1) })).status, 204);
    // An unlinked account has nothing.
    assert.equal((await call('GET', '/v1/health/consents', { token: await kc({ realm: 'citizens', sub: 'cit-unlinked' }) })).status, 404);
    // Patients and clinicians cannot reach the supervising authority's views.
    assert.equal((await call('GET', '/v1/supervision/emergency-accesses', { token: t2 })).status, 403);
    assert.equal((await call('GET', '/v1/supervision/emergency-accesses', { token: await kc(DR_KARIM) })).status, 403);
    // Patients and clinicians share the /v1/health prefix of the specification (P7-API1, API2); each route checks the realm.
    const asPatient = await call('POST', '/v1/health/access-requests', { token: t2, body: { patientCode: consent.patientCode } });
    assert.deepEqual([asPatient.status, asPatient.body.code], [403, 'staff-only']);
    assert.equal((await call('POST', '/v1/health/emergency-access', { token: t2, body: { nationalId: '99000001', justification: 'x'.repeat(30) } })).body.code, 'staff-only');
    const asClinician = await call('GET', '/v1/health/consents', { token: await kc(DR_KARIM) });
    assert.deepEqual([asClinician.status, asClinician.body.code], [403, 'citizens-only']);
    assert.equal((await call('GET', '/v1/health/access-log', { token: await kc(DR_KARIM) })).body.code, 'citizens-only');
  });

  it('P7-AC2: the patient\'s log shows every access and refusal, and the chain verifies', async () => {
    const log = await call('GET', '/v1/health/access-log', { token: await kc(P1) });
    assert.equal(log.status, 200);
    assert.equal(log.body.chainVerified, true);
    const entries = log.body.entries as { action: string; outcome: string; reason: string | null; resourceType: string | null; count: number | null; actor: { id: string; name?: string } }[];
    const count = (await owner.query(`select count(*)::int n from health.access_log where source_patient_id = 'sim-99000001'`)).rows[0].n;
    assert.equal(entries.length, count);
    assert.ok(entries.some((e) => e.action === 'consent-granted'));
    assert.ok(entries.some((e) => e.action === 'access-requested' && e.outcome === 'allowed' && e.actor.name === 'Dr Karim Synthetic'));
    assert.ok(entries.some((e) => e.action === 'access-requested' && e.outcome === 'refused' && e.reason === 'no-consent' && e.actor.name === 'Dr Leila Synthetic'));
    assert.ok(entries.some((e) => e.action === 'search' && e.outcome === 'allowed' && e.resourceType === 'AllergyIntolerance' && e.count === 2));
    assert.ok(entries.some((e) => e.action === 'read' && e.outcome === 'refused' && e.reason === 'not-in-scope'));
    assert.ok(entries.some((e) => e.reason === 'write-refused'));
    assert.ok(entries.some((e) => e.reason === 'export-refused'));
    // The other patient's attempted read is in the log of the patient it was about... and only there.
    assert.equal((await owner.query(`select count(*)::int n from health.access_log where source_patient_id = 'sim-99000004'`)).rows[0].n, 0);
    assert.ok(entries.some((e) => e.reason === 'other-patient'));
  });

  it('revocation takes effect at once, even while the FHIR store is down; a later read is refused and flagged', async () => {
    store.down = true;
    try {
      const r = await call('POST', `/v1/health/consents/${consent.id}:revoke`, { token: await kc(P1) });
      assert.equal(r.status, 200);
      assert.equal(r.body.status, 'revoked');
      assert.equal(r.body.patientCode, undefined);
      assert.equal(store.resources.get(`Consent/${consent.fhirConsentId}`)!.status, 'active');
      const read = await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000001', { token: scopedToken });
      assert.equal(read.status, 403);
      assert.equal(read.body.issue[0].details.text, 'consent-revoked');
    } finally {
      store.down = false;
    }
    assert.equal(await bridge.syncRevocations(), 1);
    assert.equal(store.resources.get(`Consent/${consent.fhirConsentId}`)!.status, 'inactive');
    assert.equal(await bridge.syncRevocations(), 0);
    assert.equal((await call('POST', `/v1/health/consents/${consent.id}:revoke`, { token: await kc(P1) })).status, 409);
    const anomalies = (await call('GET', '/v1/supervision/notices', { token: await kc(SUPERVISOR) })).body.anomalies as { rule: string; practitionerId: string }[];
    assert.ok(anomalies.some((a) => a.rule === 'read-after-revocation' && a.practitionerId === 'PR-99000101'));
    // The code given to the clinic no longer works.
    const again = await call('POST', '/v1/health/access-requests', { token: await kc(DR_KARIM), body: { patientCode: consent.patientCode } });
    assert.equal(again.body.code, 'no-consent');
  });

  it('J6 step 6: emergency access with a justification, the emergency dataset by explicit searches (P7-C3), notices', async () => {
    const open = (who: Parameters<typeof kc>[0], body: unknown) => kc(who).then((t) => call('POST', '/v1/health/emergency-access', { token: t, body }));
    const check = (who: Parameters<typeof kc>[0], nationalId: string) =>
      kc(who).then((t) => call('POST', '/v1/health/emergency-access/identity-checks', { token: t, body: { nationalId } }));
    const justification = 'Unconscious patient in the emergency room; Asthma (synthetic) suspected, no relative present.';
    // PR-2: first the clinic confirms who the patient is: name and year of birth, nothing else.
    assert.equal((await check(RECEPTION, '99000002')).body.code, 'not-a-clinician');
    assert.equal((await check(DR_SAMI, '99000002')).body.code, 'licence');
    assert.equal((await check(DR_LEILA, '12345678')).status, 400);
    assert.equal((await check(DR_LEILA, '99009999')).body.code, 'unknown-patient');
    const id = await check(DR_LEILA, '99000002');
    assert.equal(id.status, 201);
    assert.deepEqual(Object.keys(id.body).sort(), ['birthYear', 'expiresAt', 'identityCheckId', 'name']);
    assert.equal(id.body.name, 'Youssef Synthetic');
    assert.equal(id.body.birthYear, 1971);
    const checkId = id.body.identityCheckId as string;
    // Then the emergency access, for the confirmed patient only, by the clinician who looked them up.
    assert.equal((await open(DR_LEILA, { nationalId: '99000002', justification })).body.code, 'identity-check-required');
    assert.equal((await open(DR_LEILA, { identityCheckId: randomUUID(), justification })).body.code, 'identity-check-not-found');
    assert.equal((await open(DR_KARIM, { identityCheckId: checkId, justification })).body.code, 'identity-check-not-found');
    assert.equal((await open(DR_LEILA, { identityCheckId: checkId, justification: 'urgent' })).body.code, 'justification-required');
    // ASVS V2.4.2: too soon after the look-up for a person; refused and logged, and the check can still be used.
    cfg.identityConfirmSeconds = 2;
    const fast = await open(DR_LEILA, { identityCheckId: checkId, justification });
    assert.deepEqual([fast.status, fast.body.code], [409, 'too-fast']);
    assert.equal((await pool.query(`select count(*)::int n from health.access_log where source_patient_id = 'sim-99000002' and reason = 'too-fast'`)).rows[0].n, 1);
    await new Promise((res) => setTimeout(res, 2100));
    const r = await open(DR_LEILA, { identityCheckId: checkId, justification });
    cfg.identityConfirmSeconds = 0;
    assert.equal(r.status, 201);
    // One check opens one emergency access.
    assert.equal((await open(DR_LEILA, { identityCheckId: checkId, justification })).body.code, 'identity-check-not-found');
    emergency = r.body;
    assert.equal(emergency.purpose, 'ETREAT');
    assert.equal(emergency.patient, 'sim-99000002');
    const t = emergency.access_token as string;

    const ds = await call('GET', '/fhir/R4/Patient/sim-99000002/$emergency-dataset', { token: t });
    assert.equal(ds.status, 200);
    const types = (ds.body.entry as { resource: FhirResource }[]).map((e) => e.resource.resourceType).sort();
    assert.deepEqual(types, ['AllergyIntolerance', 'Condition', 'MedicationStatement']);
    const med = (ds.body.entry as { resource: FhirResource }[]).find((e) => e.resource.resourceType === 'MedicationStatement')!.resource as Record<string, any>;
    assert.equal(med.medicationCodeableConcept.coding[0].code, 'R03AC02');
    for (const e of ds.body.entry as { resource: FhirResource }[]) assert.equal(patientOf(e.resource), 'sim-99000002');
    // Only this patient, and only the emergency token opens the emergency dataset.
    assert.equal((await call('GET', '/fhir/R4/Patient/sim-99000001/$emergency-dataset', { token: t })).status, 403);
    assert.equal((await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000001', { token: t })).status, 403);

    // Notices at once to the patient and to the supervising authority.
    const pn = (await call('GET', '/v1/health/notices', { token: await kc(P2) })).body.notices as { kind: string; refId: string }[];
    assert.ok(pn.some((n) => n.kind === 'emergency-access' && n.refId === emergency.id));
    const sn = (await call('GET', '/v1/supervision/notices', { token: await kc(SUPERVISOR) })).body.notices as { kind: string; refId: string }[];
    assert.ok(sn.some((n) => n.kind === 'emergency-access' && n.refId === emergency.id));
    // The patient sees who, when and why.
    const mine = (await call('GET', '/v1/health/emergency-accesses', { token: await kc(P2) })).body.emergencyAccesses as { id: string; justification: string; practitionerId: string }[];
    assert.equal(mine[0]!.justification, justification);
    assert.equal(mine[0]!.practitionerId, 'PR-99000102');
    // The patient's log shows the look-up and the access; the refused look-up by the suspended clinician too.
    const plog = (await call('GET', '/v1/health/access-log', { token: await kc(P2) })).body.entries as { action: string; outcome: string; actor: { id: string } }[];
    assert.ok(plog.some((x) => x.action === 'identity-shown' && x.outcome === 'allowed' && x.actor.id === 'PR-99000102'));
    assert.ok(plog.some((x) => x.action === 'identity-shown' && x.outcome === 'refused' && x.actor.id === 'PR-99000103'));
    // The justification is encrypted at rest, bound to its row.
    const raw = (await owner.query('select justification from health.break_glass_event where id = $1', [emergency.id])).rows[0].justification as Buffer;
    assert.ok(!raw.toString('latin1').includes('Asthma'));
  });

  it('a consent token cannot open the emergency dataset', async () => {
    const c = await call('POST', '/v1/health/consents', { token: await kc(P2), body: { practitionerId: 'PR-99000101', resourceTypes: ALL_TYPES, hours: 1 } });
    assert.equal(c.status, 201);
    const tok = await call('POST', '/v1/health/access-requests', { token: await kc(DR_KARIM), body: { patientCode: c.body.patientCode } });
    assert.equal(tok.status, 201);
    const r = await call('GET', '/fhir/R4/Patient/sim-99000002/$emergency-dataset', { token: tok.body.access_token });
    assert.equal(r.body.issue[0].details.text, 'emergency-access-only');
    // With all four types consented, explicit searches still find the MedicationStatement-only medicine (P7-C3).
    const ms = await call('GET', '/fhir/R4/MedicationStatement?patient=sim-99000002&status=active', { token: tok.body.access_token });
    assert.equal(ms.body.total, 1);
  });

  it('the supervising authority reviews an emergency access once; the patient is told the outcome', async () => {
    const sup = await kc(SUPERVISOR);
    assert.equal((await call('GET', '/v1/supervision/emergency-accesses', { token: await kc(OTHER_SUPERVISOR) })).status, 403);
    const list = await call('GET', '/v1/supervision/emergency-accesses', { token: sup });
    const item = (list.body.emergencyAccesses as { id: string; justification: string; overdue: boolean }[]).find((x) => x.id === emergency.id)!;
    assert.match(item.justification, /Unconscious patient/);
    assert.equal(item.overdue, false);
    const path = `/v1/supervision/emergency-accesses/${emergency.id}/review`;
    assert.equal((await call('POST', path, { token: sup, body: { outcome: 'not-justified' } })).body.code, 'note-required');
    assert.equal((await call('POST', path, { token: sup, body: { outcome: 'maybe' } })).status, 400);
    const ok = await call('POST', path, { token: sup, body: { outcome: 'justified', note: 'Consistent with the admission record (synthetic).' } });
    assert.equal(ok.status, 200);
    assert.equal((await call('POST', path, { token: sup, body: { outcome: 'not-justified', note: 'Changed my mind' } })).status, 409);
    const reviewed = await call('GET', '/v1/supervision/emergency-accesses?filter=reviewed', { token: sup });
    assert.equal(reviewed.body.emergencyAccesses[0].reviewNote, 'Consistent with the admission record (synthetic).');
    const pn = (await call('GET', '/v1/health/notices', { token: await kc(P2) })).body.notices as { kind: string }[];
    assert.ok(pn.some((n) => n.kind === 'review-done'));
    const mine = (await call('GET', '/v1/health/emergency-accesses', { token: await kc(P2) })).body.emergencyAccesses as { reviewOutcome: string }[];
    assert.equal(mine[0]!.reviewOutcome, 'justified');
  });

  it('P7-SEC4: bursts of emergency accesses and of refusals raise anomalies for the supervising authority', async () => {
    const justification = 'Patient arrived unconscious after a road accident; no consent can be asked.';
    for (const nid of ['99000003', '99000005']) {
      const id = await call('POST', '/v1/health/emergency-access/identity-checks', { token: await kc(DR_LEILA), body: { nationalId: nid } });
      assert.equal((await call('POST', '/v1/health/emergency-access', { token: await kc(DR_LEILA), body: { identityCheckId: id.body.identityCheckId, justification } })).status, 201);
    }
    // PR-2: identities looked up without any emergency access (five in an hour).
    for (const nid of ['99000001', '99000002', '99000003', '99000004', '99000005']) {
      assert.equal((await call('POST', '/v1/health/emergency-access/identity-checks', { token: await kc(DR_KARIM), body: { nationalId: nid } })).status, 201);
    }
    for (let i = 0; i < 5; i++) {
      assert.equal((await call('POST', '/v1/health/access-requests', { token: await kc(DR_UNREGISTERED), body: { patientCode: 'QQQQQQQQQQ' } })).status, 403);
    }
    const a = (await call('GET', '/v1/supervision/notices', { token: await kc(SUPERVISOR) })).body.anomalies as { rule: string; practitionerId: string }[];
    assert.ok(a.some((x) => x.rule === 'emergency-burst' && x.practitionerId === 'PR-99000102'));
    assert.equal(a.filter((x) => x.rule === 'refusal-burst' && x.practitionerId === 'PR-99000104').length, 1);
    assert.equal(a.filter((x) => x.rule === 'identity-lookup-burst' && x.practitionerId === 'PR-99000101').length, 1);
  });

  it('DPoP: a bound clinic token needs a fresh proof, and so does the scoped token issued from it', async () => {
    const clinic = { ...DR_KARIM, azp: 'civora-clinic' };
    const c = await call('POST', '/v1/health/consents', { token: await kc(P2), body: { practitionerId: 'PR-99000101', resourceTypes: ['AllergyIntolerance'], hours: 1 } });
    const body = { patientCode: c.body.patientCode };
    // The clinic client must use bound tokens.
    assert.equal((await call('POST', '/v1/health/access-requests', { token: await kc(clinic), body })).body.code, 'dpop-binding-required');
    const bound = await kc({ ...clinic, jkt: dpopKey.jkt });
    assert.equal((await call('POST', '/v1/health/access-requests', { token: bound, scheme: 'DPoP', body })).body.code, 'dpop-proof-required');
    assert.equal((await call('POST', '/v1/health/access-requests', { token: bound, scheme: 'Bearer', body })).body.code, 'dpop-scheme-required');
    const p = await proof('POST', '/v1/health/access-requests', bound);
    const ok = await call('POST', '/v1/health/access-requests', { token: bound, scheme: 'DPoP', dpop: p, body });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.token_type, 'DPoP');
    // The same proof again is a replay.
    assert.equal((await call('POST', '/v1/health/access-requests', { token: bound, scheme: 'DPoP', dpop: p, body })).body.code, 'invalid-dpop-proof');
    const st = ok.body.access_token as string;
    const path = '/fhir/R4/AllergyIntolerance';
    assert.equal((await call('GET', `${path}?patient=sim-99000002`, { token: st })).status, 401);
    assert.equal((await call('GET', `${path}?patient=sim-99000002`, { token: st, scheme: 'DPoP', dpop: await proof('GET', '/fhir/R4/Condition', st) })).status, 401);
    const read = await call('GET', `${path}?patient=sim-99000002`, { token: st, scheme: 'DPoP', dpop: await proof('GET', path, st) });
    assert.equal(read.status, 200);
    assert.equal(read.body.total, 1);
  });

  it('the database role cannot rewrite the log or the consents; the owner is stopped by the triggers', async () => {
    await assert.rejects(app.query(`update health.access_log set reason = 'x' where seq = 1`), /permission denied/);
    await assert.rejects(app.query(`delete from health.access_log where seq = 1`), /permission denied/);
    await assert.rejects(app.query(`insert into health.access_log (seq, at, source_patient_id, actor_kind, actor_id, action, outcome, hash) values (999, now(), 'x', 'system', 'x', 'read', 'allowed', '\\x00')`), /permission denied/);
    await assert.rejects(app.query(`delete from health.access_grant`), /permission denied/);
    await assert.rejects(app.query(`update health.access_grant set practitioner_id = 'PR-99000102'`), /permission denied/);
    await assert.rejects(app.query(`update health.access_grant set revoked_at = null where id = $1`, [consent.id]), /only revoked, once/);
    await assert.rejects(owner.query(`update health.access_log set reason = 'x' where seq = 1`), /append-only/);
    await assert.rejects(owner.query(`truncate health.access_log cascade`), /append-only/);
    await assert.rejects(app.query(`update health.break_glass_event set review_outcome = 'not-justified' where id = $1`, [emergency.id]), /only reviewed, once/);
  });

  it('mirrors every log entry to the FHIR store as AuditEvent, once (P7-DB1)', async () => {
    let n = 0;
    for (let k = await bridge.mirrorAudit(); k > 0; k = await bridge.mirrorAudit()) n += k;
    const entries = (await owner.query('select count(*)::int n from health.access_log')).rows[0].n as number;
    assert.equal(n, entries);
    assert.equal(await store.count('AuditEvent'), entries);
    assert.equal(await bridge.mirrorAudit(), 0);
  });

  it('P7-AC3: neither the bridge database nor the FHIR store holds clinical content', async () => {
    const markers = clinicalMarkers();
    assert.ok(markers.length > 10);
    const tables = (await owner.query(`select table_name from information_schema.tables where table_schema = 'health' order by 1`)).rows.map((r) => r.table_name as string);
    let dump = '';
    for (const t of tables) dump += (await owner.query(`select coalesce(string_agg(x::text, E'\\n'), '') d from health.${t} x`)).rows[0].d;
    assert.ok(dump.length > 1000);
    for (const m of markers) assert.ok(!dump.includes(m), `clinical text in the bridge database: ${m}`);
    const kinds = new Set([...store.resources.keys()].map((k) => k.split('/')[0]));
    assert.deepEqual([...kinds].sort(), ['AuditEvent', 'Consent', 'Provenance']);
    const fhirDump = JSON.stringify([...store.resources.values()]);
    for (const m of markers) assert.ok(!fhirDump.includes(m), `clinical text in the FHIR store: ${m}`);
  });

  it('flags emergency accesses not reviewed in time, once (P7-SEC2)', async () => {
    offsetMs = 73 * 3600_000;
    try {
      assert.equal(await bridge.sweepOverdue(), 2);
      assert.equal(await bridge.sweepOverdue(), 0);
      const sup = await call('GET', '/v1/supervision/notices', { token: await kc(SUPERVISOR) });
      assert.equal((sup.body.notices as { kind: string }[]).filter((n) => n.kind === 'review-overdue').length, 2);
      assert.equal((sup.body.anomalies as { rule: string }[]).filter((a) => a.rule === 'review-overdue').length, 2);
      const list = await call('GET', '/v1/supervision/emergency-accesses', { token: await kc(SUPERVISOR) });
      assert.ok((list.body.emergencyAccesses as { overdue: boolean }[]).every((x) => x.overdue));
      // An emergency access ends after its window: its token no longer reads.
      assert.equal((await call('GET', '/fhir/R4/Patient/sim-99000002/$emergency-dataset', { token: emergency.access_token })).status, 401);
    } finally {
      offsetMs = 0;
    }
  });

  it('R-3: the supervising authority removes a link made to the wrong record; its consents end, the patient sees it', async () => {
    const WRONG = { realm: 'citizens' as const, sub: `cit-${randomUUID()}` };
    const tw = await kc(WRONG);
    assert.equal((await call('POST', '/v1/health/link', { token: tw, body: { nationalId: '99000004' } })).status, 201);
    const c = await call('POST', '/v1/health/consents', { token: tw, body: { practitionerId: 'PR-99000101', resourceTypes: ['AllergyIntolerance'], hours: 2 } });
    assert.equal(c.status, 201);
    const req = await call('POST', '/v1/health/access-requests', { token: await kc(DR_KARIM), body: { patientCode: c.body.patientCode } });
    assert.equal(req.status, 201);
    assert.equal((await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000004', { token: req.body.access_token })).status, 200);
    const sup = await kc(SUPERVISOR);
    const path = '/v1/supervision/link-removals';
    const note = 'The account holder is not the patient of this record (synthetic incident INC-T-1).';
    // The supervising authority only; a reason from the list and a note are required.
    assert.equal((await call('POST', path, { token: await kc(OTHER_SUPERVISOR), body: { patient: 'sim-99000004', reason: 'wrong-person', note } })).status, 403);
    assert.equal((await call('POST', path, { token: tw, body: { patient: 'sim-99000004', reason: 'wrong-person', note } })).status, 403);
    assert.equal((await call('POST', path, { token: sup, body: { patient: 'sim-99000004', reason: 'mistake', note } })).body.code, 'invalid-reason');
    assert.equal((await call('POST', path, { token: sup, body: { patient: 'sim-99000004', reason: 'wrong-person' } })).body.code, 'note-required');
    assert.equal((await call('POST', path, { token: sup, body: { patient: '../x', reason: 'wrong-person', note } })).body.code, 'patient-required');
    assert.equal((await call('POST', path, { token: sup, body: { patient: 'sim-99009999', reason: 'wrong-person', note } })).body.code, 'not-linked');
    // Neither the bridge's database role nor the owner outside the function removes or moves a link.
    await assert.rejects(app.query(`delete from health.patient_link where source_patient_id = 'sim-99000004'`), /permission denied/);
    await assert.rejects(app.query(`update health.patient_link set source_patient_id = 'sim-99000005' where source_patient_id = 'sim-99000004'`), /permission denied/);
    await assert.rejects(owner.query(`delete from health.patient_link where source_patient_id = 'sim-99000004'`), /only through health.remove_patient_link/);
    const ok = await call('POST', path, { token: sup, body: { patient: 'sim-99000004', reason: 'wrong-person', note } });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.consentsRevoked, 1);
    assert.equal((await call('POST', path, { token: sup, body: { patient: 'sim-99000004', reason: 'wrong-person', note } })).body.code, 'not-linked');
    // The account is no longer linked; the consent given through it is revoked and the clinic's token reads nothing.
    assert.equal((await call('GET', '/v1/health/me', { token: tw })).body.linked, false);
    assert.equal((await call('GET', '/fhir/R4/AllergyIntolerance?patient=sim-99000004', { token: req.body.access_token })).status, 403);
    const grant = (await owner.query('select revoked_at, fhir_inactive_at from health.access_grant where id = $1', [c.body.id])).rows[0];
    assert.ok(grant.revoked_at && grant.fhir_inactive_at);
    // A consent needs a linked account, in the database too.
    await assert.rejects(app.query(`insert into health.access_grant (id, source_patient_id, practitioner_id, purpose, resource_types, valid_from, valid_until, patient_code_hash, receipt)
                                    values ($1, 'sim-99000004', 'PR-99000101', 'TREAT', array['Condition'], now(), now() + interval '1 hour', repeat('a', 64), 'x')`, [randomUUID()]),
    /no account is linked/);
    // The history keeps the link, the reason and the note, encrypted; the supervising authority reads it back.
    const row = (await owner.query(`select reason, note, consents_revoked, removed_by from health.patient_link_removed where source_patient_id = 'sim-99000004'`)).rows[0];
    assert.deepEqual([row.reason, row.consents_revoked, row.removed_by], ['wrong-person', 1, SUPERVISOR.sub]);
    assert.ok(!(row.note as Buffer).toString('utf8').includes('account holder'));
    await assert.rejects(owner.query(`update health.patient_link_removed set reason = 'other'`), /append-only/);
    const list = await call('GET', path, { token: sup });
    assert.equal(list.body.linkRemovals.find((x: { patient: string }) => x.patient === 'sim-99000004').note, note);
    assert.equal((await call('GET', path, { token: await kc(DR_KARIM) })).status, 403);
    // The record's own patient links through the eID and sees the removal in their log and as a notice.
    const tr = await kc({ realm: 'citizens', sub: `cit-${randomUUID()}` });
    const s = await call('POST', '/v1/health/link/eid', { token: tr, body: {} });
    assert.equal((await call('POST', `/v1/health/link/eid/${s.body.id}:complete`, { token: tr, body: eidAuthenticate(s.body.authorizationUrl, '99000004') })).status, 200);
    const log = (await call('GET', '/v1/health/access-log', { token: tr })).body;
    assert.equal(log.chainVerified, true);
    assert.ok((log.entries as { action: string; actorKind: string; reason: string; count: number }[])
      .some((x) => x.action === 'account-unlinked' && x.actorKind === 'supervisor' && x.reason === 'wrong-person' && x.count === 1));
    assert.ok(((await call('GET', '/v1/health/notices', { token: tr })).body.notices as { kind: string }[]).some((n) => n.kind === 'link-removed'));
    // The removed account sees nothing of the record any more.
    assert.equal((await call('GET', '/v1/health/access-log', { token: tw })).body.code, 'no-linked-record');
  });

  it('R-2: after the code key is rotated, an eID link is confirmed again at the eID and its digest made with the new key', async () => {
    const P5 = { realm: 'citizens' as const, sub: `cit-${randomUUID()}` };
    const t5 = await kc(P5);
    const s = await call('POST', '/v1/health/link/eid', { token: t5, body: {} });
    assert.equal((await call('POST', `/v1/health/link/eid/${s.body.id}:complete`, { token: t5, body: eidAuthenticate(s.body.authorizationUrl, '99000005') })).status, 200);
    const digest = async (): Promise<{ nid_digest: string; nid_key_version: number }> =>
      (await owner.query(`select nid_digest, nid_key_version from health.patient_link where source_patient_id = 'sim-99000005'`)).rows[0];
    const before = await digest();
    assert.equal(before.nid_key_version, 1);
    assert.equal((await call('GET', '/v1/health/me', { token: t5 })).body.link.reconfirm, false);
    // The same bridge after the rotation (HEALTH_CODE_KEY_VERSION=2).
    const k = cfg.keys as Extract<BridgeConfig['keys'], { kind: 'files' }>;
    const v2 = new LocalKeys(k.signingKey, k.signingKeyId, k.fieldKey, { codeKeyVersion: 2 });
    const rotated = new HealthBridge(cfg, repo, new HttpRecordSource(cfg.sourceUrl, cfg.sourceSecret), store, HealthPolicyEngine.load(), tokens, v2, clock, eid);
    const who: Caller = { realm: 'citizens', issuer: ISS_C, subject: P5.sub, tenantId: null, roles: [], practitionerId: null, authTime: Math.floor(Date.now() / 1000), acr: '1',
      jkt: null, clientId: 'civora-test' };
    assert.equal(((await rotated.me(who)).link as { reconfirm: boolean }).reconfirm, true);
    // Another person's identity does not move the link.
    const a1 = await rotated.startEidLink(who, {}) as { id: string; authorizationUrl: string };
    await assert.rejects(rotated.completeEidLink(who, a1.id, eidAuthenticate(a1.authorizationUrl, '99000001'), null), (e: unknown) => e instanceof Problem && e.code === 'already-linked');
    assert.deepEqual(await digest(), before);
    const a2 = await rotated.startEidLink(who, {}) as { id: string; authorizationUrl: string };
    const out = await rotated.completeEidLink(who, a2.id, eidAuthenticate(a2.authorizationUrl, '99000005'), null);
    assert.equal(out.reconfirmed, true);
    const after = await digest();
    assert.equal(after.nid_key_version, 2);
    assert.notEqual(after.nid_digest, before.nid_digest);
    assert.equal(after.nid_digest, await v2.codeHash('national-id-link\u0000' + '99000005'));
    assert.equal(((await rotated.me(who)).link as { reconfirm: boolean }).reconfirm, false);
    await assert.rejects(rotated.startEidLink(who, {}), (e: unknown) => e instanceof Problem && e.code === 'already-linked');
    const log = (await owner.query(`select reason from health.access_log where source_patient_id = 'sim-99000005' and action = 'account-linked' order by seq`)).rows.map((r) => r.reason);
    assert.deepEqual(log, ['eid-simulated', 'eid-reconfirmed']);
    // The bridge's role may change the identity fields of an eID link only.
    await assert.rejects(app.query(`update health.patient_link set subject = 'someone-else' where source_patient_id = 'sim-99000005'`), /permission denied/);
    await assert.rejects(app.query(`update health.patient_link set loa = 'high' where source_patient_id = 'sim-99000001'`), /confirmed again through the eID/);
  });

  it('R-2: after a rotation of the field key, every sealed value is rewrapped by the owner-only function, and only that changes', async () => {
    const k = cfg.keys as Extract<BridgeConfig['keys'], { kind: 'files' }>;
    const newKey = randomBytes(32);
    const rotated = new LocalKeys(k.signingKey, k.signingKeyId, newKey, { previousFieldKeys: [k.fieldKey] });
    const sealed = async (): Promise<{ field: string; id: string; v: Buffer }[]> => (await owner.query(`
      select 'break_glass_event.justification' as field, id, justification as v from health.break_glass_event
      union all select 'break_glass_event.review_note', id, review_note from health.break_glass_event where review_note is not null
      union all select 'patient_link_removed.note', id, note from health.patient_link_removed`)).rows;
    const before = await sealed();
    assert.ok(before.length >= 5 && before.some((x) => x.field === 'break_glass_event.review_note') && before.some((x) => x.field === 'patient_link_removed.note'));
    // The bridge's role may not rewrap.
    await assert.rejects(app.query(`select health.rewrap_sealed('break_glass_event.justification', $1, '\\x00', '\\x01', 'a', 'b')`, [emergency.id]), /permission denied/);
    const first = await rewrapFields(owner, rotated);
    assert.deepEqual(first, { checked: before.length, rewrapped: before.length, skipped: 0 });
    // Every value now opens with the new key alone, to the same text, and no longer with the old one.
    const newOnly = new LocalKeys(k.signingKey, k.signingKeyId, newKey);
    const oldOnly = new LocalKeys(k.signingKey, k.signingKeyId, k.fieldKey);
    for (const x of await sealed()) {
      const was = before.find((b) => b.field === x.field && b.id === x.id)!;
      assert.equal(await newOnly.open(x.v, `${x.field}:${x.id}`), await oldOnly.open(was.v, `${x.field}:${x.id}`));
      await assert.rejects(oldOnly.open(x.v, `${x.field}:${x.id}`));
    }
    assert.equal((await owner.query('select count(*)::int n from health.field_rewrap')).rows[0].n, before.length);
    // A second run has nothing to do.
    assert.deepEqual(await rewrapFields(owner, rotated), { checked: before.length, rewrapped: 0, skipped: 0 });
    // Outside the function the owner still cannot change a sealed value; the function swaps only the value it read.
    await assert.rejects(owner.query(`update health.break_glass_event set justification = justification || '\\x00'::bytea where id = $1`, [emergency.id]), /only reviewed, once/);
    await assert.rejects(owner.query(`update health.patient_link_removed set note = note || '\\x00'::bytea`), /append-only/);
    assert.equal((await owner.query(`select health.rewrap_sealed('break_glass_event.justification', $1, '\\x0001', '\\x0002', 'a', 'b') as ok`, [emergency.id])).rows[0].ok, false);
    await assert.rejects(owner.query(`select health.rewrap_sealed('access_grant.receipt', $1, '\\x0001', '\\x0002', 'a', 'b')`, [emergency.id]), /unknown field/);
    await assert.rejects(owner.query(`update health.field_rewrap set to_key = 'x'`), /append-only/);
    // Back to the bridge's key (a second rotation), so that the rest of the suite reads with it.
    const back = await rewrapFields(owner, new LocalKeys(k.signingKey, k.signingKeyId, k.fieldKey, { previousFieldKeys: [newKey] }));
    assert.equal(back.rewrapped, before.length);
    const list = await call('GET', '/v1/supervision/emergency-accesses?filter=all', { token: await kc(SUPERVISOR) });
    assert.equal(list.status, 200);
  });

  it('R-6: after a restore every open consent ends and its patient sees why; a second run finds none (S11-16)', async () => {
    const given = await call('POST', '/v1/health/consents', { token: await kc(P2), body: { practitionerId: 'PR-99000102', resourceTypes: ['Condition'], hours: 2 } });
    assert.equal(given.status, 201);
    const open = async (): Promise<number> => (await owner.query('select count(*)::int as n from health.access_grant where revoked_at is null and valid_until > now()')).rows[0].n as number;
    const before = await open();
    assert.ok(before >= 1);
    const now = new Date();
    await assert.rejects(endConsentsAfterRestore(owner, { restoredTo: new Date('nonsense'), incident: 'INC-T-6' }), /restored-to/);
    await assert.rejects(endConsentsAfterRestore(owner, { restoredTo: new Date(now.getTime() + 60_000), incident: 'INC-T-6' }, now), /restored-to/);
    await assert.rejects(endConsentsAfterRestore(owner, { restoredTo: now, incident: 'free text' }), /incident/);
    assert.equal(await open(), before, 'a refusal changes nothing');
    const out = await endConsentsAfterRestore(owner, { restoredTo: now, incident: 'INC-T-6' });
    assert.equal(out.ended, before);
    assert.ok(out.patients >= 1);
    assert.equal(await open(), 0);
    const mine = (await call('GET', '/v1/health/consents', { token: await kc(P2) })).body.consents.find((c: { id: string }) => c.id === given.body.id);
    assert.equal(mine.status, 'revoked');
    const log = (await call('GET', '/v1/health/access-log', { token: await kc(P2) })).body;
    assert.equal(log.chainVerified, true);
    assert.deepEqual([log.entries[0].action, log.entries[0].reason, log.entries[0].actorKind], ['consent-revoked', 'restored-from-backup', 'system']);
    const notices = (await call('GET', '/v1/health/notices', { token: await kc(P2) })).body.notices as { kind: string; refId: string }[];
    assert.ok(notices.some((n) => n.kind === 'consent-revoked' && n.refId === given.body.id));
    assert.ok((await bridge.syncRevocations()) >= 1, 'the FHIR copies follow');
    assert.deepEqual(await endConsentsAfterRestore(owner, { restoredTo: now, incident: 'INC-T-6' }), { ended: 0, patients: 0 });
  });

  it('P7-C5: signed checkpoints detect a rewritten chain', async () => {
    assert.equal(await bridge.checkpoint(), true);
    assert.equal(await bridge.checkpoint(), false);
    const before = await bridge.verifyLog();
    assert.deepEqual({ chain: before.chain, checkpointsValid: before.checkpointsValid }, { chain: true, checkpointsValid: true });
    const integrity = await call('GET', '/v1/supervision/log-integrity', { token: await kc(SUPERVISOR) });
    assert.equal(integrity.body.chain, true);
    // Someone with the database owner's rights changes an entry: the chain no longer verifies.
    await owner.query('alter table health.access_log disable trigger access_log_append_only');
    await owner.query(`update health.access_log set outcome = 'allowed', reason = null where seq = (select min(seq) from health.access_log where outcome = 'refused')`);
    const broken = await bridge.verifyLog();
    assert.equal(broken.chain, false);
    // ... and recomputes every hash after it: the chain verifies again, but the signed checkpoint does not.
    await owner.query(`DO $$ DECLARE e health.access_log; prev bytea := NULL; h bytea; BEGIN
      FOR e IN SELECT * FROM health.access_log ORDER BY seq LOOP
        h := sha256(coalesce(prev, ''::bytea) || health.entry_bytes(e));
        UPDATE health.access_log SET prev_hash = prev, hash = h WHERE seq = e.seq;
        prev := h;
      END LOOP; END $$`);
    await owner.query('alter table health.access_log enable trigger access_log_append_only');
    const rewritten = await bridge.verifyLog();
    assert.equal(rewritten.chain, true);
    assert.equal(rewritten.checkpointsValid, false);
    const log = await call('GET', '/v1/health/access-log', { token: await kc(P1) });
    assert.equal(log.status, 200);
  });

  it('R-5: a declared break is passed over and a later one is still found; a declaration needs the owner and the bridge\'s key', async () => {
    const incident = 'INC-T-5';
    const by = 'incident lead (synthetic)';
    // The previous test left a checkpoint that no longer matches the rewritten chain.
    const bad = (await owner.query('select c.seq from health.log_checkpoint c join health.access_log l on l.seq = c.seq where l.hash <> c.hash')).rows.map((r) => Number(r.seq));
    assert.equal(bad.length, 1);
    await assert.rejects(declareLogBreak(owner, tokens, { kind: 'entry', reason: 'Rewritten by the owner in a test.', incident, by }), /the chain verifies/);
    await declareLogBreak(owner, tokens, { kind: 'checkpoint', seq: bad[0], reason: 'Chain rewritten by the owner in a test (synthetic).', incident, by });
    let v = await bridge.verifyLog();
    assert.deepEqual([v.chain, v.checkpointsValid, v.declaredBreaks], [true, true, 1]);
    // A valid checkpoint cannot be declared broken (a new entry first, so that the head moves).
    assert.equal((await call('POST', '/v1/health/consents', { token: await kc(P1), body: { practitionerId: 'PR-99000102', resourceTypes: ['Condition'], hours: 1 } })).status, 201);
    assert.equal(await bridge.checkpoint(), true);
    const good = Number((await owner.query('select max(seq) as s from health.log_checkpoint')).rows[0].s);
    await assert.rejects(declareLogBreak(owner, tokens, { kind: 'checkpoint', seq: good, reason: 'Not broken at all, in a test.', incident, by }), /verifies/);
    // An entry is changed: the chain fails at it until the break is declared; the evidence stays as it is.
    const tamper = async (seq: number): Promise<void> => {
      await owner.query('alter table health.access_log disable trigger access_log_append_only');
      await owner.query(`update health.access_log set reason = 'tampered' where seq = $1`, [seq]);
      await owner.query('alter table health.access_log enable trigger access_log_append_only');
    };
    const head = Number((await owner.query('select max(seq) as s from health.access_log')).rows[0].s);
    await tamper(head - 6);
    v = await bridge.verifyLog();
    assert.deepEqual([v.chain, v.firstBad], [false, head - 6]);
    assert.equal((await call('GET', '/v1/supervision/log-integrity', { token: await kc(SUPERVISOR) })).body.firstBad, head - 6);
    // The bridge's database role cannot declare; an entry that follows from the one before it cannot be declared.
    await assert.rejects(app.query(`select health.declare_log_break($1, 'entry', 1, 'a reason of length', 'x', 'y', '\\x00', 'z')`, [randomUUID()]), /permission denied/);
    await assert.rejects(app.query(`insert into health.log_break (id, kind, seq, fingerprint, reason, incident, declared_by, signature) values ($1, 'entry', 1, sha256('x'), 'a reason of length', 'x', 'y', 'z')`,
      [randomUUID()]), /permission denied/);
    await assert.rejects(declareLogBreak(owner, tokens, { kind: 'entry', seq: 2, reason: 'Entry two is fine, in a test.', incident, by }), /nothing to declare/);
    const d = await declareLogBreak(owner, tokens, { kind: 'entry', reason: 'Reason changed by the owner in a test (synthetic).', incident, by });
    assert.equal(d.seq, head - 6);
    v = await bridge.verifyLog();
    assert.deepEqual([v.chain, v.checkpointsValid, v.declaredBreaks, v.firstBad], [true, true, 2, null]);
    assert.equal((await call('GET', '/v1/health/access-log', { token: await kc(P1) })).body.chainVerified, true);
    await assert.rejects(owner.query(`delete from health.log_break`), /append-only/);
    // A later change is found again, and so is a second change of the declared entry.
    await tamper(head - 2);
    v = await bridge.verifyLog();
    assert.deepEqual([v.chain, v.firstBad], [false, head - 2]);
    // A declaration signed with another key is caught by the bridge, though the database takes it.
    const k = cfg.keys as Extract<BridgeConfig['keys'], { kind: 'files' }>;
    const forger = new OwnTokens(new LocalKeys(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, k.signingKeyId, randomBytes(32)), cfg.selfIssuer);
    await declareLogBreak(owner, forger, { kind: 'entry', reason: 'Declared with a key that is not the bridge\'s.', incident, by });
    assert.equal((await owner.query('select ok from health.verify_access_log()')).rows[0].ok, true);
    v = await bridge.verifyLog();
    assert.equal(v.chain, false);
    assert.equal((await call('GET', '/v1/health/access-log', { token: await kc(P1) })).body.chainVerified, false);
  });

  it('the OpenAPI description (openapi/health-bridge.openapi.json) and the routes match, both ways', async () => {
    const spec = JSON.parse(readFileSync(join(pkg, 'openapi', 'health-bridge.openapi.json'), 'utf8')) as { paths: Record<string, Record<string, { operationId: string }>> };
    // The routes table of src/http.ts; the FHIR proxy is described by its CapabilityStatement, not here.
    const routes = [...readFileSync(join(pkg, 'src', 'http.ts'), 'utf8').matchAll(/\{ name: '([a-z-]+)', method: '(GET|POST)'/g)]
      .map((m) => `${m[2]} ${m[1]}`).filter((r) => !r.includes(' fhir-'));
    const ops: { key: string; method: string; path: string }[] = [];
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const [method, o] of Object.entries(item)) ops.push({ key: `${method.toUpperCase()} ${o.operationId}`, method: method.toUpperCase(), path });
    }
    assert.deepEqual(ops.map((o) => o.key).sort(), routes.sort());
    // Each described operation reaches its route: an unauthenticated call is refused by the route (401) or answered,
    // never "no such route" (404 not-found) or "wrong method" (405).
    for (const o of ops) {
      const path = o.path.replace('{id}', randomUUID()).replace('{licence}', 'PR-99000101');
      const r = await call(o.method, path, o.method === 'POST' ? { body: {} } : {});
      assert.ok(r.status !== 405 && !(r.status === 404 && r.body.code === 'not-found'), `${o.key} ${path}: ${r.status} ${r.body.code}`);
      assert.ok(o.path.startsWith('/v1/') ? r.status === 401 : r.status === 200, `${o.key}: ${r.status}`);
    }
    // And the health gateway (S7-5) routes each API operation: its allow-list answers 404 for anything else, so a route
    // left out there works in these tests and fails behind the gateway. Compose and Helm carry the same file.
    const gw = readFileSync(join(pkg, '..', '..', 'infra', 'compose', 'health-gateway', 'apisix.yaml'), 'utf8');
    const gwRoutes = gw.split(/\n  - id: /).slice(1).filter((b) => /upstream_id: bridge/.test(b)).map((b) => {
      const uris = /\buris: \[([^\]]+)\]/.exec(b)?.[1]?.split(',').map((u) => u.trim()) ?? [/\buri: (\S+)/.exec(b)![1]!];
      const methods = /\bmethods: \[([^\]]+)\]/.exec(b)![1]!.split(',').map((m) => m.trim());
      const vars = /\["uri", "~~", "([^"]+)"\]/.exec(b)?.[1];
      return { id: b.split('\n')[0]!.trim(), uris, methods, vars: vars ? new RegExp(vars.replace(/\\\\/g, '\\')) : null };
    });
    const routed = (method: string, path: string) => gwRoutes.some((g) => g.methods.includes(method) && (!g.vars || g.vars.test(path))
      && g.uris.some((u) => (u.endsWith('*') ? path.startsWith(u.slice(0, -1)) : path === u)));
    for (const o of ops.filter((x) => x.path.startsWith('/v1/'))) {
      const path = o.path.replace('{id}', randomUUID()).replace('{licence}', 'PR-99000101');
      assert.ok(routed(o.method, path), `the health gateway does not route ${o.method} ${o.path}`);
    }
    assert.ok(!routed('GET', '/health/ready') && !routed('GET', '/v1/supervision/unknown'), 'the gateway is an allow-list');
  });
});
