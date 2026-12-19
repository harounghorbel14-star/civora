import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { display, hsmInstalled, PUBLIC, startWalletCell, type WalletCell } from './testkit.test.helper';

/**
 * Phase 9 week 5, through the HTTP API (docs/phase-9/08): the SIMULATED university's key is made by the ceremony
 * script on a SoftHSM token and registered from the ceremony record; its public profile; the staff of its institution
 * and what each may do (Cedar, PROPOSED pending Q9-3); a diploma is never offered on request. Synthetic data only.
 * Needs TEST_DATABASE_URL and SoftHSM.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const required = process.env.CIVORA_HSM_TESTS === 'required';
const skip = !adminUrl ? 'TEST_DATABASE_URL not set' : !hsmInstalled && !required ? 'SoftHSM 2 and OpenSC are not installed (CI requires them)' : false;
const UNIVERSITY = randomUUID();
const SLUG = 'sim-university';

describe('education issuers through the API (Phase 9 week 5)', { skip }, () => {
  let cell: WalletCell;
  let record: Record<string, unknown>;
  before(async () => {
    assert.ok(hsmInstalled, 'softhsm2 and opensc must be installed when CIVORA_HSM_TESTS=required');
    cell = await startWalletCell(adminUrl!, async (admin, ceremony, ceremonyRecord) => {
      const demoJwk = ceremony('01', 'demo-civil-registry-1');
      const demo = (await admin.query('select wallet.register_issuer($1,$2,$3,$4,$5,$6,$7) as id',
        ['demo-civil-registry', `${PUBLIC}/issuers/demo-civil-registry`, display('Demo civil registry'), 'demo-civil-registry-1', demoJwk, 'civora-wallet', '01'])).rows[0].id;
      await admin.query('select wallet.register_credential_type($1,$2,$3,$4,$5,$6,$7,$8)',
        [demo, 'urn:civora:tn:synthetic:residence-certificate:1', display('Residence certificate (demo)'), ['given_name'], ['given_name'], 365, null, [30]]);
      record = ceremonyRecord('0a', 'sim-university-1');
      const id = (await admin.query('select wallet.register_education_issuer($1,$2,$3,$4,$5) as id',
        [SLUG, `${PUBLIC}/issuers/${SLUG}`, { ar: 'جامعة محاكاة (SIMULATED)', fr: 'Université simulée (SIMULATED)', en: 'Simulated University (SIMULATED)' }, UNIVERSITY, record])).rows[0].id;
      await admin.query('select wallet.register_diploma_type($1)', [id]);
    });
  });
  after(async () => { await cell?.close(); });

  const http = async (method: string, path: string, token?: string, json?: unknown) => {
    const res = await fetch(cell.base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined });
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, headers: res.headers };
  };

  it('anyone reads the university\'s profile: SIMULATED, no accreditation (Q9-2), the ceremony\'s key and facts, the diploma type, the PROPOSED rules', async () => {
    const all = await http('GET', '/v1/issuers');
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.issuers.map((i: { id: string }) => i.id), [SLUG], 'education issuers only (not the demo issuer)');
    const one = await http('GET', `/v1/issuers/${SLUG}`);
    assert.equal(one.status, 200);
    assert.equal(one.headers.get('access-control-allow-origin'), '*');
    const p = one.body;
    assert.equal(p.kind, 'education');
    assert.equal(p.simulated, true);
    assert.equal(p.issuer, `${PUBLIC}/issuers/${SLUG}`);
    assert.equal(p.accreditation.reference, null);
    assert.match(p.accreditation.note, /Q9-2/);
    assert.equal(p.keys.length, 1);
    const k = p.keys[0];
    const jwk = record.public_jwk as Record<string, string>;
    assert.equal(k.kid, 'sim-university-1');
    assert.equal(k.jwk.x, jwk.x);
    assert.equal(k.jwk.y, jwk.y);
    assert.equal(k.jwk.d, undefined, 'never a private key');
    assert.equal(k.thumbprint, record.jwk_thumbprint_sha256, 'the thumbprint read aloud at the ceremony');
    assert.equal(k.ceremony.witnesses, 1);
    assert.ok(!JSON.stringify(p).includes('Test operator') && !JSON.stringify(p).includes('Test witness'), 'no ceremony names');
    assert.deepEqual(p.credentialTypes.map((t: { vct: string }) => t.vct), ['urn:civora:tn:synthetic:diploma:1']);
    assert.ok(p.credentialTypes[0].claims.includes('diploma_number'));
    assert.deepEqual(p.issuance, { batchApproval: 'second-person', maxBatchRows: 2000, proposed: true });
    assert.equal((await http('GET', '/v1/issuers/demo-civil-registry')).status, 404, 'a demo issuer has no education profile');
    assert.equal((await http('GET', '/v1/issuers/nope')).status, 404);
    assert.equal((await http('GET', '/v1/issuers/..%2F..')).status, 404);
  });

  it('the university\'s staff see their issuer and what each may do; other staff and citizens do not', async () => {
    const as = (roles: string[], tenantId = UNIVERSITY) => cell.sign(`staff-${randomUUID()}`, { tenantId, roles });
    const officer = await http('GET', '/v1/workspace/issuer', await as(['diploma-officer']));
    assert.equal(officer.status, 200);
    assert.equal(officer.body.issuer.id, SLUG);
    assert.deepEqual(officer.body.you, { roles: ['diploma-officer'], may: { prepare: true, view: true, approve: false, revoke: false } });
    const approver = await http('GET', '/v1/workspace/issuer', await as(['diploma-approver']));
    assert.deepEqual(approver.body.you.may, { prepare: false, view: true, approve: true, revoke: true });
    const both = await http('GET', '/v1/workspace/issuer', await as(['diploma-officer', 'diploma-approver', 'case-officer']));
    assert.deepEqual(both.body.you, { roles: ['diploma-officer', 'diploma-approver'], may: { prepare: true, view: true, approve: true, revoke: true } });
    assert.equal((await http('GET', '/v1/workspace/issuer', await as(['case-officer']))).status, 403, 'staff of the university without a diploma role');
    assert.equal((await http('GET', '/v1/workspace/issuer', await as(['diploma-officer', 'diploma-approver'], randomUUID()))).status, 404, 'another institution has no issuer');
    assert.equal((await http('GET', '/v1/workspace/issuer', await cell.sign(`citizen-${randomUUID()}`))).status, 403, 'a citizen');
    assert.equal((await http('GET', '/v1/workspace/issuer')).status, 401);
  });

  it('a diploma is never offered on a person\'s request (it comes from the university\'s batch, week 6); the demo issuer\'s types still are', async () => {
    const citizen = await cell.sign(`citizen-${randomUUID()}`);
    const diploma = await http('POST', `/v1/issuers/${SLUG}/credential-offers`, citizen, { credential_configuration_id: 'diploma-1' });
    assert.equal(diploma.status, 400, JSON.stringify(diploma.body));
    assert.match(JSON.stringify(diploma.body), /not on request/);
    const demo = await http('POST', '/v1/issuers/demo-civil-registry/credential-offers', citizen, { credential_configuration_id: 'residence-certificate-1' });
    assert.equal(demo.status, 201, JSON.stringify(demo.body));
  });

  it('issuer authentication: the cell\'s credential officers cannot reach a university\'s credential (Phase 4 route)', async () => {
    const type = (await cell.admin.query("select id, issuer_id from wallet.credential_type where vct = 'urn:civora:tn:synthetic:diploma:1'")).rows[0];
    // Week 6: Phase 4's issuance refuses a diploma; the guard on the officers' route is kept as a second line, so a row
    // is written here directly, as the owner, to show it still holds (week 6's e2e test does the same with a batch diploma).
    await assert.rejects(cell.admin.query("select * from wallet.record_issuance($1, $2, $3, now() + interval '30 days', 'issuer-system:test')",
      [type.id, randomUUID(), 'A'.repeat(43)]), /issued only from its issuer's batch/);
    const list = (await cell.admin.query("insert into wallet.status_list (issuer_id, bits, size, bitmap) values ($1, 2, 1024, decode(repeat('00', 256), 'hex')) returning id", [type.issuer_id])).rows[0].id;
    const issued = (await cell.admin.query(`insert into wallet.issued_credential (issuer_id, credential_type_id, subject_person_id, holder_jkt, status_list_id, status_idx, expires_at)
      values ($1, $2, $3, $4, $5, 7, now() + interval '30 days') returning id`, [type.issuer_id, type.id, randomUUID(), 'A'.repeat(43), list])).rows[0].id;
    const demoType = (await cell.admin.query("select id from wallet.credential_type where vct = 'urn:civora:tn:synthetic:residence-certificate:1'")).rows[0].id;
    const demoIssued = (await cell.admin.query("select * from wallet.record_issuance($1, $2, $3, now() + interval '30 days', 'issuer-system:test')",
      [demoType, randomUUID(), 'B'.repeat(43)])).rows[0].issued_credential_id;
    const officer = await cell.sign(`staff-${randomUUID()}`, { tenantId: randomUUID(), roles: ['credential-officer'] });
    assert.equal((await http('GET', `/v1/admin/wallet/issued/${demoIssued}`, officer)).status, 200, 'control: the demo issuer\'s credential');
    assert.equal((await http('GET', `/v1/admin/wallet/issued/${issued}`, officer)).status, 404);
    const step = await cell.sign(`staff-${randomUUID()}`, { tenantId: randomUUID(), roles: ['credential-officer'] }, { auth_time: Math.floor(Date.now() / 1000), acr: '1' });
    const revoke = await http('POST', `/v1/admin/wallet/issued/${issued}:revoke`, step, { reason: 'issued-in-error' });
    assert.equal(revoke.status, 404, JSON.stringify(revoke.body));
    assert.equal((await cell.admin.query('select status from wallet.issued_credential where id = $1', [issued])).rows[0].status, 'valid', 'still valid');
    assert.equal((await http('POST', `/v1/admin/wallet/issued/${demoIssued}:revoke`, step, { reason: 'issued-in-error' })).status, 200, 'control: the demo issuer\'s credential');
  });
});
