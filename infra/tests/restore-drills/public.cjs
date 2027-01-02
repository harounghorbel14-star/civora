'use strict';
// pg-public: the services directory (the core's code) and the Guide's corpus (guide-ai's code), in one database. The
// directory entry is a made-up one; the corpus is the 26 drafts (dev and test only, P10-DEC2).
const assert = require('node:assert/strict');
const { createHash, createPrivateKey, generateKeyPairSync, randomUUID, sign } = require('node:crypto');
const { resolve } = require('node:path');
const { repo, service, Pool, url } = require('./lib.cjs');
const core = service('core');
const guide = service('guide');
const { CatalogueRepository } = core.dist('modules/catalogue/catalogue.repository.js');
const { IntegrityMonitor } = core.dist('modules/catalogue/integrity.js');
const { CONTENT_TYP } = core.dist('modules/catalogue/content-signature.js');
const { CorpusPipeline } = guide.dist('corpus/pipeline.js');
const { CorpusStore } = guide.dist('corpus/store.js');
const { Retriever } = guide.dist('retrieval/retriever.js');

const b64 = (x) => Buffer.from(x).toString('base64url');
const two = (ar, fr) => ({ ar, fr });
/** Stands in for the embedding model: 64 numbers from the text, always the same ones. */
const embed = Object.assign(async (texts) => ({ model: 'drill-hash', checksum: 'd'.repeat(64),
  vectors: texts.map((t) => [...createHash('sha512').update(t).digest()].map((n) => (n - 127.5) / 128)) }), { current: () => ({ model: 'drill-hash', checksum: 'd'.repeat(64) }) });

async function pools(c, fn) {
  const a = new Pool({ connectionString: url(c.port, 'civora_public', 'civora_core_app', c.appPw), max: 2 });
  const g = new Pool({ connectionString: url(c.port, 'civora_public', 'civora_guide_app', c.otherPw), max: 2 });
  for (const p of [a, g]) p.on('error', () => undefined);
  try {
    const store = new CorpusStore(g);
    return await fn({ app: a, catalogue: new CatalogueRepository(a), store, retriever: new Retriever(g, 'test', embed),
      pipeline: new CorpusPipeline(store, 'test', null, resolve(repo, 'content', 'tn', 'curation'), embed) });
  } finally { await Promise.all([a.end(), g.end()]); }
}
async function publish(p, s, version, fee) {
  const draft = { title: two('وثيقة اصطناعية', 'Fiche synthétique'), summary: two('ملخص', 'Résumé'), institution: two('مؤسسة', 'Institution'), change_note: `fee ${fee}`, last_verified_on: new Date().toISOString().slice(0, 10),
    requirements: [{ kind: 'step', position: 1, text: two('الخطوة', 'Étape'), source_ids: [s.source] }, { kind: 'document', position: 1, text: two('وثيقة', 'Pièce'), source_ids: [s.source] },
      { kind: 'fee', position: 1, text: two('معلوم', 'Frais'), amount_tnd: fee, source_ids: [s.source] }] };
  const q = async (text, v) => (await p.app.query(text, v)).rows[0];
  if (version === 1) s.service = (await q('select catalogue.create_service($1, $2, $3, $4, $5) as id', ['TN-TST-001', 'drill-service', 'civil-status', s.author, draft])).id;
  else await q('select catalogue.put_draft($1, $2, $3, $4)', [s.service, version, s.author, draft]);
  await q('select catalogue.submit($1, $2, $3)', [s.service, version, s.author]);
  const canonical = await p.catalogue.canonical(s.service, version);
  const header = b64(JSON.stringify({ alg: 'ES256', typ: CONTENT_TYP }));
  const sig = sign('sha256', Buffer.from(`${header}.${b64(canonical)}`), { key: createPrivateKey(s.signing), dsaEncoding: 'ieee-p1363' });
  await p.catalogue.approve(s.service, version, s.approver, createHash('sha256').update(canonical).digest(), `${header}..${b64(sig)}`,
    { sources_checked: true, legal_basis_in_force: true, review_findings_confirmed: true, note: 'Synthetic entry of a restore drill.' });
  await q('select catalogue.publish($1, $2, $3)', [s.service, version, s.approver]);
}
const integrity = (p, s) => new IntegrityMonitor(p.catalogue, async () => s.jwk, () => undefined).runOnce();
const feeNow = async (p, s) => Number((await p.app.query(`select r.amount_tnd from catalogue.published_requirement r join catalogue.published_version v on v.service_id = r.service_id and v.version = r.version
  where v.service_id = $1 and v.state = 'published' and r.kind = 'fee'`, [s.service])).rows[0].amount_tnd);

module.exports = {
  database: 'civora_public',
  async seed(c, s) {
    const k = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    Object.assign(s, { signing: k.privateKey.export({ type: 'pkcs8', format: 'pem' }), jwk: k.publicKey.export({ format: 'jwk' }), author: randomUUID(), approver: randomUUID() });
    await pools(c, async (p) => {
      s.source = (await p.app.query("select catalogue.add_source('official-page', 'Synthetic page', 'Synthetic publisher', 'https://example.invalid/drill', null, 'fr', current_date, $1) as id", [s.author])).rows[0].id;
      await p.pipeline.registerAllDrafts('drill');
    });
  },
  async before(c, s) {
    await pools(c, async (p) => {
      await publish(p, s, 1, 5);
      s.question = "aide judiciaire : quelles pièces faut-il ?";
      s.found = [...(await p.retriever.nearest(s.question)).entries()];
    });
  },
  /** After the chosen moment: a corrected fee is published, and a source is taken out of the Guide's answers. */
  async after(c, s) {
    await pools(c, async (p) => {
      await publish(p, s, 2, 7);
      s.withdrawn = (await p.store.list())[0].id;
      await p.store.withdraw(s.withdrawn, 'drill-editor', 'synthetic: the page is out of date');
    });
  },
  async latest(c, s, check) {
    await check('the directory shows the corrected fee, both versions keep a valid signature, and the withdrawn source stays out', () => pools(c, async (p) => {
      const i = await integrity(p, s);
      assert.deepEqual([i.checked, i.signatures, i.failures.length, await feeNow(p, s)], [2, 2, 0, 7]);
      assert.equal((await p.store.get(s.withdrawn)).status, 'withdrawn');
    }));
  },
  async moment(c, s, check) {
    await check('the directory entry is there and its signature is valid', () => pools(c, async (p) => {
      const i = await integrity(p, s);
      assert.deepEqual([i.checked, i.signatures, i.failures.length, i.published], [1, 1, 0, 1]);
    }));
    await check('the Guide finds the same passages as before the loss: by meaning (pgvector) and by words', () => pools(c, async (p) => {
      assert.deepEqual([...(await p.retriever.nearest(s.question)).entries()], s.found);
      assert.ok(s.found.length > 0);
      assert.ok((await new Retriever(p.store.pool ?? p.retriever.pool, 'test').search(s.question)).passages.length > 0);
    }));
    await check('the danger is real: the old fee is shown again with a valid signature, and the withdrawn source is used again. No check can see it', () => pools(c, async (p) => {
      assert.equal(await feeNow(p, s), 5);
      assert.equal((await p.store.get(s.withdrawn)).status, 'active');
    }));
    await check('the editors\' step: the correction is published again and the source withdrawn again', () => pools(c, async (p) => {
      await publish(p, s, 2, 7);
      await p.store.withdraw(s.withdrawn, 'drill-editor', 'synthetic: again after the restore');
      assert.equal(await feeNow(p, s), 7);
      assert.equal((await integrity(p, s)).failures.length, 0);
    }));
  },
};
