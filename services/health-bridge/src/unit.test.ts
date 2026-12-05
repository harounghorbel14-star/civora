import { strict as assert } from 'node:assert';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { HEALTH_RESOURCE_TYPES } from '@civora/policies';
import { OwnTokens, TokenRefused } from './auth/own-tokens';
import { loadConfig } from './config';
import { openField, sealField } from './field-crypto';
import { auditEventResource, consentResource, MedplumStore } from './fhir/store';
import { HttpRecordSource, SourceUnavailable } from './source/record-source';
import { startSimulatedSource } from './source/simulated-source';
import { clinicalMarkers, RECORDS } from './source/synthetic-records';

const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const files: Record<string, string> = {
  '/s/sign.pem': pem, '/s/field.key': randomBytes(32).toString('base64'), '/s/source': 'source-secret',
  '/s/medplum.json': JSON.stringify({ clientId: 'c1', clientSecret: 's1' }), '/s/rsa.pem': generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const read = (p: string): string => {
  if (!(p in files)) throw new Error(`no file ${p}`);
  return files[p]!;
};
const baseEnv = {
  CIVORA_ENV: 'dev', HEALTH_DATABASE_URL: 'postgres://x@h/db', HEALTH_PUBLIC_URL: 'http://health.test/', SOURCE_URL: 'http://source:3110',
  HEALTH_SIGNING_KEY_FILE: '/s/sign.pem', HEALTH_FIELD_KEY_FILE: '/s/field.key', SOURCE_SECRET_FILE: '/s/source', SUPERVISOR_TENANT_ID: randomUUID(),
  OIDC_ISSUER_CITIZENS: 'http://kc/realms/civora-citizens',
};

describe('configuration', () => {
  it('reads secrets from files and applies defaults', () => {
    const c = loadConfig({ ...baseEnv }, read);
    assert.equal(c.selfIssuer, 'http://health.test');
    assert.equal(c.audience, 'civora-health');
    assert.equal(c.medplum, null);
    assert.equal(c.fieldKey.length, 32);
    assert.equal(c.tokenMinutes, 15);
    assert.equal(c.emergencyMinutes, 30);
    assert.equal(c.reviewHours, 72);
    assert.ok(c.dpopRequiredClients.has('civora-clinic') && c.dpopRequiredClients.has('civora-health-web'));
    const m = loadConfig({ ...baseEnv, MEDPLUM_URL: 'http://medplum:8103/', MEDPLUM_CLIENT_FILE: '/s/medplum.json' }, read);
    assert.deepEqual(m.medplum, { url: 'http://medplum:8103', clientId: 'c1', clientSecret: 's1' });
  });
  it('refuses unsafe settings', () => {
    const prod = { ...baseEnv, CIVORA_ENV: 'prod', HEALTH_PUBLIC_URL: 'https://health.example.invalid', SOURCE_URL: 'https://source.example.invalid', OIDC_ISSUER_CITIZENS: 'https://kc.example.invalid/realms/c' };
    assert.doesNotThrow(() => loadConfig(prod, read));
    assert.throws(() => loadConfig({ ...prod, SOURCE_URL: 'http://source:3110' }, read), /https is required/);
    assert.throws(() => loadConfig({ ...prod, SYNTHETIC_LINKS: 'on' }, read), /only in dev and test/);
    assert.throws(() => loadConfig({ ...prod, OIDC_LOCAL_JWKS_FILE: '/s/jwks' }, read), /only in dev and test/);
    assert.throws(() => loadConfig({ ...baseEnv, SUPERVISOR_TENANT_ID: 'supervisors' }, read), /uuid/);
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_SIGNING_KEY_FILE: '/s/rsa.pem' }, read), /P-256/);
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_FIELD_KEY_FILE: '/s/source' }, read), /32 bytes/);
    assert.throws(() => loadConfig({ ...baseEnv, TOKEN_MINUTES: '120' }, read), /TOKEN_MINUTES/);
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_DATABASE_URL: '' }, read), /HEALTH_DATABASE_URL/);
    assert.throws(() => loadConfig({ ...baseEnv, MEDPLUM_URL: 'http://medplum' }, read), /MEDPLUM_CLIENT_FILE/);
  });
});

describe('field encryption', () => {
  const key = randomBytes(32);
  it('round-trips and binds the value to its row and column', () => {
    const s = sealField(key, 'Patient unconscious, Asthma suspected', 'break_glass_event.justification:1');
    assert.equal(openField(key, s, 'break_glass_event.justification:1'), 'Patient unconscious, Asthma suspected');
    assert.throws(() => openField(key, s, 'break_glass_event.justification:2'));
    assert.throws(() => openField(key, s, 'break_glass_event.review_note:1'));
    assert.throws(() => openField(randomBytes(32), s, 'break_glass_event.justification:1'));
    const t = Buffer.from(s);
    t[t.length - 1]! ^= 1;
    assert.throws(() => openField(key, t, 'break_glass_event.justification:1'));
    assert.ok(!s.toString('latin1').includes('Asthma'));
    assert.notDeepEqual(sealField(key, 'x', 'c'), sealField(key, 'x', 'c'));
  });
});

describe('the bridge\'s own tokens', () => {
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const t = new OwnTokens(key, 'k1', 'http://health.test');
  const claims = { jti: randomUUID(), practitionerId: 'PR-99000101', clientId: 'civora-clinic', patient: 'sim-99000001', resourceTypes: ['AllergyIntolerance'], purpose: 'TREAT' as const, expiresAt: new Date(Date.now() + 60_000), jkt: null };
  it('issues and verifies a scoped token; publishes only the public key', async () => {
    const tok = await t.issueScoped(claims);
    const back = await t.verifyScoped(tok);
    assert.deepEqual({ ...back, expiresAt: undefined }, { ...claims, expiresAt: undefined });
    const jwks = await t.jwks();
    assert.equal(jwks.keys.length, 1);
    assert.equal((jwks.keys[0] as Record<string, unknown>).d, undefined);
  });
  it('refuses expired tokens, another issuer\'s tokens and tokens of another type', async () => {
    await assert.rejects(t.verifyScoped(await t.issueScoped({ ...claims, expiresAt: new Date(Date.now() - 1000) }, new Date(Date.now() - 60_000))), TokenRefused);
    const other = new OwnTokens(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, 'k1', 'http://health.test');
    await assert.rejects(t.verifyScoped(await other.issueScoped(claims)), TokenRefused);
    await assert.rejects(t.verifyScoped(await t.sign('civora-consent-receipt+jwt', { grant: 'x' })), TokenRefused);
    const receipt = await t.sign('civora-consent-receipt+jwt', { grant: 'g1' });
    assert.equal((await t.verifySigned('civora-consent-receipt+jwt', receipt)).grant, 'g1');
    await assert.rejects(t.verifySigned('civora-log-checkpoint+jwt', receipt));
  });
});

describe('FHIR store client (Medplum contract)', () => {
  it('uses client credentials, conditional create and a JSON patch, and never sends clinical content', async () => {
    const calls: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: String(init.body ?? '') });
      if (url.endsWith('/oauth2/token')) return new Response(JSON.stringify({ access_token: 'at-1', expires_in: 3600 }), { status: 200 });
      if (url.includes('_summary=count')) return new Response(JSON.stringify({ total: 3 }), { status: 200 });
      return new Response(JSON.stringify({ id: `id-${calls.length}` }), { status: 201 });
    }) as unknown as typeof fetch;
    const s = new MedplumStore('http://medplum:8103', 'c1', 's1', fetchFn);
    const now = new Date();
    const id = await s.createConsent({ grantId: 'g1', patient: 'sim-99000001', practitionerId: 'PR-99000101', resourceTypes: ['AllergyIntolerance'], validFrom: now, validUntil: new Date(now.getTime() + 3600_000), createdAt: now }, 'receipt');
    assert.equal(id, 'id-2');
    await s.setConsentInactive(id);
    await s.createAuditEvent({ seq: 7, at: now, patient: 'sim-99000001', actorKind: 'practitioner', actorId: 'PR-99000101', action: 'search', resourceType: 'AllergyIntolerance', purpose: 'TREAT', outcome: 'allowed' });
    assert.equal(await s.count('AuditEvent'), 3);
    assert.equal(calls.filter((c) => c.url.endsWith('/oauth2/token')).length, 1);
    assert.equal(calls[1]!.headers['if-none-exist'], 'identifier=urn:civora:health:access-grant|g1');
    assert.match(calls[2]!.url, /\/Provenance$/);
    assert.equal(calls[2]!.headers['if-none-exist'], 'target=Consent/id-2');
    assert.equal(calls[3]!.method, 'PATCH');
    assert.equal(calls[3]!.headers['content-type'], 'application/json-patch+json');
    assert.equal(calls[4]!.headers['if-none-exist'], 'entity-name:exact=access-log:7');
    const sent = calls.map((c) => c.body).join('\n');
    for (const m of clinicalMarkers()) assert.ok(!sent.includes(m));
    assert.ok(calls.every((c) => /\/(oauth2\/token|fhir\/R4\/(Consent|Provenance|AuditEvent))/.test(c.url)));
  });
  it('builds a Consent naming the clinician and the types, and an AuditEvent pointing to the log entry', () => {
    const c = consentResource({ grantId: 'g', patient: 'p', practitionerId: 'PR-99000101', resourceTypes: [...HEALTH_RESOURCE_TYPES], validFrom: new Date(0), validUntil: new Date(1000), createdAt: new Date(0) }) as Record<string, any>;
    assert.equal(c.provision.actor[0].reference.identifier.value, 'PR-99000101');
    assert.equal(c.provision.class.length, 4);
    const a = auditEventResource({ seq: 3, at: new Date(0), patient: 'p', actorKind: 'practitioner', actorId: 'PR-99000101', action: 'read', resourceType: 'Condition', purpose: 'ETREAT', outcome: 'refused' }) as Record<string, any>;
    assert.equal(a.outcome, '4');
    assert.equal(a.action, 'R');
    assert.equal(a.entity[1].name, 'access-log:3');
    assert.equal(a.purposeOfEvent[0].coding[0].code, 'ETREAT');
  });
});

describe('SIMULATED record source and its adapter', () => {
  it('answers only with the shared secret, only GET, and keeps patients apart', async () => {
    const server = await startSimulatedSource(0, 'sim-secret', '127.0.0.1');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      assert.equal((await fetch(`${base}/fhir/R4/metadata`)).status, 401);
      assert.equal((await fetch(`${base}/fhir/R4/AllergyIntolerance?patient=sim-99000001`, { method: 'POST', headers: { authorization: 'Bearer sim-secret' } })).status, 405);
      const ok = await fetch(`${base}/fhir/R4/metadata`, { headers: { authorization: 'Bearer sim-secret' } });
      assert.equal(ok.headers.get('x-civora-simulated'), 'record-source; synthetic data only');
      const src = new HttpRecordSource(base, 'sim-secret');
      assert.equal(await src.findPatientByNationalId('99000001'), 'sim-99000001');
      assert.equal(await src.findPatientByNationalId('99000099'), null);
      const ms = await src.search('MedicationStatement', 'sim-99000002', { status: 'active' });
      assert.deepEqual(ms.map((r) => r.id), ['sim-99000002-ms-1']);
      assert.equal((await src.search('Condition', 'sim-99000003', { clinicalStatus: 'active' })).length, 0);
      assert.equal((await src.licence('PR-99000103'))?.active, false);
      assert.equal(await src.licence('PR-99000199'), null);
      await assert.rejects(new HttpRecordSource(base, 'wrong').search('Condition', 'sim-99000001'), SourceUnavailable);
      await assert.rejects(new HttpRecordSource('http://127.0.0.1:1', 'x').search('Condition', 'sim-99000001'), SourceUnavailable);
      // Every synthetic resource is tagged as synthetic and uses a synthetic national id.
      for (const r of RECORDS) assert.ok(((r.meta as { tag: { code: string }[] }).tag).some((t) => t.code === 'synthetic'));
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
