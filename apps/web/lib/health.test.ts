import { strict as assert } from 'node:assert';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { jwtVerify, type JWK } from 'jose';
import { loadConfig } from './config';
import { healthPendingCookie } from './cookies';
import { coreCall, NoCore } from './core';
import {
  accessLogOf, accessOf, consentsOf, eidStartOf, emergenciesOf, fhirCall, AccessEnded, healthCall, healthLoginUrl, healthNotice, healthOidcConfig,
  HealthSignInRequired, HealthStepUpRequired, HealthUnavailable, identityCheckOf, integrityOf, LINK_REMOVAL_REASONS, linkRemovalsOf, MANDATE_HEADER, meOf, recordLinesOf,
} from './health';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';
import { pushAuthorization } from './oidc';
import { type DpopKey, MemorySessionStore, type Tokens } from './session';
import { titleKeyOf } from './titles';

/** Phase 7 (synthetic data only): the web app's health client, the calls to the bridge, the clinic mode. */
const clientPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const clientPem = clientPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const readKey = (): string => clientPem;
const pair = () => {
  const p = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { key: { privateJwk: p.privateKey.export({ format: 'jwk' }) as JWK, publicJwk: p.publicKey.export({ format: 'jwk' }) as JWK } as DpopKey, pub: p.publicKey };
};
const core = pair();
const healthKey = pair();
const env = { CIVORA_ENV: 'test', APP_ORIGIN: 'http://localhost:3100', OIDC_ISSUER: 'http://localhost:8080/realms/civora-citizens', CORE_URL: 'http://127.0.0.1:3000',
  OIDC_CLIENT_KEY_FILE: '/run/secrets/k.pem', HEALTH_URL: 'http://127.0.0.1:3100' };
const citizen = loadConfig(env, readKey);
const clinicEnv = { CIVORA_ENV: 'test', APP_ORIGIN: 'http://localhost:3200', OIDC_ISSUER: 'http://localhost:8080/realms/civora-staff', OIDC_CLIENT_KEY_FILE: '/run/secrets/k.pem',
  APP_MODE: 'clinic', OIDC_CLIENT_ID: 'civora-clinic', OIDC_CLIENT_KEY_ID: 'civora-clinic-1', HEALTH_URL: 'http://health-bridge:3100' };
const clinic = loadConfig(clinicEnv, readKey);
const tokens = (now: number, at = 'at', accessIn = 300): Tokens => ({ accessToken: at, refreshToken: `r-${at}`, idToken: 'it', accessExpiresAt: now + accessIn * 1000, refreshExpiresAt: now + 1800_000 });
const b64sha256 = (s: string) => createHash('sha256').update(s, 'ascii').digest('base64url');
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('configuration (Phase 7)', () => {
  it('the citizen app: a health bridge is optional; the health client defaults to civora-health-web', () => {
    assert.equal(citizen.healthUrl, 'http://127.0.0.1:3100');
    assert.equal(citizen.healthClientId, 'civora-health-web');
    const none = loadConfig({ ...env, HEALTH_URL: undefined }, readKey);
    assert.equal(none.healthUrl, null);
    assert.throws(() => loadConfig({ ...env, HEALTH_URL: 'http://127.0.0.1:3100/x' }, readKey), /HEALTH_URL must be an origin/);
    assert.throws(() => loadConfig({ ...env, CIVORA_ENV: 'prod', APP_ORIGIN: 'https://app.example.invalid', OIDC_ISSUER: 'https://id.example.invalid/realms/c' }, readKey), /HEALTH_URL must use https/);
  });
  it('the clinic app: a health bridge is required, and it has no core (P7-C8): CORE_URL set is refused, every core call fails before the network', async () => {
    assert.equal(clinic.appMode, 'clinic');
    assert.equal(clinic.coreUrl, '');
    assert.throws(() => loadConfig({ ...clinicEnv, HEALTH_URL: undefined }, readKey), /HEALTH_URL is required/);
    assert.throws(() => loadConfig({ ...clinicEnv, CORE_URL: 'http://core:3000' }, readKey), /CORE_URL must not be set/);
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000 });
    const s = store.create('p', tokens(Date.now()), core.key);
    let called = false;
    const f = (async () => { called = true; return json(200, {}); }) as unknown as typeof fetch;
    await assert.rejects(coreCall(clinic, store, s, '/v1/me', {}, f), NoCore);
    assert.equal(called, false);
  });
});

describe('health client sign-in (citizen app)', () => {
  it('the health client: its own client id and callback, the same key; silent by default (prompt=none), prompt=login for a step-up', async () => {
    const h = healthOidcConfig(citizen);
    assert.equal(h.clientId, 'civora-health-web');
    assert.equal(h.clientKeyPem, citizen.clientKeyPem);
    assert.equal(healthOidcConfig(clinic), clinic, 'the clinic app signs in with its own client');
    let form = new URLSearchParams();
    const par = (async (_u: string, init: RequestInit) => { form = new URLSearchParams(String(init.body)); return json(201, { request_uri: 'urn:ietf:params:oauth:request_uri:x' }); }) as unknown as typeof fetch;
    const to = new URL(await pushAuthorization(h, { state: 's', nonce: 'n', challenge: 'c', silent: true }, par));
    assert.equal(form.get('redirect_uri'), 'http://localhost:3100/auth/health/callback');
    assert.equal(form.get('client_id'), 'civora-health-web');
    assert.equal(form.get('prompt'), 'none');
    const { payload } = await jwtVerify(form.get('client_assertion')!, clientPair.publicKey, { issuer: 'civora-health-web', audience: citizen.issuer });
    assert.equal(payload.sub, 'civora-health-web');
    assert.equal(to.searchParams.get('client_id'), 'civora-health-web');
    await pushAuthorization(h, { state: 's', nonce: 'n', challenge: 'c', silent: true, reauth: true }, par);
    assert.deepEqual([form.get('prompt'), form.get('max_age')], ['login', '0'], 'a step-up is never silent');
  });
  it('its pending-login cookie reaches only its own callback; sign-in links per mode', () => {
    const c = healthPendingCookie(citizen);
    assert.deepEqual([c.options.path, c.options.sameSite, c.options.httpOnly, c.options.maxAge], ['/auth/health/callback', 'lax', true, 600]);
    assert.equal(healthLoginUrl(citizen, '/fr/health'), '/auth/health/login?returnTo=%2Ffr%2Fhealth');
    assert.equal(healthLoginUrl(clinic, '/fr/clinic'), '/auth/login?returnTo=%2Ffr%2Fclinic');
  });
});

describe('calls to the health bridge', () => {
  it('the health token and its own DPoP key (never the core\'s); refreshed when due; the mandate is said', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('p', tokens(now, 'core-at'), core.key);
    store.update(s.id, { health: { tokens: tokens(now, 'h-at', 10), dpop: healthKey.key }, acting: { mandateId: 'm-1', scopes: [], expiresAt: '' } });
    const seen: string[] = [];
    const f = (async (u: string, init: RequestInit) => {
      seen.push(u);
      if (u.endsWith('/token')) {
        assert.match(String(init.body), /refresh_token=r-h-at/, 'the health client\'s refresh token');
        assert.match(String(init.body), /client_id=civora-health-web/);
        return json(200, { access_token: 'h-at2', refresh_token: 'r2', expires_in: 300, refresh_expires_in: 1800 });
      }
      const h = init.headers as Record<string, string>;
      assert.equal(h.authorization, 'DPoP h-at2');
      assert.equal(h[MANDATE_HEADER], 'm-1');
      const { payload } = await jwtVerify(h.dpop, healthKey.pub, { typ: 'dpop+jwt' });
      assert.deepEqual([payload.htm, payload.htu, payload.ath], ['POST', 'http://127.0.0.1:3100/v1/health/consents', b64sha256('h-at2')]);
      return json(201, { id: 'x' });
    }) as unknown as typeof fetch;
    const r = await healthCall(citizen, store, store.get(s.id)!, '/v1/health/consents', { method: 'POST', body: { a: 1 } }, f, now);
    assert.deepEqual(r, { status: 201, body: { id: 'x' } });
    assert.equal(store.get(s.id)!.health!.tokens.accessToken, 'h-at2');
    assert.equal(store.get(s.id)!.tokens.accessToken, 'core-at', 'the core\'s tokens are untouched');
    assert.ok(!seen.some((u) => u.startsWith('http://127.0.0.1:3000')), 'nothing goes to the core');
  });
  it('no health token: sign in to the health client; a step-up is told apart from a refused token, which is dropped', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('p', tokens(now), core.key);
    await assert.rejects(healthCall(citizen, store, s, '/v1/health/me', {}, (async () => json(200, {})) as unknown as typeof fetch, now), HealthSignInRequired);
    store.update(s.id, { health: { tokens: tokens(now, 'h'), dpop: healthKey.key } });
    const stepUp = (async () => json(401, { code: 'step-up-required' }, { 'www-authenticate': 'Bearer error="insufficient_user_authentication"' })) as unknown as typeof fetch;
    await assert.rejects(healthCall(citizen, store, s, '/v1/health/consents', { method: 'POST' }, stepUp, now), HealthStepUpRequired);
    assert.ok(store.get(s.id)!.health, 'a step-up keeps the tokens');
    const refused = (async () => json(401, { code: 'invalid-token' })) as unknown as typeof fetch;
    await assert.rejects(healthCall(citizen, store, s, '/v1/health/me', {}, refused, now), HealthSignInRequired);
    assert.equal(store.get(s.id)!.health, undefined, 'a refused token is dropped');
    assert.ok(store.get(s.id), 'the session itself stays (the core still accepts it)');
    await assert.rejects(healthCall(loadConfig({ ...env, HEALTH_URL: undefined }, readKey), store, s, '/v1/health/me', {}, refused, now), HealthUnavailable);
  });
  it('the clinic app calls with the session\'s own token; a refused token ends the session', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('dr', tokens(now, 'clinic-at'), core.key);
    const f = (async (u: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      assert.equal(u, 'http://health-bridge:3100/v1/health/access-requests');
      assert.equal(h.authorization, 'DPoP clinic-at');
      await jwtVerify(h.dpop, core.pub, { typ: 'dpop+jwt' });
      return json(201, {});
    }) as unknown as typeof fetch;
    assert.equal((await healthCall(clinic, store, s, '/v1/health/access-requests', { method: 'POST', body: {} }, f, now)).status, 201);
    await assert.rejects(healthCall(clinic, store, s, '/v1/x', {}, (async () => json(401, {})) as unknown as typeof fetch, now), HealthSignInRequired);
    assert.equal(store.get(s.id), null);
  });
  it('FHIR reads: the scoped token with a proof from the clinic session\'s key; an ended access is not used', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('dr', tokens(now, 'clinic-at'), core.key);
    const access = accessOf({ access_token: 'scoped', token_type: 'DPoP', expires_in: 900, scope: 'patient/AllergyIntolerance.rs patient/Condition.rs', patient: 'sim-99000001', purpose: 'TREAT' }, now)!;
    assert.deepEqual([access.resourceTypes, access.expiresAt], [['AllergyIntolerance', 'Condition'], now + 900_000]);
    const f = (async (u: string, init: RequestInit) => {
      const h = init.headers as Record<string, string>;
      assert.equal(h.authorization, 'DPoP scoped');
      const { payload } = await jwtVerify(h.dpop, core.pub, { typ: 'dpop+jwt' });
      assert.deepEqual([payload.htu, payload.ath], ['http://health-bridge:3100/fhir/R4/AllergyIntolerance', b64sha256('scoped')], 'the URL without its query');
      assert.equal(u, 'http://health-bridge:3100/fhir/R4/AllergyIntolerance?patient=sim-99000001');
      return json(200, { resourceType: 'Bundle', type: 'searchset', entry: [] });
    }) as unknown as typeof fetch;
    assert.equal((await fhirCall(clinic, s, access, '/AllergyIntolerance?patient=sim-99000001', undefined, f, now)).status, 200);
    await assert.rejects(fhirCall(clinic, s, access, '/Condition', undefined, f, now + 900_000), AccessEnded);
    await assert.rejects(fhirCall(clinic, s, access, '/Condition', undefined, (async () => json(401, {})) as unknown as typeof fetch, now), AccessEnded);
    // A withdrawn or expired consent, or an ended emergency access, ends the access; any other refusal does not.
    const refused = (text: string) => (async () => json(403, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'forbidden', details: { text } }] })) as unknown as typeof fetch;
    for (const why of ['consent-revoked', 'consent-expired', 'emergency-access-ended']) {
      await assert.rejects(fhirCall(clinic, s, access, '/Condition', undefined, refused(why), now), AccessEnded, why);
    }
    assert.equal((await fhirCall(clinic, s, access, '/Condition', undefined, refused('policy'), now)).status, 403);
  });
});

describe('answers of the bridge', () => {
  it('consents, log, emergencies, integrity: checked shapes; anything malformed is left out', () => {
    const id = '0b6c3d2e-1f4a-4b5c-8d6e-7f8091a2b3c4';
    const consents = consentsOf({ consents: [
      { id, practitionerId: 'PR-99000101', resourceTypes: ['AllergyIntolerance'], validFrom: 'a', validUntil: 'b', revokedAt: null, status: 'active', patientCode: 'ABCDEFGH23' },
      { id: 'x', practitionerId: 'PR-1', status: 'active' },
      { id, practitionerId: 'PR-99000101', validFrom: 'a', validUntil: 'b', status: 'odd' },
    ] });
    assert.equal(consents!.length, 1);
    // The code is shown once at grant time and never listed (finding PR-6): a code in a list answer is not taken.
    assert.equal((consents![0] as unknown as Record<string, unknown>).patientCode, undefined);
    assert.equal(consentsOf({}), null);
    const log = accessLogOf({ chainVerified: true, entries: [{ seq: 1, at: 't', actorKind: 'practitioner', actor: { id: 'PR-99000101', name: 'Dr K' }, action: 'read', resourceType: 'Condition', count: 2, purpose: 'TREAT', outcome: 'allowed', reason: null }, { seq: 'x' }] });
    assert.deepEqual([log!.chainVerified, log!.entries.length, log!.entries[0]!.actorName], [true, 1, 'Dr K']);
    assert.equal(emergenciesOf({ emergencyAccesses: [{ id, practitionerId: 'PR-99000102', startedAt: 'a', expiresAt: 'b', reviewDueAt: 'c', overdue: true }] })![0]!.overdue, true);
    assert.deepEqual(integrityOf({ chain: true, entries: 5, checkpoints: 1, checkpointsValid: true }), { chain: true, entries: 5, checkpoints: 1, checkpointsValid: true, firstBad: null, declaredBreaks: 0 });
    assert.deepEqual(integrityOf({ chain: false, entries: 9, checkpoints: 2, checkpointsValid: true, firstBad: 4, declaredBreaks: 1 }),
      { chain: false, entries: 9, checkpoints: 2, checkpointsValid: true, firstBad: 4, declaredBreaks: 1 });
    assert.deepEqual(integrityOf({ chain: true, entries: 1, checkpoints: 0, firstBad: -1, declaredBreaks: 'many' }), { chain: true, entries: 1, checkpoints: 0, checkpointsValid: false, firstBad: null, declaredBreaks: 0 });
    assert.equal(integrityOf({ chain: 'yes' }), null);
  });
  it('link removals (finding R-3): only known reasons; the note as the bridge opened it', () => {
    const id = '0b6c3d2e-1f4a-4b5c-8d6e-7f8091a2b3c4';
    const row = { id, patient: 'sim-99000004', method: 'synthetic', linkedAt: 'a', removedAt: 'b', removedBy: 'sup', reason: 'wrong-person', note: 'Linked to the wrong person', consentsRevoked: 2 };
    assert.deepEqual(linkRemovalsOf({ linkRemovals: [row, { ...row, reason: 'bored' }, { ...row, id: 'x' }] }),
      [{ id, patient: 'sim-99000004', method: 'synthetic', linkedAt: 'a', removedAt: 'b', reason: 'wrong-person', note: 'Linked to the wrong person', consentsRevoked: 2 }]);
    assert.equal(linkRemovalsOf({}), null);
    assert.deepEqual([...LINK_REMOVAL_REASONS], ['wrong-person', 'account-compromised', 'other']);
    for (const r of LINK_REMOVAL_REASONS) {
      for (const lang of ['ar', 'fr', 'en'] as const) {
        assert.ok(CATALOGUES[lang][`supervision.links.reason.${r}`], `${lang} ${r}`);
        assert.ok(CATALOGUES[lang][`health.log.reason.${r}`], `${lang} log ${r}`);
      }
    }
    for (const lang of ['ar', 'fr', 'en'] as const) {
      for (const k of ['health.log.action.account-unlinked', 'health.notice.link-removed', 'health.notice.consent-revoked', 'health.log.reason.restored-from-backup', 'health.log.reason.eid-reconfirmed', 'health.link.reconfirmIntro', 'health.link.reconfirmSubmit',
        'supervision.integrity.firstBad', 'supervision.integrity.declared']) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
    }
  });
  it('access tokens: only a known purpose, a bounded life and known kinds of record', () => {
    const ok = { access_token: 't', expires_in: 1800, scope: 'patient/Condition.rs', patient: 'sim-1', purpose: 'ETREAT', id: '0b6c3d2e-1f4a-4b5c-8d6e-7f8091a2b3c4', reviewDueAt: 'd' };
    assert.equal(accessOf(ok)!.emergency!.reviewDueAt, 'd');
    assert.equal(accessOf({ ...ok, purpose: 'RESEARCH' }), null);
    assert.equal(accessOf({ ...ok, expires_in: 86_400 }), null);
    assert.equal(accessOf({ ...ok, scope: 'patient/Observation.rs' }), null);
    assert.equal(accessOf({ ...ok, patient: '../x' }), null);
  });
  it('the record view: text, dosage, status and criticality per kind of record; other resources ignored', () => {
    const lines = recordLinesOf({ resourceType: 'Bundle', entry: [
      { resource: { resourceType: 'AllergyIntolerance', id: 'a1', code: { text: 'Allergy to penicillin (synthetic)' }, criticality: 'high', clinicalStatus: { coding: [{ code: 'active' }] } } },
      { resource: { resourceType: 'MedicationStatement', id: 'm1', medicationCodeableConcept: { coding: [{ display: 'salbutamol' }] }, dosage: [{ text: 'when needed' }], status: 'active' } },
      { resource: { resourceType: 'Observation', id: 'o1' } },
    ] })!;
    assert.deepEqual(lines.map((l) => [l.type, l.text, l.detail, l.status, l.risk]), [
      ['AllergyIntolerance', 'Allergy to penicillin (synthetic)', null, 'active', 'high'],
      ['MedicationStatement', 'salbutamol', 'when needed', 'active', null],
    ]);
    assert.equal(recordLinesOf({ resourceType: 'OperationOutcome' }), null);
  });
  it('the link (finding PR-1): how the account is linked; the eID start is taken only with an http(s) address and a state', () => {
    assert.deepEqual(meOf({ linked: false, syntheticLinks: false, eidLinks: true, link: null }), { linked: false, syntheticLinks: false, eidLinks: true, link: null });
    assert.deepEqual(meOf({ linked: true, eidLinks: true, link: { method: 'eid-simulated', loa: 'high', authenticatedAt: 'a', linkedAt: 'b' } })!.link,
      { method: 'eid-simulated', loa: 'high', authenticatedAt: 'a', linkedAt: 'b', reconfirm: false });
    // Finding R-2: the code key changed since the link was made; only `true` asks the patient to confirm again.
    assert.equal(meOf({ linked: true, eidLinks: true, link: { method: 'eid-simulated', loa: 'high', authenticatedAt: 'a', linkedAt: 'b', reconfirm: true } })!.link!.reconfirm, true);
    assert.equal(meOf({ linked: true, eidLinks: true, link: { method: 'eid-simulated', loa: 'high', authenticatedAt: 'a', linkedAt: 'b', reconfirm: 'yes' } })!.link!.reconfirm, false);
    assert.equal(meOf({ linked: true, link: { method: 'by-post', linkedAt: 'b' } })!.link, null);
    assert.equal(meOf({ linked: true, link: { method: 'synthetic', loa: 'low', linkedAt: 'b' } })!.link!.loa, null);
    assert.equal(meOf({ linked: 'yes' }), null);
    const id = '0b6c3d2e-1f4a-4b5c-8d6e-7f8091a2b3c4';
    const state = 'S'.repeat(43);
    const authorizationUrl = `http://kc.test/realms/sim-national-eid/protocol/openid-connect/auth?client_id=civora-health-eid&state=${state}`;
    assert.deepEqual(eidStartOf({ id, authorizationUrl }), { id, authorizationUrl });
    assert.equal(eidStartOf({ id, authorizationUrl: 'javascript:alert(1)//?state=' + state }), null);
    assert.equal(eidStartOf({ id, authorizationUrl: authorizationUrl.replace(state, 'short') }), null);
    assert.equal(eidStartOf({ id: 'x', authorizationUrl }), null);
    assert.equal(eidStartOf({ id, authorizationUrl: 'not a url' }), null);
  });
  it('the patient look-up (finding PR-2): name and year of birth only, within bounds', () => {
    const identityCheckId = '0b6c3d2e-1f4a-4b5c-8d6e-7f8091a2b3c4';
    const ok = { identityCheckId, name: 'Youssef Synthetic', birthYear: 1971, expiresAt: '2026-12-10T10:10:00.000Z' };
    assert.deepEqual(identityCheckOf(ok), { id: identityCheckId, name: 'Youssef Synthetic', birthYear: 1971, expiresAt: Date.parse(ok.expiresAt) });
    assert.equal(identityCheckOf({ ...ok, birthYear: null })!.birthYear, null);
    assert.equal(identityCheckOf({ ...ok, birthYear: 'old' })!.birthYear, null);
    assert.equal(identityCheckOf({ ...ok, identityCheckId: 'x' }), null);
    assert.equal(identityCheckOf({ ...ok, name: '' }), null);
    assert.equal(identityCheckOf({ ...ok, name: 'n'.repeat(201) }), null);
    assert.equal(identityCheckOf({ ...ok, expiresAt: 'soon' }), null);
  });
  it('every refusal of the bridge maps to a notice of the allow-list, with its text in all three languages', () => {
    for (const code of ['no-linked-record', 'already-linked', 'licence-not-active', 'no-consent', 'types-not-granted', 'justification-required', 'supervisors-only', 'note-required', 'no-mandate-for-health',
      'no-record', 'record-linked-elsewhere', 'eid-rejected', 'eid-unavailable', 'no-such-link-attempt', 'code-and-state-required', 'too-many-link-attempts',
      'identity-check-required', 'identity-check-not-found', 'identity-check-used', 'too-fast', 'not-linked', 'invalid-reason', 'patient-required']) {
      const n = healthNotice(403, { code }, 'x');
      assert.ok(NOTICES[n], `${code} -> ${n}`);
      for (const lang of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[lang][NOTICES[n]!.key], `${lang} ${n}`);
    }
    for (const n of ['healthEidLinked', 'healthEidReconfirmed', 'clinicIdentityShown', 'clinicIdentityCancelled', 'clinicIdentityCheckEnded', 'clinicLinkRemoved', 'clinicLinkNoteRequired', 'clinicNotLinked']) {
      for (const lang of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[lang][NOTICES[n]!.key], `${lang} ${n}`);
    }
    assert.equal(healthNotice(201, {}, 'healthGranted'), 'healthGranted');
    assert.equal(healthNotice(503, undefined, 'x'), 'healthUnavailable');
    assert.equal(healthNotice(418, { code: 'unheard-of' }, 'x'), 'error');
  });
  it('page titles of the health pages', () => {
    assert.equal(titleKeyOf('/ar/health'), 'health.title');
    assert.equal(titleKeyOf('/fr/health/access-log'), 'health.log.title');
    assert.equal(titleKeyOf('/ar/health/privacy'), 'health.privacy.title');
    assert.equal(titleKeyOf('/en/clinic'), 'clinic.title');
    assert.equal(titleKeyOf('/en/clinic/supervision'), 'supervision.title');
  });
});
