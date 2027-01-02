'use strict';
// pg-core: mandates and credentials, through the functions the core itself calls, as the core's own account (row-level
// security applies). Synthetic people and a synthetic issuer only (ADR-025).
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, randomUUID } = require('node:crypto');
const { url, withClient } = require('./lib.cjs');
const digest = (x) => createHash('sha256').update(x).digest();
const day = 86_400_000;
const use = (c, fn) => withClient(url(c.port, 'civora_core', 'civora_core_app', c.appPw), fn);
async function as(q, person, fn) {
  await q.query('begin');
  try {
    await q.query("select set_config('app.person_id', $1, true)", [person]);
    const r = await fn(q);
    await q.query('commit');
    return r;
  } catch (e) { await q.query('rollback'); throw e; }
}
const one = async (q, text, v) => (await q.query(text, v)).rows[0];
const issue = (q, s, person) => one(q, 'select * from wallet.record_issuance($1, $2, $3, $4, $5)', [s.type, person, 'A'.repeat(43), new Date(Date.now() + 30 * day), 'issuer-system:drill']);
const mandate = (q, s, person) => as(q, person, async () => (await one(q, 'select status from iam.mandate where id = $1', [s.mandate]))?.status ?? null);
/** What a verifier reads: the credential's two bits in the published status list. */
const bits = async (q, cred) => {
  const b = (await one(q, 'select bitmap from wallet.status_list where id = $1', [cred.status_list_id])).bitmap;
  return (b[Math.floor(cred.status_idx / 4)] >> ((cred.status_idx % 4) * 2)) & 3;
};

module.exports = {
  database: 'civora_core',
  async seed(c, s) {
    await use(c, async (q) => {
      const person = async (sub) => (await one(q, 'select iam.ensure_person($1, $2, null, $3) as id', ['citizens', sub, 'ar-TN'])).id;
      Object.assign(s, { one: await person(randomUUID()), two: await person(randomUUID()), other: await person(randomUUID()) });
      const display = { ar: 'اصطناعي', fr: 'Synthétique', en: 'Synthetic' };
      const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
      const issuer = (await one(q, 'select wallet.register_issuer($1, $2, $3, $4, $5, $6, $7) as id',
        ['drill-registry', 'https://drill.invalid/issuers/drill-registry', display, 'drill-1', jwk, 'drill', '01'])).id;
      s.type = (await one(q, 'select wallet.register_credential_type($1, $2, $3, $4, $5, $6, null, null) as id',
        [issuer, 'urn:civora:tn:synthetic:drill:1', display, ['given_name'], ['given_name'], 365])).id;
    });
  },
  async before(c, s) {
    await use(c, async (q) => {
      s.mandate = await as(q, s.one, async () => (await one(q, 'select iam.create_mandate($1, now(), $2, $3) as id', [['cases:submit'], new Date(Date.now() + 30 * day), digest('drill-code')])).id);
      assert.equal(await as(q, s.two, async () => (await one(q, 'select iam.accept_mandate($1, $2) as ok', [s.mandate, digest('drill-code')])).ok), true);
      s.revoked = await issue(q, s, s.one);
      s.kept = await issue(q, s, s.two);
    });
  },
  /** After the chosen moment: the mandate is cancelled, a credential is revoked (a lost telephone), another is issued. */
  async after(c, s) {
    await use(c, async (q) => {
      assert.equal(await as(q, s.one, async () => (await one(q, 'select iam.revoke_mandate($1) as ok', [s.mandate])).ok), true);
      await q.query('select wallet.set_credential_status($1, $2, $3, $4)', [s.revoked.issued_credential_id, 'revoked', 'lost-device', 'holder:self']);
      s.late = await issue(q, s, s.two);
    });
  },
  async latest(c, s, check) {
    await check('the cancelled mandate stays cancelled, and verifiers still read the lost credential as revoked', () => use(c, async (q) => {
      assert.equal(await mandate(q, s, s.two), 'revoked');
      assert.deepEqual([await bits(q, s.revoked), await bits(q, s.kept)], [1, 0]);
    }));
  },
  async moment(c, s, check) {
    await check('a person sees their own rows and nobody else\'s, and the core\'s account cannot change a table directly', () => use(c, async (q) => {
      assert.deepEqual([await mandate(q, s, s.one), await mandate(q, s, s.two), await mandate(q, s, s.other)], ['active', 'active', null]);
      assert.equal((await q.query('select * from iam.mandate')).rowCount, 0);
      await assert.rejects(q.query("update wallet.issued_credential set status = 'valid'"), /permission denied/);
    }));
    await check('the danger is real (S11-17, open): the cancelled mandate is active again, the lost credential reads as valid, and the one issued since is unknown', () => use(c, async (q) => {
      assert.equal(await mandate(q, s, s.two), 'active');
      assert.equal(await bits(q, s.revoked), 0);
      const known = await as(q, s.two, async () => (await q.query('select 1 from wallet.issued_credential where id = $1', [s.late.issued_credential_id])).rowCount);
      assert.equal(known, 0);
    }));
  },
};
