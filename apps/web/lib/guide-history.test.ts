import { strict as assert } from 'node:assert';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { createLocalJWKSet, exportJWK, type JWK, jwtVerify, SignJWT, UnsecuredJWT } from 'jose';
import { loadConfig } from './config';
import { conversationOf, conversationValue, newConversation } from './guide';
import { guideAdminCall, GuideConsoleUnavailable, guideHistoryCall, GuideSignInRequired, hasGuideConsole, hasGuideHistory, hasGuideSignIn, sameSignIn } from './guide-admin';
import { historyConversationOf, historyListOf, historyStatusOf, keptInHistory } from './guide-history';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';
import { verifyIdTokenClaims } from './oidc';
import { type DpopKey, MemorySessionStore, type Tokens } from './session';

/** 10b (P10-D8, doc phase-10/13): a signed-in person's history with the Guide, in the citizen app. Synthetic data only. */
const clientPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const readKey = (): string => clientPair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const pair = () => {
  const p = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { key: { privateJwk: p.privateKey.export({ format: 'jwk' }) as JWK, publicJwk: p.publicKey.export({ format: 'jwk' }) as JWK } as DpopKey, pub: p.publicKey };
};
const core = pair();
const guideKey = pair();
const env = { CIVORA_ENV: 'test', APP_ORIGIN: 'http://localhost:3100', OIDC_ISSUER: 'http://localhost:8080/realms/civora-citizens', CORE_URL: 'http://127.0.0.1:3000',
  OIDC_CLIENT_KEY_FILE: '/run/secrets/k.pem', GUIDE_URL: 'http://guide-ai:3300' };
const citizen = loadConfig(env, readKey);
const workspace = loadConfig({ ...env, APP_MODE: 'workspace', OIDC_CLIENT_ID: 'civora-staff-web', OIDC_ISSUER: 'http://localhost:8080/realms/civora-staff' }, readKey);
const idToken = (claims: Record<string, unknown>) => new UnsecuredJWT(claims).encode();
const tokens = (now: number, at: string, id = 'it', accessIn = 300): Tokens => ({ accessToken: at, refreshToken: `r-${at}`, idToken: id, accessExpiresAt: now + accessIn * 1000, refreshExpiresAt: now + 1800_000 });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ID = '0b0f5a3e-8d6c-4f43-9a51-6c1e2b7d9f10';
const MSG = '6f1c2a9b-3e4d-4a5b-8c7d-9e0f1a2b3c4d';

describe('the history in the citizen app only (10b, P10-D8)', () => {
  it('the citizen app with a guide-ai has the history and the Guide sign-in, never the console; the Workspace the reverse', () => {
    assert.deepEqual([hasGuideHistory(citizen), hasGuideConsole(citizen), hasGuideSignIn(citizen)], [true, false, true]);
    assert.deepEqual([hasGuideHistory(workspace), hasGuideConsole(workspace), hasGuideSignIn(workspace)], [false, true, true]);
    const none = loadConfig({ ...env, GUIDE_URL: undefined }, readKey);
    assert.deepEqual([hasGuideHistory(none), hasGuideSignIn(none)], [false, false]);
    assert.equal(citizen.guideClientId, 'civora-guide-web');
  });

  it('the same sign-in: in the citizen app the same Keycloak session (sid), whatever the pairwise subject; in the Workspace the same subject', () => {
    const session = { subject: 'core-subject', tokens: tokens(0, 'at', idToken({ sub: 'core-subject', sid: 'kc-session-1' })) };
    assert.equal(sameSignIn(citizen, session, { subject: 'pairwise-subject', sid: 'kc-session-1' }), true, 'a pairwise subject is expected');
    assert.equal(sameSignIn(citizen, session, { subject: 'core-subject', sid: 'kc-session-2' }), false, 'another Keycloak session: another sign-in');
    assert.equal(sameSignIn(citizen, session, { subject: 'pairwise-subject', sid: null }), false, 'no sid in the Guide token');
    const noSid = { subject: 'core-subject', tokens: tokens(0, 'at', idToken({ sub: 'core-subject' })) };
    assert.equal(sameSignIn(citizen, noSid, { subject: 'pairwise-subject', sid: 'kc-session-1' }), false, 'no sid in the session');
    assert.equal(sameSignIn(citizen, { subject: 's', tokens: tokens(0, 'at', 'not-a-jwt') }, { subject: 'x', sid: 'kc-session-1' }), false);
    assert.equal(sameSignIn(workspace, session, { subject: 'core-subject', sid: 'other' }), true);
    assert.equal(sameSignIn(workspace, session, { subject: 'pairwise-subject', sid: 'kc-session-1' }), false);
  });

  it('the ID token check gives the Keycloak session of the sign-in, and nothing when the token has none', async () => {
    const k = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(k.publicKey)), kid: 'k1', alg: 'ES256' }] });
    const g = { ...citizen, clientId: 'civora-guide-web' };
    const sign = (claims: Record<string, unknown>) => new SignJWT({ nonce: 'n1', typ: 'ID', ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(citizen.issuer).setAudience('civora-guide-web').setSubject('pairwise-1').setIssuedAt().setExpirationTime('5m').sign(k.privateKey);
    assert.deepEqual(await verifyIdTokenClaims(g, await sign({ sid: 'kc-session-1' }), 'n1', jwks), { subject: 'pairwise-1', sid: 'kc-session-1' });
    assert.deepEqual(await verifyIdTokenClaims(g, await sign({}), 'n1', jwks), { subject: 'pairwise-1', sid: null });
    await assert.rejects(verifyIdTokenClaims(g, await sign({ sid: 'kc-session-1' }), 'n2', jwks), /nonce/);
  });
});

describe('calls to guide-ai’s history routes', () => {
  it('the person’s Guide token with its own DPoP key and a proof for this URL, their address for the limits; never a redirect', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('core-subject', tokens(now, 'core-at'), core.key);
    store.update(s.id, { guide: { tokens: tokens(now, 'g-at'), dpop: guideKey.key } });
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => { seen = { url, init }; return json(200, { history: false, since: null, retention_days: 90 }); }) as unknown as typeof fetch;
    const r = await guideHistoryCall(citizen, store, store.get(s.id)!, '/v1/guide/me', { client: '198.51.100.7', correlationId: 'c1' }, f, now);
    assert.deepEqual(r, { status: 200, body: { history: false, since: null, retention_days: 90 } });
    const h = seen!.init.headers as Record<string, string>;
    assert.equal(seen!.url, 'http://guide-ai:3300/v1/guide/me');
    assert.equal(h.authorization, 'DPoP g-at', 'the Guide token, never the core’s');
    assert.equal(h['x-forwarded-for'], '198.51.100.7');
    assert.equal(seen!.init.redirect, 'error');
    const { payload, protectedHeader } = await jwtVerify(h.dpop, guideKey.pub, { typ: 'dpop+jwt' });
    assert.deepEqual([payload.htm, payload.htu, payload.ath], ['GET', 'http://guide-ai:3300/v1/guide/me', createHash('sha256').update('g-at').digest('base64url')]);
    assert.deepEqual(protectedHeader.jwk, guideKey.key.publicJwk);
  });

  it('only the history routes and the start of a conversation; never the admin API, a dot segment or an encoded one', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('core-subject', tokens(now, 'core-at'), core.key);
    store.update(s.id, { guide: { tokens: tokens(now, 'g-at'), dpop: guideKey.key } });
    const f = (async () => json(200, {})) as unknown as typeof fetch;
    for (const ok of ['/v1/guide/me', '/v1/guide/me/history:on', '/v1/guide/me/history:off', '/v1/guide/me/conversations', `/v1/guide/me/conversations/${ID}`, '/v1/guide/conversations']) {
      assert.equal((await guideHistoryCall(citizen, store, store.get(s.id)!, ok, {}, f, now)).status, 200, ok);
    }
    for (const bad of ['/v1/admin/me', '/v1/guide/feedback', `/v1/guide/conversations/${ID}/messages`, '/v1/guide/me/../../admin/me', '/v1/guide/me/history:maybe',
      '/v1/guide/me%2f..%2fadmin', '/v1/guide/me/conversations/', '//evil/v1/guide/me', '/v1/guide/me?x=1']) {
      await assert.rejects(guideHistoryCall(citizen, store, store.get(s.id)!, bad, {}, f, now), /not a guide-ai history path/, bad);
    }
    // The admin call keeps its own paths: a person's route is not an admin one.
    await assert.rejects(guideAdminCall(workspace, store, store.get(s.id)!, '/v1/guide/me', {}, f, now), /not a guide-ai admin path/);
    await assert.rejects(guideHistoryCall(workspace, store, store.get(s.id)!, '/v1/guide/me', {}, f, now), GuideConsoleUnavailable);
  });

  it('without a Guide token, or when guide-ai refuses it, the token is dropped and the page offers to connect the Guide again', async () => {
    const now = 1_000_000;
    const store = new MemorySessionStore({ idleMs: 600_000, maxMs: 3_600_000, now: () => now });
    const s = store.create('core-subject', tokens(now, 'core-at'), core.key);
    const f = (async () => json(401, {})) as unknown as typeof fetch;
    await assert.rejects(guideHistoryCall(citizen, store, store.get(s.id)!, '/v1/guide/me', {}, f, now), GuideSignInRequired);
    store.update(s.id, { guide: { tokens: tokens(now, 'g-at'), dpop: guideKey.key } });
    await assert.rejects(guideHistoryCall(citizen, store, store.get(s.id)!, '/v1/guide/me', {}, f, now), GuideSignInRequired);
    assert.equal(store.get(s.id)!.guide, undefined, 'the refused token is no longer in the session');
    assert.equal(store.get(s.id)!.tokens.accessToken, 'core-at', 'the core’s tokens are untouched');
  });
});

describe('what guide-ai answers, checked before a page shows it', () => {
  it('the history’s state', () => {
    assert.deepEqual(historyStatusOf({ history: false, since: null, retention_days: 90 }), { on: false, since: null, retentionDays: 90 });
    assert.deepEqual(historyStatusOf({ history: true, since: '2027-01-01T10:00:00.000Z', retention_days: 90 }), { on: true, since: '2027-01-01T10:00:00.000Z', retentionDays: 90 });
    for (const bad of [null, [], {}, { history: 'yes', since: null, retention_days: 90 }, { history: true, since: null, retention_days: 90 },
      { history: false, since: '2027-01-01T10:00:00Z', retention_days: 90 }, { history: true, since: 'soon', retention_days: 90 }, { history: false, since: null, retention_days: 0 },
      { history: false, since: null, retention_days: 1.5 }]) assert.equal(historyStatusOf(bad), null, JSON.stringify(bad));
  });

  it('the list of conversations, and one conversation with its exchanges', () => {
    const item = { conversation_id: ID, created_at: '2027-01-01T10:00:00.000Z', expires_at: '2027-04-01T10:00:00.000Z', messages: 2, first_question: 'Quels documents ?' };
    assert.deepEqual(historyListOf({ retention_days: 90, conversations: [item] }), [{ id: ID, createdAt: item.created_at, expiresAt: item.expires_at, messages: 2, firstQuestion: 'Quels documents ?', kind: 'question' }]);
    // 10b part b (P10-D9): an explained notice kept in the history is its own kind; an unknown kind is not shown.
    assert.equal(historyListOf({ conversations: [{ ...item, kind: 'notice' }] })?.[0]?.kind, 'notice');
    assert.equal(historyListOf({ conversations: [{ ...item, kind: 'question' }] })?.[0]?.kind, 'question');
    assert.equal(historyListOf({ conversations: [{ ...item, kind: 'letter' }] }), null);
    assert.deepEqual(historyListOf({ conversations: [] }), []);
    assert.deepEqual(historyListOf({ conversations: [{ ...item, first_question: null, messages: 0 }] })?.[0]?.firstQuestion, null);
    for (const bad of [{}, { conversations: [{ ...item, conversation_id: 'x' }] }, { conversations: [{ ...item, messages: -1 }] }, { conversations: [{ ...item, first_question: 'x'.repeat(201) }] },
      { conversations: [{ ...item, created_at: 'yesterday' }] }]) assert.equal(historyListOf(bad), null, JSON.stringify(bad));
    const answered = { message_id: MSG, position: 0, question: 'Quels documents pour [national-id] ?', outcome: 'answered', refusal: null, answer: 'Les documents : …',
      procedures: ['TN-JUS-001'], citations: [], draft: true, created_at: '2027-01-01T10:00:01.000Z' };
    const refused = { ...answered, message_id: ID, position: 1, outcome: 'refused', refusal: 'legal-advice', answer: null, procedures: [] };
    const c = historyConversationOf({ conversation: item, messages: [answered, refused] });
    assert.deepEqual(c?.exchanges.map((e) => [e.position, e.answered, e.answer, e.procedures, e.draft]), [[0, true, 'Les documents : …', ['TN-JUS-001'], true], [1, false, null, [], true]]);
    for (const bad of [{ ...answered, answer: null }, { ...answered, outcome: 'maybe' }, { ...answered, procedures: ['<script>'] }, { ...answered, message_id: '1' },
      { ...answered, question: 'x'.repeat(1201) }, { ...answered, draft: 'no' }]) assert.equal(historyConversationOf({ conversation: item, messages: [bad] }), null, JSON.stringify(bad));
    assert.equal(historyConversationOf({ conversation: { ...item, conversation_id: 'x' }, messages: [] }), null);
    // A kept notice may be up to guide-ai's 6,000 characters; a question still no more than 1,200.
    const notice = { ...answered, kind: 'notice', question: 'Madame [name], veuillez fournir… '.padEnd(5000, 'x') };
    const n = historyConversationOf({ conversation: { ...item, kind: 'notice', messages: 1 }, messages: [notice] });
    assert.deepEqual(n?.exchanges.map((e) => [e.kind, e.question.length]), [['notice', 5000]]);
    assert.equal(n?.item.kind, 'notice');
    for (const bad of [{ ...notice, question: 'x'.repeat(6001) }, { ...notice, kind: 'question' }, { ...notice, kind: 'other' }]) {
      assert.equal(historyConversationOf({ conversation: item, messages: [bad] }), null, String(bad.kind));
    }
  });

  it('a kept conversation is remembered in its cookie; a cookie of before 10b is read as it was', () => {
    const now = Date.parse('2027-01-01T10:00:00Z');
    const kept = newConversation({ conversation_id: ID, token: 'a'.repeat(43), expires_at: '2027-04-01T10:00:00Z', in_history: true }, now)!;
    assert.equal(kept.kept, true);
    assert.equal(keptInHistory({ in_history: true }), true);
    assert.equal(keptInHistory({ in_history: 'true' }), false);
    assert.equal(conversationValue(kept), `${ID}.${'a'.repeat(43)}.${Math.floor(Date.parse('2027-04-01T10:00:00Z') / 1000)}.h`);
    assert.equal(conversationOf(conversationValue(kept), now)?.kept, true);
    const anon = newConversation({ conversation_id: ID, token: 'a'.repeat(43), expires_at: '2027-01-31T10:00:00Z', in_history: false }, now)!;
    assert.equal(anon.kept, undefined);
    assert.equal(conversationOf(conversationValue(anon), now)?.kept, undefined);
    assert.equal(conversationOf(`${conversationValue(anon)}.x`, now), null);
  });

  it('every history text in the three languages, and the notices it uses', () => {
    for (const lang of ['ar', 'fr', 'en'] as const) {
      for (const k of ['gh.title', 'gh.on', 'gh.off', 'gh.confirmOff', 'gh.kept', 'gh.manage', 'gh.readOnly']) assert.equal(typeof CATALOGUES[lang][k], 'string', `${lang} ${k}`);
      assert.match(CATALOGUES[lang]['gh.on'] as string, /\{days\}/);
    }
    for (const n of ['guideHistorySignInFailed', 'guideHistoryOtherAccount', 'guideHistoryOn', 'guideHistoryOff', 'guideHistoryDeleted', 'guideHistoryNotFound',
      'guideHistoryConfirm', 'guideHistoryUnavailable', 'guideHistoryBusy']) assert.ok(NOTICES[n] && typeof CATALOGUES.en[NOTICES[n]!.key] === 'string', n);
  });
});
