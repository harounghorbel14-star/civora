import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { Guide } from './answer/guide';
import { CitizenVerifier } from './auth/citizen';
import type { StaffVerifier } from './auth/staff';
import { CorpusPipeline } from './corpus/pipeline';
import { CorpusStore } from './corpus/store';
import { dropDatabase, freshGuideDatabase, freshStoreDatabase, migrate, migrateStore, testGateway, unusedGuide } from './db.test.helper';
import { createGuideServer } from './http';
import { Metrics } from './metrics';
import { Retriever } from './retrieval/retriever';
import { guideStoreAfterRestore } from './store/after-restore';
import { AgentStops, ALL_TENANTS } from './store/agent-stops';
import { GuideStore, HISTORY_DAYS } from './store/guide-store';

/**
 * The opt-in history (10b, P10-D8, P10-DB6; doc phase-10/13) on real PostgreSQL: a signed-in person's token from the
 * citizens realm, bound to a key, and every way it can be wrong; the history off by default, on, read, one conversation
 * deleted, then off, which deletes the rest; one person never reaching another's; the purge; the per-person limit.
 */
const adminUrl = process.env.GUIDE_TEST_DATABASE_URL;
if (process.env.CIVORA_GUIDE_DB_TESTS === 'required' && !adminUrl) throw new Error('CIVORA_GUIDE_DB_TESTS=required but GUIDE_TEST_DATABASE_URL is not set');
const DRAFTS = resolve(__dirname, '..', '..', '..', '..', 'content', 'tn', 'curation');
const CITIZENS = 'http://kc.test/realms/civora-citizens';
const STAFF = 'http://kc.test/realms/civora-staff';
const OPERATOR = randomUUID();
// Synthetic: an identity number starting 99 and a made-up name, never a real person's.
const SYNTHETIC_CIN = '99000418';
const QUESTION = `Je m'appelle Synthetic Person, ma CIN ${SYNTHETIC_CIN} : quels documents pour l'aide judiciaire ?`;
// Pairwise subjects, as Keycloak's SHA-256 pairwise mapper gives them (UUID-shaped).
const ALICE = 'f3d1c2b4-8a6e-3f10-9c2d-5e4f3a2b1c0d';
const BOB = '0a1b2c3d-4e5f-3a6b-8c7d-9e0f1a2b3c4d';

describe('the opt-in history on PostgreSQL (10b, P10-D8, P10-DB6)', { skip: !adminUrl && 'GUIDE_TEST_DATABASE_URL is not set' }, () => {
  const names: string[] = [];
  const servers: Server[] = [];
  let corpusOwner: Client;
  let storeOwner: Client;
  let corpusPool: Pool;
  let storePool: Pool;
  let base = '';
  let plain = '';
  let realmKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let dpopKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let dpopJwk: JWK;
  let jkt = '';
  let metrics: Metrics;

  /** A token as the citizens realm issues it to the web app's Guide client: audience civora-guide, bound to the key. */
  const token = (sub: string, over: Record<string, unknown> = {}, iss = CITIZENS, aud: string | string[] = 'civora-guide') =>
    new SignJWT({ typ: 'DPoP', azp: 'civora-guide-web', cnf: { jkt }, ...over }).setProtectedHeader({ alg: 'ES256', kid: 'c1' })
      .setIssuer(iss).setAudience(aud).setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(realmKey.privateKey);
  async function proof(method: string, url: string, t: string, over: Record<string, unknown> = {}): Promise<string> {
    return new SignJWT({ htm: method, htu: url, ath: createHash('sha256').update(t, 'ascii').digest('base64url'), jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000), ...over }).setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: dpopJwk }).sign(dpopKey.privateKey);
  }
  async function call(method: string, path: string, t: string | null, opts: { body?: unknown; proof?: string | null; scheme?: string; at?: string } = {}) {
    const url = `${opts.at ?? base}${path}`;
    const headers: Record<string, string> = {};
    if (t) {
      headers.authorization = `${opts.scheme ?? 'DPoP'} ${t}`;
      const p = opts.proof === undefined ? await proof(method, url, t) : opts.proof;
      if (p) headers.dpop = p;
    }
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
  }
  async function ask(conversation: { conversation_id: string; token: string }, text: string) {
    const r = await fetch(`${base}/v1/guide/conversations/${conversation.conversation_id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${conversation.token}` }, body: JSON.stringify({ text }) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  }
  const owned = async (sub: string) => Number((await storeOwner.query('SELECT count(*) AS n FROM guide_store.conversation WHERE owner = $1', [sub])).rows[0].n);

  async function serve(withCitizens: boolean): Promise<string> {
    const store = new CorpusStore(corpusPool);
    const retriever = new Retriever(corpusPool, 'test');
    const stops = new AgentStops(storePool);
    const gateway = testGateway(stops);
    const jwks = { keys: [{ ...(await exportJWK(realmKey.publicKey)), kid: 'c1', alg: 'ES256' }] };
    const server = createGuideServer({
      store, pipeline: new CorpusPipeline(store, 'test', null, DRAFTS), retriever, gateway, operatorTenant: OPERATOR, evals: unusedGuide().evals, stops,
      guide: new Guide({ retriever, gateway, tenantId: OPERATOR, directorySite: null }), guideStore: new GuideStore(storePool),
      verifier: {} as StaffVerifier, ready: async () => true, log: () => undefined, metrics,
      citizens: withCitizens ? new CitizenVerifier(CITIZENS, 'http://unused', new Set(['civora-guide-web']), jwks) : undefined,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  before(async () => {
    const corpus = await freshGuideDatabase(adminUrl as string, 'guide_history');
    const st = await freshStoreDatabase(adminUrl as string, 'guide_history_st');
    names.push(corpus.dbName, st.dbName);
    migrate(corpus.ownerUrl);
    migrateStore(st.ownerUrl);
    corpusOwner = new Client({ connectionString: corpus.ownerUrl });
    storeOwner = new Client({ connectionString: st.ownerUrl });
    await corpusOwner.connect();
    await storeOwner.connect();
    corpusPool = new Pool({ connectionString: corpus.appUrl, max: 5 });
    storePool = new Pool({ connectionString: st.appUrl, max: 5 });
    await new CorpusPipeline(new CorpusStore(corpusPool), 'test', null, DRAFTS).registerAllDrafts('test');
    realmKey = await generateKeyPair('ES256', { extractable: true });
    dpopKey = await generateKeyPair('ES256', { extractable: true });
    dpopJwk = await exportJWK(dpopKey.publicKey);
    jkt = await calculateJwkThumbprint(dpopJwk, 'sha256');
    metrics = new Metrics('test');
    base = await serve(true);
    plain = await serve(false);
  });

  after(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    await corpusPool?.end();
    await storePool?.end();
    await corpusOwner?.end();
    await storeOwner?.end();
    for (const n of names) await dropDatabase(adminUrl as string, n);
  });

  it('a cell without the citizens realm keeps no history: the routes are not there, a person\'s token is refused', async () => {
    const t = await token(ALICE);
    assert.equal((await call('GET', '/v1/guide/me', t, { at: plain })).status, 404);
    assert.equal((await call('POST', '/v1/guide/conversations', t, { at: plain, body: {} })).status, 404);
    const anon = await call('POST', '/v1/guide/conversations', null, { at: plain, body: {} });
    assert.deepEqual([anon.status, anon.body.in_history], [201, false]);
  });

  it('only a signed-in person\'s token bound to the key, with a fresh proof for this request, reaches the history', async () => {
    const good = await token(ALICE);
    const url = `${base}/v1/guide/me`;
    const bad: [string, Promise<{ status: number }>][] = [
      ['no token', call('GET', '/v1/guide/me', null)],
      ['the Bearer scheme', call('GET', '/v1/guide/me', good, { scheme: 'Bearer' })],
      ['no proof', call('GET', '/v1/guide/me', good, { proof: null })],
      ['a proof for another URL', call('GET', '/v1/guide/me', good, { proof: await proof('GET', `${base}/v1/guide/me/conversations`, good) })],
      ['a proof for another method', call('GET', '/v1/guide/me', good, { proof: await proof('POST', url, good) })],
      ['a proof for another token', call('GET', '/v1/guide/me', good, { proof: await proof('GET', url, await token(BOB)) })],
      ['an old proof', call('GET', '/v1/guide/me', good, { proof: await proof('GET', url, good, { iat: Math.floor(Date.now() / 1000) - 600 }) })],
      ['a bearer token (typ Bearer)', call('GET', '/v1/guide/me', await token(ALICE, { typ: 'Bearer', cnf: undefined }))],
      ['a token bound to another key', call('GET', '/v1/guide/me', await token(ALICE, { cnf: { jkt: 'A'.repeat(43) } }))],
      ['another client\'s token', call('GET', '/v1/guide/me', await token(ALICE, { azp: 'civora-web' }))],
      ['a token for the core', call('GET', '/v1/guide/me', await token(ALICE, {}, CITIZENS, 'civora-core'))],
      ['a staff realm token', call('GET', '/v1/guide/me', await token(ALICE, {}, STAFF))],
      ['a token naming a tenant', call('GET', '/v1/guide/me', await token(ALICE, { tenant_id: OPERATOR }))],
      ['a subject guide-ai cannot keep', call('GET', '/v1/guide/me', await token('a person with spaces'))],
    ];
    for (const [what, r] of bad) assert.equal((await r).status, 401, what);
    const p = await proof('GET', url, good);
    assert.equal((await call('GET', '/v1/guide/me', good, { proof: p })).status, 200);
    assert.equal((await call('GET', '/v1/guide/me', good, { proof: p })).status, 401, 'a proof is used once');
    // A token that fails its checks is refused at conversation start too, never taken as anonymous.
    assert.equal((await call('POST', '/v1/guide/conversations', await token(ALICE, { azp: 'civora-web' }), { body: {} })).status, 401);
  });

  it('off by default: a signed-in person\'s conversations stay anonymous until they turn the history on', async () => {
    const t = await token(ALICE);
    const me = await call('GET', '/v1/guide/me', t);
    assert.deepEqual(me.body, { history: false, since: null, retention_days: HISTORY_DAYS });
    const c = await call('POST', '/v1/guide/conversations', t, { body: {} });
    assert.deepEqual([c.status, c.body.in_history], [201, false]);
    assert.ok(new Date(c.body.expires_at).getTime() - Date.now() < 31 * 86_400_000, 'kept 30 days, as anonymous');
    assert.equal(await owned(ALICE), 0);
    assert.deepEqual((await call('GET', '/v1/guide/me/conversations', t)).body.conversations, []);
  });

  it('on: new conversations are kept for the history period; the person reads them, redacted, and nobody else can', async () => {
    const t = await token(ALICE);
    const on = await call('POST', '/v1/guide/me/history:on', t, { body: {} });
    assert.deepEqual([on.status, on.body.history, on.body.retention_days], [200, true, HISTORY_DAYS]);
    assert.equal((await call('POST', '/v1/guide/me/history:on', t, { body: {} })).body.since, on.body.since, 'turning it on again changes nothing');
    assert.equal((await call('POST', '/v1/guide/me/history:on', t, { body: { keep: 'forever' } })).status, 400);

    const c = await call('POST', '/v1/guide/conversations', t, { body: {} });
    assert.deepEqual([c.status, c.body.in_history], [201, true]);
    const days = (new Date(c.body.expires_at).getTime() - Date.now()) / 86_400_000;
    assert.ok(days > HISTORY_DAYS - 1 && days <= HISTORY_DAYS, `kept ${days} days`);
    const a = await ask(c.body as any, QUESTION);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal((await ask(c.body as any, 'Et les délais ?')).status, 200);

    const list = await call('GET', '/v1/guide/me/conversations', t);
    assert.equal(list.body.conversations.length, 1);
    const item = list.body.conversations[0];
    assert.equal(item.conversation_id, c.body.conversation_id);
    assert.equal(item.messages, 2);
    assert.ok(item.first_question.includes('[national-id]') && item.first_question.includes('[name]'), item.first_question);
    const one = await call('GET', `/v1/guide/me/conversations/${c.body.conversation_id}`, t);
    assert.equal(one.status, 200);
    assert.deepEqual(one.body.messages.map((m: any) => m.position), [0, 1]);
    assert.equal(one.body.messages[0].message_id, a.body.message_id);
    for (const secret of [SYNTHETIC_CIN, 'Synthetic Person']) assert.ok(!JSON.stringify([list.body, one.body]).includes(secret), `the history shows ${secret}`);

    // Another person: an empty history, and Alice's conversation is "not found" for reading and for deleting.
    const b = await token(BOB);
    assert.deepEqual((await call('GET', '/v1/guide/me/conversations', b)).body.conversations, []);
    assert.equal((await call('GET', `/v1/guide/me/conversations/${c.body.conversation_id}`, b)).status, 404);
    assert.equal((await call('DELETE', `/v1/guide/me/conversations/${c.body.conversation_id}`, b)).status, 404);
    assert.equal((await call('POST', '/v1/guide/me/history:off', b, { body: {} })).body.deleted_conversations, 0);
    assert.equal(await owned(ALICE), 1, 'Bob turning his history off leaves Alice\'s');
    assert.equal((await call('GET', `/v1/guide/me/conversations/${randomUUID()}`, t)).status, 404);
  });

  it('a person deletes one conversation, then turns the history off, which deletes the rest with their feedback', async () => {
    const t = await token(ALICE);
    const [first] = (await call('GET', '/v1/guide/me/conversations', t)).body.conversations;
    const del = await call('DELETE', `/v1/guide/me/conversations/${first.conversation_id}`, t);
    assert.equal(del.status, 204);
    assert.equal((await call('GET', `/v1/guide/me/conversations/${first.conversation_id}`, t)).status, 404);
    assert.equal(Number((await storeOwner.query('SELECT count(*) AS n FROM guide_store.message WHERE conversation_id = $1', [first.conversation_id])).rows[0].n), 0);

    const c = await call('POST', '/v1/guide/conversations', t, { body: {} });
    const a = await ask(c.body as any, QUESTION);
    const fb = await fetch(`${base}/v1/guide/feedback`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${c.body.token}` },
      body: JSON.stringify({ conversation_id: c.body.conversation_id, message_id: a.body.message_id, rating: 'down', reason: 'unclear' }) });
    assert.equal(fb.status, 201);
    await call('POST', '/v1/guide/conversations', t, { body: {} });
    assert.equal(await owned(ALICE), 2);

    const off = await call('POST', '/v1/guide/me/history:off', t, { body: {} });
    assert.deepEqual(off.body, { history: false, deleted_conversations: 2 });
    assert.equal(await owned(ALICE), 0);
    const left = await storeOwner.query(
      `SELECT (SELECT count(*) FROM guide_store.person WHERE subject = $1) AS people,
              (SELECT count(*) FROM guide_store.message WHERE conversation_id = $2) AS messages,
              (SELECT count(*) FROM guide_store.feedback WHERE message_id = $3) AS feedback`, [ALICE, c.body.conversation_id, a.body.message_id]);
    assert.deepEqual(Object.values(left.rows[0]).map(Number), [0, 0, 0]);
    assert.equal((await call('GET', '/v1/guide/me', t)).body.history, false);
    // Off again: the next conversation is anonymous.
    assert.equal((await call('POST', '/v1/guide/conversations', t, { body: {} })).body.in_history, false);
  });

  it('the purge removes an expired history, counting its exchanges like any other (no text, no subject)', async () => {
    let now = new Date('2027-01-01T10:00:00Z');
    const store = new GuideStore(storePool, () => now);
    const carol = 'c0ffee00-1111-3222-8333-444455556666';
    await store.historyOn(carol);
    const c = await store.createConversation(carol);
    assert.equal(c.kept, true);
    await store.addMessage(c.id, {
      question: 'Quels documents ?', redacted: {}, language: 'fr', outcome: 'refused', refusal: 'no-content', mode: null, answer: null, procedures: [], citations: [],
      confidence: 0, draft: true, corpusVersion: 1, modelSha256: null, template: null, templateDigest: null, gatewayRefusal: null, checkFailures: {},
    } as any);
    now = new Date(now.getTime() + 31 * 86_400_000);
    await store.purge();
    assert.equal((await store.history(carol)).length, 1, 'still there after 30 days');
    now = new Date(now.getTime() + HISTORY_DAYS * 86_400_000);
    assert.equal(await store.person(carol), null, 'expired');
    assert.equal((await store.createConversation(carol)).kept, false, 'an expired history owns nothing new');
    await store.purge();
    const left = await storeOwner.query('SELECT (SELECT count(*) FROM guide_store.person WHERE subject = $1) AS p, (SELECT count(*) FROM guide_store.conversation WHERE owner = $1) AS c', [carol]);
    assert.deepEqual(Object.values(left.rows[0]).map(Number), [0, 0]);
    const counted = await storeOwner.query("SELECT messages FROM guide_store.daily_count WHERE day = '2027-01-01' AND outcome = 'refused' AND detail = 'no-content'");
    assert.equal(counted.rows[0]?.messages, 1);
    // On again after it expired: it starts again from now.
    assert.equal((await store.historyOn(carol)).since.getTime(), now.getTime());
  });

  it('the store refuses what it must not hold, and the service\'s account can only do its work', async () => {
    await assert.rejects(storeOwner.query("INSERT INTO guide_store.person VALUES ('a name with spaces', now(), now() + interval '1 day')"), /check/);
    await assert.rejects(storeOwner.query("INSERT INTO guide_store.conversation (id, token_hash, channel, created_at, expires_at, owner) VALUES (gen_random_uuid(), '\\x00'::bytea || sha256('x'), 'web', now(), now() + interval '1 day', 'nobody')"));
    await assert.rejects(storePool.query('ALTER TABLE guide_store.person ADD COLUMN email text'), /must be owner/);
    await assert.rejects(storePool.query('DROP TABLE guide_store.person'), /must be owner/);
  });

  it('a person\'s history routes have a limit of their own, counted in the metrics', async () => {
    const t = await token('d00d0000-1111-3222-8333-444455556666');
    let status = 200;
    let n = 0;
    while (status === 200 && n < 70) { status = (await call('GET', '/v1/guide/me', t)).status; n++; }
    assert.deepEqual([status, n], [429, 61]);
    assert.ok(/^civora_guide_rate_limited_total\{limit="history"\} 1$/m.test(metrics.render()));
    assert.ok(/^civora_guide_http_requests_total\{code="429",route="me"\} 1$/m.test(metrics.render()));
  });

  it('after a restore: every kept history goes, every agent stops, the rest stays; a second run changes nothing (S11-16)', async () => {
    const store = new GuideStore(storePool);
    const dora = 'dada0000-1111-3222-8333-444455556666';
    await store.historyOn(dora);
    const mine = await store.createConversation(dora);
    const anonymous = await store.createConversation();
    const before = (await storeOwner.query('SELECT (SELECT count(*) FROM guide_store.person)::int AS p, (SELECT count(*) FROM guide_store.conversation WHERE owner IS NOT NULL)::int AS c')).rows[0] as { p: number; c: number };
    await assert.rejects(guideStoreAfterRestore(storePool, 'not a reference'), /incident/);
    assert.ok(await store.person(dora), 'a refusal changes nothing');
    const n = await guideStoreAfterRestore(storePool, 'INC-T-6');
    assert.deepEqual([n.stopped, n.histories, n.conversations], [2, before.p, before.c]);
    assert.ok(before.p >= 1 && before.c >= 1);
    assert.equal(await store.person(dora), null);
    await assert.rejects(store.open(mine.id, mine.token), /no such conversation/);
    assert.equal((await store.open(anonymous.id, anonymous.token)).id, anonymous.id, 'a conversation nobody owns is not touched');
    const stops = new AgentStops(storePool);
    for (const agent of ['guide', 'workspace-assistant'] as const) assert.equal(await stops.stopped(agent, OPERATOR), true);
    assert.deepEqual(await guideStoreAfterRestore(storePool, 'INC-T-6'), { ...n, stopped: 0, histories: 0, conversations: 0 });
    await stops.resume('guide', ALL_TENANTS, 'staff:operator', 'checked after the restore');
    assert.equal(await stops.stopped('guide', OPERATOR), false);
  });
});
