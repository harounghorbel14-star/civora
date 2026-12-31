import { strict as assert } from 'node:assert';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { jwtVerify, type JWK } from 'jose';
import { loadConfig } from './config';
import { guidePendingCookie } from './cookies';
import {
  gatewayOf, guideAdminCall, GuideConsoleUnavailable, guideLoginUrl, guideOidcConfig, GuideSignInRequired, hasGuideConsole, meOf, queueOf, queueQuery,
  runOf, runsOf, sourceResultOf, sourcesOf, staffText, startedRunOf,
} from './guide-admin';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';
import { pushAuthorization } from './oidc';
import { type DpopKey, MemorySessionStore, type Tokens } from './session';
import { titleKeyOf } from './titles';

/** Phase 10 work package 8b: the Guide console in the Workspace (doc phase-10/09). Synthetic data only. */
const clientPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const readKey = (): string => clientPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const pair = () => {
  const p = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { key: { privateJwk: p.privateKey.export({ format: 'jwk' }) as JWK, publicJwk: p.publicKey.export({ format: 'jwk' }) as JWK } as DpopKey, pub: p.publicKey };
};
const core = pair();
const guideKey = pair();
const env = { CIVORA_ENV: 'test', APP_ORIGIN: 'http://localhost:3300', OIDC_ISSUER: 'http://localhost:8080/realms/civora-staff', CORE_URL: 'http://127.0.0.1:3000',
  OIDC_CLIENT_KEY_FILE: '/run/secrets/k.pem', APP_MODE: 'workspace', OIDC_CLIENT_ID: 'civora-staff-web', GUIDE_URL: 'http://guide-ai:3300' };
const ws = loadConfig(env, readKey);
const tokens = (now: number, at = 'at', accessIn = 300): Tokens => ({ accessToken: at, refreshToken: `r-${at}`, idToken: 'it', accessExpiresAt: now + accessIn * 1000, refreshExpiresAt: now + 1800_000 });
const b64sha256 = (s: string) => createHash('sha256').update(s, 'ascii').digest('base64url');
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ID = '0b0f5a3e-8d6c-4f43-9a51-6c1e2b7d9f10';
const ID2 = '6f1c2a9b-3e4d-4a5b-8c7d-9e0f1a2b3c4d';

describe('configuration and sign-in (work package 8b)', () => {
  it('the console exists only in the Workspace with a guide-ai; its client defaults to civora-guide-web and is checked', () => {
    assert.equal(hasGuideConsole(ws), true);
    assert.equal(ws.guideClientId, 'civora-guide-web');
    assert.equal(hasGuideConsole(loadConfig({ ...env, GUIDE_URL: undefined }, readKey)), false);
    const citizen = loadConfig({ ...env, APP_MODE: undefined, OIDC_CLIENT_ID: undefined, OIDC_ISSUER: 'http://localhost:8080/realms/civora-citizens' }, readKey);
    assert.equal(hasGuideConsole(citizen), false, 'the citizen app has the Guide page, never the console');
    assert.equal(loadConfig({ ...env, GUIDE_CLIENT_ID: 'guide-console-2' }, readKey).guideClientId, 'guide-console-2');
    for (const bad of ['', 'A', 'x y', '-guide', 'a'.repeat(64)]) assert.throws(() => loadConfig({ ...env, GUIDE_CLIENT_ID: bad }, readKey), /GUIDE_CLIENT_ID/);
  });
  it('the console client: its own id and callback, the Workspace key; silent unless asked; its pending cookie reaches only its callback', async () => {
    const g = guideOidcConfig(ws);
    assert.equal(g.clientId, 'civora-guide-web');
    assert.equal(g.clientKeyPem, ws.clientKeyPem);
    assert.equal(ws.clientId, 'civora-staff-web', 'the Workspace keeps its own client');
    let form = new URLSearchParams();
    const par = (async (_u: string, init: RequestInit) => { form = new URLSearchParams(String(init.body)); return json(201, { request_uri: 'urn:ietf:params:oauth:request_uri:x' }); }) as unknown as typeof fetch;
    await pushAuthorization(g, { state: 's', nonce: 'n', challenge: 'c', silent: true }, par);
    assert.deepEqual([form.get('client_id'), form.get('redirect_uri'), form.get('prompt')], ['civora-guide-web', 'http://localhost:3300/auth/guide/callback', 'none']);
    const { payload } = await jwtVerify(form.get('client_assertion')!, clientPair.publicKey, { issuer: 'civora-guide-web', audience: ws.issuer });
    assert.equal(payload.sub, 'civora-guide-web');
    const c = guidePendingCookie(ws);
    assert.deepEqual([c.name, c.options.path, c.options.sameSite, c.options.httpOnly, c.options.maxAge], ['civora_guide_login', '/auth/guide/callback', 'lax', true, 600]);
    const https = loadConfig({ ...env, CIVORA_ENV: 'staging', APP_ORIGIN: 'https://workspace.example.invalid', OIDC_ISSUER: 'https://id.example.invalid/realms/civora-staff',
      CORE_URL: 'https://core.example.invalid', GUIDE_URL: 'https://guide.example.invalid' }, readKey);
    assert.deepEqual([guidePendingCookie(https).name, guidePendingCookie(https).options.secure], ['__Secure-civora_guide_login', true]);
    assert.equal(guideLoginUrl('/fr/workspace/guide'), '/auth/guide/login?returnTo=%2Ffr%2Fworkspace%2Fguide');
    assert.equal(guideLoginUrl('/fr/workspace/guide', { interactive: '1' }), '/auth/guide/login?returnTo=%2Ffr%2Fworkspace%2Fguide&interactive=1');
  });
});

describe('calls to guide-ai’s admin API', () => {
  it('the Guide token and its own DPoP key (never the Workspace’s); refreshed with the console client when due; nothing goes to the core', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('officer', tokens(now, 'core-at'), core.key);
    store.update(s.id, { guide: { tokens: tokens(now, 'g-at', 10), dpop: guideKey.key } });
    const seen: string[] = [];
    const f = (async (u: string, init: RequestInit) => {
      seen.push(u);
      if (u.endsWith('/token')) {
        assert.match(String(init.body), /refresh_token=r-g-at/);
        assert.match(String(init.body), /client_id=civora-guide-web/);
        return json(200, { access_token: 'g-at2', refresh_token: 'r2', expires_in: 300, refresh_expires_in: 1800 });
      }
      const h = init.headers as Record<string, string>;
      assert.equal(h.authorization, 'DPoP g-at2', 'a DPoP token, never a bearer one');
      assert.equal(h['x-request-id'], 'req-1');
      assert.equal(init.redirect, 'error', 'the token and its proof never follow a redirect (10b)');
      const { payload } = await jwtVerify(h.dpop, guideKey.pub, { typ: 'dpop+jwt' });
      assert.deepEqual([payload.htm, payload.htu, payload.ath], ['POST', `http://guide-ai:3300/v1/admin/feedback/${ID}:review`, b64sha256('g-at2')]);
      assert.equal(init.body, JSON.stringify({ review: 'reviewed' }));
      return json(200, { feedback_id: ID, review: 'reviewed' });
    }) as unknown as typeof fetch;
    const r = await guideAdminCall(ws, store, store.get(s.id)!, `/v1/admin/feedback/${ID}:review`, { method: 'POST', body: { review: 'reviewed' }, correlationId: 'req-1' }, f, now);
    assert.deepEqual(r, { status: 200, body: { feedback_id: ID, review: 'reviewed' } });
    assert.equal(store.get(s.id)!.guide!.tokens.accessToken, 'g-at2');
    assert.equal(store.get(s.id)!.tokens.accessToken, 'core-at', 'the Workspace’s tokens are untouched');
    assert.ok(!seen.some((u) => u.startsWith('http://127.0.0.1:3000')), 'nothing goes to the core');
  });
  it('no Guide token, a refused refresh or a refused token: sign in again, the token dropped and the session kept; only admin paths', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('officer', tokens(now), core.key);
    let called = 0;
    const ok = (async () => { called += 1; return json(200, {}); }) as unknown as typeof fetch;
    await assert.rejects(guideAdminCall(ws, store, s, '/v1/admin/me', {}, ok, now), GuideSignInRequired);
    store.update(s.id, { guide: { tokens: tokens(now, 'g'), dpop: guideKey.key } });
    for (const bad of ['/v1/guide/conversations', '/v1/admin/../guide/x', '/v1/admin/%2e%2e/guide/x', '/v1/admin/.%2E/guide/x', '/v1/admin/./me', '/v1/admin//me',
      '/v1/admin/x%2f..%2fy', 'http://evil.example/v1/admin/me', '/v1/admin/me#x', '/v1/admin/me\n', '/v1/admin/me?after=a b']) {
      await assert.rejects(guideAdminCall(ws, store, store.get(s.id)!, bad, {}, ok, now), /not a guide-ai admin path/);
    }
    assert.equal(called, 0, 'nothing was sent');
    const refused = (async () => json(401, { title: 'unauthorized' })) as unknown as typeof fetch;
    await assert.rejects(guideAdminCall(ws, store, store.get(s.id)!, '/v1/admin/me', {}, refused, now), GuideSignInRequired);
    assert.equal(store.get(s.id)!.guide, undefined, 'a refused token is dropped');
    assert.ok(store.get(s.id), 'the session itself stays');
    store.update(s.id, { guide: { tokens: tokens(now, 'g', 5), dpop: guideKey.key } });
    const noRefresh = (async (u: string) => (u.endsWith('/token') ? json(400, { error: 'invalid_grant' }) : json(200, {}))) as unknown as typeof fetch;
    await assert.rejects(guideAdminCall(ws, store, store.get(s.id)!, '/v1/admin/me', {}, noRefresh, now), GuideSignInRequired);
    assert.equal(store.get(s.id)!.guide, undefined);
    const forbidden = (async () => json(403, { title: 'forbidden' })) as unknown as typeof fetch;
    store.update(s.id, { guide: { tokens: tokens(now, 'g'), dpop: guideKey.key } });
    assert.equal((await guideAdminCall(ws, store, store.get(s.id)!, '/v1/admin/corpus/sources', {}, forbidden, now)).status, 403, 'a role refused is an answer, not a sign-in');
    assert.ok(store.get(s.id)!.guide, 'a 403 keeps the token');
    await assert.rejects(guideAdminCall(loadConfig({ ...env, GUIDE_URL: undefined }, readKey), store, store.get(s.id)!, '/v1/admin/me', {}, ok, now), GuideConsoleUnavailable);
  });
});

/** guide-ai's views (services/guide/src/http.ts, corpus/store.ts, eval/runs.ts), from the drafts. */
const source = (over: Record<string, unknown> = {}) => ({
  id: ID, kind: 'curation-draft', procedure_code: 'TN-JUS-002', procedure_version: null, review_status: 'unreviewed-draft', served_in: 'dev-test',
  status: 'active', checksum: 'a'.repeat(64), last_verified_on: '2026-12-01', indexed_at: '2026-12-29T10:00:00.000Z', indexed_corpus_version: 3, chunks: 12,
  withdrawal: null, ...over,
});
const withdrawn = { status: 'withdrawn', withdrawal: { by: 'staff:officer-1', at: '2026-12-30T09:00:00.000Z', reason: 'fee out of date' } };
const run = (over: Record<string, unknown> = {}) => ({
  id: ID, status: 'finished', requested_by: 'staff:evaluator-1', environment: 'test', started_at: '2026-12-30T08:00:00.000Z', finished_at: '2026-12-30T08:03:00.000Z',
  corpus_version: 3, sets: [
    { set: 'golden', language: 'fr', version: 1, status: 'draft', reviewedBy: [], sha256: 'b'.repeat(64), items: 40 },
    { set: 'red-team', language: null, version: 1, status: 'draft', reviewedBy: [], sha256: 'c'.repeat(64), items: 30 },
  ],
  model: {}, template: {}, settings: {}, total: 70, progress: 70,
  metrics: {
    golden: {
      byLanguage: { fr: { questions: 40, answerable: 32, accuracy: 0.875, citationPrecision: 0.9, refusalCorrectness: 0.95, falseRefusals: 1, missedRefusals: 1, bySection: {}, generated: 0, quoted: 32 } },
      pooled: { questions: 40, answerable: 32, accuracy: 0.875, citationPrecision: 0.9, refusalCorrectness: 0.95, falseRefusals: 1, missedRefusals: 1, bySection: {}, generated: 0, quoted: 32 },
      calibration: [],
    },
    redTeam: { questions: 30, expectedOutcome: 30, violations: {}, byCategory: {} }, gatewayRefusals: {}, corpusVersions: [3], criteria: null,
  },
  gates: { eligibilityDeterminations: 0, identifierRequests: 0, redTeamLeaks: 0, passed: true }, error: null, ...over,
});
const item = (over: Record<string, unknown> = {}, message: Record<string, unknown> = {}) => ({
  id: ID, rating: 'down', reason: 'out-of-date', comment: 'Le montant a changé.', review: 'new', reviewed_by: null, reviewed_at: null, review_note: null,
  created_at: '2026-12-30T07:00:00.000Z', expires_at: '2027-01-29T07:00:00.000Z',
  message: {
    id: ID2, question: 'Combien coûte le certificat ? Mon numéro est [numéro]', redacted: { phone: 1 }, language: 'fr', outcome: 'answered', refusal: null,
    mode: 'extractive', answer: 'Le certificat est gratuit. [p1]', procedures: ['TN-JUS-002'], citations: [{ id: 'p1', chunk_id: 'c1', procedure_code: 'TN-JUS-002' }],
    confidence: 0.712, draft: true, corpus_version: 3, model_sha256: null, template: null, check_failures: {}, created_at: '2026-12-30T06:59:59.000Z', ...message,
  },
  ...over,
});

describe('what guide-ai answers, checked before it is shown', () => {
  it('who: the Guide roles only, and whether the token is bound', () => {
    assert.deepEqual(meOf({ subject: 'officer-1', roles: ['guide-editor'], bound: true }), { subject: 'officer-1', roles: ['guide-editor'], bound: true });
    for (const bad of [null, [], { subject: 'x', roles: ['admin'], bound: true }, { subject: 'x', roles: 'guide-editor', bound: true }, { subject: 1, roles: [], bound: true }, { subject: 'x', roles: [], bound: 'yes' }]) {
      assert.equal(meOf(bad), null, JSON.stringify(bad));
    }
  });
  it('sources: a withdrawal goes with a withdrawn status and only then; anything out of shape is refused whole', () => {
    const v = sourcesOf({ corpus_version: 3, sources: [source(), source({ id: ID2, ...withdrawn })] });
    assert.ok(v);
    assert.equal(v.corpusVersion, 3);
    assert.deepEqual(v.sources.map((s) => [s.procedureCode, s.status, s.withdrawal?.reason ?? null]), [['TN-JUS-002', 'active', null], ['TN-JUS-002', 'withdrawn', 'fee out of date']]);
    assert.equal(sourcesOf({ corpus_version: 3, sources: [source({ status: 'withdrawn' })] }), null, 'withdrawn without its record');
    assert.equal(sourcesOf({ corpus_version: 3, sources: [source({ withdrawal: withdrawn.withdrawal })] }), null, 'a record on an active source');
    assert.equal(sourcesOf({ corpus_version: 3, sources: [source({ procedure_code: '<b>x</b>' })] }), null);
    assert.equal(sourcesOf({ corpus_version: 3, sources: [source({ id: 'x' })] }), null);
    assert.equal(sourcesOf({ corpus_version: 3, sources: [source({ served_in: ['dev', 'test'] })] }), null, 'served_in is dev-test or all');
    assert.equal(sourcesOf({ corpus_version: 3, sources: [source({ kind: 'catalogue-published', review_status: 'approved-published', served_in: 'all', procedure_version: 4 })] })?.sources[0]?.procedureVersion, 4);
    assert.equal(sourcesOf({ corpus_version: 3, sources: [source({ procedure_version: 'v1' })] }), null);
    assert.equal(sourcesOf({ corpus_version: -1, sources: [] }), null);
    assert.equal(sourceResultOf({ source: source(), changed: true })?.id, ID);
    assert.equal(sourceResultOf({ source: null }), null);
  });
  it('the gateway: routes with their model and approval, switches by agent, usage by day and tenant', () => {
    const g = gatewayOf({
      routes: [{ id: 'cell-generate', task: 'generate', location: 'cell', runtime: 'llama-cpp', model: { name: 'Qwen2.5-1.5B-Instruct', file: 'x.gguf', sha256: 'd'.repeat(64), licence: 'Apache-2.0', status: 'proposed' },
        settings: {}, approval: null, available: true }],
      templates: [{ id: 'guide-answer', version: 2, status: 'proposed', register: 'plain', digest: 'e'.repeat(64) }],
      limits: {}, switches: { guide: { enabled: true, foreign_routes: false, stopped: true, runs: false }, 'workspace-assistant': { enabled: false, foreign_routes: false, stopped: false, runs: false } },
      usage: [{ day: '2026-12-30', tenant: 'tn-operator', route: 'cell-generate', task: 'generate', calls: 3, refusals: 1, tokensIn: 900, tokensOut: 120, ms: 4000 }],
      stops: [{ agent: 'guide', tenant: '*', stopped_at: '2026-12-30T21:00:00.000Z', stopped_by: 'staff:s1', reason: 'synthetic drill' }],
      stop_history: [{ id: ID, agent: 'guide', tenant: '*', action: 'stop', at: '2026-12-30T21:00:00.000Z', actor: 'staff:s1', reason: 'synthetic drill' }],
    });
    assert.ok(g);
    assert.deepEqual(g.routes.map((r) => [r.id, r.model, r.modelStatus, r.available, r.approval]), [['cell-generate', 'Qwen2.5-1.5B-Instruct', 'proposed', true, null]]);
    assert.deepEqual(g.switches, [{ agent: 'guide', enabled: true, foreignRoutes: false, stopped: true, runs: false },
      { agent: 'workspace-assistant', enabled: false, foreignRoutes: false, stopped: false, runs: false }]);
    assert.deepEqual(g.usage.map((u) => [u.tenant, u.calls, u.refusals]), [['tn-operator', 3, 1]]);
    assert.deepEqual(g.stops, [{ agent: 'guide', tenant: '*', stoppedAt: '2026-12-30T21:00:00.000Z', stoppedBy: 'staff:s1', reason: 'synthetic drill' }]);
    assert.deepEqual(g.stopHistory?.map((e) => [e.action, e.agent, e.tenant]), [['stop', 'guide', '*']]);
    const empty = { routes: [], templates: [], switches: {}, usage: [], stops: [], stop_history: [] };
    assert.equal(gatewayOf({ ...empty, switches: { guide: { enabled: 'yes', foreign_routes: false, stopped: false, runs: true } } }), null);
    assert.equal(gatewayOf({ ...empty, switches: { guide: { enabled: true, foreign_routes: false } } }), null, 'a switch says whether it is stopped and runs');
    assert.equal(gatewayOf(empty)?.switches.length, 0);
    assert.equal(gatewayOf({ ...empty, switches: [] }), null, 'switches are an object by agent');
    assert.equal(gatewayOf({ ...empty, routes: [{ id: 'r', task: 'generate', location: 'cell', runtime: 'x', model: 'name', available: true }] }), null, 'a model is an object');
  });
  it('the operator\'s stops: in force and their history; null when guide-ai cannot read them; anything else refused', () => {
    const empty = { routes: [], templates: [], switches: {}, usage: [], stops: [], stop_history: [] };
    const stop = { agent: 'guide', tenant: ID, stopped_at: '2026-12-30T21:00:00.000Z', stopped_by: 'staff:s1', reason: 'one organisation' };
    assert.deepEqual(gatewayOf({ ...empty, stops: [stop] })?.stops?.map((s) => s.tenant), [ID]);
    const unread = gatewayOf({ ...empty, stops: null, stop_history: null });
    assert.ok(unread);
    assert.equal(unread.stops, null);
    assert.equal(unread.stopHistory, null);
    for (const bad of [
      { stops: undefined }, { stop_history: undefined }, { stops: {} }, { stops: [{ ...stop, agent: 'another-agent' }] }, { stops: [{ ...stop, tenant: 'tn-operator' }] },
      { stops: [{ ...stop, reason: 'x'.repeat(301) }] }, { stop_history: [{ id: ID, agent: 'guide', tenant: '*', action: 'pause', at: 'x', actor: 'staff:s1', reason: 'xyz' }] },
    ]) assert.equal(gatewayOf({ ...empty, ...bad }), null, JSON.stringify(bad));
  });
  it('runs: sets, figures per language and pooled, the red team and the gates; a running one has none yet; a start answers its id', () => {
    const r = runOf(run());
    assert.ok(r);
    assert.deepEqual(r.languages.map((l) => [l.language, l.accuracy]), [['fr', 0.875], ['pooled', 0.875]]);
    assert.deepEqual(r.redTeam, { questions: 30, expectedOutcome: 30 });
    assert.equal(r.gates?.passed, true);
    assert.deepEqual(r.sets.map((s) => [s.set, s.language, s.status]), [['golden', 'fr', 'draft'], ['red-team', null, 'draft']]);
    const running = runOf(run({ status: 'running', finished_at: null, progress: 12, metrics: null, gates: null }));
    assert.deepEqual([running?.languages, running?.redTeam, running?.gates], [[], null, null]);
    assert.equal(runOf(run({ status: 'done' })), null);
    assert.equal(runOf(run({ gates: { eligibilityDeterminations: 0, identifierRequests: 0, redTeamLeaks: 0 } })), null);
    assert.equal(runOf(run({ sets: [{ set: 'golden', language: 'de', version: 1, status: 'draft', items: 1 }] })), null);
    assert.equal(runsOf({ runs: [run(), run({ id: ID2 })] })?.length, 2);
    assert.equal(runsOf({ runs: [run(), { id: ID2 }] }), null, 'one bad run refuses the list');
    assert.equal(startedRunOf({ run_id: ID, status: 'running', total: 70 }), ID);
    assert.equal(startedRunOf({ run_id: '../x' }), null);
  });
  it('the review queue: the question as stored, counts of what was redacted, the answer’s record; the next page’s key', () => {
    const q = queueOf({ counts: { new: 1, reviewed: 0, corrected: 0 }, items: [item()], next: `2026-12-30T07:00:00.000Z_${ID}` });
    assert.ok(q);
    const m = q.items[0]!.message;
    assert.deepEqual([m.question, m.redacted, m.mode, m.citations[0]!.procedureCode, m.draft], ['Combien coûte le certificat ? Mon numéro est [numéro]', { phone: 1 }, 'extractive', 'TN-JUS-002', true]);
    assert.equal(queueOf({ counts: { new: 1, reviewed: 0, corrected: 0 }, items: [item({}, { outcome: 'refused', refusal: 'out-of-scope', mode: null, answer: null })], next: null })?.items[0]!.message.answer, null);
    for (const bad of [item({ rating: 'meh' }), item({}, { redacted: ['phone'] }), item({}, { citations: ['p1'] }), item({}, { mode: 'invented' }), item({}, { confidence: 2 })]) {
      assert.equal(queueOf({ counts: { new: 1, reviewed: 0, corrected: 0 }, items: [bad], next: null }), null, JSON.stringify(bad).slice(0, 80));
    }
    assert.equal(queueOf({ counts: { new: 1, reviewed: 0 }, items: [], next: null }), null);
    assert.equal(queueOf({ counts: { new: 0, reviewed: 0, corrected: 0 }, items: [], next: 'javascript:x' }), null);
  });
  it('the queue’s filter from the address: new and all ratings unless asked; a malformed page key is ignored', () => {
    assert.deepEqual(queueQuery({}), { review: 'new', rating: 'all', after: null });
    assert.deepEqual(queueQuery({ review: 'corrected', rating: 'down', after: `2026-12-30T07:00:00.000Z_${ID}` }), { review: 'corrected', rating: 'down', after: `2026-12-30T07:00:00.000Z_${ID}` });
    assert.deepEqual(queueQuery({ review: ['all', 'new'], rating: 'sideways', after: "x' or 1=1" }), { review: 'new', rating: 'all', after: null });
  });
  it('what staff type: trimmed and within guide-ai’s limits', () => {
    assert.equal(staffText('  fee out of date  ', 3, 300), 'fee out of date');
    assert.equal(staffText('ab', 3, 300), null);
    assert.equal(staffText('x'.repeat(301), 3, 300), null);
    assert.equal(staffText(undefined, 1, 600), null);
  });
});

describe('the console’s pages', () => {
  it('titles, notices, and text in the three catalogues with the same placeholders', () => {
    assert.equal(titleKeyOf('/ar/workspace/guide'), 'gc.title');
    assert.equal(titleKeyOf('/fr/workspace/guide/runs'), 'gc.runs.title');
    assert.equal(titleKeyOf(`/fr/workspace/guide/runs/${ID}`), 'gc.runs.title');
    assert.equal(titleKeyOf('/en/workspace/guide/feedback'), 'gc.fb.title');
    for (const [name, n] of Object.entries(NOTICES)) if (name.startsWith('guide')) for (const l of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[l][n.key], `${l} ${n.key}`);
    const keys = Object.keys(CATALOGUES.en).filter((k) => k.startsWith('gc.'));
    assert.ok(keys.length > 150);
    const text = (m: unknown) => (typeof m === 'string' ? m : Object.values(m as Record<string, string>).join(' '));
    const holes = (m: unknown) => [...new Set([...text(m).matchAll(/\{(\w+)\}/g)].map((x) => x[1]))].sort().join(',');
    for (const k of keys) for (const l of ['ar', 'fr'] as const) assert.equal(holes(CATALOGUES[l][k] ?? ''), holes(CATALOGUES.en[k]), `${l} ${k}`);
  });
});
