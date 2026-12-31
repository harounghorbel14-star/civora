import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { Guide } from './answer/guide';
import { StaffVerifier } from './auth/staff';
import { CorpusPipeline } from './corpus/pipeline';
import { CorpusStore } from './corpus/store';
import { dropDatabase, freshGuideDatabase, freshStoreDatabase, migrate, migrateStore, testGateway, unusedGuide } from './db.test.helper';
import { createGuideServer } from './http';
import { Retriever } from './retrieval/retriever';
import { AgentStops } from './store/agent-stops';
import { GuideStore } from './store/guide-store';

/**
 * The admin console's side of guide-ai (work package 8b, P10-D7; doc phase-10/09) on real PostgreSQL: staff tokens
 * bound to a key (DPoP, RFC 9449) and every way a proof can be wrong; the review queue built from the public routes'
 * own feedback, with paging and roles; reviews, their notes redacted; withdrawing a source and bringing it back; the
 * new constraints and grants.
 */
const adminUrl = process.env.GUIDE_TEST_DATABASE_URL;
if (process.env.CIVORA_GUIDE_DB_TESTS === 'required' && !adminUrl) throw new Error('CIVORA_GUIDE_DB_TESTS=required but GUIDE_TEST_DATABASE_URL is not set');
const DRAFTS = resolve(__dirname, '..', '..', '..', '..', 'content', 'tn', 'curation');
const ISS = 'http://kc.test/realms/civora-staff';
const OPERATOR = randomUUID();
// A synthetic identity number (99…), never a real person's.
const SYNTHETIC_CIN = '99000417';

describe('the admin console\'s routes on PostgreSQL (work package 8b, P10-D7)', { skip: !adminUrl && 'GUIDE_TEST_DATABASE_URL is not set' }, () => {
  const names: string[] = [];
  let corpusOwner: Client;
  let storeOwner: Client;
  let corpusPool: Pool;
  let storePool: Pool;
  let server: Server;
  let base = '';
  let tmp = '';
  let sign: (claims: Record<string, unknown>) => Promise<string>;
  let dpopKey: Awaited<ReturnType<typeof generateKeyPair>>;
  let dpopJwk: JWK;
  let jkt = '';
  let stops: AgentStops;

  const EDITOR = ['guide-editor'];
  const EVALUATOR = ['guide-evaluator'];
  /** A token from the console's client, bound to the test's DPoP key (typ DPoP, cnf.jkt), as Keycloak issues it. */
  const bound = (roles: string[], extra: Record<string, unknown> = {}) =>
    sign({ typ: 'DPoP', azp: 'civora-guide-web', cnf: { jkt }, tenant_id: OPERATOR, realm_access: { roles }, ...extra });
  const bearer = (roles: string[], extra: Record<string, unknown> = {}) => sign({ typ: 'Bearer', tenant_id: OPERATOR, realm_access: { roles }, ...extra });
  async function proof(method: string, url: string, token: string, over: Record<string, unknown> = {}, key = dpopKey, jwk = dpopJwk): Promise<string> {
    return new SignJWT({ htm: method, htu: url, ath: createHash('sha256').update(token, 'ascii').digest('base64url'), jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000), ...over }).setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk }).sign(key.privateKey);
  }
  async function call(method: string, path: string, opts: { token: string; scheme?: 'DPoP' | 'Bearer'; proof?: string | null; body?: unknown }) {
    const url = `${base}${path}`;
    const scheme = opts.scheme ?? 'DPoP';
    const headers: Record<string, string> = { authorization: `${scheme} ${opts.token}` };
    const p = opts.proof === undefined && scheme === 'DPoP' ? await proof(method, url.split('?')[0]!, opts.token) : opts.proof;
    if (p) headers.dpop = p;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    const r = await fetch(url, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  }
  const publicPost = async (path: string, body: unknown, token?: string) => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };

  before(async () => {
    const corpus = await freshGuideDatabase(adminUrl as string, 'guide_console');
    const st = await freshStoreDatabase(adminUrl as string, 'guide_console_st');
    names.push(corpus.dbName, st.dbName);
    migrate(corpus.ownerUrl);
    migrateStore(st.ownerUrl);
    corpusOwner = new Client({ connectionString: corpus.ownerUrl });
    storeOwner = new Client({ connectionString: st.ownerUrl });
    await corpusOwner.connect();
    await storeOwner.connect();
    corpusPool = new Pool({ connectionString: corpus.appUrl, max: 5 });
    storePool = new Pool({ connectionString: st.appUrl, max: 5 });
    const store = new CorpusStore(corpusPool);
    const pipeline = new CorpusPipeline(store, 'test', null, DRAFTS);
    await pipeline.registerAllDrafts('test');

    tmp = mkdtempSync(join(tmpdir(), 'guide-console-'));
    const k = await generateKeyPair('ES256', { extractable: true });
    writeFileSync(join(tmp, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(k.publicKey)), kid: 'k1', alg: 'ES256' }] }));
    sign = (claims) => new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISS).setAudience('civora-guide').setSubject((claims.sub as string | undefined) ?? 'staff-subject-1').setIssuedAt().setExpirationTime('5m').sign(k.privateKey);
    dpopKey = await generateKeyPair('ES256', { extractable: true });
    dpopJwk = await exportJWK(dpopKey.publicKey);
    jkt = await calculateJwkThumbprint(dpopJwk, 'sha256');

    const retriever = new Retriever(corpusPool, 'test');
    stops = new AgentStops(storePool);
    const gateway = testGateway(stops);
    server = createGuideServer({
      store, pipeline, retriever, gateway, operatorTenant: OPERATOR, evals: unusedGuide().evals, stops,
      guide: new Guide({ retriever, gateway, tenantId: OPERATOR, directorySite: null }),
      guideStore: new GuideStore(storePool), verifier: new StaffVerifier(ISS, 'http://unused', join(tmp, 'jwks.json')),
      ready: async () => true, log: () => undefined,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    stops?.close();
    await new Promise((r) => server?.close(r));
    await corpusPool?.end();
    await storePool?.end();
    await corpusOwner?.end();
    await storeOwner?.end();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    for (const n of names) await dropDatabase(adminUrl as string, n);
  });

  describe('staff tokens bound to a key (DPoP)', () => {
    it('a bound token with a fresh proof for this method and URL is accepted', async () => {
      const r = await call('GET', '/v1/admin/me', { token: await bound(EDITOR) });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { subject: 'staff-subject-1', roles: ['guide-editor'], bound: true });
    });

    it('refuses a bound token without its proof, under the Bearer scheme, or with a proof made for something else', async () => {
      const t = await bound(EDITOR);
      const url = `${base}/v1/admin/me`;
      const other = await generateKeyPair('ES256', { extractable: true });
      const otherJwk = await exportJWK(other.publicKey);
      const cases: [string, Parameters<typeof call>[2]][] = [
        ['no proof', { token: t, proof: null }],
        ['the Bearer scheme', { token: t, scheme: 'Bearer', proof: null }],
        ['the Bearer scheme, even with a proof', { token: t, scheme: 'Bearer', proof: await proof('GET', url, t) }],
        ['another method', { token: t, proof: await proof('POST', url, t) }],
        ['another URL', { token: t, proof: await proof('GET', `${base}/v1/admin/feedback`, t) }],
        ['another host', { token: t, proof: await proof('GET', 'http://guide.example.invalid/v1/admin/me', t) }],
        ['another token', { token: t, proof: await proof('GET', url, await bound(EDITOR, { sub: 'someone-else' })) }],
        ['another key', { token: t, proof: await proof('GET', url, t, {}, other, otherJwk) }],
        ['an old proof', { token: t, proof: await proof('GET', url, t, { iat: Math.floor(Date.now() / 1000) - 300 }) }],
        ['a proof from the future', { token: t, proof: await proof('GET', url, t, { iat: Math.floor(Date.now() / 1000) + 300 }) }],
        ['no identifier', { token: t, proof: await proof('GET', url, t, { jti: undefined }) }],
        ['a malformed proof', { token: t, proof: 'not-a-proof-at-all-xxxxxxxxxxxx' }],
      ];
      for (const [what, c] of cases) assert.equal((await call('GET', '/v1/admin/me', c)).status, 401, what);
    });

    it('a proof is used once', async () => {
      const t = await bound(EDITOR);
      const p = await proof('GET', `${base}/v1/admin/me`, t);
      assert.equal((await call('GET', '/v1/admin/me', { token: t, proof: p })).status, 200);
      assert.equal((await call('GET', '/v1/admin/me', { token: t, proof: p })).status, 401, 'replayed');
      const kept = await storeOwner.query('SELECT digest, expires_at - now() AS left FROM guide_store.dpop_jti');
      assert.ok(kept.rows.length >= 2 && kept.rows.every((x: { digest: Buffer }) => x.digest.length === 32), 'only SHA-256 digests are kept');
    });

    it('the console\'s client may not send a bearer token; the DPoP scheme needs a bound token; other bearer tokens still work', async () => {
      assert.equal((await call('GET', '/v1/admin/me', { token: await bearer(EDITOR, { azp: 'civora-guide-web' }), scheme: 'Bearer' })).status, 401);
      assert.equal((await call('GET', '/v1/admin/me', { token: await bearer(EDITOR), proof: null })).status, 401, 'DPoP scheme, unbound token');
      const r = await call('GET', '/v1/admin/me', { token: await bearer(EVALUATOR, { azp: 'guide-tools' }), scheme: 'Bearer' });
      assert.equal(r.status, 200);
      assert.equal(r.body.bound, false);
    });

    it('a malformed confirmation, or a bound token claiming to be a bearer token, is refused', async () => {
      assert.equal((await call('GET', '/v1/admin/me', { token: await bound(EDITOR, { cnf: { jkt: 'short' } }) })).status, 401);
      assert.equal((await call('GET', '/v1/admin/me', { token: await bound(EDITOR, { typ: 'Bearer' }) })).status, 401);
      assert.equal((await call('GET', '/v1/admin/me', { token: await bound(EDITOR, { typ: 'DPoP', cnf: undefined }) })).status, 401);
    });

    it('the operator\'s tenant and a Guide role are still required', async () => {
      assert.equal((await call('GET', '/v1/admin/me', { token: await bound(EDITOR, { tenant_id: randomUUID() }) })).status, 403);
      assert.equal((await call('GET', '/v1/admin/me', { token: await bound(['case-handler']) })).status, 403);
    });
  });

  describe('the review queue', () => {
    const feedbackIds: string[] = [];

    before(async () => {
      // Four answers through the public routes, each with feedback, as people would give it.
      const questions = ['Quels documents faut-il pour demander l\'accès à l\'information ?', 'Combien coûte l\'accès à l\'information ?',
        'Comment demander l\'accès à l\'information ?', 'Quel est le délai pour l\'accès à l\'information ?'];
      for (const [i, q] of questions.entries()) {
        const c = (await publicPost('/v1/guide/conversations', {})).body as { conversation_id: string; token: string };
        const a = await publicPost(`/v1/guide/conversations/${c.conversation_id}/messages`, { text: q }, c.token);
        assert.equal(a.status, 200);
        const f = await publicPost('/v1/guide/feedback', { conversation_id: c.conversation_id, message_id: a.body.message_id,
          rating: i % 2 ? 'up' : 'down', ...(i % 2 ? {} : { reason: 'incomplete' }) }, c.token);
        assert.equal(f.status, 201);
        feedbackIds.push(f.body.feedback_id);
      }
    });

    it('lists what is new, newest first, with the question as stored and the answer', async () => {
      const r = await call('GET', '/v1/admin/feedback', { token: await bound(EVALUATOR) });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.counts, { new: 4, reviewed: 0, corrected: 0 });
      assert.deepEqual(r.body.items.map((i: { id: string }) => i.id), [...feedbackIds].reverse());
      assert.ok(r.body.items.every((i: { review: string; reviewed_by: unknown }) => i.review === 'new' && i.reviewed_by === null));
      const answered = r.body.items.find((i: { message: { outcome: string } }) => i.message.outcome === 'answered');
      assert.ok(answered, 'at least one answer');
      assert.ok(answered.message.question.length > 10 && answered.message.answer.length > 10);
      assert.ok(Array.isArray(answered.message.citations) && answered.message.citations.length > 0);
      assert.equal(r.body.next, null);
    });

    it('filters by rating and pages with the previous page\'s next', async () => {
      const t = await bound(EVALUATOR);
      const down = await call('GET', '/v1/admin/feedback?rating=down', { token: t });
      assert.deepEqual(down.body.items.map((i: { rating: string }) => i.rating), ['down', 'down']);
      const p1 = await call('GET', '/v1/admin/feedback?limit=3', { token: t });
      assert.equal(p1.body.items.length, 3);
      assert.match(p1.body.next, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z_[0-9a-f-]{36}$/);
      const p2 = await call('GET', `/v1/admin/feedback?limit=3&after=${encodeURIComponent(p1.body.next)}`, { token: t });
      assert.deepEqual(p2.body.items.map((i: { id: string }) => i.id), [feedbackIds[0]]);
      assert.equal(p2.body.next, null);
      for (const bad of ['?review=old', '?rating=meh', '?limit=0', '?limit=51', '?after=yesterday', '?sort=asc'])
        assert.equal((await call('GET', `/v1/admin/feedback${bad}`, { token: t })).status, 400, bad);
    });

    it('an evaluator marks an item reviewed, with a note redacted like a person\'s words; only an editor marks it corrected', async () => {
      const id = feedbackIds[0]!;
      const ev = await bound(EVALUATOR, { sub: 'evaluator-7' });
      const r = await call('POST', `/v1/admin/feedback/${id}:review`, { token: ev, body: { review: 'reviewed', note: `Checked; the asker wrote CIN ${SYNTHETIC_CIN}` } });
      assert.equal(r.status, 200);
      const row = (await storeOwner.query('SELECT review, reviewed_by, reviewed_at, review_note FROM guide_store.feedback WHERE id = $1', [id])).rows[0];
      assert.equal(row.review, 'reviewed');
      assert.equal(row.reviewed_by, 'staff:evaluator-7');
      assert.ok(row.reviewed_at instanceof Date);
      assert.ok(!row.review_note.includes(SYNTHETIC_CIN), 'the identity number is removed from the note');
      assert.equal((await call('POST', `/v1/admin/feedback/${id}:review`, { token: ev, body: { review: 'corrected' } })).status, 403);
      const ed = await call('POST', `/v1/admin/feedback/${id}:review`, { token: await bound(EDITOR, { sub: 'editor-3' }), body: { review: 'corrected', note: 'Fee corrected in the catalogue, version 4' } });
      assert.equal(ed.status, 200);
      const q = await call('GET', '/v1/admin/feedback?review=corrected', { token: ev });
      assert.deepEqual(q.body.items.map((i: { id: string; reviewed_by: string }) => [i.id, i.reviewed_by]), [[id, 'staff:editor-3']]);
      assert.deepEqual(q.body.counts, { new: 3, reviewed: 0, corrected: 1 });
    });

    it('refuses an unknown item, a bad body, and anyone without a Guide role', async () => {
      const t = await bound(EDITOR);
      assert.equal((await call('POST', `/v1/admin/feedback/${randomUUID()}:review`, { token: t, body: { review: 'reviewed' } })).status, 404);
      for (const b of [{}, { review: 'new' }, { review: 'reviewed', note: '' }, { review: 'reviewed', note: 'x'.repeat(601) }, { review: 'reviewed', extra: 1 }])
        assert.equal((await call('POST', `/v1/admin/feedback/${feedbackIds[1]}:review`, { token: t, body: b })).status, 400, JSON.stringify(b).slice(0, 40));
      assert.equal((await call('GET', '/v1/admin/feedback', { token: await bound(['supervisor']) })).status, 403);
    });

    it('the store refuses a review without who and when, and a note without a review; the service cannot rewrite proofs', async () => {
      await assert.rejects(storeOwner.query("UPDATE guide_store.feedback SET review = 'reviewed' WHERE id = $1", [feedbackIds[2]]), /feedback_review_recorded/);
      await assert.rejects(storeOwner.query("UPDATE guide_store.feedback SET review_note = 'x' WHERE id = $1", [feedbackIds[2]]), /feedback_note_needs_review/);
      await assert.rejects(storeOwner.query("INSERT INTO guide_store.dpop_jti VALUES ('\\x00'::bytea, now())"), /check/);
      await assert.rejects(storePool.query("UPDATE guide_store.dpop_jti SET expires_at = now() + interval '1 day'"), /permission denied/);
    });
  });

  describe('withdrawing a source', () => {
    const question = 'Quels documents faut-il pour demander l\'accès à l\'information ?';
    const search = async (t: string) => (await call('POST', '/v1/admin/retrieval/search', { token: t, body: { question } })).body as { procedures: { code: string; source_id: string }[]; corpus_version: number };

    it('an editor withdraws it with a reason: it is not searched or cited any more, and the corpus version moves on', async () => {
      const ed = await bound(EDITOR, { sub: 'editor-3' });
      const before = await search(ed);
      const top = before.procedures[0]!;
      assert.equal(top.code, 'TN-AIN-001');
      const w = await call('POST', `/v1/admin/corpus/sources/${top.source_id}:withdraw`, { token: ed, body: { reason: `Out of date; reported by ${SYNTHETIC_CIN}` } });
      assert.equal(w.status, 200);
      assert.equal(w.body.source.status, 'withdrawn');
      assert.equal(w.body.source.withdrawal.by, 'staff:editor-3');
      assert.ok(!w.body.source.withdrawal.reason.includes(SYNTHETIC_CIN), 'the reason is redacted');
      assert.equal(w.body.corpus_version, before.corpus_version + 1);
      const afterSearch = await search(ed);
      assert.ok(!afterSearch.procedures.some((p) => p.source_id === top.source_id), 'not searched');
      const c = (await publicPost('/v1/guide/conversations', {})).body as { conversation_id: string; token: string };
      const a = await publicPost(`/v1/guide/conversations/${c.conversation_id}/messages`, { text: question }, c.token);
      assert.ok(!(a.body.citations ?? []).some((x: { procedure_code: string }) => x.procedure_code === 'TN-AIN-001'), 'not cited');
      assert.equal((await call('POST', `/v1/admin/corpus/sources/${top.source_id}:withdraw`, { token: ed, body: { reason: 'again' } })).status, 409);
    });

    it('only an editor withdraws, with a reason of 3 to 300 characters', async () => {
      const list = await call('GET', '/v1/admin/corpus/sources', { token: await bound(EDITOR) });
      const active = list.body.sources.find((s: { status: string }) => s.status === 'active');
      assert.equal((await call('POST', `/v1/admin/corpus/sources/${active.id}:withdraw`, { token: await bound(EVALUATOR), body: { reason: 'not mine to do' } })).status, 403);
      for (const b of [{}, { reason: 'no' }, { reason: 'x'.repeat(301) }, { reason: 'ok reason', extra: 1 }])
        assert.equal((await call('POST', `/v1/admin/corpus/sources/${active.id}:withdraw`, { token: await bound(EDITOR), body: b })).status, 400);
      assert.equal((await call('POST', `/v1/admin/corpus/sources/${randomUUID()}:withdraw`, { token: await bound(EDITOR), body: { reason: 'unknown' } })).status, 409);
    });

    it('registering it again brings it back, clears the withdrawal, and moves the corpus version on', async () => {
      const ed = await bound(EDITOR);
      const list = await call('GET', '/v1/admin/corpus/sources', { token: ed });
      const gone = list.body.sources.find((s: { procedure_code: string; kind: string }) => s.procedure_code === 'TN-AIN-001' && s.kind === 'curation-draft');
      assert.equal(gone.status, 'withdrawn');
      const r = await call('POST', '/v1/admin/corpus/sources', { token: ed, body: { kind: 'curation-draft', code: 'TN-AIN-001' } });
      assert.equal(r.body.source.status, 'active');
      assert.equal(r.body.source.withdrawal, null);
      assert.equal(r.body.changed, true, 'a source served again is a change, though its content is the same');
      assert.equal((await search(ed)).procedures[0]!.code, 'TN-AIN-001');
      await assert.rejects(corpusOwner.query("UPDATE guide.source SET status = 'withdrawn' WHERE id = $1", [gone.id]), /source_withdrawal_recorded/);
    });
  });
  describe('the operator\'s stop without a restart (work package 9b, ADR-026)', () => {
    const gateway = async (token: string) => (await call('GET', '/v1/admin/gateway', { token })).body;
    const stop = async (token: string, agent: string, body: unknown) => call('POST', `/v1/admin/agents/${agent}:stop`, { token, body });
    const resume = async (token: string, agent: string, body: unknown) => call('POST', `/v1/admin/agents/${agent}:resume`, { token, body });

    it('any Guide role stops an agent for the whole cell, at once; the switches, the stops and the history show it, the reason redacted', async () => {
      const ev = await bound(EVALUATOR);
      const before = await gateway(ev);
      assert.deepEqual(before.switches.guide, { enabled: true, foreign_routes: false, stopped: false, runs: true });
      assert.deepEqual(before.stops, []);
      const r = await stop(ev, 'guide', { reason: `synthetic drill, called in by ${SYNTHETIC_CIN}` });
      assert.equal(r.status, 200);
      assert.equal(r.body.stopped, true);
      assert.equal(r.body.stop.tenant, '*');
      assert.equal(r.body.stop.stopped_by, 'staff:staff-subject-1');
      assert.ok(!r.body.stop.reason.includes(SYNTHETIC_CIN), 'the reason is redacted');
      const now = await gateway(ev);
      assert.deepEqual(now.switches.guide, { enabled: true, foreign_routes: false, stopped: true, runs: false });
      assert.deepEqual(now.switches['workspace-assistant'], { enabled: true, foreign_routes: false, stopped: false, runs: true });
      assert.deepEqual(now.stops.map((s: { agent: string; tenant: string }) => [s.agent, s.tenant]), [['guide', '*']]);
      assert.deepEqual(now.stop_history.map((e: { action: string; agent: string }) => [e.action, e.agent]), [['stop', 'guide']]);
      assert.ok(!JSON.stringify(now.stop_history).includes(SYNTHETIC_CIN));
      assert.equal((await stop(await bound(EDITOR), 'guide', { reason: 'again' })).status, 409);
      // The public Guide still answers while it is stopped: from quotes, without the model.
      const c = (await publicPost('/v1/guide/conversations', {})).body as { conversation_id: string; token: string };
      const a = await publicPost(`/v1/guide/conversations/${c.conversation_id}/messages`, { text: 'Quels documents faut-il pour l’aide judiciaire ?' }, c.token);
      assert.equal(a.status, 200);
      assert.equal(a.body.mode, 'extractive');
    });

    it('only an editor resumes; resuming returns to the switch, and the history keeps both', async () => {
      assert.equal((await resume(await bound(EVALUATOR), 'guide', { reason: 'not mine to do' })).status, 403);
      const ed = await bound(EDITOR);
      const r = await resume(ed, 'guide', { reason: 'drill over' });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body, { stopped: false, agent: 'guide', tenant: '*' });
      const now = await gateway(ed);
      assert.deepEqual(now.switches.guide, { enabled: true, foreign_routes: false, stopped: false, runs: true });
      assert.deepEqual(now.stops, []);
      assert.deepEqual(now.stop_history.map((e: { action: string }) => e.action), ['resume', 'stop']);
      assert.equal((await resume(ed, 'guide', { reason: 'once more' })).status, 409);
    });

    it('a stop for one tenant: the switches of the operator\'s tenant show it only when it is that tenant', async () => {
      const ed = await bound(EDITOR);
      const other = randomUUID();
      assert.equal((await stop(ed, 'workspace-assistant', { reason: 'another tenant', tenant: other })).status, 200);
      let now = await gateway(ed);
      assert.equal(now.switches['workspace-assistant'].stopped, false);
      assert.deepEqual(now.stops.map((s: { agent: string; tenant: string }) => [s.agent, s.tenant]), [['workspace-assistant', other]]);
      assert.equal((await stop(ed, 'workspace-assistant', { reason: 'the operator too', tenant: OPERATOR })).status, 200);
      now = await gateway(ed);
      assert.equal(now.switches['workspace-assistant'].stopped, true);
      assert.equal((await resume(ed, 'workspace-assistant', { reason: 'not the whole cell' })).status, 409, 'resuming the cell does not lift a tenant\'s stop');
      for (const tenant of [other, OPERATOR]) assert.equal((await resume(ed, 'workspace-assistant', { reason: 'done', tenant })).status, 200);
      assert.deepEqual((await gateway(ed)).stops, []);
    });

    it('refuses a bad body, an unknown agent, another method, and anyone without a Guide role of the operator\'s tenant', async () => {
      const ed = await bound(EDITOR);
      for (const b of [{}, { reason: 'no' }, { reason: 'x'.repeat(301) }, { reason: 'ok reason', extra: 1 }, { reason: 'ok reason', tenant: '*' },
        { reason: 'ok reason', tenant: 'not-a-tenant' }, { reason: 'ok reason', tenant: 7 }, [], null]) {
        assert.equal((await stop(ed, 'guide', b)).status, 400, JSON.stringify(b));
      }
      assert.equal((await stop(ed, 'another-agent', { reason: 'unknown' })).status, 404);
      assert.equal((await call('GET', '/v1/admin/agents/guide:stop', { token: ed })).status, 405);
      assert.equal((await stop(await bound(['citizen']), 'guide', { reason: 'no role' })).status, 403);
      assert.equal((await stop(await bound(EDITOR, { tenant_id: randomUUID() }), 'guide', { reason: 'another tenant\'s staff' })).status, 403);
      assert.equal((await call('POST', '/v1/admin/agents/guide:stop', { token: ed, proof: null, body: { reason: 'no proof' } })).status, 401);
      assert.deepEqual((await gateway(ed)).stops, [], 'nothing refused was stopped');
    });
  });
});
