import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client, Pool } from 'pg';
import { StaffVerifier } from './auth/staff';
import { CorpusPipeline, type Embedder } from './corpus/pipeline';
import { dropDatabase, freshGuideDatabase, migrate, testGateway, unusedGuide } from './db.test.helper';
import { CorpusStore } from './corpus/store';
import { createGuideServer } from './http';
import { Retriever } from './retrieval/retriever';
import { normalise } from './text/normalise';

/**
 * The corpus on a real PostgreSQL with pgvector: the migration, its constraints, the guide's account, indexing the 26
 * drafts, and the admin routes. GUIDE_TEST_DATABASE_URL names a superuser connection (pgvector is not a trusted
 * extension); it is its own variable because the main CI job's PostgreSQL has no pgvector. CIVORA_GUIDE_DB_TESTS=required
 * (the guide CI job) turns a missing URL into a failure instead of a skip.
 */
const adminUrl = process.env.GUIDE_TEST_DATABASE_URL;
if (process.env.CIVORA_GUIDE_DB_TESTS === 'required' && !adminUrl) throw new Error('CIVORA_GUIDE_DB_TESTS=required but GUIDE_TEST_DATABASE_URL is not set');
const repo = resolve(__dirname, '..', '..', '..', '..');
const DRAFTS = resolve(repo, 'content', 'tn', 'curation');
const ISS = 'http://kc.test/realms/civora-staff';
const OPERATOR = randomUUID();

describe('guide corpus on PostgreSQL (P10-D1, DB1–DB3, API3)', { skip: !adminUrl && 'GUIDE_TEST_DATABASE_URL is not set' }, () => {
  let dbName = '';
  let owner: Client;
  let pool: Pool;
  let server: Server;
  let base = '';
  let tmp = '';
  let token: (claims: Record<string, unknown>) => Promise<string>;

  before(async () => {
    const db = await freshGuideDatabase(adminUrl as string, 'guide_db');
    dbName = db.dbName;
    owner = new Client({ connectionString: db.ownerUrl });
    await owner.connect();
    // Phase 5's catalogue schema stands in for the other owner on pg-public: the guide's account must see none of it.
    await owner.query('create schema catalogue; create table catalogue.service (id int); revoke all on schema catalogue from public');
    migrate(db.ownerUrl);
    pool = new Pool({ connectionString: db.appUrl, max: 5 });

    tmp = mkdtempSync(join(tmpdir(), 'guide-test-'));
    const k = await generateKeyPair('ES256', { extractable: true });
    writeFileSync(join(tmp, 'jwks.json'), JSON.stringify({ keys: [{ ...(await exportJWK(k.publicKey)), kid: 'k1', alg: 'ES256' }] }));
    token = (claims) => new SignJWT({ typ: 'Bearer', ...claims }).setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(ISS).setAudience('civora-guide').setSubject(randomUUID()).setIssuedAt().setExpirationTime('5m').sign(k.privateKey);
    const store = new CorpusStore(pool);
    server = createGuideServer({
      store, pipeline: new CorpusPipeline(store, 'test', null, DRAFTS), operatorTenant: OPERATOR, retriever: new Retriever(pool, 'test'), gateway: testGateway(), ...unusedGuide(),
      verifier: new StaffVerifier(ISS, 'http://unused', join(tmp, 'jwks.json')),
      ready: async () => (await pool.query('select 1 from guide.corpus_state')).rowCount === 1, log: () => undefined,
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

  it('normalises exactly as the directory\'s SQL function (P5-A3)', async () => {
    const sql = readFileSync(resolve(repo, 'services', 'core', 'migrations-public', '1765238400000_catalogue.sql'), 'utf8');
    const fn = /CREATE FUNCTION catalogue\.normalise[\s\S]*?\$\$;/.exec(sql)?.[0];
    assert.ok(fn, 'the directory\'s normalise function was not found');
    await owner.query(fn.replace('catalogue.normalise', 'public.p5_normalise'));
    const samples = ['الإدارة العامة للأداءات', 'بالمكتب والوثائق وللمواطن', 'مُعَرِّفٌ جِبَائِيّ', 'ـــالبطاقة', 'Déclaration de DÉVISES à la Douane, ça va',
      'Bureau d\'ordre (DGE) — n° 2008-201', 'فالمطلب كالعادة', 'ال إدارة'];
    for (const t of samples) {
      const r = await owner.query('select public.p5_normalise($1) as n', [t]);
      assert.equal(normalise(t), r.rows[0].n, t);
    }
  });

  it('the guide\'s account sees nothing of the catalogue and cannot change the schema', async () => {
    await assert.rejects(pool.query('select * from catalogue.service'), /permission denied/);
    await assert.rejects(pool.query('create table guide.x (id int)'), /permission denied/);
    await assert.rejects(pool.query('delete from guide.source'), /permission denied/);
    await assert.rejects(pool.query('delete from guide.corpus_state'), /permission denied/);
  });

  it('indexes the 26 drafts once; a second run changes nothing', async () => {
    const pipeline = new CorpusPipeline(new CorpusStore(pool), 'test', null, DRAFTS);
    const first = await pipeline.registerAllDrafts('test');
    assert.deepEqual(first, { registered: 26, changed: 26 });
    const v = Number((await pool.query('select version from guide.corpus_state')).rows[0].version);
    assert.equal(v, 26);
    const second = await pipeline.registerAllDrafts('test');
    assert.deepEqual(second, { registered: 26, changed: 0 });
    assert.equal(Number((await pool.query('select version from guide.corpus_state')).rows[0].version), v);
    const s = await pool.query(`select count(*)::int n, count(*) filter (where served_in = 'dev-test' and review_status = 'unreviewed-draft' and human_reviewer is null)::int drafts from guide.source`);
    assert.deepEqual(s.rows[0], { n: 26, drafts: 26 });
    const c = await pool.query(`select count(*)::int n, count(distinct language)::int langs, min(cardinality(source_urls))::int min_urls,
      (select count(*)::int from guide.chunk_term) terms from guide.chunk`);
    assert.ok(c.rows[0].n > 100 && c.rows[0].langs === 2 && c.rows[0].min_urls >= 1 && c.rows[0].terms > 1000, JSON.stringify(c.rows[0]));
  });

  it('the database refuses a draft served outside dev and test, and an unreviewed published source', async () => {
    const row = (await pool.query(`select * from guide.source limit 1`)).rows[0];
    await assert.rejects(pool.query(`update guide.source set served_in = 'all' where id = $1`, [row.id]), /draft_only_dev_test/);
    await assert.rejects(pool.query(`update guide.source set human_reviewer = 'someone' where id = $1`, [row.id]), /draft_only_dev_test/);
    await assert.rejects(pool.query(`insert into guide.source (kind, procedure_code, procedure_slug, procedure_version, title, publisher, official_sources,
      retrieved_at, last_verified_on, checksum, review_status, licence_status, served_in, registered_by)
      values ('catalogue-published', 'TN-TST-001', 'test', 1, '{}', 'p', '[{}]', now(), current_date, repeat('a', 64), 'approved-published', 'licence', 'all', 't')`),
    /published_is_reviewed/);
    await assert.rejects(pool.query(`insert into guide.chunk (source_id, language, section, position, text, source_urls, length) values ($1, 'fr', 'step', 99, 'x', '{}', 1)`, [row.id]),
      /check constraint/);
  });

  it('stores embeddings of any dimension with the model\'s checksum (pgvector)', async () => {
    const chunk = (await pool.query('select id from guide.chunk limit 1')).rows[0].id;
    await pool.query(`insert into guide.embedding (chunk_id, model, model_checksum, embedding) values ($1, 'test-model', repeat('b', 64), '[0.1,0.2,0.3]')`, [chunk]);
    const r = await pool.query(`select (embedding <=> '[0.1,0.2,0.3]')::float d from guide.embedding where chunk_id = $1`, [chunk]);
    assert.ok(Math.abs(r.rows[0].d) < 1e-6);
  });

  it('unchanged content is indexed again only when its passages lack vectors from the embedding model in use (work package 7)', async () => {
    let model = { model: 'synthetic-embed-a', checksum: 'a'.repeat(64) };
    const calls: number[] = [];
    const embed: Embedder = Object.assign(async (texts: string[]) => {
      calls.push(texts.length);
      return { ...model, vectors: texts.map((_, i) => [1, i % 5, 2]) };
    }, { current: () => model });
    const pipeline = new CorpusPipeline(new CorpusStore(pool), 'test', null, DRAFTS, embed);
    const vectors = async (m: string) => Number((await pool.query(`select count(*) n from guide.embedding e join guide.chunk c on c.id = e.chunk_id where e.model = $1`, [m])).rows[0].n);
    const passages = Number((await pool.query('select count(*) n from guide.chunk')).rows[0].n);
    assert.deepEqual(await pipeline.registerAllDrafts('test'), { registered: 26, changed: 26 }, 'the content came before the model');
    assert.equal(await vectors('synthetic-embed-a'), passages);
    assert.equal(calls.length, 26);
    assert.deepEqual(await pipeline.registerAllDrafts('test'), { registered: 26, changed: 0 }, 'every passage has its vector');
    assert.equal(calls.length, 26, 'and the model is not called');
    model = { model: 'synthetic-embed-b', checksum: 'b'.repeat(64) };
    assert.deepEqual(await pipeline.registerAllDrafts('test'), { registered: 26, changed: 26 }, 'another model: indexed again');
    assert.equal(await vectors('synthetic-embed-b'), passages);
    assert.equal(await vectors('synthetic-embed-a'), 0, 'the old vectors went with the old passages');
    model = { model: 'synthetic-embed-b', checksum: 'c'.repeat(64) };
    assert.deepEqual(await pipeline.registerAllDrafts('test'), { registered: 26, changed: 26 }, 'the same name with another checksum is another model');
    const without = new CorpusPipeline(new CorpusStore(pool), 'test', null, DRAFTS);
    assert.deepEqual(await without.registerAllDrafts('test'), { registered: 26, changed: 0 }, 'without an embedding model, vectors are not asked for');
  });

  describe('admin routes', () => {
    const call = async (method: string, path: string, auth?: string, body?: unknown) => {
      const r = await fetch(`${base}${path}`, { method, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, type: r.headers.get('content-type'), body: await r.json() as Record<string, any> };
    };

    it('needs a valid staff token of the operator\'s tenant with the guide-editor role', async () => {
      assert.equal((await call('GET', '/v1/admin/corpus/sources')).status, 401);
      assert.equal((await call('GET', '/v1/admin/corpus/sources', 'x'.repeat(40))).status, 401);
      assert.equal((await call('GET', '/v1/admin/corpus/sources', await token({ tenant_id: randomUUID(), realm_access: { roles: ['guide-editor'] } }))).status, 403);
      assert.equal((await call('GET', '/v1/admin/corpus/sources', await token({ tenant_id: OPERATOR, realm_access: { roles: ['catalogue-editor'] } }))).status, 403);
      assert.equal((await call('GET', '/v1/admin/corpus/sources', await token({ tenant_id: OPERATOR }))).status, 403);
      const r = await call('GET', '/v1/admin/corpus/sources', await token({ tenant_id: OPERATOR, realm_access: { roles: ['guide-editor'] } }));
      assert.equal(r.status, 200);
      assert.equal(r.body.sources.length, 26);
      // The version counts every change, the earlier tests' re-indexing included (work package 7 added three rounds).
      assert.equal(r.body.corpus_version, Number((await pool.query('select version from guide.corpus_state')).rows[0].version));
      assert.ok(r.body.corpus_version >= 26);
    });

    it('registers and reindexes a source; refuses a bad body, an unknown draft and an unknown source', async () => {
      const t = await token({ tenant_id: OPERATOR, realm_access: { roles: ['guide-editor'] } });
      const reg = await call('POST', '/v1/admin/corpus/sources', t, { kind: 'curation-draft', code: 'TN-DOU-001' });
      assert.equal(reg.status, 200, 'already indexed and unchanged');
      assert.equal(reg.body.changed, false);
      assert.equal(reg.body.source.review_status, 'unreviewed-draft');
      const re = await call('POST', `/v1/admin/corpus/sources/${reg.body.source.id}:reindex`, t);
      assert.equal(re.status, 200);
      assert.equal(re.body.changed, false);
      assert.equal((await call('POST', `/v1/admin/corpus/sources/${randomUUID()}:reindex`, t)).status, 404);
      const bad = await call('POST', '/v1/admin/corpus/sources', t, { kind: 'curation-draft', code: 'TN-DOU-001', extra: 1 });
      assert.equal(bad.status, 400);
      assert.equal(bad.type, 'application/problem+json');
      assert.equal((await call('POST', '/v1/admin/corpus/sources', t, { kind: 'web-page', code: 'TN-DOU-001' })).status, 400);
      assert.equal((await call('POST', '/v1/admin/corpus/sources', t, { kind: 'curation-draft', code: 'TN-ZZZ-999' })).status, 422);
      assert.equal((await call('POST', '/v1/admin/corpus/sources', t, { kind: 'catalogue-published', code: 'TN-DOU-001' })).status, 422, 'no directory configured');
      assert.equal((await call('GET', '/v1/admin/nothing', t)).status, 404);
    });

    it('a reindex after the content changed replaces the chunks and raises the corpus version', async () => {
      const store = new CorpusStore(pool);
      const before = await store.corpusVersion();
      const changedDir = mkdtempSync(join(tmpdir(), 'guide-drafts-'));
      const doc = JSON.parse(readFileSync(join(DRAFTS, 'douane.json'), 'utf8'));
      doc.procedures[0].draft.requirements[0].text.fr += ' (modifié)';
      writeFileSync(join(changedDir, 'douane.json'), JSON.stringify(doc));
      const id = (await pool.query(`select id from guide.source where procedure_code = 'TN-DOU-001'`)).rows[0].id;
      const r = await new CorpusPipeline(store, 'test', null, changedDir).reindex(id, 'test');
      assert.equal(r.changed, true);
      assert.equal(await store.corpusVersion(), before + 1);
      assert.equal(r.source.indexedCorpusVersion, before + 1);
      const t = await pool.query(`select text from guide.chunk where source_id = $1 and language = 'fr' and text like '%(modifié)'`, [id]);
      assert.equal(t.rowCount, 1);
      rmSync(changedDir, { recursive: true, force: true });
    });

    it('a pipeline outside dev and test refuses drafts, whatever its configuration', async () => {
      const store = new CorpusStore(pool);
      const id = (await pool.query(`select id from guide.source limit 1`)).rows[0].id;
      await assert.rejects(new CorpusPipeline(store, 'staging', null, DRAFTS).reindex(id, 'test'), /refused in staging/);
      await assert.rejects(new CorpusPipeline(store, 'prod', null, DRAFTS).registerAllDrafts('test'), /refused in prod/);
    });

    it('readiness and liveness', async () => {
      assert.equal((await call('GET', '/healthz/live')).status, 200);
      assert.equal((await call('GET', '/healthz/ready')).status, 200);
    });
  });
});
