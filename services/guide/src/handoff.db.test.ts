import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { CitizenVerifier } from './auth/citizen';
import { StaffVerifier } from './auth/staff';
import type { CorpusPipeline } from './corpus/pipeline';
import type { CorpusStore } from './corpus/store';
import { dropDatabase, freshStoreDatabase, migrateStore, testGateway, unusedGuide } from './db.test.helper';
import { createGuideServer, routeName } from './http';
import { Metrics } from './metrics';
import type { Retriever } from './retrieval/retriever';
import { GuideStore, type StoredMessage } from './store/guide-store';
import { Handoffs, HANDOFFS } from './store/handoffs';

/**
 * The hand-off to a person (work package 11a, P10-D11; doc phase-10/15) on real PostgreSQL: a person asks for a person
 * once per conversation, their note redacted; only the operator's agents (role guide-agent) see the queue and the
 * conversation, and reading it is logged; one agent takes it at a time and only they answer or give it back; an answer
 * that looks like personal data is refused; the person reads the answer with the conversation's secret or in their
 * history; withdrawing, turning the history off, and the log of steps that outlives the conversation without any text.
 */
const adminUrl = process.env.GUIDE_TEST_DATABASE_URL;
if (process.env.CIVORA_GUIDE_DB_TESTS === 'required' && !adminUrl) throw new Error('CIVORA_GUIDE_DB_TESTS=required but GUIDE_TEST_DATABASE_URL is not set');
const STAFF = 'http://kc.test/realms/civora-staff';
const CITIZENS = 'http://kc.test/realms/civora-citizens';
const OPERATOR = randomUUID();
// Synthetic: an identity number starting 99 and a phone number of the test range, never a real person's.
const SYNTHETIC_CIN = '99000419';
const SYNTHETIC_PHONE = '20 000 419';
const ALICE = 'a11ce000-1111-3222-8333-444455556666';
const AGENT_A = 'agent-subject-a';
const AGENT_B = 'agent-subject-b';

/** What the Guide stored for one exchange (redacted), without calling it: the hand-off reads the store, not the model. */
const exchange = (question: string): StoredMessage => ({
  question, redacted: {}, language: 'fr', outcome: 'refused', refusal: 'eligibility', mode: null, answer: null, procedures: ['TN-JUS-006'], citations: [],
  confidence: 0.2, draft: true, corpusVersion: 1, modelSha256: null, template: null, templateDigest: null, gatewayRefusal: null, checkFailures: {},
} as unknown as StoredMessage);

describe('the hand-off to a person on PostgreSQL (11a, P10-D11)', { skip: !adminUrl && 'GUIDE_TEST_DATABASE_URL is not set' }, () => {
  const names: string[] = [];
  let storeOwner: Client;
  let storePool: Pool;
  let server: Server;
  let base = '';
  let tmp = '';
  let store: GuideStore;
  let metrics: Metrics;
  let staffKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let realmKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let dpopKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let dpopJwk: JWK;
  let jkt = '';

  /** A staff token (bearer: not the console's client), the operator's tenant unless told otherwise. */
  const staff = (sub: string, roles: string[], tenant = OPERATOR) =>
    new SignJWT({ typ: 'Bearer', tenant_id: tenant, realm_access: { roles } }).setProtectedHeader({ alg: 'ES256', kid: 's1' })
      .setIssuer(STAFF).setAudience('civora-guide').setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(staffKey.privateKey);
  /** A signed-in person's token for the Guide, bound to the key (DPoP), as the citizens realm issues it. */
  const person = (sub: string) =>
    new SignJWT({ typ: 'DPoP', azp: 'civora-guide-web', cnf: { jkt } }).setProtectedHeader({ alg: 'ES256', kid: 'c1' })
      .setIssuer(CITIZENS).setAudience('civora-guide').setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(realmKey.privateKey);
  async function proof(method: string, url: string, t: string): Promise<string> {
    return new SignJWT({ htm: method, htu: url, ath: createHash('sha256').update(t, 'ascii').digest('base64url'), jti: randomUUID(), iat: Math.floor(Date.now() / 1000) })
      .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: dpopJwk }).sign(dpopKey.privateKey);
  }
  /** A call with a conversation's secret (Bearer), a staff token (Bearer), or a person's token (DPoP, with its proof). */
  async function call(method: string, path: string, auth: { secret?: string; staff?: string; person?: string } = {}, body?: unknown) {
    const url = `${base}${path}`;
    const headers: Record<string, string> = {};
    if (auth.secret) headers.authorization = `Bearer ${auth.secret}`;
    if (auth.staff) headers.authorization = `Bearer ${auth.staff}`;
    if (auth.person) { headers.authorization = `DPoP ${auth.person}`; headers.dpop = await proof(method, url.split('?')[0]!, auth.person); }
    if (body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
  }
  /** A conversation with one exchange in it (anonymous unless a person's token is given). */
  async function conversation(question = 'Quels documents pour l\'aide judiciaire ?', owner?: string) {
    const c = await call('POST', '/v1/guide/conversations', owner ? { person: owner } : {}, {});
    assert.equal(c.status, 201);
    await store.addMessage(c.body.conversation_id, exchange(question));
    return { id: c.body.conversation_id as string, secret: c.body.token as string, kept: c.body.in_history as boolean };
  }
  const handoffOf = async (conversationId: string) =>
    (await storeOwner.query('SELECT * FROM guide_store.handoff WHERE conversation_id = $1', [conversationId])).rows[0];

  before(async () => {
    const st = await freshStoreDatabase(adminUrl as string, 'guide_handoff_st');
    names.push(st.dbName);
    migrateStore(st.ownerUrl);
    storeOwner = new Client({ connectionString: st.ownerUrl });
    await storeOwner.connect();
    storePool = new Pool({ connectionString: st.appUrl, max: 5 });
    store = new GuideStore(storePool);
    metrics = new Metrics('test');
    tmp = mkdtempSync(join(tmpdir(), 'guide-handoff-'));
    staffKey = await generateKeyPair('ES256', { extractable: true });
    realmKey = await generateKeyPair('ES256', { extractable: true });
    dpopKey = await generateKeyPair('ES256', { extractable: true });
    dpopJwk = await exportJWK(dpopKey.publicKey);
    jkt = await calculateJwkThumbprint(dpopJwk, 'sha256');
    writeFileSync(join(tmp, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(staffKey.publicKey)), kid: 's1', alg: 'ES256' }] }));
    const jwks = { keys: [{ ...(await exportJWK(realmKey.publicKey)), kid: 'c1', alg: 'ES256' }] };
    server = createGuideServer({
      // The corpus, retrieval and the Guide itself are not part of this test: the hand-off reads the store only.
      store: {} as CorpusStore, pipeline: {} as CorpusPipeline, retriever: {} as Retriever, gateway: testGateway(), guide: unusedGuide().guide,
      evals: unusedGuide().evals, operatorTenant: OPERATOR, guideStore: store, handoffs: new Handoffs(storePool), metrics,
      verifier: new StaffVerifier(STAFF, 'http://unused', join(tmp, 'jwks.json')),
      citizens: new CitizenVerifier(CITIZENS, 'http://unused', new Set(['civora-guide-web']), jwks),
      ready: async () => true, log: () => undefined,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise((r) => server?.close(r));
    await storePool?.end();
    await storeOwner?.end();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    for (const n of names) await dropDatabase(adminUrl as string, n);
  });

  it('a person asks for a person once per conversation, with something asked in it; their note is redacted', async () => {
    const empty = await call('POST', '/v1/guide/conversations', {}, {});
    const none = await call('POST', `/v1/guide/conversations/${empty.body.conversation_id}/handoff`, { secret: empty.body.token }, { ui_language: 'fr' });
    assert.deepEqual([none.status, none.body.detail], [409, 'nothing was asked in this conversation yet']);

    const c = await conversation();
    for (const [body, why] of [[{}, 'no language'], [{ ui_language: 'de' }, 'not a language of the site'], [{ ui_language: 'fr', note: '' }, 'an empty note'],
      [{ ui_language: 'fr', note: 'x'.repeat(HANDOFFS.noteMax + 1) }, 'a note too long'], [{ ui_language: 'fr', extra: 1 }, 'an unknown field']] as const) {
      assert.equal((await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret }, body)).status, 400, why);
    }
    assert.equal((await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: 'A'.repeat(43) }, { ui_language: 'fr' })).status, 404, 'another secret');
    assert.equal((await call('GET', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret })).status, 404, 'none yet');

    const r = await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret },
      { ui_language: 'fr', note: `Ma CIN est ${SYNTHETIC_CIN}, appelez-moi au ${SYNTHETIC_PHONE}` });
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.state, r.body.ui_language, r.body.answer], ['waiting', 'fr', null]);
    const row = await handoffOf(c.id);
    assert.ok(!row.note.includes(SYNTHETIC_CIN) && !row.note.includes('000 419'), `stored redacted: ${row.note}`);
    assert.match(row.note, /\[national-id\]|\[number\]/);

    const again = await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret }, { ui_language: 'fr' });
    assert.deepEqual([again.status, again.body.detail], [409, 'this conversation already has a hand-off']);
    const read = await call('GET', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret });
    assert.deepEqual([read.status, read.body.state, read.body.handoff_id], [200, 'waiting', r.body.handoff_id]);
    assert.ok(!('note' in read.body) && !('taken_by_me' in read.body), 'the person\'s view holds no note echo and nothing about agents');
  });

  it('only an agent of the operator (role guide-agent) reaches the queue; editors, evaluators and other tenants do not', async () => {
    for (const [t, why] of [[await staff(AGENT_A, ['guide-editor', 'guide-evaluator']), 'editor and evaluator'],
      [await staff(AGENT_A, ['guide-agent'], randomUUID()), 'another tenant']] as const) {
      assert.equal((await call('GET', '/v1/admin/handoffs', { staff: t })).status, 403, why);
    }
    assert.equal((await call('GET', '/v1/admin/handoffs')).status, 401, 'no token');
    assert.equal((await call('GET', '/v1/admin/handoffs', { secret: 'A'.repeat(43) })).status, 401, 'a conversation\'s secret is not a staff token');
    const q = await call('GET', '/v1/admin/handoffs', { staff: await staff(AGENT_A, ['guide-agent']) });
    assert.equal(q.status, 200);
    assert.equal(q.body.counts.waiting, 1);
    const item = q.body.items[0];
    assert.deepEqual([item.state, item.taken, item.taken_by_me, item.messages], ['waiting', false, false, 1]);
    assert.ok(!JSON.stringify(q.body).includes(SYNTHETIC_CIN));
    assert.equal((await call('GET', '/v1/admin/handoffs?state=lost', { staff: await staff(AGENT_A, ['guide-agent']) })).status, 400);
    const me = await call('GET', '/v1/admin/me', { staff: await staff(AGENT_A, ['guide-agent']) });
    assert.deepEqual(me.body.roles, ['guide-agent']);
  });

  it('one agent takes it at a time and only they answer or give it back; an answer like personal data is refused; the person reads the answer', async () => {
    const c = await conversation('Comment renouveler ma carte ?');
    const h = await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret }, { ui_language: 'fr' });
    const id = h.body.handoff_id as string;
    const a = await staff(AGENT_A, ['guide-agent']);
    const b = await staff(AGENT_B, ['guide-agent']);

    const opened = await call('GET', `/v1/admin/handoffs/${id}`, { staff: a });
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.body.messages.map((m: any) => [m.question, m.refusal]), [['Comment renouveler ma carte ?', 'eligibility']]);
    const taken = await call('POST', `/v1/admin/handoffs/${id}:claim`, { staff: a }, {});
    assert.deepEqual([taken.status, taken.body.state, taken.body.taken_by_me], [200, 'claimed', true]);
    const other = await call('POST', `/v1/admin/handoffs/${id}:claim`, { staff: b }, {});
    assert.deepEqual([other.status, other.body.detail], [409, 'another agent has taken this hand-off']);
    assert.deepEqual((await call('POST', `/v1/admin/handoffs/${id}:answer`, { staff: b }, { text: 'Réponse.' })).status, 409, 'only the agent who took it answers');
    assert.deepEqual((await call('POST', `/v1/admin/handoffs/${id}:release`, { staff: b }, {})).status, 409, 'or gives it back');
    const seen = await call('GET', `/v1/admin/handoffs/${id}`, { staff: b });
    assert.deepEqual([seen.body.handoff.taken, seen.body.handoff.taken_by_me], [true, false]);

    for (const [text, why] of [[`Appelez le ${SYNTHETIC_PHONE}`, 'a phone number'], [`Votre carte ${SYNTHETIC_CIN} est prête`, 'an identity number'],
      ['Écrivez à agent@example.tn', 'an email address']] as const) {
      const r = await call('POST', `/v1/admin/handoffs/${id}:answer`, { staff: a }, { text });
      assert.equal(r.status, 422, why);
      assert.match(r.body.detail, /looks like personal data/);
    }
    assert.equal((await call('POST', `/v1/admin/handoffs/${id}:answer`, { staff: a }, { text: 'x'.repeat(HANDOFFS.answerMax + 1) })).status, 400);
    const answer = 'Présentez-vous au bureau de l\'état civil de votre commune avec l\'ancienne carte. Le délai est de 15 jours, selon la loi n° 2004-63.';
    const done = await call('POST', `/v1/admin/handoffs/${id}:answer`, { staff: a }, { text: answer });
    assert.deepEqual([done.status, done.body.state, done.body.answer], [200, 'answered', answer]);

    const read = await call('GET', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret });
    assert.deepEqual([read.body.state, read.body.answer], ['answered', answer]);
    assert.ok(!JSON.stringify(read.body).includes(AGENT_A), 'the person never sees who the agent is');
    const closed = await call('POST', `/v1/admin/handoffs/${id}:claim`, { staff: b }, {});
    assert.deepEqual([closed.status, closed.body.detail], [409, 'this hand-off is answered']);

    const log = await call('GET', `/v1/admin/handoffs/${id}`, { staff: a });
    assert.deepEqual(log.body.events.map((e: any) => `${e.action}:${e.by}`),
      ['requested:person', 'viewed:you', 'claimed:you', 'viewed:agent', 'answered:you', 'viewed:you']);
  });

  it('given back, it waits again; the person may withdraw it while it waits or is taken, then nothing more happens', async () => {
    const c = await conversation('Quel tribunal ?');
    const id = (await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret }, { ui_language: 'ar' })).body.handoff_id as string;
    const a = await staff(AGENT_A, ['guide-agent']);
    await call('POST', `/v1/admin/handoffs/${id}:claim`, { staff: a }, {});
    const back = await call('POST', `/v1/admin/handoffs/${id}:release`, { staff: a }, {});
    assert.deepEqual([back.status, back.body.state, back.body.taken], [200, 'waiting', false]);
    await call('POST', `/v1/admin/handoffs/${id}:claim`, { staff: a }, {});
    const w = await call('POST', `/v1/guide/conversations/${c.id}/handoff:withdraw`, { secret: c.secret }, {});
    assert.deepEqual([w.status, w.body.state], [200, 'withdrawn']);
    assert.deepEqual((await call('POST', `/v1/admin/handoffs/${id}:answer`, { staff: a }, { text: 'Trop tard.' })).body.detail, 'this hand-off is withdrawn');
    assert.equal((await call('POST', `/v1/guide/conversations/${c.id}/handoff:withdraw`, { secret: c.secret }, {})).status, 409);
    const q = await call('GET', '/v1/admin/handoffs?state=withdrawn', { staff: a });
    assert.ok(q.body.items.some((i: any) => i.handoff_id === id));
    assert.ok(!(await call('GET', '/v1/admin/handoffs', { staff: a })).body.items.some((i: any) => i.handoff_id === id), 'out of the open queue');
  });

  it('in a person\'s history the answer shows with the conversation; turning the history off deletes the hand-off, and its steps stay without text', async () => {
    const t = await person(ALICE);
    assert.equal((await call('POST', '/v1/guide/me/history:on', { person: t }, {})).status, 200);
    const c = await conversation('Où déposer la demande ?', await person(ALICE));
    assert.equal(c.kept, true);
    const id = (await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret }, { ui_language: 'en' })).body.handoff_id as string;
    const a = await staff(AGENT_A, ['guide-agent']);
    await call('POST', `/v1/admin/handoffs/${id}:claim`, { staff: a }, {});
    await call('POST', `/v1/admin/handoffs/${id}:answer`, { staff: a }, { text: 'At the court registry of your governorate.' });
    const h = await call('GET', `/v1/guide/me/conversations/${c.id}`, { person: await person(ALICE) });
    assert.deepEqual([h.status, h.body.handoff.state, h.body.handoff.answer], [200, 'answered', 'At the court registry of your governorate.']);

    assert.equal((await call('POST', '/v1/guide/me/history:off', { person: await person(ALICE) }, {})).status, 200);
    assert.equal(await handoffOf(c.id), undefined, 'gone with the conversation');
    const steps = await storeOwner.query('SELECT action, actor FROM guide_store.handoff_event WHERE handoff_id = $1 ORDER BY at, id', [id]);
    assert.deepEqual(steps.rows.map((r) => r.action), ['requested', 'claimed', 'answered']);
    const columns = await storeOwner.query("SELECT column_name FROM information_schema.columns WHERE table_schema = 'guide_store' AND table_name = 'handoff_event' ORDER BY ordinal_position");
    assert.deepEqual(columns.rows.map((r) => r.column_name), ['id', 'handoff_id', 'action', 'at', 'actor', 'expires_at'], 'no column for any text');
  });

  it('the database holds the rules, and the service\'s account cannot rewrite the log', async () => {
    const c = await conversation('Une question de plus ?');
    const id = (await call('POST', `/v1/guide/conversations/${c.id}/handoff`, { secret: c.secret }, { ui_language: 'fr' })).body.handoff_id as string;
    await assert.rejects(storePool.query("UPDATE guide_store.handoff SET state = 'answered', answer = 'x', answered_by = 'staff:a', answered_at = now() WHERE id = $1", [id]), /check/,
      'an answer needs the hand-off taken by the one who answers');
    await storePool.query("UPDATE guide_store.handoff SET state = 'claimed', claimed_by = 'staff:a', claimed_at = now() WHERE id = $1", [id]);
    await assert.rejects(storePool.query("UPDATE guide_store.handoff SET state = 'answered', answer = 'x', answered_by = 'staff:b', answered_at = now() WHERE id = $1", [id]), /check/,
      'only the agent who took it answers');
    await assert.rejects(storePool.query("UPDATE guide_store.handoff SET note = 'changed' WHERE id = $1", [id]), /does not change/);
    await storePool.query("UPDATE guide_store.handoff SET state = 'answered', answer = 'x', answered_by = 'staff:a', answered_at = now() WHERE id = $1", [id]);
    await assert.rejects(storePool.query("UPDATE guide_store.handoff SET state = 'waiting', claimed_by = NULL, claimed_at = NULL, answer = NULL WHERE id = $1", [id]), /closed/);
    await assert.rejects(storePool.query('DELETE FROM guide_store.handoff WHERE id = $1', [id]), /permission denied/);
    await assert.rejects(storePool.query("INSERT INTO guide_store.handoff_event VALUES (gen_random_uuid(), $1, 'claimed', now(), 'person', now() + interval '1 day')", [id]), /check/,
      'a person does not take a hand-off');
    await assert.rejects(storePool.query("UPDATE guide_store.handoff_event SET actor = 'staff:someone-else' WHERE handoff_id = $1", [id]), /permission denied/);
    assert.equal((await storePool.query('DELETE FROM guide_store.handoff_event WHERE handoff_id = $1', [id])).rowCount, 0, 'an event still kept is not deleted');

    // A year on (the owner ages this hand-off's steps; the row policy reads the database's clock), the purge deletes the
    // steps whose time has passed, and only those.
    await storeOwner.query(`UPDATE guide_store.handoff_event SET at = at - interval '${HANDOFFS.eventDays + 1} days',
      expires_at = expires_at - interval '${HANDOFFS.eventDays + 1} days' WHERE handoff_id = $1`, [id]);
    const others = Number((await storeOwner.query('SELECT count(*) AS n FROM guide_store.handoff_event WHERE handoff_id <> $1', [id])).rows[0].n);
    assert.ok(others > 0);
    assert.equal(await new Handoffs(storePool).purgeEvents(), 1);
    assert.equal(Number((await storeOwner.query('SELECT count(*) AS n FROM guide_store.handoff_event WHERE handoff_id = $1', [id])).rows[0].n), 0);
    assert.equal(Number((await storeOwner.query('SELECT count(*) AS n FROM guide_store.handoff_event')).rows[0].n), others, 'the others are kept');
  });

  it('counts each step in the metrics, names its routes, and logs nothing of what was written', () => {
    const text = metrics.render();
    assert.match(text, /civora_guide_handoffs_total\{action="requested"\} [1-9]/);
    assert.match(text, /civora_guide_handoffs_total\{action="answered"\} [1-9]/);
    assert.match(text, /civora_guide_handoffs_total\{action="withdrawn"\} [1-9]/);
    const id = randomUUID();
    assert.deepEqual([
      routeName('POST', `/v1/guide/conversations/${id}/handoff`), routeName('GET', `/v1/guide/conversations/${id}/handoff`),
      routeName('POST', `/v1/guide/conversations/${id}/handoff:withdraw`), routeName('GET', '/v1/admin/handoffs'), routeName('GET', `/v1/admin/handoffs/${id}`),
      routeName('POST', `/v1/admin/handoffs/${id}:claim`), routeName('POST', `/v1/admin/handoffs/${id}:release`), routeName('POST', `/v1/admin/handoffs/${id}:answer`),
    ], ['handoff-request', 'handoff-read', 'handoff-withdraw', 'handoff-queue', 'handoff-open', 'handoff-claim', 'handoff-release', 'handoff-answer']);
  });
});
