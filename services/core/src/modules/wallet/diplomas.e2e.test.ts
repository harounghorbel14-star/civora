import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { parse, STATUS, statusFromToken, verifyCredential } from '@civora/credentials';
import { display, hsmInstalled, PUBLIC, startWalletCell, type WalletCell } from './testkit.test.helper';

/**
 * Phase 9 week 6, through the HTTP API (docs/phase-9/09): a SIMULATED university's diplomas in batches. A diploma officer
 * sends a batch; a second member of staff approves it; every diploma is signed in SoftHSM with the university's key made
 * by the ceremony script, without a holder key (PV-25), with a random status entry and a one-time collection code
 * (PV-26); the graduate collects it (PV-27); an approver revokes one and the signed status list shows it. P9-AC1: 1,000
 * diplomas, from the batch being sent to all signed, in under 10 minutes. Synthetic data only (invented names and
 * numbers). Needs TEST_DATABASE_URL and SoftHSM.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const required = process.env.CIVORA_HSM_TESTS === 'required';
const skip = !adminUrl ? 'TEST_DATABASE_URL not set' : !hsmInstalled && !required ? 'SoftHSM 2 and OpenSC are not installed (CI requires them)' : false;
const UNIVERSITY = randomUUID();
const SLUG = 'sim-university';
const VCT = 'urn:civora:tn:synthetic:diploma:1';
/** P9-AC1: 1,000 diplomas in under 10 minutes. */
const AC1_ROWS = 1000;
const AC1_LIMIT_MS = 600_000;

const GIVEN = ['Amira', 'Youssef', 'Salma', 'Karim', 'Ines', 'Mehdi', 'Rania', 'Walid', 'أميرة', 'يوسف'];
const FAMILY = ['Ben Salah', 'Trabelsi', 'Gharbi', 'Jaziri', 'Mansour', 'Chaabane', 'بن صالح', 'الطرابلسي'];
/** A synthetic diploma row: invented names, numbers with a run prefix so runs never collide. */
const row = (run: string, i: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  given_name: GIVEN[i % GIVEN.length], family_name: FAMILY[i % FAMILY.length], birth_date: `200${i % 5}-0${1 + (i % 9)}-1${i % 9}`,
  degree_level: ['licence', 'master', 'ingenieur', 'doctorat'][i % 4], degree_title: 'Licence fondamentale en informatique (synthétique)',
  field_of_study: 'Informatique', award_date: '2026-07-01', diploma_number: `${run}-${String(i).padStart(5, '0')}`,
  ...(i % 3 === 0 ? { honours: ['passable', 'assez-bien', 'bien', 'tres-bien'][i % 4] } : {}), ...over,
});
const runId = () => `SIM${Math.floor(Math.random() * 1e6).toString().padStart(6, '0')}`;
const key = () => randomUUID().replace(/-/g, '');

describe('diplomas in batches through the API (Phase 9 week 6)', { skip }, () => {
  let cell: WalletCell;
  let universityJwk: Record<string, string>;
  before(async () => {
    assert.ok(hsmInstalled, 'softhsm2 and opensc must be installed when CIVORA_HSM_TESTS=required');
    cell = await startWalletCell(adminUrl!, async (admin, ceremony, ceremonyRecord) => {
      const demoJwk = ceremony('01', 'demo-civil-registry-1');
      await admin.query('select wallet.register_issuer($1,$2,$3,$4,$5,$6,$7) as id',
        ['demo-civil-registry', `${PUBLIC}/issuers/demo-civil-registry`, display('Demo civil registry'), 'demo-civil-registry-1', demoJwk, 'civora-wallet', '01']);
      const record = ceremonyRecord('0a', 'sim-university-1');
      universityJwk = record.public_jwk as Record<string, string>;
      const id = (await admin.query('select wallet.register_education_issuer($1,$2,$3,$4,$5) as id',
        [SLUG, `${PUBLIC}/issuers/${SLUG}`, { ar: 'جامعة محاكاة (SIMULATED)', fr: 'Université simulée (SIMULATED)', en: 'Simulated University (SIMULATED)' }, UNIVERSITY, record])).rows[0].id;
      await admin.query('select wallet.register_diploma_type($1)', [id]);
    });
  });
  after(async () => { await cell?.close(); });

  const http = async (method: string, path: string, token?: string, json?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(cell.base + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: json !== undefined ? (typeof json === 'string' ? json : JSON.stringify(json)) : undefined,
    });
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, headers: res.headers };
  };
  const now = () => Math.floor(Date.now() / 1000);
  /** A member of the university's staff: a fixed person id, so the same person can sign in twice. */
  const staff = (roles: string[], opts: { tenantId?: string; stepUp?: boolean; sub?: string } = {}) =>
    cell.sign(opts.sub ?? `staff-${randomUUID()}`, { tenantId: opts.tenantId ?? UNIVERSITY, roles }, opts.stepUp ? { auth_time: now(), acr: '1' } : {});
  const send = async (token: string, rows: unknown[], k = key()) => http('POST', `/v1/issuers/${SLUG}/credentials:batch`, token, { rows }, { 'idempotency-key': k });
  const verify = (sdJwt: string) => verifyCredential(sdJwt, { issuerKey: async () => universityJwk as never, acceptedVct: [VCT] });

  it('a batch with problems keeps nothing: malformed rows (unknown fields not echoed), numbers twice, too many rows, too large a body, no key', async () => {
    const officer = await staff(['diploma-officer']);
    const run = runId();
    const bad = await send(officer, [row(run, 1), row(run, 2, { birth_date: '2003-02-30', national_id: '<script>01234567</script>' }), row(run, 3, { award_date: '2099-01-01' })]);
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    assert.equal(bad.body.code, 'rows-with-problems');
    assert.equal(bad.headers.get('content-type')?.split(';')[0], 'application/problem+json');
    assert.equal(bad.body.rowsWithProblems, 2);
    assert.deepEqual(bad.body.rows.map((r: { row: number }) => r.row), [2, 3]);
    assert.ok(bad.body.rows[0].problems.includes('birth_date: a date (YYYY-MM-DD)'));
    assert.ok(bad.body.rows[0].problems.includes('a field that is not a diploma claim'));
    assert.ok(!JSON.stringify(bad.body).includes('national_id') && !JSON.stringify(bad.body).includes('script'), 'request input is never echoed');
    assert.ok(bad.body.rows[1].problems.includes('award_date: cannot be in the future'));

    const twice = await send(officer, [row(run, 1), row(run, 2), row(run, 1, { given_name: 'Autre' })]);
    assert.equal(twice.status, 422);
    assert.equal(twice.body.code, 'duplicate-diploma-numbers');
    assert.deepEqual(twice.body.duplicates, [`${run}-00001`]);

    const many = await send(officer, Array.from({ length: 2001 }, (_, i) => row(run, i)));
    assert.equal(many.status, 422, 'PV-22: at most 2,000 rows (and the 1 MiB body is read for this route)');
    assert.equal(many.body.code, 'too-many-rows');
    assert.equal(many.body.maxBatchRows, 2000);
    const huge = await http('POST', `/v1/issuers/${SLUG}/credentials:batch`, officer, JSON.stringify({ rows: [row(run, 1, { degree_title: 'x'.repeat(1_100_000) })] }), { 'idempotency-key': key() });
    assert.equal(huge.status, 413, 'above 1 MiB');
    const big = await http('POST', `/v1/issuers/${SLUG}/credential-offers`, await cell.sign(`citizen-${randomUUID()}`), JSON.stringify({ x: 'y'.repeat(200_000) }));
    assert.equal(big.status, 413, 'every other route keeps the 100 kB limit');

    assert.equal((await http('POST', `/v1/issuers/${SLUG}/credentials:batch`, officer, { rows: [row(run, 1)] })).body.code, 'idempotency-key-required');
    assert.equal((await send(officer, [row(run, 1)], 'short')).status, 400);
    assert.equal((await send(officer, [])).status, 400);
    assert.equal((await cell.admin.query('select count(*)::int as n from wallet.diploma_batch')).rows[0].n, 0, 'nothing kept');
  });

  it('who may send: a diploma officer of the university only (ED1, FED2)', async () => {
    const run = runId();
    assert.equal((await send(await staff(['diploma-approver']), [row(run, 1)])).status, 403, 'an approver does not send');
    assert.equal((await send(await staff(['case-officer']), [row(run, 1)])).status, 403);
    assert.equal((await send(await staff(['diploma-officer'], { tenantId: randomUUID() }), [row(run, 1)])).status, 403, 'another institution\'s officer');
    assert.equal((await send(await cell.sign(`citizen-${randomUUID()}`), [row(run, 1)])).status, 403, 'a citizen');
    assert.equal((await http('POST', `/v1/issuers/${SLUG}/credentials:batch`, undefined, { rows: [row(run, 1)] }, { 'idempotency-key': key() })).status, 401);
    assert.equal((await http('POST', '/v1/issuers/demo-civil-registry/credentials:batch', await staff(['diploma-officer']), { rows: [row(run, 1)] }, { 'idempotency-key': key() })).status, 404, 'a demo issuer takes no batch');
  });

  it('sent twice: the same key and rows is the same batch; other rows, a conflict; a second person approves (FED1), with a recent sign-in; then every diploma is signed', async () => {
    const officerSub = `staff-${randomUUID()}`;
    const officer = await staff(['diploma-officer', 'diploma-approver'], { sub: officerSub });
    const run = runId();
    const rows = Array.from({ length: 5 }, (_, i) => row(run, i + 1));
    const k = key();
    const first = await send(officer, rows, k);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.status, 'prepared');
    assert.equal(first.body.rows, 5);
    const again = await send(officer, rows, k);
    assert.equal(again.status, 200);
    assert.equal(again.body.id, first.body.id, 'the same batch');
    const other = await send(officer, [...rows.slice(0, 4), row(run, 9)], k);
    assert.equal(other.status, 409);
    assert.equal(other.body.code, 'idempotency-key-reused');
    const id = first.body.id;

    // FED1: never the person who prepared it, even with both roles and a recent sign-in.
    const self = await http('POST', `/v1/workspace/issuer/batches/${id}:approve`, await staff(['diploma-officer', 'diploma-approver'], { sub: officerSub, stepUp: true }));
    assert.equal(self.status, 403, JSON.stringify(self.body));
    assert.equal(self.body.code, 'second-person-required');
    assert.equal((await http('POST', `/v1/workspace/issuer/batches/${id}:approve`, await staff(['diploma-officer'], { stepUp: true }))).status, 403, 'an officer does not approve');
    assert.equal((await http('POST', `/v1/workspace/issuer/batches/${id}:approve`, await staff(['diploma-approver'], { tenantId: randomUUID(), stepUp: true }))).status, 404, 'another institution');
    const stale = await http('POST', `/v1/workspace/issuer/batches/${id}:approve`, await staff(['diploma-approver']));
    assert.equal(stale.status, 401, 'a recent sign-in (step-up) is required');
    assert.match(stale.headers.get('www-authenticate') ?? '', /insufficient_user_authentication/);
    assert.equal((await cell.admin.query('select count(*)::int as n from wallet.diploma where batch_id = $1 and status <> $2', [id, 'prepared'])).rows[0].n, 0, 'nothing signed yet');

    const approverSub = `staff-${randomUUID()}`;
    const view = await http('GET', `/v1/workspace/issuer/batches/${id}`, await staff(['diploma-approver'], { sub: approverSub }));
    assert.equal(view.status, 200);
    assert.equal(view.body.you.mayDecide, true);
    assert.equal(view.body.diplomas.length, 5);
    assert.equal(view.body.diplomas[0].claims.diploma_number, `${run}-00001`);

    const ok = await http('POST', `/v1/workspace/issuer/batches/${id}:approve`, await staff(['diploma-approver'], { sub: approverSub, stepUp: true }));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.batch.status, 'issued');
    assert.equal(ok.body.codes.length, 5);
    assert.match(ok.body.codes[0].code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    assert.equal(new Set(ok.body.codes.map((c: { code: string }) => c.code)).size, 5);
    assert.equal((await http('POST', `/v1/workspace/issuer/batches/${id}:approve`, await staff(['diploma-approver'], { stepUp: true }))).status, 409, 'decided once');
    assert.equal((await http('POST', `/v1/workspace/issuer/batches/${id}:reject`, await staff(['diploma-approver'], { stepUp: true }), { reason: 'other' })).status, 409);

    const stored = (await cell.admin.query('select * from wallet.diploma where batch_id = $1 order by row_no', [id])).rows;
    assert.ok(stored.every((d) => d.status === 'valid' && d.credential && d.collection_digest && d.holder_person_id === null));
    assert.ok(!stored.some((d) => ok.body.codes.some((c: { code: string }) => d.collection_digest.toString('hex').includes(c.code))), 'only digests are kept');
    const v = await verify(stored[0].credential);
    assert.equal(v.claims.iss, `${PUBLIC}/issuers/${SLUG}`);
    assert.equal(v.claims.vct, VCT);
    assert.equal(v.claims.cnf, undefined, 'PV-25: no holder key');
    assert.equal(v.claims.diploma_number, `${run}-00001`);
    assert.equal(v.claims.given_name, rows[0]!.given_name);
    const status = v.claims.status as { status_list: { idx: number; uri: string } };
    assert.equal(status.status_list.idx, stored[0].status_idx);
    assert.equal(status.status_list.uri, `${PUBLIC}/v1/status-lists/${stored[0].status_list_id}`);
    const sd = parse(stored[0].credential).disclosures.length;
    assert.ok(sd >= 8, 'every claim selectively disclosable');
    const events = (await cell.admin.query('select action, actor from wallet.diploma_event where batch_id = $1 order by id', [id])).rows;
    assert.deepEqual(events.slice(0, 2).map((e) => e.action), ['prepared', 'approved']);
    assert.equal(events.filter((e) => e.action === 'issued').length, 5);
    assert.equal(events[1].actor, `staff:${(await cell.admin.query('select decided_by from wallet.diploma_batch where id = $1', [id])).rows[0].decided_by}`);
  });

  it('collection: a wrong code counts, the right one gives the diploma to the signed-in graduate; the same code by another person is unknown; 10 wrong codes lock for a day', async () => {
    const run = runId();
    const b = await send(await staff(['diploma-officer']), [row(run, 1), row(run, 2)]);
    const ok = await http('POST', `/v1/workspace/issuer/batches/${b.body.id}:approve`, await staff(['diploma-approver'], { stepUp: true }));
    const [c1, c2] = ok.body.codes as { code: string; diploma: string }[];
    const graduate = await cell.sign(`citizen-${randomUUID()}`);
    assert.equal((await http('POST', '/v1/wallet/diplomas:collect', graduate, { code: 'not a code' })).status, 400, 'not counted: not even a code');
    const wrong = await http('POST', '/v1/wallet/diplomas:collect', graduate, { code: '00000-00000-00000-00000' });
    assert.equal(wrong.status, 404);
    assert.equal(wrong.body.code, 'unknown-code');
    const got = await http('POST', '/v1/wallet/diplomas:collect', graduate, { code: c1!.code.toLowerCase().replace(/-/g, ' ') });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.equal(got.body.outcome, 'collected');
    assert.equal(got.body.diploma.id, c1!.diploma);
    assert.equal(got.body.diploma.issuer.simulated, true);
    assert.equal((await http('POST', '/v1/wallet/diplomas:collect', graduate, { code: c1!.code })).body.outcome, 'already-yours');
    const mine = await http('GET', '/v1/wallet/diplomas', graduate);
    assert.equal(mine.status, 200);
    assert.equal(mine.body.diplomas.length, 1);
    const held = mine.body.diplomas[0];
    assert.equal(held.claims.diploma_number, `${run}-00001`);
    assert.equal((await verify(held.credential)).claims.diploma_number, `${run}-00001`, 'the signed diploma, for the holder to present');

    const other = await cell.sign(`citizen-${randomUUID()}`);
    const taken = await http('POST', '/v1/wallet/diplomas:collect', other, { code: c1!.code });
    assert.equal(taken.status, 404, 'a code already collected by someone else is answered as unknown');
    assert.equal((await http('GET', '/v1/wallet/diplomas', other)).body.diplomas.length, 0);
    for (let i = 0; i < 9; i++) await http('POST', '/v1/wallet/diplomas:collect', other, { code: '11111-11111-11111-11111' });
    const locked = await http('POST', '/v1/wallet/diplomas:collect', other, { code: c2!.code });
    assert.equal(locked.status, 429, 'PV-27: 10 wrong codes in 24 hours, even with a right one now');
    assert.equal((await cell.admin.query('select holder_person_id from wallet.diploma where id = $1', [c2!.diploma])).rows[0].holder_person_id, null);
    assert.equal((await http('POST', '/v1/wallet/diplomas:collect', await staff(['diploma-officer']), { code: c2!.code })).status, 403, 'for citizens');
    assert.equal((await http('GET', '/v1/wallet/diplomas')).status, 401);
  });

  it('revocation after issuance changes the signed status list; suspend and reinstate; revoked stays revoked; only the university\'s approvers; Phase 4\'s officers never see a diploma', async () => {
    const run = runId();
    const b = await send(await staff(['diploma-officer']), [row(run, 1)]);
    const approver = await staff(['diploma-approver'], { stepUp: true });
    const ok = await http('POST', `/v1/workspace/issuer/batches/${b.body.id}:approve`, approver);
    const diploma = ok.body.codes[0].diploma as string;
    const d = (await cell.admin.query('select * from wallet.diploma where id = $1', [diploma])).rows[0];
    const uri = `${PUBLIC}/v1/status-lists/${d.status_list_id}`;
    const statusNow = async () => {
      const s = await http('GET', `/v1/status-lists/${d.status_list_id}`);
      assert.equal(s.status, 200);
      return (await statusFromToken(s.body as string, universityJwk as never, uri, d.status_idx)).status;
    };
    assert.equal(await statusNow(), STATUS.VALID);

    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:revoke`, await staff(['diploma-officer'], { stepUp: true }), { reason: 'fraud' })).status, 403, 'an officer does not revoke');
    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:revoke`, await staff(['diploma-approver'], { tenantId: randomUUID(), stepUp: true }), { reason: 'fraud' })).status, 404, 'another institution');
    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:revoke`, await staff(['diploma-approver']), { reason: 'fraud' })).status, 401, 'step-up');
    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:revoke`, approver, { reason: 'holder-request' })).status, 400, 'PV-28 reasons only');

    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:suspend`, approver, { reason: 'under-review' })).status, 200);
    assert.equal(await statusNow(), STATUS.SUSPENDED);
    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:reinstate`, approver, { reason: 'review-cleared' })).status, 200);
    assert.equal(await statusNow(), STATUS.VALID);
    const rev = await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:revoke`, approver, { reason: 'issued-in-error' });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    assert.equal(await statusNow(), STATUS.INVALID);
    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${diploma}:reinstate`, approver, { reason: 'review-cleared' })).status, 409, 'revoked stays revoked');

    const officer = await cell.sign(`staff-${randomUUID()}`, { tenantId: randomUUID(), roles: ['credential-officer'] }, { auth_time: now(), acr: '1' });
    assert.equal((await http('GET', `/v1/admin/wallet/issued/${diploma}`, officer)).status, 404, 'Phase 4\'s route knows no diploma');
    const list = await http('GET', '/v1/workspace/issuer/batches', await staff(['diploma-officer']));
    const mineB = list.body.batches.find((x: { id: string }) => x.id === b.body.id);
    assert.deepEqual([mineB.issued, mineB.collected, mineB.revoked], [1, 0, 1]);
  });

  it('a rejected batch keeps no rows (its numbers may be sent again); lost codes are replaced for diplomas not yet collected, and the old codes stop working', async () => {
    const run = runId();
    const officer = await staff(['diploma-officer']);
    const approver = await staff(['diploma-approver'], { stepUp: true });
    const b = await send(officer, [row(run, 1), row(run, 2)]);
    assert.equal((await http('POST', `/v1/workspace/issuer/batches/${b.body.id}:reject`, approver, { reason: 'maybe' })).status, 400);
    const rej = await http('POST', `/v1/workspace/issuer/batches/${b.body.id}:reject`, approver, { reason: 'errors-in-rows' });
    assert.equal(rej.status, 200, JSON.stringify(rej.body));
    assert.equal(rej.body.status, 'rejected');
    assert.equal(rej.body.rejectReason, 'errors-in-rows');
    assert.equal((await cell.admin.query('select count(*)::int as n from wallet.diploma where batch_id = $1', [b.body.id])).rows[0].n, 0, 'no claims kept');
    assert.equal((await http('POST', `/v1/workspace/issuer/batches/${b.body.id}:approve`, approver)).status, 409);

    const again = await send(officer, [row(run, 1), row(run, 2)]);
    assert.equal(again.status, 201, 'the numbers of a rejected batch may be sent again');
    const ok = await http('POST', `/v1/workspace/issuer/batches/${again.body.id}:approve`, approver);
    const [c1, c2] = ok.body.codes as { code: string; diploma: string }[];
    const graduate = await cell.sign(`citizen-${randomUUID()}`);
    assert.equal((await http('POST', '/v1/wallet/diplomas:collect', graduate, { code: c1!.code })).status, 200);

    assert.equal((await http('POST', `/v1/workspace/issuer/batches/${again.body.id}:new-collection-codes`, await staff(['diploma-approver']))).status, 401, 'step-up');
    const fresh = await http('POST', `/v1/workspace/issuer/batches/${again.body.id}:new-collection-codes`, approver);
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    assert.equal(fresh.body.collected, 1);
    assert.deepEqual(fresh.body.codes.map((c: { diploma: string }) => c.diploma), [c2!.diploma], 'only the diploma not yet collected');
    const other = await cell.sign(`citizen-${randomUUID()}`);
    assert.equal((await http('POST', '/v1/wallet/diplomas:collect', other, { code: c2!.code })).status, 404, 'the old code stopped working');
    const one = await http('POST', `/v1/workspace/issuer/diplomas/${c2!.diploma}:new-collection-code`, approver);
    assert.equal(one.status, 200);
    assert.equal((await http('POST', '/v1/wallet/diplomas:collect', other, { code: fresh.body.codes[0].code })).status, 404, 'replaced again');
    assert.equal((await http('POST', '/v1/wallet/diplomas:collect', other, { code: one.body.code })).status, 200);
    assert.equal((await http('POST', `/v1/workspace/issuer/diplomas/${c1!.diploma}:new-collection-code`, approver)).status, 409, 'collected: nothing to replace');
  });

  it(`P9-AC1: ${AC1_ROWS} diplomas, from the batch being sent to all signed with status entries and codes, in under ${AC1_LIMIT_MS / 60_000} minutes`, async () => {
    const run = runId();
    const rows = Array.from({ length: AC1_ROWS }, (_, i) => row(run, i + 1));
    const officer = await staff(['diploma-officer']);
    const approver = await staff(['diploma-approver'], { stepUp: true });
    const started = Date.now();
    const b = await send(officer, rows);
    assert.equal(b.status, 201, JSON.stringify(b.body).slice(0, 500));
    const ok = await http('POST', `/v1/workspace/issuer/batches/${b.body.id}:approve`, approver);
    const elapsed = Date.now() - started;
    assert.equal(ok.status, 200, JSON.stringify(ok.body).slice(0, 500));
    process.stdout.write(`# P9-AC1: ${AC1_ROWS} diplomas sent, approved and signed in ${(elapsed / 1000).toFixed(1)} s (signing ${(ok.body.signingMs / 1000).toFixed(1)} s; limit ${AC1_LIMIT_MS / 1000} s)\n`);
    assert.ok(elapsed < AC1_LIMIT_MS, `took ${elapsed} ms`);
    assert.equal(ok.body.batch.status, 'issued');
    assert.equal(ok.body.codes.length, AC1_ROWS);
    assert.equal(new Set(ok.body.codes.map((c: { code: string }) => c.code)).size, AC1_ROWS);
    const stored = (await cell.admin.query('select status, status_list_id, status_idx, credential from wallet.diploma where batch_id = $1', [b.body.id])).rows;
    assert.equal(stored.length, AC1_ROWS);
    assert.ok(stored.every((d) => d.status === 'valid'));
    assert.equal(new Set(stored.map((d) => `${d.status_list_id}:${d.status_idx}`)).size, AC1_ROWS, 'one status entry each');
    for (const d of stored) {
      const v = await verify(d.credential);
      assert.equal((v.claims.status as { status_list: { idx: number } }).status_list.idx, d.status_idx);
    }
  });
});
