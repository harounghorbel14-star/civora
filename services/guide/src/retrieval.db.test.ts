import { strict as assert } from 'node:assert';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { StaffVerifier } from './auth/staff';
import { type Embedder, CorpusPipeline } from './corpus/pipeline';
import { CorpusStore } from './corpus/store';
import { dropDatabase, freshGuideDatabase, migrate, testGateway, unusedGuide } from './db.test.helper';
import { createGuideServer } from './http';
import { Retriever } from './retrieval/retriever';
import { terms } from './text/normalise';

/**
 * Retrieval over the 26 Phase 5 drafts on PostgreSQL with pgvector (GUIDE_TEST_DATABASE_URL, see corpus.db.test.ts).
 * The questions below are the developer's checks of the mechanism, one or two per procedure family and per language.
 * They are **not** a golden set (work package 6, reviewed by native speakers, Q10-3) and their results are not accuracy.
 */
const adminUrl = process.env.GUIDE_TEST_DATABASE_URL;
if (process.env.CIVORA_GUIDE_DB_TESTS === 'required' && !adminUrl) throw new Error('CIVORA_GUIDE_DB_TESTS=required but GUIDE_TEST_DATABASE_URL is not set');
const DRAFTS = resolve(__dirname, '..', '..', '..', '..', 'content', 'tn', 'curation');
const ISS = 'http://kc.test/realms/civora-staff';
const OPERATOR = randomUUID();

/** A test double, not a model: terms hashed into 64 dimensions. It exercises the vector path, nothing more. */
const hashing: Embedder = async (texts) => ({
  model: 'test-double-hashing-64', checksum: 'd'.repeat(64),
  vectors: texts.map((t) => {
    const v = new Array<number>(64).fill(0);
    for (const term of terms(t)) v[createHash('sha256').update(term).digest()[0]! % 64]! += 1;
    const n = Math.hypot(...v) || 1;
    return v.map((x) => x / n);
  }),
});

const CHECKS: [string, string][] = [
  ['Comment obtenir un identifiant fiscal ?', 'TN-FIN-001'],
  ['How do I get a tax identification number?', 'TN-FIN-001'],
  ['كيف أحصل على معرف جبائي', 'TN-FIN-001'],
  ['كيفاش نطلع معرف جبائي', 'TN-FIN-001'],
  ['kifech na5ou ma3rouf jbe2i', 'TN-FIN-001'],
  ['Quels documents pour un certificat de non-faillite ?', 'TN-JUS-001'],
  ['What documents do I need for a certificate of non-bankruptcy?', 'TN-JUS-001'],
  ['ما هي الوثائق المطلوبة لشهادة في عدم الإفلاس', 'TN-JUS-001'],
  ['chnowa el wra9 mta3 chhada fi 3adam el iflas', 'TN-JUS-001'],
  ["Combien coûte l'abonnement à l'eau potable ?", 'TN-SON-001'],
  ['How much does a drinking water connection cost?', 'TN-SON-001'],
  ['قداش يكلف الاشتراك في الماء الصالح للشرب', 'TN-SON-001'],
  ['9adech ichtirak fil me', 'TN-SON-001'],
  ['Je dois déclarer des devises à la douane', 'TN-DOU-001'],
  ['Do I have to declare foreign currency at customs?', 'TN-DOU-001'],
  ['كيفاش نصرح بالعملة في الديوانة', 'TN-DOU-001'],
  ['kifech nsarra7 bel 3omla fel diwena', 'TN-DOU-001'],
  ['aide judiciaire pour un procès', 'TN-JUS-006'],
  ['How do I apply for legal aid?', 'TN-JUS-006'],
  ['الإعانة العدلية', 'TN-JUS-006'],
  ['kifech na5ou i3ana 3adliya', 'TN-JUS-006'],
  ['pension alimentaire', 'TN-JUS-007'],
  ['acte de décès et hérédité', 'TN-JUS-005'],
  ['حجة الوفاة', 'TN-JUS-005'],
  ['7ojjet el wafet', 'TN-JUS-005'],
  ["accès à l'information", 'TN-AIN-001'],
];

describe('retrieval on PostgreSQL (P10-D2)', { skip: !adminUrl && 'GUIDE_TEST_DATABASE_URL is not set' }, () => {
  let dbName = '';
  let owner: Client;
  let pool: Pool;
  let server: Server;
  let base = '';
  let tmp = '';
  let token: (claims: Record<string, unknown>) => Promise<string>;

  before(async () => {
    const db = await freshGuideDatabase(adminUrl as string, 'guide_ret');
    dbName = db.dbName;
    owner = new Client({ connectionString: db.ownerUrl });
    await owner.connect();
    migrate(db.ownerUrl);
    pool = new Pool({ connectionString: db.appUrl, max: 5 });
    await new CorpusPipeline(new CorpusStore(pool), 'test', null, DRAFTS).registerAllDrafts('test');

    tmp = mkdtempSync(join(tmpdir(), 'guide-ret-'));
    const k = await generateKeyPair('ES256', { extractable: true });
    writeFileSync(join(tmp, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(k.publicKey)), kid: 'k1', alg: 'ES256' }] }));
    token = (claims) => new SignJWT({ typ: 'Bearer', ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISS).setAudience('civora-guide').setSubject(randomUUID()).setIssuedAt().setExpirationTime('5m').sign(k.privateKey);
    const store = new CorpusStore(pool);
    server = createGuideServer({
      store, pipeline: new CorpusPipeline(store, 'test', null, DRAFTS), retriever: new Retriever(pool, 'test'), gateway: testGateway(), ...unusedGuide(), operatorTenant: OPERATOR,
      verifier: new StaffVerifier(ISS, 'http://unused', join(tmp, 'jwks.json')), ready: async () => true, log: () => undefined,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise((r) => server?.close(r));
    await pool?.end();
    await owner?.end();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    await dropDatabase(adminUrl as string, dbName);
  });

  it(`the developer's ${CHECKS.length} checks, in five languages, find their procedure first (BM25)`, async () => {
    const r = new Retriever(pool, 'test');
    const misses: string[] = [];
    for (const [q, code] of CHECKS) {
      const x = await r.search(q);
      assert.equal(x.mode, 'bm25');
      if (x.procedures[0]?.code !== code) misses.push(`${q} -> ${x.procedures.map((p) => p.code).join(',')} (want ${code})`);
      else {
        assert.ok(x.passages.length > 0 && x.passages.every((p) => p.sourceUrls.length > 0 && p.sourceUrls.every((u) => u.startsWith('https://'))));
        assert.ok(x.procedure.length > 0 && x.procedure.every((p) => p.procedureCode === code && p.language === x.analysis.detected.corpusLanguage));
        assert.ok(x.confidence > 0 && x.confidence <= 1);
      }
    }
    assert.deepEqual(misses, []);
  });

  it('a question outside the corpus finds nothing and has confidence 0', async () => {
    const x = await new Retriever(pool, 'test').search('quelle est la météo demain ?');
    assert.deepEqual(x.procedures, []);
    assert.equal(x.confidence, 0);
  });

  it('a walkthrough lists the procedure in order: overview, then steps by position', async () => {
    const x = await new Retriever(pool, 'test').search('Comment obtenir un identifiant fiscal ?');
    assert.equal(x.procedure[0]!.section, 'overview');
    const steps = x.procedure.filter((p) => p.section === 'step').map((p) => p.position);
    assert.deepEqual(steps, [...steps].sort((a, b) => a - b));
    assert.ok(steps.length > 1);
  });

  it('outside dev and test, the drafts are not served at all (P10-DEC2)', async () => {
    for (const env of ['staging', 'pilot', 'prod'] as const) {
      const x = await new Retriever(pool, env).search('Comment obtenir un identifiant fiscal ?');
      assert.deepEqual(x.procedures, [], env);
    }
  });

  it('a withdrawn source is not served', async () => {
    // As the admin console's withdrawal records it (work package 8b): who, when and why, or the table refuses it.
    await owner.query(`update guide.source set status = 'withdrawn', withdrawn_by = 'staff:test', withdrawn_at = now(), withdrawal_reason = 'test'
      where procedure_code = 'TN-FIN-001'`);
    try {
      const x = await new Retriever(pool, 'test').search('Comment obtenir un identifiant fiscal ?');
      assert.ok(!x.procedures.some((p) => p.code === 'TN-FIN-001'));
    } finally {
      await owner.query(`update guide.source set status = 'active', withdrawn_by = null, withdrawn_at = null, withdrawal_reason = null
        where procedure_code = 'TN-FIN-001'`);
    }
  });

  it('a source indexed by an older analyser is indexed again, though its content is unchanged', async () => {
    await owner.query(`update guide.source set analyser = 'v1' where procedure_code = 'TN-SON-001'`);
    const r = await new CorpusPipeline(new CorpusStore(pool), 'test', null, DRAFTS).registerAllDrafts('test');
    assert.deepEqual(r, { registered: 26, changed: 1 });
    assert.equal((await owner.query(`select analyser from guide.source where procedure_code = 'TN-SON-001'`)).rows[0].analyser, 'v2');
  });

  it('with an embedder, retrieval is hybrid: nearest vectors of that model only, fused with BM25', async (ctx) => {
    const store = new CorpusStore(pool);
    await owner.query(`update guide.source set analyser = 'v1'`);
    await new CorpusPipeline(store, 'test', null, DRAFTS, hashing).registerAllDrafts('test');
    const n = (await owner.query(`select count(*)::int n, count(distinct model)::int models, min(vector_dims(embedding))::int dims from guide.embedding`)).rows[0];
    assert.deepEqual(n, { n: 520, models: 1, dims: 64 });
    const r = new Retriever(pool, 'test', hashing);
    // The vector half on its own: a passage's own text is its nearest neighbour.
    // A passage is embedded as it is indexed: the procedure's title, then the passage (chunker.ts indexText).
    const sample = (await owner.query(`select c.id, s.title->>'fr' || '. ' || c.text as indexed from guide.chunk c join guide.source s on s.id = c.source_id
      where s.procedure_code = 'TN-JUS-007' and c.section = 'step' and c.language = 'fr' order by c.position limit 1`)).rows[0];
    const near = [...((await r.nearest(sample.indexed)) ?? new Map()).entries()].sort((a, b) => b[1] - a[1]);
    assert.equal(near[0]![0], sample.id);
    assert.ok(near[0]![1] > 0.999);
    // Fused: every result is hybrid but an Arabizi question's, which is BM25 alone (work package 7). The test double
    // carries no meaning, so how often the checks still come first is recorded, not asserted: the fusion's weight was
    // set from the real model's evaluation (docs/phase-10/07 §4).
    const misses: string[] = [];
    for (const [q, code] of CHECKS) {
      const x = await r.search(q);
      assert.equal(x.mode, x.analysis.detected.language === 'arabizi' ? 'bm25' : 'hybrid', q);
      if (x.procedures[0]?.code !== code) misses.push(`${q} -> ${x.procedures[0]?.code}`);
    }
    ctx.diagnostic(`hybrid with the hashing test double: ${CHECKS.length - misses.length}/${CHECKS.length} checks first; moved: ${misses.join(' | ') || 'none'}`);
    const other: Embedder = async (t) => ({ ...(await hashing(t)), model: 'another-model' });
    assert.equal((await new Retriever(pool, 'test', other).search('pension alimentaire')).mode, 'bm25', 'no vectors of that model: BM25 alone');
  });

  it('the search route: evaluators and editors of the operator only; a bounded question', async () => {
    const call = async (auth: string | null, body: unknown) => {
      const r = await fetch(`${base}/v1/admin/retrieval/search`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    assert.equal((await call(null, { question: 'x' })).status, 401);
    assert.equal((await call(await token({ tenant_id: randomUUID(), realm_access: { roles: ['guide-evaluator'] } }), { question: 'x' })).status, 403);
    assert.equal((await call(await token({ tenant_id: OPERATOR, realm_access: { roles: ['case-handler'] } }), { question: 'x' })).status, 403);
    const t = await token({ tenant_id: OPERATOR, realm_access: { roles: ['guide-evaluator'] } });
    assert.equal((await call(t, { question: '' })).status, 400);
    assert.equal((await call(t, { question: 'x'.repeat(1001) })).status, 400);
    assert.equal((await call(t, { question: 'x', other: 1 })).status, 400);
    const ok = await call(t, { question: 'الإعانة العدلية' });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.procedures[0].code, 'TN-JUS-006');
    assert.equal(ok.body.procedures[0].review_status, 'unreviewed-draft');
    assert.equal(ok.body.language, 'msa');
    assert.ok(ok.body.passages.every((p: { source_urls: string[] }) => p.source_urls.length > 0));
    assert.equal((await call(await token({ tenant_id: OPERATOR, realm_access: { roles: ['guide-editor'] } }), { question: 'pension alimentaire' })).status, 200);
  });

  it('the gateway route: routes, templates, limits, switches and usage, for the operator\'s evaluators and editors (P10-D3)', async () => {
    const get = async (auth: string | null, method = 'GET') => {
      const r = await fetch(`${base}/v1/admin/gateway`, { method, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
      return { status: r.status, body: await r.json() as Record<string, any> };
    };
    assert.equal((await get(null)).status, 401);
    assert.equal((await get(await token({ tenant_id: randomUUID(), realm_access: { roles: ['guide-editor'] } }))).status, 403);
    const t = await token({ tenant_id: OPERATOR, realm_access: { roles: ['guide-evaluator'] } });
    assert.equal((await get(t, 'POST')).status, 405);
    const ok = await get(t);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.routes, []);
    assert.deepEqual(ok.body.templates.map((x: { id: string; version: number; status: string }) => [x.id, x.version, x.status]), [['guide.answer', 1, 'proposed'], ['guide.answer', 2, 'proposed'], ['guide.notice', 1, 'proposed'], ['workspace.classify', 1, 'proposed'], ['workspace.extract', 1, 'proposed']]);
    assert.equal(ok.body.limits.concurrent, 2);
    assert.deepEqual(ok.body.switches.guide, { enabled: true, foreign_routes: false, stopped: false, runs: true });
    assert.deepEqual(ok.body.usage, []);
  });
});
