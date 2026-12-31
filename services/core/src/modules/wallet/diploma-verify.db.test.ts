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

/** Checking diplomas in the database (migration wallet-diploma-verification; docs/phase-9/10). Synthetic data only. */
describe('diploma checks: wallet.diploma_link, wallet.diploma_check, wallet.diploma_copy and their functions', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let url = '';
  let owner: Client;
  let app: Pool;
  const university = randomUUID();
  const officer = randomUUID();
  const approver = randomUUID();
  const verifier = 'verifier.sim-employer.civora-cell.invalid';

  before(async () => {
    dbName = `diploma_verify_${Date.now()}_${process.pid}`;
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
    const id = (await owner.query('select wallet.register_education_issuer($1,$2,$3,$4,$5) as id',
      ['sim-university', 'https://wallet.civora-cell.invalid/issuers/sim-university', display('University (SIMULATED)'), university, ceremonyRecord('sim-university-1', '0a')])).rows[0].id;
    await owner.query('select wallet.register_diploma_type($1)', [id]);
    const demoJwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
    await owner.query('select wallet.register_issuer($1,$2,$3,$4,$5,$6,$7)',
      ['demo-civil-registry', 'https://wallet.civora-cell.invalid/issuers/demo-civil-registry', display('Demo civil registry'), 'demo-1', { ...demoJwk, kid: 'demo-1' }, 'civora-wallet', '01']);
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
  /** A diploma issued (a batch of one, approved, a stand-in credential) and collected by a new person. */
  const collected = async () => {
    const batch = (await app.query('select * from wallet.prepare_diploma_batch($1, $2, $3, $4, $5, $6)',
      ['sim-university', university, officer, randomBytes(16).toString('hex'), randomBytes(32), JSON.stringify([row(`DV-${randomUUID().slice(0, 8).toUpperCase()}`)])])).rows[0].batch_id;
    const [r] = (await app.query('select * from wallet.approve_diploma_batch($1, $2, $3)', [batch, university, approver])).rows;
    const digest = randomBytes(32);
    await app.query('select wallet.store_signed_diplomas($1, $2, $3)', [batch, approver, JSON.stringify([{ id: r.diploma_id, credential: fakeCredential(), collection_digest: digest.toString('hex') }])]);
    const person = randomUUID();
    assert.equal((await app.query('select * from wallet.collect_diploma($1, $2)', [person, digest])).rows[0].outcome, 'collected');
    return { person, diploma: r.diploma_id as string, statusList: r.status_list_id as string, idx: r.status_idx as number };
  };
  const link = async (person: string, diploma: string, claims = ['degree_title'], days = 30, digest = randomBytes(32)) =>
    (await app.query('select * from wallet.create_diploma_link($1, $2, $3, $4, $5)', [person, diploma, digest, claims, days])).rows[0];
  const setStatus = (diploma: string, status: string, reason: string) =>
    app.query('select wallet.set_diploma_status($1, $2, $3, $4, $5)', [diploma, university, status, reason, approver]);

  it('the application reaches the new tables only through the functions', async () => {
    for (const t of ['diploma_link', 'diploma_check', 'diploma_copy']) {
      assert.equal(await code(app.query(`select * from wallet.${t}`)), '42501', t);
      assert.equal((await owner.query("select relrowsecurity from pg_class where oid = $1::regclass", [`wallet.${t}`])).rows[0].relrowsecurity, true, `${t}: row-level security on`);
    }
    const publicExec = (await owner.query(`select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'wallet' and p.proname in ('create_diploma_link','diploma_links','stop_diploma_link','diploma_by_link','record_diploma_link_check',
      'record_diploma_presentation','diploma_checks','create_diploma_offer','issue_diploma_copy','trust_list') and has_function_privilege('public', p.oid, 'execute')`)).rows;
    assert.deepEqual(publicExec, [], 'no function is executable by PUBLIC');
  });

  it('links (PV-29): the holder\'s own valid diploma; 1, 7, 30 or 90 days; its own claims, each once; at most 10 open; switched off by its holder only; one answer for unknown, switched off and expired', async () => {
    const a = await collected();
    const stranger = randomUUID();
    assert.equal((await link(stranger, a.diploma)).outcome, 'unknown', 'not this person\'s diploma');
    assert.equal(await code(link(a.person, a.diploma, ['degree_title'], 2)), '22023');
    assert.equal(await code(link(a.person, a.diploma, ['degree_title'], 91)), '22023');
    assert.equal((await link(a.person, a.diploma, ['honours'])).outcome, 'bad-claims', 'a claim this diploma does not hold');
    assert.equal((await link(a.person, a.diploma, ['degree_title', 'degree_title'])).outcome, 'bad-claims', 'each once');
    assert.equal((await link(a.person, a.diploma, Array(10).fill('degree_title'))).outcome, 'bad-claims');
    assert.equal(await code(link(a.person, a.diploma, ['degree_title'], 30, randomBytes(16))), '23514', 'a 32-byte digest');

    const digest = randomBytes(32);
    const made = await link(a.person, a.diploma, ['degree_title', 'award_date'], 7, digest);
    assert.equal(made.outcome, 'created');
    assert.ok(Math.abs(new Date(made.expires_at).getTime() - Date.now() - 7 * 86_400_000) < 60_000);
    assert.equal(await code(link(a.person, a.diploma, ['degree_title'], 30, digest)), '23505', 'a digest is used once');
    const found = (await app.query('select * from wallet.diploma_by_link($1)', [digest])).rows;
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].claims, ['degree_title', 'award_date']);
    assert.equal(found[0].diploma_id, a.diploma);
    assert.ok(found[0].credential.endsWith('~'));
    assert.equal((await app.query('select * from wallet.diploma_by_link($1)', [randomBytes(32)])).rowCount, 0);

    assert.equal((await app.query('select wallet.stop_diploma_link($1, $2) as ok', [stranger, made.link_id])).rows[0].ok, false, 'its holder only');
    assert.equal((await app.query('select wallet.stop_diploma_link($1, $2) as ok', [a.person, made.link_id])).rows[0].ok, true);
    assert.equal((await app.query('select wallet.stop_diploma_link($1, $2) as ok', [a.person, made.link_id])).rows[0].ok, false, 'already off');
    assert.equal((await app.query('select * from wallet.diploma_by_link($1)', [digest])).rowCount, 0, 'switched off');
    assert.equal(await code(owner.query("update wallet.diploma_link set expires_at = created_at + interval '91 days' where id = $1", [made.link_id])), '23514', 'never longer than 90 days');

    const old = randomBytes(32);
    const o = await link(a.person, a.diploma, ['degree_title'], 1, old);
    await owner.query("update wallet.diploma_link set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where id = $1", [o.link_id]);
    assert.equal((await app.query('select * from wallet.diploma_by_link($1)', [old])).rowCount, 0, 'expired');

    for (let i = 0; i < 10; i++) assert.equal((await link(a.person, a.diploma)).outcome, 'created');
    assert.equal((await link(a.person, a.diploma)).outcome, 'too-many', 'switched-off and expired links do not count');
    const links = (await app.query('select * from wallet.diploma_links($1, $2)', [a.person, a.diploma])).rows;
    assert.equal(links.length, 12);
    assert.ok(!('token_digest' in links[0]), 'the holder\'s list never holds the digest');
    assert.equal((await app.query('select * from wallet.diploma_links($1, $2)', [stranger, a.diploma])).rowCount, 0);

    await setStatus(a.diploma, 'suspended', 'under-review');
    assert.equal((await link(a.person, a.diploma)).outcome, 'not-valid', 'no new link while suspended');
  });

  it('the holder\'s log (PV-30): link checks and wallet presentations, newest first, with the verifier\'s registered name; nothing about who opened a link; the holder only', async () => {
    const a = await collected();
    const l = await link(a.person, a.diploma);
    await app.query('select wallet.record_diploma_link_check($1, $2)', [l.link_id, 'valid']);
    assert.equal(await code(app.query('select wallet.record_diploma_link_check($1, $2)', [l.link_id, 'maybe'])), '23514');
    await app.query('select wallet.record_diploma_link_check($1, $2)', [randomUUID(), 'valid']);
    assert.equal((await app.query('select wallet.record_diploma_presentation($1, $2, $3, $4) as ok', [a.statusList, a.idx, verifier, 'revoked'])).rows[0].ok, true);
    assert.equal((await app.query('select wallet.record_diploma_presentation($1, $2, $3, $4) as ok', [a.statusList, a.idx + 100000, verifier, 'valid'])).rows[0].ok, false, 'no such diploma');
    assert.equal(await code(app.query('select wallet.record_diploma_presentation($1, $2, $3, $4)', [a.statusList, a.idx, 'Not A Client', 'valid'])), '23514');
    const log = (await app.query('select * from wallet.diploma_checks($1, $2, 50)', [a.person, a.diploma])).rows;
    assert.deepEqual(log.map((c) => [c.channel, c.outcome, c.link_id, c.verifier]), [['wallet', 'revoked', null, verifier], ['link', 'valid', l.link_id, null]]);
    assert.deepEqual(Object.keys(log[0]).sort(), ['at', 'channel', 'link_id', 'outcome', 'verifier', 'verifier_display']);
    assert.equal((await app.query('select * from wallet.diploma_checks($1, $2, 50)', [randomUUID(), a.diploma])).rowCount, 0, 'the holder only');
    assert.equal((await app.query('select checks from wallet.diploma_links($1, $2)', [a.person, a.diploma])).rows[0].checks, '1');
  });

  it('a key-bound copy: the offer is the holder\'s own valid diploma; the credential step uses the token once and returns the diploma\'s claims, status entry and expiry', async () => {
    const a = await collected();
    const offer = (person: string, diploma: string, codeDigest = randomBytes(32), tx = randomBytes(32)) =>
      app.query('select * from wallet.create_diploma_offer($1, $2, $3, $4, $5)', [person, diploma, codeDigest, tx, 600]);
    assert.equal(await code(offer(randomUUID(), a.diploma)), 'P0002');
    const codeDigest = randomBytes(32);
    const tx = randomBytes(32);
    const o = (await offer(a.person, a.diploma, codeDigest, tx)).rows[0];
    assert.ok(o.offer_id);
    const token = randomBytes(32);
    const jkt = randomBytes(32).toString('base64url');
    assert.equal((await app.query('select * from wallet.redeem_offer($1, $2, $3, $4, 300)', [codeDigest, tx, token, jkt])).rows[0].outcome, 'ok');
    const copy = (await app.query('select * from wallet.issue_diploma_copy($1, $2)', [token, jkt])).rows[0];
    const d = (await owner.query('select * from wallet.diploma where id = $1', [a.diploma])).rows[0];
    assert.equal(copy.diploma_id, a.diploma);
    assert.deepEqual(copy.claims, d.claims);
    assert.deepEqual([String(copy.status_list_id), copy.status_idx, copy.expires_at.getTime()], [String(d.status_list_id), d.status_idx, d.expires_at.getTime()]);
    assert.equal(await code(app.query('select * from wallet.issue_diploma_copy($1, $2)', [token, jkt])), '28000', 'the token once');
    assert.equal(await code(app.query('select * from wallet.issue_diploma_copy($1, $2)', [randomBytes(32), jkt])), '28000');

    // The diploma is suspended between the offer and the credential step: no copy.
    const c2 = randomBytes(32);
    const t2 = randomBytes(32);
    await offer(a.person, a.diploma, c2, t2);
    const token2 = randomBytes(32);
    await app.query('select * from wallet.redeem_offer($1, $2, $3, $4, 300)', [c2, t2, token2, jkt]);
    await setStatus(a.diploma, 'suspended', 'under-review');
    assert.equal(await code(app.query('select * from wallet.issue_diploma_copy($1, $2)', [token2, jkt])), '55000');
    assert.equal(await code(offer(a.person, a.diploma)), '55000', 'no offer for a suspended diploma');
    await setStatus(a.diploma, 'valid', 'review-cleared');
    for (let i = 0; i < 5; i++) await offer(a.person, a.diploma);   // the two redeemed offers are no longer open
    assert.equal(await code(offer(a.person, a.diploma)), '54000', 'at most 5 open offers per person');
    assert.equal((await owner.query('select count(*)::int as n from wallet.diploma_copy where diploma_id = $1', [a.diploma])).rows[0].n, 1);
  });

  it('the trust list: active education issuers with a diploma type, their keys and status lists; no demo issuer; not a suspended issuer', async () => {
    await collected();
    const t = (await app.query('select * from wallet.trust_list()')).rows;
    assert.deepEqual(t.map((i) => i.slug), ['sim-university']);
    assert.equal(t[0].simulated, true);
    assert.deepEqual(t[0].vct, ['urn:civora:tn:synthetic:diploma:1']);
    assert.ok(t[0].status_lists.length >= 1);
    assert.equal(t[0].public_jwk.d, undefined);
    await owner.query("update wallet.issuer set status = 'suspended' where slug = 'sim-university'");
    assert.equal((await app.query('select * from wallet.trust_list()')).rowCount, 0);
    await owner.query("update wallet.issuer set status = 'active' where slug = 'sim-university'");
  });

  it('going below week 7 is refused while links, checks or copies exist (nothing is lost)', () => {
    const files = readdirSync(resolve(root, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
    const steps = files.length - files.indexOf('1768262400000_wallet-diploma-verification.sql');
    assert.ok(steps >= 1 && steps < files.length);
    assert.throws(() => migrate(url, 'down', String(steps)));
  });
});
