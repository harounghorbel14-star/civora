import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, type KeyObject, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HEALTH_RESOURCE_TYPES } from '@civora/policies';
import { exportJWK, SignJWT, createLocalJWKSet, type JWK } from 'jose';
import { EidRejected, EidUnavailable, SimulatedEid } from './auth/eid';
import { TokenError } from './auth/keycloak';
import { OwnTokens, TokenRefused } from './auth/own-tokens';
import { type BridgeConfig, loadConfig } from './config';
import { civoraEnvironment, ENVIRONMENTS } from './environment';
import { createBridgeServer, GATEWAY_HEADER } from './http';
import { LIMITS, limitClass, RateLimited, RateLimiter } from './rate-limit';
import { createMetricsServer, Metrics, ROUTES } from './metrics';
import { openField, sealField } from './field-crypto';
import { LocalKeys } from './keys/key-service';
import { KeyServiceError, OpenBaoKeys } from './keys/openbao';
import { checkpointValid } from './maintenance';
import { auditEventResource, consentResource, MedplumStore } from './fhir/store';
import { ownerDb, toolKeys } from './tools/tool-env';
import { HttpRecordSource, SourceUnavailable } from './source/record-source';
import { startSimulatedSource } from './source/simulated-source';
import { clinicalMarkers, RECORDS } from './source/synthetic-records';

const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const files: Record<string, string> = {
  '/s/sign.pem': pem, '/s/field.key': randomBytes(32).toString('base64'), '/s/source': 'source-secret',
  '/s/medplum.json': JSON.stringify({ clientId: 'c1', clientSecret: 's1' }), '/s/role-id': 'role-1', '/s/secret-id': 'secret-1', '/s/gateway': 'g'.repeat(40), '/s/db-url': 'postgres://from-file@h/db\n', '/s/eid': 'eid-client-secret', '/s/empty': '', '/s/short': 'short', '/s/rsa.pem': generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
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
    assert.equal(c.keys.kind, 'files');
    assert.equal(c.keys.kind === 'files' && c.keys.fieldKey.length, 32);
    const o = loadConfig({ ...baseEnv, OPENBAO_ADDR: 'http://health-openbao:8200/', OPENBAO_ROLE_ID_FILE: '/s/role-id', OPENBAO_SECRET_ID_FILE: '/s/secret-id' }, read);
    assert.deepEqual(o.keys, { kind: 'openbao', addr: 'http://health-openbao:8200', roleId: 'role-1', secretId: 'secret-1', mount: 'transit',
      signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: 1 });
    assert.equal(c.tokenMinutes, 15);
    assert.equal(c.emergencyMinutes, 30);
    assert.equal(c.reviewHours, 72);
    assert.ok(c.dpopRequiredClients.has('civora-clinic') && c.dpopRequiredClients.has('civora-health-web'));
    const m = loadConfig({ ...baseEnv, MEDPLUM_URL: 'http://medplum:8103/', MEDPLUM_CLIENT_FILE: '/s/medplum.json' }, read);
    assert.deepEqual(m.medplum, { url: 'http://medplum:8103', clientId: 'c1', clientSecret: 's1' });
  });
  it('requires CIVORA_ENV: no default, only a known environment (S7-15)', async () => {
    // The Railway crash of 18 Dec 2026: no variable at all. The first refusal now names CIVORA_ENV, not a URL.
    assert.throws(() => loadConfig({ PORT: '8080' }, read), /CIVORA_ENV is not set .*there is no default/);
    assert.throws(() => loadConfig({ ...baseEnv, CIVORA_ENV: undefined }, read), /CIVORA_ENV is not set/);
    assert.throws(() => loadConfig({ ...baseEnv, CIVORA_ENV: '' }, read), /CIVORA_ENV is not set/);
    // A platform's own name for its environment is not one of ours, and neither is a different spelling.
    assert.throws(() => loadConfig({ ...baseEnv, CIVORA_ENV: 'production' }, read), /CIVORA_ENV: production is not one of dev, test, staging, pilot, prod/);
    assert.throws(() => loadConfig({ ...baseEnv, CIVORA_ENV: 'Dev' }, read), /not one of/);
    assert.deepEqual([...ENVIRONMENTS], ['dev', 'test', 'staging', 'pilot', 'prod']);
    for (const e of ENVIRONMENTS) assert.equal(civoraEnvironment({ CIVORA_ENV: e }), e);
    // Without it the dev relaxations are not granted: the configuration that loaded as dev before S7-15 is refused.
    const devOnly = { ...baseEnv, CIVORA_ENV: undefined, SYNTHETIC_LINKS: 'on' };
    assert.throws(() => loadConfig(devOnly, read), /CIVORA_ENV is not set/);
    assert.equal(loadConfig({ ...devOnly, CIVORA_ENV: 'dev' }, read).syntheticLinks, true);
    // The operator tools: refused before any connection or key is touched.
    assert.throws(() => toolKeys({ HEALTH_KEYS: 'files' }), /CIVORA_ENV is not set/);
    await assert.rejects(ownerDb({ HEALTH_DATABASE_OWNER_URL: 'postgres://x@h/db' }), /CIVORA_ENV is not set/);
    // The processes themselves, started as Railway started the bridge: exit 1 with the reason, nothing listening.
    const run = (file: string, env: Record<string, string>): { status: number | null; stderr: string } => {
      const r = spawnSync(process.execPath, [join(__dirname, file)], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8', timeout: 20_000 });
      return { status: r.status, stderr: r.stderr };
    };
    const bridge = run('main.js', { PORT: '0' });
    assert.equal(bridge.status, 1);
    assert.match(bridge.stderr, /"level":"fatal".*CIVORA_ENV is not set/);
    const sourceUnset = run(join('source', 'main.js'), { PORT: '0' });
    assert.equal(sourceUnset.status, 1);
    assert.match(sourceUnset.stderr, /CIVORA_ENV is not set/);
    const sourceProd = run(join('source', 'main.js'), { PORT: '0', CIVORA_ENV: 'prod' });
    assert.equal(sourceProd.status, 1);
    assert.match(sourceProd.stderr, /runs only in dev and test/);
  });
  it('refuses unsafe settings', () => {
    const prod = { ...baseEnv, CIVORA_ENV: 'prod', HEALTH_DATABASE_URL: 'postgres://x@h/db?sslmode=verify-full', HEALTH_PUBLIC_URL: 'https://health.example.invalid', SOURCE_URL: 'https://source.example.invalid', OIDC_ISSUER_CITIZENS: 'https://kc.example.invalid/realms/c',
      OPENBAO_ADDR: 'https://openbao.health.example.invalid', OPENBAO_ROLE_ID_FILE: '/s/role-id', OPENBAO_SECRET_ID_FILE: '/s/secret-id', GATEWAY_SECRET_FILE: '/s/gateway',
      TLS_CERT_FILE: '/tls/tls.crt', TLS_KEY_FILE: '/tls/tls.key', TLS_CLIENT_CA_FILE: '/ca/ca.crt' };
    assert.doesNotThrow(() => loadConfig(prod, read));
    // Outside dev and test the gateway reaches the API over TLS with a client certificate (ASVS V12.3, tls.ts).
    assert.deepEqual(loadConfig(prod, read).tls, { certFile: '/tls/tls.crt', keyFile: '/tls/tls.key', clientCaFile: '/ca/ca.crt', clientNames: ['health-gateway'] });
    assert.throws(() => loadConfig({ ...prod, TLS_CERT_FILE: undefined, TLS_KEY_FILE: undefined, TLS_CLIENT_CA_FILE: undefined }, read), /required outside dev and test/);
    assert.throws(() => loadConfig({ ...baseEnv, TLS_CERT_FILE: '/tls/tls.crt' }, read), /all three or none/);
    assert.throws(() => loadConfig({ ...prod, TLS_CLIENT_NAMES: 'gateway, bad name' }, read), /not a name/);
    assert.deepEqual(loadConfig({ ...prod, TLS_CLIENT_NAMES: 'health-gateway, clinic-a.example' }, read).tls?.clientNames, ['health-gateway', 'clinic-a.example']);
    assert.equal(loadConfig({ ...baseEnv }, read).tls, null);
    // Outside dev and test the API is served through the health gateway only (S7-5).
    assert.throws(() => loadConfig({ ...prod, GATEWAY_SECRET_FILE: undefined }, read), /GATEWAY_SECRET_FILE is required/);
    assert.throws(() => loadConfig({ ...baseEnv, GATEWAY_SECRET_FILE: '/s/short' }, read), /at least 32/);
    // Outside dev and test the keys are in the health key service, never in files (S7-3), and it is reached over https.
    assert.throws(() => loadConfig({ ...prod, HEALTH_KEYS: 'files' }, read), /only in dev and test/);
    assert.throws(() => loadConfig({ ...prod, OPENBAO_ADDR: 'http://openbao:8200' }, read), /https is required/);
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_KEYS: 'hsm' }, read), /openbao or files/);
    assert.throws(() => loadConfig({ ...prod, SOURCE_URL: 'http://source:3110' }, read), /https is required/);
    assert.throws(() => loadConfig({ ...prod, SYNTHETIC_LINKS: 'on' }, read), /only in dev and test/);
    // The database over TLS with the certificate checked (V12.3.1, V12.3.3).
    assert.throws(() => loadConfig({ ...prod, HEALTH_DATABASE_URL: 'postgres://x@h/db' }, read), /sslmode=verify-full is required/);
    assert.throws(() => loadConfig({ ...prod, HEALTH_DATABASE_URL: 'postgres://x@h/db?sslmode=require' }, read), /sslmode=verify-full is required/);
    assert.doesNotThrow(() => loadConfig({ ...baseEnv, HEALTH_DATABASE_URL: 'postgres://x@h/db' }, read));
    assert.throws(() => loadConfig({ ...prod, OIDC_LOCAL_JWKS_FILE: '/s/jwks' }, read), /only in dev and test/);
    assert.throws(() => loadConfig({ ...baseEnv, SUPERVISOR_TENANT_ID: 'supervisors' }, read), /uuid/);
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_SIGNING_KEY_FILE: '/s/rsa.pem' }, read), /P-256/);
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_FIELD_KEY_FILE: '/s/source' }, read), /32 bytes/);
    assert.throws(() => loadConfig({ ...baseEnv, TOKEN_MINUTES: '120' }, read), /TOKEN_MINUTES/);
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_DATABASE_URL: '' }, read), /HEALTH_DATABASE_URL/);
    assert.equal(loadConfig({ ...baseEnv, HEALTH_DATABASE_URL: undefined, HEALTH_DATABASE_URL_FILE: '/s/db-url' }, read).databaseUrl, 'postgres://from-file@h/db');
    assert.throws(() => loadConfig({ ...baseEnv, HEALTH_DATABASE_URL_FILE: '/s/empty' }, read), /HEALTH_DATABASE_URL_FILE: the file is empty/);
    assert.throws(() => loadConfig({ ...baseEnv, MEDPLUM_URL: 'http://medplum' }, read), /MEDPLUM_CLIENT_FILE/);
  });
  it('reads the national eID settings (PR-1) and refuses plain http outside dev and test', () => {
    assert.equal(loadConfig({ ...baseEnv }, read).eid, null);
    const e = loadConfig({ ...baseEnv, EID_ISSUER: 'http://kc/realms/sim-national-eid/', EID_INTERNAL_URL: 'http://keycloak:8080/', EID_CLIENT_SECRET_FILE: '/s/eid',
      EID_REDIRECT_URI: 'http://app.test/health/eid/callback' }, read);
    assert.deepEqual(e.eid, { issuer: 'http://kc/realms/sim-national-eid', internalUrl: 'http://keycloak:8080', clientId: 'civora-health-eid', clientSecret: 'eid-client-secret',
      redirectUri: 'http://app.test/health/eid/callback', maxAuthAgeSeconds: 600 });
    assert.throws(() => loadConfig({ ...baseEnv, EID_ISSUER: 'http://kc/realms/e', EID_CLIENT_SECRET_FILE: '/s/eid' }, read), /EID_REDIRECT_URI/);
    assert.throws(() => loadConfig({ ...baseEnv, EID_ISSUER: 'http://kc/realms/e', EID_REDIRECT_URI: 'http://app/cb' }, read), /EID_CLIENT_SECRET_FILE/);
    assert.throws(() => loadConfig({ ...baseEnv, EID_ISSUER: 'http://kc/realms/e', EID_REDIRECT_URI: 'http://app/cb', EID_CLIENT_SECRET_FILE: '/s/eid', EID_MAX_AUTH_AGE_SECONDS: '86400' }, read), /EID_MAX_AUTH_AGE_SECONDS/);
    const prod = { ...baseEnv, CIVORA_ENV: 'prod', HEALTH_DATABASE_URL: 'postgres://x@h/db?sslmode=verify-full', HEALTH_PUBLIC_URL: 'https://health.example.invalid', SOURCE_URL: 'https://source.example.invalid', OIDC_ISSUER_CITIZENS: 'https://kc.example.invalid/realms/c',
      OPENBAO_ADDR: 'https://openbao.health.example.invalid', OPENBAO_ROLE_ID_FILE: '/s/role-id', OPENBAO_SECRET_ID_FILE: '/s/secret-id', GATEWAY_SECRET_FILE: '/s/gateway',
      TLS_CERT_FILE: '/tls/tls.crt', TLS_KEY_FILE: '/tls/tls.key', TLS_CLIENT_CA_FILE: '/ca/ca.crt',
      EID_ISSUER: 'https://eid.example.invalid/realms/sim-national-eid', EID_CLIENT_SECRET_FILE: '/s/eid', EID_REDIRECT_URI: 'https://app.example.invalid/health/eid/callback' };
    assert.doesNotThrow(() => loadConfig(prod, read));
    assert.throws(() => loadConfig({ ...prod, EID_INTERNAL_URL: 'http://keycloak:8080' }, read), /https is required/);
    assert.throws(() => loadConfig({ ...prod, EID_REDIRECT_URI: 'http://app.example.invalid/cb' }, read), /https is required/);
  });
});

describe('the national eID adapter (PR-1; SIMULATED eID, contract against a fake token endpoint)', () => {
  const ISS = 'http://eid.test/realms/sim-national-eid';
  const settings = { issuer: ISS, internalUrl: 'http://keycloak:8080', clientId: 'civora-health-eid', clientSecret: 'eid-secret', redirectUri: 'http://app.test/health/eid/callback', maxAuthAgeSeconds: 600 };
  const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const other = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const NOW = Date.UTC(2026, 11, 10, 9, 0, 0);
  let jwks: { keys: JWK[] };
  const token = async (claims: Record<string, unknown>, key = kp.privateKey): Promise<string> =>
    new SignJWT({ typ: 'ID', azp: settings.clientId, nonce: 'n-1', auth_time: NOW / 1000 - 60, loa: 'substantial', national_id: '99000001', ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer(String(claims.iss ?? ISS)).setAudience(String(claims.aud ?? settings.clientId))
      .setSubject('pairwise-sub').setIssuedAt(NOW / 1000).setExpirationTime(NOW / 1000 + 300).sign(key);
  const calls: { url: string; auth: string | null; body: URLSearchParams }[] = [];
  const adapter = (answer: () => Promise<Response> | Response): SimulatedEid => new SimulatedEid(settings, {
    keys: createLocalJWKSet(jwks), now: () => NOW,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).authorization ?? null, body: new URLSearchParams(String(init.body)) });
      return answer();
    }) as unknown as typeof fetch,
  });
  const idTokenAnswer = (t: string): Response => new Response(JSON.stringify({ id_token: t, access_token: 'unused' }), { status: 200, headers: { 'content-type': 'application/json' } });
  const complete = (a: SimulatedEid) => a.complete({ code: 'code-1', codeVerifier: 'v'.repeat(43), nonce: 'n-1' });

  it('builds an authorization request with PKCE, a nonce and a fresh login', async () => {
    jwks = { keys: [{ ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'ES256' }] };
    const u = new URL(adapter(() => idTokenAnswer('x')).authorizationUrl({ state: 's-1', nonce: 'n-1', codeChallenge: 'c'.repeat(43), locale: 'fr' }));
    assert.equal(u.origin + u.pathname, `${ISS}/protocol/openid-connect/auth`);
    assert.deepEqual(Object.fromEntries(u.searchParams), { client_id: 'civora-health-eid', redirect_uri: settings.redirectUri, response_type: 'code', scope: 'openid',
      state: 's-1', nonce: 'n-1', code_challenge: 'c'.repeat(43), code_challenge_method: 'S256', prompt: 'login', ui_locales: 'fr' });
  });

  it('redeems the code at the internal address and returns the asserted identity', async () => {
    calls.length = 0;
    const t = await token({});
    const id = await complete(adapter(() => idTokenAnswer(t)));
    assert.deepEqual(id, { nationalId: '99000001', loa: 'substantial', authenticatedAt: new Date(NOW - 60_000) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, 'http://keycloak:8080/realms/sim-national-eid/protocol/openid-connect/token');
    assert.equal(calls[0]!.auth, `Basic ${Buffer.from('civora-health-eid:eid-secret').toString('base64')}`);
    assert.deepEqual(Object.fromEntries(calls[0]!.body), { grant_type: 'authorization_code', code: 'code-1', redirect_uri: settings.redirectUri, code_verifier: 'v'.repeat(43) });
    assert.equal((await complete(adapter(async () => idTokenAnswer(await token({ loa: 'high' }))))).loa, 'high');
  });

  it('refuses ID tokens that fail any check', async () => {
    const cases: [string, Record<string, unknown>, KeyObject?][] = [
      ['nonce of another attempt', { nonce: 'n-2' }],
      ['another audience', { aud: 'civora-core-eid' }],
      ['issued to another client', { azp: 'civora-core-eid' }],
      ['another issuer', { iss: 'http://eid.test/realms/other' }],
      ['not an ID token', { typ: 'Bearer' }],
      ['authentication too old', { auth_time: NOW / 1000 - 601 - 30 }],
      ['authentication in the future', { auth_time: NOW / 1000 + 120 }],
      ['no authentication time', { auth_time: 'yesterday' }],
      ['low assurance', { loa: 'low' }],
      ['no assurance', { loa: undefined }],
      ['an identifier outside the synthetic range', { national_id: '08123456' }],
      ['a malformed identifier', { national_id: '9900000' }],
      ['no identifier', { national_id: undefined }],
      ['a key the eID does not publish', {}, other.privateKey],
    ];
    for (const [why, claims, key] of cases) {
      const t = await token(claims, key ?? kp.privateKey);
      await assert.rejects(complete(adapter(() => idTokenAnswer(t))), EidRejected, why);
    }
    await assert.rejects(complete(adapter(() => new Response('{"error":"invalid_grant"}', { status: 400 }))), EidRejected, 'a refused code');
    await assert.rejects(complete(adapter(() => new Response('{}', { status: 200 }))), EidRejected, 'no ID token');
    await assert.rejects(complete(adapter(() => new Response('not json', { status: 200 }))), EidRejected, 'not JSON');
  });

  it('reports an unreachable eID as unavailable, not as a refusal', async () => {
    await assert.rejects(complete(adapter(() => new Response('', { status: 502 }))), EidUnavailable);
    await assert.rejects(complete(adapter(() => { throw new TypeError('fetch failed'); })), EidUnavailable);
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
  const t = new OwnTokens(new LocalKeys(key, 'k1', randomBytes(32)), 'http://health.test');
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
    const other = new OwnTokens(new LocalKeys(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, 'k1', randomBytes(32)), 'http://health.test');
    await assert.rejects(t.verifyScoped(await other.issueScoped(claims)), TokenRefused);
    await assert.rejects(t.verifyScoped(await t.sign('civora-consent-receipt+jwt', { grant: 'x' })), TokenRefused);
    const receipt = await t.sign('civora-consent-receipt+jwt', { grant: 'g1' });
    assert.equal((await t.verifySigned('civora-consent-receipt+jwt', receipt)).grant, 'g1');
    await assert.rejects(t.verifySigned('civora-log-checkpoint+jwt', receipt));
  });
});

describe('key service on OpenBao Transit (S7-3; client contract against a fake Transit)', () => {
  // A fake of the Transit endpoints the bridge uses, with the request and answer shapes of OpenBao 2.4. The live test
  // (keys.live.test.ts) runs the same client against the real health OpenBao in the CI job "health cluster".
  const sk = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const fieldKey = randomBytes(32);
  const macKey = randomBytes(32);
  const calls: { path: string; token: string | null; body: Record<string, unknown> }[] = [];
  let exportable = false;
  /** The latest version of health-field in the fake (a rotation raises it). */
  let fieldVersion = 1;
  let expireNext = false;
  let tokenN = 0;
  const ok = (data: unknown): Response => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
  const fake = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const token = (init.headers as Record<string, string>)['x-vault-token'] ?? null;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, any>) : {};
    calls.push({ path, token, body });
    if (path === '/v1/auth/approle/login') return body.role_id === 'r' && body.secret_id === 's' ? ok({ auth: { client_token: `t${++tokenN}`, lease_duration: 3600 } }) : new Response('{}', { status: 400 });
    if (expireNext) { expireNext = false; return new Response('{"errors":["permission denied"]}', { status: 403 }); }
    if (token !== `t${tokenN}`) return new Response('{}', { status: 403 });
    const { createCipheriv, createDecipheriv, createHmac, sign } = await import('node:crypto');
    const derived = (ctx: string): Buffer => createHmac('sha256', fieldKey).update(Buffer.from(ctx, 'base64')).digest();
    switch (path) {
      case '/v1/transit/keys/health-signing':
        return ok({ data: { type: 'ecdsa-p256', exportable, allow_plaintext_backup: false, latest_version: 1, min_decryption_version: 1,
          keys: { 1: { public_key: sk.publicKey.export({ type: 'spki', format: 'pem' }) } } } });
      case '/v1/transit/sign/health-signing': {
        const sig = sign('sha256', Buffer.from(body.input, 'base64'), { key: sk.privateKey, dsaEncoding: 'ieee-p1363' });
        return ok({ data: { signature: `vault:v${body.key_version}:${sig.toString('base64url')}` } });
      }
      case '/v1/transit/encrypt/health-field': {
        const iv = randomBytes(12);
        const c = createCipheriv('aes-256-gcm', derived(body.context), iv);
        const ct = Buffer.concat([iv, c.update(Buffer.from(body.plaintext, 'base64')), c.final(), c.getAuthTag()]);
        return ok({ data: { ciphertext: `vault:v${fieldVersion}:${ct.toString('base64')}` } });
      }
      case '/v1/transit/rewrap/health-field': {
        // Decrypt and encrypt again with the latest version, inside the key service: the plaintext is not returned.
        const raw = Buffer.from(String(body.ciphertext).split(':')[2]!, 'base64');
        try {
          const d = createDecipheriv('aes-256-gcm', derived(body.context), raw.subarray(0, 12));
          d.setAuthTag(raw.subarray(raw.length - 16));
          const plain = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]);
          const iv = randomBytes(12);
          const c = createCipheriv('aes-256-gcm', derived(body.context), iv);
          const ct = Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]);
          return ok({ data: { ciphertext: `vault:v${fieldVersion}:${ct.toString('base64')}` } });
        } catch {
          return new Response('{"errors":["cipher: message authentication failed"]}', { status: 400 });
        }
      }
      case '/v1/transit/decrypt/health-field': {
        const raw = Buffer.from(String(body.ciphertext).split(':')[2]!, 'base64');
        try {
          const d = createDecipheriv('aes-256-gcm', derived(body.context), raw.subarray(0, 12));
          d.setAuthTag(raw.subarray(raw.length - 16));
          return ok({ data: { plaintext: Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('base64') } });
        } catch {
          return new Response('{"errors":["cipher: message authentication failed"]}', { status: 400 });
        }
      }
      case '/v1/transit/hmac/health-code':
        return ok({ data: { hmac: `vault:v${body.key_version}:${createHmac('sha256', macKey).update(Buffer.from(body.input, 'base64')).digest('base64')}` } });
      default:
        return new Response('{}', { status: 404 });
    }
  }) as unknown as typeof fetch;
  const keys = new OpenBaoKeys({ addr: 'http://bao.test/', roleId: 'r', secretId: 's', mount: 'transit', signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: 1 }, fake);
  const tokens = new OwnTokens(keys, 'http://health.test');

  it('signs through Transit with a pinned key version; the published key verifies it; key ids name the version', async () => {
    const claims = { jti: randomUUID(), practitionerId: 'PR-99000101', clientId: 'civora-clinic', patient: 'sim-99000001', resourceTypes: ['AllergyIntolerance'], purpose: 'TREAT' as const, expiresAt: new Date(Date.now() + 60_000), jkt: null };
    const tok = await tokens.issueScoped(claims);
    assert.equal(JSON.parse(Buffer.from(tok.split('.')[0]!, 'base64url').toString()).kid, 'health-signing-v1');
    assert.equal((await tokens.verifyScoped(tok)).patient, 'sim-99000001');
    assert.deepEqual((await tokens.jwks()).keys.map((k) => [k.kid, k.d]), [['health-signing-v1', undefined]]);
    const sign = calls.find((c) => c.path === '/v1/transit/sign/health-signing')!;
    assert.deepEqual([sign.body.hash_algorithm, sign.body.marshaling_algorithm, sign.body.key_version], ['sha2-256', 'jws', 1]);
    // A token signed by another key with the same key id is refused.
    const other = new OwnTokens(new LocalKeys(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, 'health-signing-v1', randomBytes(32)), 'http://health.test');
    await assert.rejects(tokens.verifyScoped(await other.issueScoped(claims)), TokenRefused);
  });
  it('seals bound to the row and column (derived key), and opens only there', async () => {
    const sealed = await keys.seal('Patient unconscious, Asthma suspected', 'break_glass_event.justification:1');
    assert.equal(sealed[0], 2);
    assert.match(sealed.subarray(1).toString(), /^vault:v1:/);
    assert.ok(!sealed.toString('latin1').includes('Asthma'));
    assert.equal(await keys.open(sealed, 'break_glass_event.justification:1'), 'Patient unconscious, Asthma suspected');
    await assert.rejects(keys.open(sealed, 'break_glass_event.justification:2'), KeyServiceError);
    await assert.rejects(keys.open(sealFieldLocal(), 'break_glass_event.justification:1'), /unknown format/);
  });
  it('rewraps a sealed value to the latest field-key version without returning the plaintext (runbook R-2)', async () => {
    const ctx = 'break_glass_event.justification:rw-1';
    const v1 = await keys.seal('Synthetic justification', ctx);
    assert.equal(await keys.rewrap(v1, ctx), null);
    fieldVersion = 2;
    try {
      const r = await keys.rewrap(v1, ctx);
      assert.ok(r);
      assert.deepEqual([r.from, r.to, r.sealed[0]], ['transit:v1', 'transit:v2', 2]);
      assert.match(r.sealed.subarray(1).toString(), /^vault:v2:/);
      assert.equal(await keys.open(r.sealed, ctx), 'Synthetic justification');
      assert.equal(await keys.rewrap(r.sealed, ctx), null);
      // The context still binds: a value rewrapped under another row's context fails.
      await assert.rejects(keys.rewrap(v1, 'break_glass_event.justification:rw-2'), KeyServiceError);
      const call = calls.filter((c) => c.path === '/v1/transit/rewrap/health-field').at(-1)!;
      assert.deepEqual(Object.keys(call.body).sort(), ['ciphertext', 'context']);
    } finally {
      fieldVersion = 1;
    }
    assert.equal(keys.codeKeyVersion, 1);
  });
  it('hashes the patient code deterministically at the pinned version', async () => {
    const a = await keys.codeHash('ABCDEFGH23');
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(await keys.codeHash('ABCDEFGH23'), a);
    assert.notEqual(await keys.codeHash('ABCDEFGH24'), a);
    assert.equal(calls.filter((c) => c.path === '/v1/transit/hmac/health-code').every((c) => c.body.key_version === 1 && c.body.algorithm === 'sha2-256'), true);
  });
  it('signs in again once when its token is refused; never sends or reports a secret', async () => {
    const before = tokenN;
    expireNext = true;
    await keys.codeHash('ABCDEFGH23');
    assert.equal(tokenN, before + 1);
    const bad = new OpenBaoKeys({ addr: 'http://bao.test', roleId: 'r', secretId: 'wrong-secret', mount: 'transit', signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: 1 }, fake);
    const e = await bad.codeHash('ABCDEFGH23').catch((x: unknown) => x as Error);
    assert.ok(e instanceof KeyServiceError && !e.message.includes('wrong-secret') && !e.message.includes('ABCDEFGH23'));
  });
  it('S11-19, S11-20: a key service that does not answer is its own error, and never makes a token or a signature "not valid"', async () => {
    const settings = { addr: 'http://bao.test', roleId: 'r', secretId: 's', mount: 'transit', signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: 1 };
    const claims = { jti: randomUUID(), practitionerId: 'PR-99000101', clientId: 'civora-clinic', patient: 'sim-99000001', resourceTypes: ['AllergyIntolerance'], purpose: 'ETREAT' as const, expiresAt: new Date(Date.now() + 60_000), jkt: null };
    const token = await tokens.issueScoped(claims);
    const hash = randomBytes(32);
    const cp = { seq: 7, hash, at: hash, signature: await tokens.sign('civora-log-checkpoint+jwt', { seq: 7, hash: hash.toString('hex') }) };
    assert.equal(await checkpointValid(tokens, cp), true);
    const refused = new TypeError('fetch failed');
    const late = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    for (const [failure, cause] of [[refused, 'unreachable'], [late, 'time limit']] as const) {
      const away = new OpenBaoKeys(settings, (async () => { throw failure; }) as unknown as typeof fetch);
      const gone = new OwnTokens(away, 'http://health.test');
      const e = await away.codeHash('ABCDEFGH23').catch((x: unknown) => x as Error);
      assert.ok(e instanceof KeyServiceError && e.status === 0 && e.message.includes(cause) && !e.message.includes('ABCDEFGH23'), String(e));
      await assert.rejects(gone.verifyScoped(token), KeyServiceError, 'not "invalid token": it cannot be checked now');
      await assert.rejects(checkpointValid(gone, cp), KeyServiceError, 'not "altered": it cannot be checked now');
    }
    // Sealed (503) is the same; what is really not valid still is.
    const sealed = new OwnTokens(new OpenBaoKeys(settings, (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch), 'http://health.test');
    await assert.rejects(sealed.verifyScoped(token), KeyServiceError);
    await assert.rejects(tokens.verifyScoped(`${token.slice(0, -6)}AAAAAA`), TokenRefused);
    assert.equal(await checkpointValid(tokens, { ...cp, seq: 8 }), false);
  });
  it('S11-19: after a call that hangs, the key service is not asked again for 5 s, so that one request does not wait for each', async () => {
    const settings = { addr: 'http://bao.test', roleId: 'r', secretId: 's', mount: 'transit', signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: 1 };
    let now = 1_000_000, asked = 0, takes = 5_000;
    let hangs = true;
    const fake = (async (url: string) => {
      asked++;
      now += takes;
      if (hangs) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return String(url).endsWith('/login') ? Response.json({ auth: { client_token: 't', lease_duration: 900 } }) : Response.json({ data: { ciphertext: 'vault:v1:AAAA' } });
    }) as unknown as typeof fetch;
    const keys = new OpenBaoKeys(settings, fake, () => now);
    await assert.rejects(keys.seal('x', 'c'), KeyServiceError);
    await assert.rejects(keys.seal('x', 'c'), /not asked/);
    await assert.rejects(keys.signingKeys(), KeyServiceError);
    assert.deepEqual([asked, now], [1, 1_005_000], 'one wait, however many questions');
    // Asked again after 5 s; once it answers, everything works, without a restart.
    now += 5_000; hangs = false; takes = 10;
    await keys.seal('x', 'c');
    assert.equal(asked, 3, 'the sign-in and the call');
    // A refusal that comes at once (stopped, restarting) is not followed by a pause: the next call may already succeed.
    hangs = true;
    await assert.rejects(keys.seal('x', 'c'), KeyServiceError);
    hangs = false;
    await keys.seal('x', 'c');
    assert.equal(asked, 5);
  });
  it('refuses to run on an exportable signing key', async () => {
    exportable = true;
    try {
      const fresh = new OpenBaoKeys({ addr: 'http://bao.test', roleId: 'r', secretId: 's', mount: 'transit', signingKey: 'health-signing', fieldKey: 'health-field', codeKey: 'health-code', codeKeyVersion: 1 }, fake);
      await assert.rejects(fresh.check(), /not exportable/);
    } finally {
      exportable = false;
    }
  });
  function sealFieldLocal(): Buffer {
    return sealField(randomBytes(32), 'x', 'break_glass_event.justification:1');
  }
});

describe('key service with local files (tests only)', () => {
  it('opens values of earlier field keys and rewraps them to the current one; code keys differ by version', async () => {
    const sk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const before = new LocalKeys(sk, 'k1', oldKey);
    const sealed = await before.seal('Synthetic note', 'patient_link_removed.note:1');
    const during = new LocalKeys(sk, 'k1', newKey, { previousFieldKeys: [oldKey] });
    assert.equal(await during.open(sealed, 'patient_link_removed.note:1'), 'Synthetic note');
    const r = await during.rewrap(sealed, 'patient_link_removed.note:1');
    assert.ok(r && /^local:[0-9a-f]{12}$/.test(r.from) && /^local:[0-9a-f]{12}$/.test(r.to) && r.from !== r.to);
    assert.equal(await during.rewrap(r.sealed, 'patient_link_removed.note:1'), null);
    assert.equal(await new LocalKeys(sk, 'k1', newKey).open(r.sealed, 'patient_link_removed.note:1'), 'Synthetic note');
    await assert.rejects(new LocalKeys(sk, 'k1', newKey).open(sealed, 'patient_link_removed.note:1'));
    await assert.rejects(during.rewrap(sealed, 'patient_link_removed.note:2'));
    const v2 = new LocalKeys(sk, 'k1', oldKey, { codeKeyVersion: 2 });
    assert.equal(v2.codeKeyVersion, 2);
    assert.notEqual(await v2.codeHash('ABCDEFGH23'), await before.codeHash('ABCDEFGH23'));
  });
  it('hashes codes with a key derived from the field key, not the field key itself', async () => {
    const fk = randomBytes(32);
    const k = new LocalKeys(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, 'k1', fk);
    const { createHmac } = await import('node:crypto');
    assert.notEqual(await k.codeHash('ABCDEFGH23'), createHmac('sha256', fk).update('ABCDEFGH23').digest('hex'));
    assert.equal(await k.codeHash('ABCDEFGH23'), await k.codeHash('ABCDEFGH23'));
  });
});

describe('rate limits and the gateway (S7-5)', () => {
  it('limits each caller in each class, apart from the others; the window restarts', () => {
    let now = 0;
    const l = new RateLimiter({ ...LIMITS, 'emergency-access': { max: 2, windowMs: 1000 } }, () => now);
    l.take('emergency-access', 'PR-1');
    l.take('emergency-access', 'PR-1');
    const e = (() => { try { l.take('emergency-access', 'PR-1'); return null; } catch (x) { return x as RateLimited; } })();
    assert.ok(e instanceof RateLimited && e.retryAfterSeconds === 1 && e.limitClass === 'emergency-access');
    l.take('emergency-access', 'PR-2');
    l.take('fhir', 'PR-1');
    now = 1000;
    l.take('emergency-access', 'PR-1');
    assert.equal(limitClass('fhir-search'), 'fhir');
    assert.equal(limitClass('consent-revoke'), 'consent-change');
    assert.equal(limitClass('me'), 'default');
    assert.equal(limitClass('supervision-link-removal'), 'supervision-review');
  });
  it('serves nothing but the probes without the gateway\'s header; with it, the request goes on', async () => {
    const secret = 'gw-'.repeat(12);
    const server = createBridgeServer({ cfg: { gatewaySecret: secret, publicUrls: [], dpopRequiredClients: new Set() } as unknown as BridgeConfig,
      bridge: {} as never, repo: {} as never, verifier: {} as never, tokens: {} as never, keys: {} as never, log: () => undefined });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      assert.equal((await fetch(`${base}/health/live`)).status, 200);
      const direct = await fetch(`${base}/v1/health/me`);
      assert.equal(direct.status, 403);
      assert.equal(((await direct.json()) as { code: string }).code, 'gateway-required');
      assert.equal((await fetch(`${base}/fhir/R4/AllergyIntolerance`, { headers: { [GATEWAY_HEADER]: 'wrong' } })).status, 403);
      // With the header the request reaches the API (and is refused there for want of a token).
      assert.equal((await fetch(`${base}/v1/health/me`, { headers: { [GATEWAY_HEADER]: secret } })).status, 401);
    } finally {
      server.close();
    }
  });
});

describe('per-person limits at the HTTP layer (S7-5)', () => {
  it('counts each signed-in person apart once the token is verified; 429 with retry-after, other people unaffected', async () => {
    const secret = 'gw-'.repeat(12);
    const now = 1_700_000_000_000;
    const limiter = new RateLimiter({ ...LIMITS, default: { max: 2, windowMs: 60_000 }, fhir: { max: 1, windowMs: 60_000 } }, () => now);
    const who = (sub: string) => ({ realm: 'citizens', issuer: 'i', subject: sub, tenantId: null, roles: [], practitionerId: null, authTime: null, acr: null, jkt: null, clientId: null });
    const verifier = { verify: async (t: string) => { if (t === 'bad') throw new TokenError('refused'); return who(t); } };
    const tokens = { verifyScoped: async () => ({ jti: 'j', practitionerId: 'PR-1', clientId: 'c', patient: 'p', resourceTypes: [], purpose: 'TREAT', expiresAt: new Date(now + 60_000), jkt: null }) };
    const metrics = new Metrics();
    let served = 0;
    const bridge = { me: async () => { served++; return { linked: false }; }, fhirSearch: async () => { served++; return { resourceType: 'Bundle' }; } };
    const server = createBridgeServer({ cfg: { gatewaySecret: secret, publicUrls: [], dpopRequiredClients: new Set() } as unknown as BridgeConfig,
      bridge: bridge as never, repo: {} as never, verifier: verifier as never, tokens: tokens as never, keys: {} as never, log: () => undefined, limiter, metrics });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const get = (path: string, token: string) => fetch(base + path, { headers: { [GATEWAY_HEADER]: secret, authorization: `Bearer ${token}` } });
    try {
      assert.equal((await get('/v1/health/me', 'amira')).status, 200);
      assert.equal((await get('/v1/health/me', 'amira')).status, 200);
      const third = await get('/v1/health/me', 'amira');
      assert.equal(third.status, 429);
      assert.equal(third.headers.get('retry-after'), '60');
      assert.equal(third.headers.get('content-type'), 'application/problem+json; charset=utf-8');
      assert.equal(((await third.json()) as { code: string }).code, 'rate-limited');
      assert.equal(served, 2, 'the refused request does no work');
      assert.equal((await get('/v1/health/me', 'hedi')).status, 200, 'another person keeps their own count');
      // An unverified token is not counted against anyone (the key is never a value the caller chooses).
      for (let i = 0; i < 3; i++) assert.equal((await get('/v1/health/me', 'bad')).status, 401);
      assert.equal((await get('/v1/health/me', 'hedi')).status, 200);
      // Scoped tokens count against the practitioner they name.
      const searched = await get('/fhir/R4/AllergyIntolerance?patient=p', 'scoped');
      assert.equal(searched.status, 200);
      assert.equal(searched.headers.get('content-type'), 'application/fhir+json; charset=utf-8');
      // Only the methods a route supports (V4.1.4): anything else is 405, before any token is read.
      assert.equal((await fetch(`${base}/v1/health/me`, { method: 'DELETE', headers: { [GATEWAY_HEADER]: secret } })).status, 405);
      assert.equal((await fetch(`${base}/v1/health/me`, { method: 'OPTIONS', headers: { [GATEWAY_HEADER]: secret } })).status, 405);
      assert.equal((await get('/fhir/R4/AllergyIntolerance?patient=p', 'scoped')).status, 429);
      assert.match(metrics.render(), /^civora_health_rate_limited_total\{limit_class="default"\} 1$/m);
      assert.match(metrics.render(), /^civora_health_rate_limited_total\{limit_class="fhir"\} 1$/m);
    } finally {
      server.close();
    }
  });
});

describe('metrics (S7-8)', () => {
  it('renders counters, gauges and a histogram in the text format; only listed label values', () => {
    const m = new Metrics('9.9.9');
    m.request('fhir-search', 200, 0.04);
    m.request('fhir-search', 200, 3);
    m.request('/v1/health/practitioners/PR-99000101', 404, 0.01);
    m.inc('civora_health_rate_limited_total', { limit_class: 'emergency-access' });
    m.job('log-checkpoint', true, 1_700_000_000_000);
    m.anomalies([{ rule: 'refusal-burst', count: 2 }, { rule: 'something-new', count: 1 }]);
    const t = m.render();
    assert.match(t, /^civora_health_build_info\{version="9\.9\.9"\} 1$/m);
    assert.match(t, /^civora_health_http_requests_total\{code="200",route="fhir-search"\} 2$/m);
    assert.match(t, /^civora_health_http_requests_total\{code="404",route="unmatched"\} 1$/m);
    assert.match(t, /^civora_health_http_request_duration_seconds_bucket\{route="fhir-search",le="0.05"\} 1$/m);
    assert.match(t, /^civora_health_http_request_duration_seconds_bucket\{route="fhir-search",le="\+Inf"\} 2$/m);
    assert.match(t, /^civora_health_http_request_duration_seconds_count\{route="fhir-search"\} 2$/m);
    assert.match(t, /^civora_health_rate_limited_total\{limit_class="emergency-access"\} 1$/m);
    assert.match(t, /^civora_health_job_last_success_timestamp_seconds\{job="log-checkpoint"\} 1700000000$/m);
    assert.match(t, /^civora_health_anomalies_unacknowledged\{rule="refusal-burst"\} 2$/m);
    assert.match(t, /^civora_health_anomalies_unacknowledged\{rule="other"\} 1$/m);
    assert.match(t, /^civora_health_anomalies_unacknowledged\{rule="review-overdue"\} 0$/m);
    assert.ok(!t.includes('PR-99000101') && !t.includes('something-new'));
    // A value outside the lists is refused, whatever its source.
    assert.throws(() => m.inc('civora_health_rate_limited_total', { limit_class: 'sim-99000001' }));
    assert.throws(() => m.inc('civora_health_http_requests_total', { route: 'me', code: 'x' }));
    assert.throws(() => m.set('civora_health_unknown', {}, 1));
  });
  it('every route name of the API, and every refusal before routing, has its own label value (none counted as unmatched)', () => {
    // The route table and the refusals are in http.ts; a name missing from ROUTES would be counted as `unmatched`
    // and an alert on it (CivoraHealthGatewayCertificateRefused, CivoraHealthGatewayBypass) would never fire.
    const src = readFileSync(join(__dirname, '..', '..', 'src', 'http.ts'), 'utf8');
    const table = src.slice(src.indexOf('const routes: Route[] = ['), src.indexOf('\n  ];', src.indexOf('const routes: Route[] = [')));
    const names = [...table.matchAll(/\{ name: '([a-z-]+)'/g), ...src.matchAll(/routeName = '([a-z-]+)'/g)].map((m) => m[1]!);
    assert.ok(names.length > 30 && names.includes('no-client-certificate') && names.includes('supervision-link-removal'), names.join(','));
    assert.deepEqual(names.filter((n) => !(ROUTES as readonly string[]).includes(n)), []);
  });
  it('the API counts requests by route name only; the metrics listener serves /metrics and nothing else', async () => {
    const metrics = new Metrics();
    const secret = 'gw-'.repeat(12);
    const server = createBridgeServer({ cfg: { gatewaySecret: secret, publicUrls: [], dpopRequiredClients: new Set() } as unknown as BridgeConfig,
      bridge: {} as never, repo: {} as never, verifier: {} as never, tokens: {} as never, keys: {} as never, log: () => undefined, metrics });
    const ms = createMetricsServer(metrics);
    await Promise.all([new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r())), new Promise<void>((r) => ms.listen(0, '127.0.0.1', () => r()))]);
    const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const mu = `http://127.0.0.1:${(ms.address() as AddressInfo).port}`;
    try {
      await fetch(`${api}/v1/health/practitioners/PR-99000101`);
      await fetch(`${api}/v1/health/practitioners/PR-99000101`, { headers: { [GATEWAY_HEADER]: secret } });
      await fetch(`${api}/fhir/R4/Patient/sim-99000001`, { headers: { [GATEWAY_HEADER]: secret } });
      assert.equal((await fetch(`${api}/metrics`, { headers: { [GATEWAY_HEADER]: secret } })).status, 404);
      const r = await fetch(`${mu}/metrics`);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') ?? '', /^text\/plain; version=0\.0\.4/);
      const t = await r.text();
      assert.match(t, /^civora_health_http_requests_total\{code="403",route="not-from-gateway"\} 1$/m);
      assert.match(t, /^civora_health_http_requests_total\{code="401",route="practitioner"\} 1$/m);
      assert.match(t, /^civora_health_http_requests_total\{code="401",route="fhir-read"\} 1$/m);
      assert.match(t, /^civora_health_http_requests_total\{code="404",route="unmatched"\} 1$/m);
      assert.ok(!/PR-99|sim-99|Patient/.test(t));
      assert.equal((await fetch(`${mu}/`)).status, 404);
      assert.equal((await fetch(`${mu}/metrics`, { method: 'POST' })).status, 404);
    } finally {
      server.close();
      ms.close();
    }
  });
  it('the metrics port must differ from the API port', () => {
    assert.throws(() => loadConfig({ ...baseEnv, PORT: '3100', METRICS_PORT: '3100' }, read), /METRICS_PORT must differ/);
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
      // An answer that redirects is not followed, wherever it points (ASVS V15.3.2): the source is unavailable.
      let followed = false;
      const redirector = createServer((req, res) => {
        if (req.url?.startsWith('/elsewhere')) { followed = true; res.end('{}'); return; }
        res.writeHead(302, { location: '/elsewhere' }).end();
      });
      await new Promise<void>((r) => redirector.listen(0, '127.0.0.1', () => r()));
      try {
        const at = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;
        await assert.rejects(new HttpRecordSource(at, 'sim-secret').search('Condition', 'sim-99000001'), SourceUnavailable);
        assert.equal(followed, false);
      } finally {
        redirector.close();
      }
      // Every synthetic resource is tagged as synthetic and uses a synthetic national id.
      for (const r of RECORDS) assert.ok(((r.meta as { tag: { code: string }[] }).tag).some((t) => t.code === 'synthetic'));
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
