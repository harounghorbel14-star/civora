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

/**
 * A ceremony record as `infra/scripts/issuer-key-ceremony.sh` writes it (Phase 4 doc 02), for a key made here: the
 * database checks the record's facts and the thumbprint, not the token (the e2e test uses a SoftHSM ceremony).
 */
function ceremonyRecord(kid: string, keyId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const j = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
  const thumbprint = createHash('sha256').update(JSON.stringify({ crv: j.crv, kty: j.kty, x: j.x, y: j.y })).digest('base64url');
  return {
    ceremony: 'issuer-key-generation', at: new Date().toISOString(),
    token: { label: 'civora-wallet', serial: 'SIM-0001', module: '/usr/lib/softhsm/libsofthsm2.so' },
    key: { label: kid, id: keyId, kid, alg: 'ES256', private_key_attributes: 'sensitive,never-extractable' },
    public_jwk: { kty: 'EC', crv: 'P-256', x: j.x, y: j.y, kid, alg: 'ES256', use: 'sig' }, jwk_thumbprint_sha256: thumbprint,
    test_signature: 'verified with the exported public key', operator: 'Test operator', witnesses: ['Test witness'], ...over,
  };
}

/** Education issuers in the database (migration wallet-education-issuer; docs/phase-9/08). Synthetic data only. */
describe('education issuers: wallet.issuer_profile, wallet.register_education_issuer, wallet.register_diploma_type', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let url = '';
  let owner: Client;
  let app: Pool;
  const university = randomUUID();
  let issuerId = '';
  let diplomaType = '';
  let demoType = '';

  before(async () => {
    dbName = `education_issuer_${Date.now()}_${process.pid}`;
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
    // A demo issuer of Phase 4, for the comparisons below.
    const demo = ceremonyRecord('demo-1', '01');
    const demoId = (await owner.query('select wallet.register_issuer($1,$2,$3,$4,$5,$6,$7) as id',
      ['demo-registry', 'https://wallet.civora-cell.invalid/issuers/demo-registry', display('Demo registry'), 'demo-1', demo.public_jwk, 'civora-wallet', '01'])).rows[0].id;
    demoType = (await owner.query('select wallet.register_credential_type($1,$2,$3,$4,$5,$6,$7,$8) as id',
      [demoId, 'urn:civora:tn:synthetic:residence-certificate:1', display('Residence'), ['given_name'], ['given_name'], 365, null, [30]])).rows[0].id;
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

  const register = (slug: string, tenant: string | null, record: Record<string, unknown>) => owner.query('select wallet.register_education_issuer($1,$2,$3,$4,$5) as id',
    [slug, `https://wallet.civora-cell.invalid/issuers/${slug}`, display(`University ${slug} (SIMULATED)`), tenant, record]);
  const code = async (p: Promise<unknown>): Promise<string> => {
    try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
  };

  it('a SIMULATED university registered from its ceremony record: kind education, the record\'s key, the ceremony\'s facts without names', async () => {
    const record = ceremonyRecord('sim-university-1', '0a');
    issuerId = (await register('sim-university', university, record)).rows[0].id;
    const i = (await owner.query('select * from wallet.issuer where id = $1', [issuerId])).rows[0];
    assert.equal(i.kind, 'education');
    assert.equal(i.kid, 'sim-university-1');
    assert.equal(i.hsm_key_id, '0a');
    assert.deepEqual(i.public_jwk, { kty: 'EC', crv: 'P-256', x: (record.public_jwk as { x: string }).x, y: (record.public_jwk as { y: string }).y });
    const p = (await owner.query('select * from wallet.issuer_profile where issuer_id = $1', [issuerId])).rows[0];
    assert.equal(p.sector, 'education');
    assert.equal(p.tenant_id, university);
    assert.equal(p.simulated, true);
    assert.equal(p.accreditation_ref, null);
    assert.equal(p.ceremony_witnesses, 1);
    assert.equal(p.ceremony_token_serial, 'SIM-0001');
    assert.equal(p.key_thumbprint, record.jwk_thumbprint_sha256);
    assert.equal(p.batch_approval, 'second-person');
    assert.equal(p.max_batch_rows, 2000);
    // No name from the record is in the database.
    const dump = JSON.stringify((await owner.query('select to_jsonb(p) as p from wallet.issuer_profile p')).rows);
    assert.ok(!dump.includes('Test operator') && !dump.includes('Test witness'));
  });

  it('refused: not a key ceremony, an unverified signature, no witness, a thumbprint that is not the key\'s, another curve, no institution', async () => {
    const t = () => randomUUID();
    assert.equal(await code(register('u-a', t(), ceremonyRecord('u-a-1', '0b', { ceremony: 'something-else' }))), '22023');
    assert.equal(await code(register('u-b', t(), ceremonyRecord('u-b-1', '0c', { test_signature: 'failed' }))), '22023');
    assert.equal(await code(register('u-c', t(), ceremonyRecord('u-c-1', '0d', { witnesses: [] }))), '22023');
    assert.equal(await code(register('u-d', t(), ceremonyRecord('u-d-1', '0e', { jwk_thumbprint_sha256: randomBytes(32).toString('base64url') }))), '22023');
    const r = ceremonyRecord('u-e-1', '0f');
    assert.equal(await code(register('u-e', t(), { ...r, public_jwk: { ...(r.public_jwk as object), crv: 'P-384' } })), '22023');
    assert.equal(await code(register('u-f', null, ceremonyRecord('u-f-1', '10'))), '22023');
    assert.equal((await owner.query("select count(*)::int as n from wallet.issuer where slug like 'u-%'")).rows[0].n, 0, 'nothing was kept');
  });

  it('one issuer per institution, one issuer per key; a profile stays SIMULATED, without accreditation, with its own key\'s thumbprint', async () => {
    assert.equal(await code(register('sim-university-2', university, ceremonyRecord('sim-university-2', '11'))), '23505', 'the same institution twice');
    const again = ceremonyRecord('sim-university-3', '12');
    await register('other-university', randomUUID(), again);
    assert.equal(await code(register('third-university', randomUUID(), { ...ceremonyRecord('sim-university-4', '13'), public_jwk: again.public_jwk, jwk_thumbprint_sha256: again.jwk_thumbprint_sha256 })),
      '23505', 'the same key for another issuer');
    assert.equal(await code(owner.query('update wallet.issuer_profile set simulated = false where issuer_id = $1', [issuerId])), '23514');
    assert.equal(await code(owner.query("update wallet.issuer_profile set accreditation_ref = 'MESRS-0001' where issuer_id = $1", [issuerId])), '23514');
    assert.equal(await code(owner.query('update wallet.issuer_profile set key_thumbprint = $2 where issuer_id = $1', [issuerId, randomBytes(32).toString('base64url')])), '23514');
    const demoIssuer = (await owner.query("select id from wallet.issuer where slug = 'demo-registry'")).rows[0].id;
    assert.equal(await code(owner.query(`insert into wallet.issuer_profile (issuer_id, sector, tenant_id, simulated, ceremony_at, ceremony_token_serial, ceremony_witnesses, key_thumbprint)
      select id, 'education', $2, true, now(), 'x', 1, wallet.jwk_thumbprint(public_jwk) from wallet.issuer where id = $1`, [demoIssuer, randomUUID()])), '23514', 'a profile for a demo issuer');
  });

  it('the diploma type: only for an education issuer; every claim selectively disclosable; its claims come from the issuer\'s batch', async () => {
    const demoIssuer = (await owner.query("select id from wallet.issuer where slug = 'demo-registry'")).rows[0].id;
    assert.equal(await code(owner.query('select wallet.register_diploma_type($1)', [demoIssuer])), '22023');
    diplomaType = (await owner.query('select wallet.register_diploma_type($1) as id', [issuerId])).rows[0].id;
    const t = (await owner.query('select * from wallet.credential_type where id = $1', [diplomaType])).rows[0];
    assert.equal(t.vct, 'urn:civora:tn:synthetic:diploma:1');
    assert.deepEqual(t.claims, ['given_name', 'family_name', 'birth_date', 'degree_level', 'degree_title', 'field_of_study', 'award_date', 'diploma_number', 'honours']);
    assert.deepEqual(t.selectively_disclosable, t.claims);
    assert.equal(t.claim_source, 'issuer-batch');
    assert.equal(t.validity_days, 3650);
    assert.equal(t.status_bits, 2);
  });

  it('the application reads the profiles and computes thumbprints, but registers nothing; a diploma is never offered on request', async () => {
    assert.equal((await app.query('select count(*)::int as n from wallet.issuer_profile')).rows[0].n, 2);
    const jwk = (await app.query('select public_jwk from wallet.issuer where id = $1', [issuerId])).rows[0].public_jwk;
    const p = (await app.query('select key_thumbprint from wallet.issuer_profile where issuer_id = $1', [issuerId])).rows[0];
    assert.equal((await app.query('select wallet.jwk_thumbprint($1) as t', [jwk])).rows[0].t, p.key_thumbprint);
    assert.equal(await code(app.query('select wallet.register_education_issuer($1,$2,$3,$4,$5)',
      ['x-university', 'https://wallet.civora-cell.invalid/issuers/x-university', display('X'), randomUUID(), ceremonyRecord('x-1', '20')])), '42501');
    assert.equal(await code(app.query('select wallet.register_diploma_type($1)', [issuerId])), '42501');
    assert.equal(await code(app.query('insert into wallet.issuer_profile (issuer_id, sector, tenant_id, simulated, ceremony_at, ceremony_token_serial, ceremony_witnesses, key_thumbprint) values ($1, \'education\', $2, true, now(), \'x\', 1, \'x\')',
      [issuerId, randomUUID()])), '42501');
    const offer = (type: string) => app.query('select * from wallet.create_offer($1, $2, $3, $4, $5, $6)', [type, randomUUID(), randomBytes(32), randomBytes(32), 600, null]);
    assert.equal(await code(offer(diplomaType)), '22023', 'a diploma is issued in a batch, not on request');
    assert.equal(await code(offer(demoType)), 'ok', 'Phase 4\'s demo types are still offered');
  });

  it('issuer authentication: the cell\'s credential officers neither see nor change a university\'s credential; the demo issuer\'s as before', async () => {
    const issue = async (type: string) => (await owner.query<{ issued_credential_id: string }>('select * from wallet.record_issuance($1, $2, $3, now() + interval \'30 days\', $4)',
      [type, randomUUID(), randomBytes(32).toString('base64url'), 'issuer-system:test'])).rows[0]!.issued_credential_id;
    // Week 6: Phase 4's issuance refuses a diploma (a diploma comes from its university's batch only); the guard below
    // is kept as a second line, so a row is written here directly, as the owner, to show it still holds.
    assert.equal(await code(issue(diplomaType)), '22023');
    const universityId = (await owner.query('select issuer_id from wallet.credential_type where id = $1', [diplomaType])).rows[0].issuer_id;
    const list = (await owner.query("insert into wallet.status_list (issuer_id, bits, size, bitmap) values ($1, 2, 1024, decode(repeat('00', 256), 'hex')) returning id", [universityId])).rows[0].id;
    const diploma = (await owner.query(`insert into wallet.issued_credential (issuer_id, credential_type_id, subject_person_id, holder_jkt, status_list_id, status_idx, expires_at)
      values ($1, $2, $3, $4, $5, 7, now() + interval '30 days') returning id`, [universityId, diplomaType, randomUUID(), randomBytes(32).toString('base64url'), list])).rows[0].id;
    const demo = await issue(demoType);
    const officer = randomUUID();
    assert.equal((await app.query('select * from wallet.issued_credential_view($1)', [diploma])).rowCount, 0, 'a university\'s credential is unknown to them');
    assert.equal((await app.query('select * from wallet.issued_credential_view($1)', [demo])).rowCount, 1);
    assert.equal(await code(app.query('select wallet.officer_set_status($1, $2, $3, $4)', [diploma, 'revoked', 'issued-in-error', officer])), '23503');
    assert.equal((await owner.query('select status from wallet.issued_credential where id = $1', [diploma])).rows[0].status, 'valid', 'unchanged');
    assert.equal(await code(app.query('select wallet.officer_set_status($1, $2, $3, $4)', [demo, 'suspended', 'under-review', officer])), 'ok');
  });

  it('going below week 5 is refused while an education issuer exists (nothing is lost)', () => {
    const files = readdirSync(resolve(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
    const steps = files.length - files.indexOf('1768089600000_wallet-education-issuer.sql');
    assert.ok(steps >= 1 && steps < files.length);
    assert.throws(() => migrate(url, 'down', String(steps)));
  });
});
