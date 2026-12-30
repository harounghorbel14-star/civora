import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client, Pool } from 'pg';
import { APP_ROLE_TEST_PASSWORD, ensureAppRole } from '../../common/app-role.test.helper';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');
const migrate = (url: string, ...args: string[]) => execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
  [...args, '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
  { cwd: root, env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
const display = (en: string) => ({ ar: `${en} (ar)`, fr: `${en} (fr)`, en });

function ceremonyRecord(kid: string, keyId: string): Record<string, unknown> {
  const j = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const thumbprint = createHash('sha256').update(JSON.stringify({ crv: j.crv, kty: j.kty, x: j.x, y: j.y })).digest('base64url');
  return {
    ceremony: 'issuer-key-generation', at: new Date().toISOString(),
    token: { label: 'civora-wallet', serial: 'SIM-0001', module: '/usr/lib/softhsm/libsofthsm2.so' },
    key: { label: kid, id: keyId, kid, alg: 'ES256', private_key_attributes: 'sensitive,never-extractable' },
    public_jwk: { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, kid, alg: 'ES256', use: 'sig' }, jwk_thumbprint_sha256: thumbprint,
    test_signature: 'verified with the exported public key', operator: 'Test operator', witnesses: ['Test witness'],
  };
}

const row = (n: string) => ({ given_name: 'Amira', family_name: 'Ben Salah', birth_date: '2001-03-14', degree_level: 'licence', degree_title: 'Licence (synthétique)',
  field_of_study: 'Informatique', award_date: '2026-07-01', diploma_number: n });
/** A stand-in for a signed SD-JWT VC (this test checks the schema; the e2e test signs real ones in SoftHSM). */
const fakeCredential = () => `${randomBytes(12).toString('base64url')}.${randomBytes(24).toString('base64url')}.${randomBytes(32).toString('base64url')}~`;

/** Diploma batches in the database (migration wallet-diploma-batch; docs/phase-9/09). Synthetic data only. */
describe('diploma batches: wallet.diploma_batch, wallet.diploma and their functions', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let url = '';
  let owner: Client;
  let app: Pool;
  const university = randomUUID();
  const other = randomUUID();
  const officer = randomUUID();
  const approver = randomUUID();

  before(async () => {
    dbName = `diploma_batch_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    // One role for the whole server: set up behind the shared advisory lock, never with a bare ALTER ROLE (two at once
    // fail one with "tuple concurrently updated"; see the helper).
    const appPw = APP_ROLE_TEST_PASSWORD;
    await ensureAppRole(admin, appPw);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    url = u.toString();
    migrate(url, 'up');
    owner = new Client({ connectionString: url });
    await owner.connect();
    for (const [slug, tenant, keyId] of [['sim-university', university, '0a'], ['sim-other', other, '0b']] as const) {
      const id = (await owner.query('select wallet.register_education_issuer($1,$2,$3,$4,$5) as id',
        [slug, `https://wallet.civora-cell.invalid/issuers/${slug}`, display(`University ${slug} (SIMULATED)`), tenant, ceremonyRecord(`${slug}-1`, keyId)])).rows[0].id;
      // One diploma type per cell (its vct is unique; docs/phase-9/08 §5.4): the second university has none.
      if (slug === 'sim-university') await owner.query('select wallet.register_diploma_type($1)', [id]);
    }
    u.username = 'civora_core_app';
    u.password = appPw;
    app = new Pool({ connectionString: u.toString(), max: 2 });
  });

  after(async () => {
    await app?.end();
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
    await admin.end();
  });

  const code = async (p: Promise<unknown>): Promise<string> => {
    try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
  };
  const prepare = async (rows: unknown[], key = randomBytes(16).toString('hex'), slug = 'sim-university', tenant = university, actor = officer, digest = randomBytes(32)) =>
    (await app.query('select * from wallet.prepare_diploma_batch($1, $2, $3, $4, $5, $6)', [slug, tenant, actor, key, digest, JSON.stringify(rows)])).rows[0];
  const issueAll = async (batch: string) => {
    const toSign = (await app.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [batch, university, approver])).rows;
    const items = toSign.map((r) => ({ id: r.diploma_id, credential: fakeCredential(), collection_digest: randomBytes(32).toString('hex') }));
    await app.query('select wallet.store_signed_diplomas($1, $2, $3)', [batch, approver, JSON.stringify(items)]);
    return items;
  };

  it('the application reaches the tables only through the functions; it cannot issue a diploma through Phase 4\'s issuance', async () => {
    for (const t of ['diploma_batch', 'diploma', 'diploma_event', 'diploma_collection_failure']) {
      assert.equal(await code(app.query(`select * from wallet.${t}`)), '42501', t);
    }
    assert.equal(await code(app.query('select wallet.next_diploma_status($1, 2::smallint)', [randomUUID()])), '42501', 'an internal function');
    assert.equal(await code(app.query('select wallet.education_issuer_of($1, $2)', ['sim-university', university])), '42501', 'an internal function');
    const type = (await owner.query("select id from wallet.credential_type where vct = 'urn:civora:tn:synthetic:diploma:1'")).rows[0].id;
    assert.equal(await code(owner.query("select * from wallet.record_issuance($1, $2, $3, now() + interval '30 days', 'issuer-system:test')",
      [type, randomUUID(), randomBytes(32).toString('base64url')])), '22023', 'a diploma comes from its university\'s batch only');
  });

  it('prepare: idempotent per key and content; numbers twice or already issued; the institution\'s own issuer only; the row cap (PV-22)', async () => {
    const key = randomBytes(16).toString('hex');
    const digest = randomBytes(32);
    const a = await prepare([row('DB-A-0001'), row('DB-A-0002')], key, 'sim-university', university, officer, digest);
    assert.equal(a.outcome, 'created');
    assert.equal((await prepare([row('DB-A-0001'), row('DB-A-0002')], key, 'sim-university', university, officer, digest)).outcome, 'same');
    assert.equal((await prepare([row('DB-A-0001')], key, 'sim-university', university, officer, randomBytes(32))).outcome, 'conflict');
    const twice = await prepare([row('DB-A-0003'), row('DB-A-0003')]);
    assert.equal(twice.outcome, 'duplicate');
    assert.deepEqual(twice.duplicates, ['DB-A-0003']);
    assert.equal((await prepare([row('DB-A-0001')])).duplicates[0], 'DB-A-0001', 'already in a batch of this university');
    assert.equal(await code(prepare([row('DB-A-0001')], undefined, 'sim-other', other)), '55000', 'a university without a diploma type takes no batch');
    assert.equal(await code(prepare([row('DB-X-0001')], undefined, 'sim-university', other)), '42501', 'not this institution\'s issuer');
    assert.equal(await code(prepare([row('DB-X-0001')], undefined, 'demo-nope', university)), '42501');
    assert.equal(await code(prepare([row('DB-X-0001')], 'short')), '23514', 'the key\'s form');
    assert.equal(await code(prepare([])), '22023');
    assert.equal(await code(prepare(Array.from({ length: 2001 }, (_, i) => row(`DB-C-${i}`)))), '22023', 'PV-22');
    await owner.query('update wallet.issuer_profile set max_batch_rows = 2 where tenant_id = $1', [university]);
    assert.equal(await code(prepare([row('DB-C-0001'), row('DB-C-0002'), row('DB-C-0003')])), '22023', 'the issuer\'s own cap');
    await owner.query('update wallet.issuer_profile set max_batch_rows = 2000 where tenant_id = $1', [university]);
    assert.equal(await code(owner.query('update wallet.issuer_profile set max_batch_rows = 2001 where tenant_id = $1', [university])), '23514');
  });

  it('approve and reject: a second person of the same institution (PV-21), once; status entries for every row; signed diplomas stored only while being issued', async () => {
    const b = (await prepare([row('DB-B-0001'), row('DB-B-0002'), row('DB-B-0003')])).batch_id;
    assert.equal(await code(app.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [b, university, officer])), '42501', 'never the person who prepared it');
    assert.equal(await code(owner.query('update wallet.diploma_batch set status = $2, decided_by = prepared_by, decided_at = now() where id = $1', [b, 'approved'])), '23514', 'nor by hand');
    assert.equal(await code(app.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [b, other, approver])), 'P0002', 'another institution');
    assert.equal(await code(app.query('select wallet.store_signed_diplomas($1, $2, $3)', [b, approver, '[]'])), '55000', 'nothing is stored before approval');
    const toSign = (await app.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [b, university, approver])).rows;
    assert.equal(toSign.length, 3);
    assert.equal(new Set(toSign.map((r) => r.status_idx)).size, 3);
    assert.ok(toSign.every((r) => r.expires_at > new Date(Date.now() + 3600 * 24 * 3000 * 1000)), 'the type\'s validity (3,650 days)');
    // Signing stopped after one: approving again resumes with the two left.
    await app.query('select wallet.store_signed_diplomas($1, $2, $3)', [b, approver, JSON.stringify([{ id: toSign[0].diploma_id, credential: fakeCredential(), collection_digest: randomBytes(32).toString('hex') }])]);
    assert.equal((await owner.query('select status from wallet.diploma_batch where id = $1', [b])).rows[0].status, 'approved');
    const left = (await app.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [b, university, approver])).rows;
    assert.deepEqual(left.map((r) => r.diploma_id).sort(), toSign.slice(1).map((r) => r.diploma_id).sort());
    assert.equal((await app.query('select wallet.store_signed_diplomas($1, $2, $3) as n', [b, approver, JSON.stringify(left.map((r) => ({ id: r.diploma_id, credential: fakeCredential(), collection_digest: randomBytes(32).toString('hex') })))])).rows[0].n, 2);
    assert.equal((await owner.query('select status from wallet.diploma_batch where id = $1', [b])).rows[0].status, 'issued');
    assert.equal(await code(app.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [b, university, approver])), '55000', 'decided once');
    assert.equal(await code(app.query('select wallet.reject_diploma_batch($1, $2, $3, $4)', [b, university, approver, 'other'])), '55000');

    const r = (await prepare([row('DB-R-0001')])).batch_id;
    assert.equal(await code(app.query('select wallet.reject_diploma_batch($1, $2, $3, $4)', [r, university, officer, 'other'])), '42501');
    assert.equal(await code(app.query('select wallet.reject_diploma_batch($1, $2, $3, $4)', [r, university, approver, 'because'])), '23514', 'a listed reason');
    await app.query('select wallet.reject_diploma_batch($1, $2, $3, $4)', [r, university, approver, 'not-ours']);
    assert.equal((await owner.query('select count(*)::int as n from wallet.diploma where batch_id = $1', [r])).rows[0].n, 0, 'no claims kept');
    assert.deepEqual((await owner.query('select action from wallet.diploma_event where batch_id = $1 order by id', [r])).rows.map((e) => e.action), ['prepared', 'rejected']);
  });

  it('status: the institution\'s own diplomas, reasons that fit (PV-28), revocation final, the status list\'s bits and version', async () => {
    const b = (await prepare([row('DB-S-0001')])).batch_id;
    const [item] = await issueAll(b);
    const d = (await owner.query('select * from wallet.diploma where id = $1', [item!.id])).rows[0];
    const bits = async () => (await owner.query('select get_byte(bitmap, $2 / 4) >> (($2 % 4) * 2) & 3 as v, version from wallet.status_list where id = $1', [d.status_list_id, d.status_idx])).rows[0];
    const v0 = (await bits()).version;
    const set = (status: string, reason: string, tenant = university) => app.query('select wallet.set_diploma_status($1, $2, $3, $4, $5) as v', [d.id, tenant, status, reason, approver]);
    assert.equal(await code(set('revoked', 'fraud', other)), '23503', 'another institution');
    assert.equal(await code(set('revoked', 'holder-request')), '22023');
    assert.equal(await code(set('suspended', 'fraud')), '22023');
    await set('suspended', 'under-review');
    assert.equal((await bits()).v, 2);
    await set('valid', 'review-cleared');
    assert.equal((await bits()).v, 0);
    await set('revoked', 'data-changed');
    const after = await bits();
    assert.equal(after.v, 1);
    assert.equal(Number(after.version), Number(v0) + 3);
    assert.equal(await code(set('valid', 'review-cleared')), '55000', 'final');
    const unsigned = (await prepare([row('DB-S-0002')])).batch_id;
    const p = (await owner.query('select id from wallet.diploma where batch_id = $1', [unsigned])).rows[0].id;
    assert.equal(await code(app.query('select wallet.set_diploma_status($1, $2, $3, $4, $5)', [p, university, 'revoked', 'fraud', approver])), '55000', 'not issued');
  });

  it('collection: a code once, by one person; unknown codes and others\' codes counted; locked after 10 in a day; new codes only before collection', async () => {
    const b = (await prepare([row('DB-K-0001'), row('DB-K-0002')])).batch_id;
    const items = await issueAll(b);
    const graduate = randomUUID();
    const collect = async (person: string, digestHex: string) => (await app.query('select * from wallet.collect_diploma($1, $2)', [person, Buffer.from(digestHex, 'hex')])).rows[0];
    assert.equal((await collect(graduate, items[0]!.collection_digest)).outcome, 'collected');
    assert.equal((await collect(graduate, items[0]!.collection_digest)).outcome, 'already-yours');
    const held = (await app.query('select * from wallet.diplomas_of($1)', [graduate])).rows;
    assert.equal(held.length, 1);
    assert.equal(held[0].claims.diploma_number, 'DB-K-0001');
    assert.equal(held[0].simulated, true);
    const thief = randomUUID();
    assert.equal((await collect(thief, items[0]!.collection_digest)).outcome, 'unknown', 'someone else\'s code');
    for (let i = 0; i < 9; i++) assert.equal((await collect(thief, randomBytes(32).toString('hex'))).outcome, 'unknown');
    assert.equal((await collect(thief, items[1]!.collection_digest)).outcome, 'locked', 'PV-27');
    await owner.query("update wallet.diploma_collection_failure set at = now() - interval '25 hours' where person_id = $1", [thief]);
    assert.equal((await collect(thief, items[1]!.collection_digest)).outcome, 'collected', 'a day later');

    const c = (await prepare([row('DB-K-0003')])).batch_id;
    const [fresh] = await issueAll(c);
    const replace = (tenant: string) => app.query('select * from wallet.new_collection_codes($1, $2, $3)', [tenant, approver, JSON.stringify([
      { id: fresh!.id, collection_digest: randomBytes(32).toString('hex') }, { id: items[0]!.id, collection_digest: randomBytes(32).toString('hex') }, { id: randomUUID(), collection_digest: randomBytes(32).toString('hex') }])]);
    assert.deepEqual((await replace(other)).rows.map((r) => r.outcome), ['unknown', 'unknown', 'unknown'], 'another institution');
    assert.deepEqual((await replace(university)).rows.map((r) => r.outcome), ['done', 'collected', 'unknown']);
    assert.equal((await collect(randomUUID(), fresh!.collection_digest)).outcome, 'unknown', 'the old code stopped working');
  });

  it('staff reads: their institution\'s batches and rows only', async () => {
    const b = (await prepare([row('DB-V-0001')])).batch_id;
    assert.ok((await app.query('select * from wallet.diploma_batches($1, $2, 50)', ['sim-university', university])).rows.some((x) => x.id === b));
    assert.equal(await code(app.query('select * from wallet.diploma_batches($1, $2, 50)', ['sim-university', other])), '42501');
    assert.equal((await app.query('select * from wallet.diploma_batch_one($1, $2)', [b, other])).rowCount, 0);
    assert.equal((await app.query('select * from wallet.diploma_batch_rows($1, $2)', [b, other])).rowCount, 0);
    assert.equal((await app.query('select * from wallet.diploma_batch_rows($1, $2)', [b, university])).rows[0].diploma_number, 'DB-V-0001');
  });

  it('going below week 6 is refused while a batch exists (nothing is lost)', () => {
    const files = readdirSync(resolve(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
    const steps = files.length - files.indexOf('1768176000000_wallet-diploma-batch.sql');
    assert.ok(steps >= 1 && steps < files.length);
    assert.throws(() => migrate(url, 'down', String(steps)));
  });
});
