import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { issueCredential, pkcs11Signer } from '@civora/credentials';
import { Holder, MemoryCredentialStore, MemoryKeyStore, PresentationRequests } from '@civora/holder';
import { CLOCK_SKEW, parseTrustList, statusUsableUntil, verifyOffline, type TrustList } from '@civora/offline-verify';
import { display, hsmInstalled, mappedFetch, MODULE, PUBLIC, startWalletCell, type WalletCell } from './testkit.test.helper';

/**
 * Phase 9 week 7, through the HTTP API (docs/phase-9/10): checking a diploma of a SIMULATED university.
 *  - P9-T3, online: a link the graduate makes with the claims it shows (PV-29); anyone holding it reads the result now
 *    (valid, suspended, revoked; one 404 for unknown, switched-off and expired links); each check goes in the graduate's
 *    log (PV-30).
 *  - P9-AC2, offline: the employer's page keeps the trust list (PV-31) and checks the QR code's presentation (PV-32) with
 *    `@civora/offline-verify`, with no network; its results match the cell's for the same diploma, and it says
 *    "status unavailable" once the kept status lists are too old.
 *  - A copy bound to the wallet's key (OpenID4VCI, the holder library as the wallet) presented to a registered verifier
 *    (OpenID4VP), logged for the graduate; revoking the diploma reaches the copy.
 * Diplomas signed in SoftHSM by the university's key from the ceremony script. Synthetic data only. Needs
 * TEST_DATABASE_URL and SoftHSM.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const required = process.env.CIVORA_HSM_TESTS === 'required';
const skip = !adminUrl ? 'TEST_DATABASE_URL not set' : !hsmInstalled && !required ? 'SoftHSM 2 and OpenSC are not installed (CI requires them)' : false;
const UNIVERSITY = randomUUID();
const EMPLOYER = randomUUID();
const SLUG = 'sim-university';
const VCT = 'urn:civora:tn:synthetic:diploma:1';
const DEMO_VCT = 'urn:civora:tn:synthetic:residence-certificate:1';
const VERIFIER = 'verifier.sim-employer.civora-cell.invalid';
/** The QR code's capacity at error correction L (version 40, byte mode): the offline presentation must fit. */
const QR_L_BYTES = 2953;
const SHOWN = ['degree_level', 'degree_title', 'field_of_study', 'award_date'];

const row = (n: string, i: number): Record<string, unknown> => ({
  given_name: ['Amira', 'Youssef', 'Salma', 'أميرة'][i % 4], family_name: ['Ben Salah', 'Trabelsi', 'بن صالح'][i % 3], birth_date: '2001-03-14',
  degree_level: 'master', degree_title: 'Mastère de recherche en informatique (synthétique)', field_of_study: 'Informatique',
  award_date: '2026-07-01', diploma_number: n,
});

describe('checking a diploma online and offline (Phase 9 week 7)', { skip }, () => {
  let cell: WalletCell;
  before(async () => {
    assert.ok(hsmInstalled, 'softhsm2 and opensc must be installed when CIVORA_HSM_TESTS=required');
    cell = await startWalletCell(adminUrl!, async (admin, ceremony, ceremonyRecord) => {
      const demoJwk = ceremony('01', 'demo-civil-registry-1');
      const demo = (await admin.query('select wallet.register_issuer($1,$2,$3,$4,$5,$6,$7) as id',
        ['demo-civil-registry', `${PUBLIC}/issuers/demo-civil-registry`, display('Demo civil registry'), 'demo-civil-registry-1', demoJwk, 'civora-wallet', '01'])).rows[0].id;
      await admin.query('select wallet.register_credential_type($1,$2,$3,$4,$5,$6,$7,$8)',
        [demo, DEMO_VCT, display('Residence certificate (demo)'), ['given_name', 'family_name', 'birthdate', 'address', 'address/locality', 'address/country'],
          ['given_name', 'family_name', 'birthdate', 'address/locality'], 365, 'residence-certificate', [30, 7]]);
      const id = (await admin.query('select wallet.register_education_issuer($1,$2,$3,$4,$5) as id',
        [SLUG, `${PUBLIC}/issuers/${SLUG}`, { ar: 'جامعة محاكاة (SIMULATED)', fr: 'Université simulée (SIMULATED)', en: 'Simulated University (SIMULATED)' }, UNIVERSITY,
          ceremonyRecord('0a', 'sim-university-1')])).rows[0].id;
      await admin.query('select wallet.register_diploma_type($1)', [id]);
      const verifierJwk = ceremony('02', 'sim-employer-verifier-1');
      await admin.query('select wallet.register_verifier($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [VERIFIER, display('Simulated employer (verifier)'), verifierJwk, 'sim-employer-verifier-1', 'civora-wallet', '02', [VCT], ['degree_level', 'degree_title', 'field_of_study'], EMPLOYER]);
    });
  });
  after(async () => { await cell?.close(); });

  const http = async (method: string, path: string, token?: string, json?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(cell.base + path, {
      method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body, headers: res.headers };
  };
  const now = () => Math.floor(Date.now() / 1000);
  const staff = (roles: string[], tenantId = UNIVERSITY) => cell.sign(`staff-${randomUUID()}`, { tenantId, roles }, { auth_time: now(), acr: '1' });
  let serial = 0;
  /** A diploma issued by the university (a batch of one, approved by a second person) and collected by a new graduate. */
  const graduateWithDiploma = async () => {
    const n = `SIMV${process.pid}-${++serial}-${Math.floor(Math.random() * 1e6)}`;
    const sent = await http('POST', `/v1/issuers/${SLUG}/credentials:batch`, await staff(['diploma-officer']), { rows: [row(n, serial)] },
      { 'idempotency-key': randomUUID().replace(/-/g, '') });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const ok = await http('POST', `/v1/workspace/issuer/batches/${sent.body.id}:approve`, await staff(['diploma-approver']));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const sub = `citizen-${randomUUID()}`;
    const token = await cell.sign(sub);
    const got = await http('POST', '/v1/wallet/diplomas:collect', token, { code: ok.body.codes[0].code });
    assert.equal(got.status, 200, JSON.stringify(got.body));
    return { sub, token, id: got.body.diploma.id as string, number: n };
  };
  const setStatus = async (id: string, action: 'suspend' | 'reinstate' | 'revoke', reason: string) => {
    const r = await http('POST', `/v1/workspace/issuer/diplomas/${id}:${action}`, await staff(['diploma-approver']), { reason });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const trustList = async (): Promise<TrustList> => {
    const r = await http('GET', '/v1/trust-list');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const t = parseTrustList(r.body);
    assert.ok(t, 'a trust list the employer\'s page reads');
    return t;
  };

  it('P9-T3: a link shows the claims its holder chose, now, to anyone holding it; suspended and revoked are shown; switched off, expired and unknown links answer the same 404', async () => {
    const g = await graduateWithDiploma();
    const share = (body: unknown, token = g.token, id = g.id) => http('POST', `/v1/wallet/diplomas/${id}:share`, token, body);
    assert.equal((await share({})).body.code, 'claims-required');
    assert.equal((await share({ claims: SHOWN, days: 2 })).body.code, 'days-invalid', 'PV-29: 1, 7, 30 or 90 days');
    assert.equal((await share({ claims: ['honours'] })).body.code, 'claims-not-in-diploma', 'this diploma has no honours');
    assert.equal((await share({ claims: ['degree_title', 'degree_title'] })).status, 400);
    const stranger = await cell.sign(`citizen-${randomUUID()}`);
    assert.equal((await share({ claims: SHOWN }, stranger)).status, 404, 'another person\'s diploma');
    assert.equal((await share({ claims: SHOWN }, await staff(['diploma-officer']))).status, 403, 'for citizens');
    assert.equal((await http('POST', `/v1/wallet/diplomas/${g.id}:share`, undefined, { claims: SHOWN })).status, 401);

    const made = await share({ claims: SHOWN });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.headers.get('cache-control'), 'no-store');
    const token = made.body.token as string;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/, '256 random bits');
    assert.deepEqual(made.body.link.claims, SHOWN);
    const days = (Date.parse(made.body.link.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 29.9 && days <= 30, 'PV-29: 30 days by default');
    const stored = (await cell.admin.query('select * from wallet.diploma_link where id = $1', [made.body.link.id])).rows[0];
    assert.equal(stored.token_digest.length, 32);
    assert.ok(!JSON.stringify(stored).includes(token), 'only the digest is kept');

    const seen = await http('GET', `/v1/verify/${token}`);
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    assert.equal(seen.headers.get('cache-control'), 'no-store');
    assert.equal(seen.headers.get('referrer-policy'), 'no-referrer');
    assert.match(seen.headers.get('x-robots-tag') ?? '', /noindex/);
    assert.equal(seen.body.result, 'valid');
    assert.deepEqual(seen.body.issuer, { id: SLUG, name: { ar: 'جامعة محاكاة (SIMULATED)', fr: 'Université simulée (SIMULATED)', en: 'Simulated University (SIMULATED)' }, simulated: true });
    assert.equal(seen.body.vct, VCT);
    assert.deepEqual(Object.keys(seen.body.claims).sort(), [...SHOWN].sort(), 'the chosen claims only');
    assert.equal(seen.body.claims.degree_level, 'master');
    assert.ok(!JSON.stringify(seen.body).includes(g.number) && !JSON.stringify(seen.body).includes('2001-03-14'), 'nothing the holder did not choose');

    await setStatus(g.id, 'suspend', 'under-review');
    assert.equal((await http('GET', `/v1/verify/${token}`)).body.result, 'suspended');
    await setStatus(g.id, 'reinstate', 'review-cleared');
    assert.equal((await http('GET', `/v1/verify/${token}`)).body.result, 'valid');

    const links = await http('GET', `/v1/wallet/diplomas/${g.id}/links`, g.token);
    assert.equal(links.status, 200);
    assert.equal(links.body.links.length, 1);
    assert.equal(links.body.links[0].state, 'open');
    assert.equal(links.body.links[0].checks, 3);
    assert.ok(!JSON.stringify(links.body).includes(token), 'the link is never shown again');
    assert.equal((await http('GET', `/v1/wallet/diplomas/${g.id}/links`, stranger)).status, 404);

    const stop = await http('POST', `/v1/wallet/diploma-links/${made.body.link.id}:stop`, stranger);
    assert.equal(stop.status, 404, 'only its holder switches a link off');
    assert.equal((await http('POST', `/v1/wallet/diploma-links/${made.body.link.id}:stop`, g.token)).status, 204);
    const off = await http('GET', `/v1/verify/${token}`);
    assert.equal(off.status, 404);
    assert.equal(off.body.code, 'no-such-link');
    assert.equal((await http('POST', `/v1/wallet/diploma-links/${made.body.link.id}:stop`, g.token)).status, 404, 'already off');
    const unknown = await http('GET', `/v1/verify/${'A'.repeat(43)}`);
    assert.deepEqual([unknown.status, unknown.body.code, unknown.body.detail], [off.status, off.body.code, off.body.detail], 'one answer for unknown and switched off');
    assert.equal((await http('GET', '/v1/verify/not-a-link')).status, 404);

    const short = await share({ claims: ['degree_title'], days: 1 });
    assert.equal(short.status, 201);
    await cell.admin.query("update wallet.diploma_link set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where id = $1", [short.body.link.id]);
    const expired = await http('GET', `/v1/verify/${short.body.token}`);
    assert.deepEqual([expired.status, expired.body.code], [404, 'no-such-link'], 'an expired link, the same answer');

    // PV-29: at most 10 open links per diploma (switched-off and expired ones do not count).
    const open: string[] = [];
    for (let i = 0; i < 10; i++) {
      const l = await share({ claims: ['degree_title'], days: 7 });
      assert.equal(l.status, 201, JSON.stringify(l.body));
      open.push(l.body.token);
    }
    const eleventh = await share({ claims: ['degree_title'] });
    assert.equal(eleventh.status, 429);
    assert.equal(eleventh.body.code, 'too-many-links');

    await setStatus(g.id, 'revoke', 'data-changed');
    const revoked = await http('GET', `/v1/verify/${open[0]}`);
    assert.equal(revoked.body.result, 'revoked', 'an open link shows the revocation at once');
    assert.equal((await share({ claims: ['degree_title'] })).status, 409, 'no new link for a revoked diploma');

    const log = await http('GET', `/v1/wallet/diplomas/${g.id}/checks`, g.token);
    assert.equal(log.status, 200);
    assert.deepEqual(log.body.checks.map((c: { outcome: string }) => c.outcome), ['revoked', 'valid', 'suspended', 'valid'], 'PV-30: newest first');
    assert.ok(log.body.checks.every((c: Record<string, unknown>) => c.channel === 'link' && c.verifier === undefined), 'nothing about who opened a link');
    assert.deepEqual(Object.keys(log.body.checks[0]).sort(), ['at', 'channel', 'link', 'outcome']);
    assert.equal((await http('GET', `/v1/wallet/diplomas/${g.id}/checks`, stranger)).status, 404);
  });

  it('P9-AC2: the employer\'s page checks the QR code offline with the trust list it kept, and its result matches the cell\'s; status unavailable once the lists are too old', async () => {
    const g = await graduateWithDiploma();
    const served = await http('GET', '/v1/trust-list');
    assert.equal(served.headers.get('cache-control'), 'public, max-age=300');
    assert.equal(served.headers.get('access-control-allow-origin'), '*');
    let trust = await trustList();
    assert.deepEqual(trust.issuers.map((i) => i.id), [SLUG], 'education issuers that issue diplomas only: no demo issuer');
    assert.equal(trust.issuers[0]!.simulated, true);
    assert.deepEqual(trust.issuers[0]!.vct, [VCT]);
    assert.ok(trust.issuers[0]!.keys.every((k) => !('d' in k)), 'public keys only');
    const d = (await cell.admin.query('select status_list_id from wallet.diploma where id = $1', [g.id])).rows[0];
    assert.ok(trust.status_lists[`${PUBLIC}/v1/status-lists/${d.status_list_id}`], 'the diploma\'s status list, signed by the university');

    const qr = await http('POST', `/v1/wallet/diplomas/${g.id}:present`, g.token, { claims: [...SHOWN, 'given_name', 'family_name'] });
    assert.equal(qr.status, 200, JSON.stringify(qr.body));
    const presentation = qr.body.presentation as string;
    assert.ok(Buffer.byteLength(presentation) <= QR_L_BYTES, `PV-32: fits one QR code (${Buffer.byteLength(presentation)} bytes)`);
    process.stdout.write(`# P9-AC2: the offline presentation with 6 claims is ${Buffer.byteLength(presentation)} bytes (QR level L holds ${QR_L_BYTES})\n`);
    const link = await http('POST', `/v1/wallet/diplomas/${g.id}:share`, g.token, { claims: SHOWN });
    const online = async () => (await http('GET', `/v1/verify/${link.body.token}`)).body.result as string;

    const offline = await verifyOffline(presentation, trust);
    assert.equal(offline.outcome, 'valid', JSON.stringify(offline));
    assert.equal(offline.outcome, await online(), 'the same result as the cell');
    assert.equal(offline.issuer?.simulated, true);
    assert.deepEqual(Object.keys(offline.claims ?? {}).sort(), [...SHOWN, 'given_name', 'family_name'].sort(), 'the chosen claims only');
    assert.equal(offline.claims?.diploma_number, undefined);

    // Altered: a character of the signature, a disclosure swapped for one of another diploma, a disclosure added twice.
    const [jwt, ...rest] = presentation.split('~');
    const sig = jwt!.split('.')[2]!;
    const flipped = `${jwt!.slice(0, -sig.length)}${sig[0] === 'A' ? 'B' : 'A'}${sig.slice(1)}~${rest.join('~')}`;
    assert.equal((await verifyOffline(flipped, trust)).outcome, 'invalid');
    const other = await graduateWithDiploma();
    const otherQr = (await http('POST', `/v1/wallet/diplomas/${other.id}:present`, other.token, { claims: ['given_name'] })).body.presentation as string;
    const swapped = [jwt, otherQr.split('~')[1], ''].join('~');
    assert.equal((await verifyOffline(swapped, trust)).outcome, 'invalid', 'a disclosure the issuer did not sign for this diploma');
    assert.equal((await verifyOffline(`${jwt}~${rest[0]}~${rest[0]}~`, trust)).outcome, 'invalid', 'a disclosure twice');
    assert.equal((await verifyOffline('not a diploma', trust)).outcome, 'invalid');

    // Not trusted: a credential of the demo issuer (not in the trust list), as its holder keeps it.
    const store = new MemoryCredentialStore();
    const holder = new Holder({ fetch: mappedFetch(cell.base), keys: new MemoryKeyStore(), store });
    const o = await http('POST', '/v1/issuers/demo-civil-registry/credential-offers', await cell.sign(`citizen-${randomUUID()}`), { credential_configuration_id: 'residence-certificate-1' });
    const demo = await holder.accept(o.body.offer_uri, o.body.tx_code);
    assert.equal((await verifyOffline(demo.sdJwt, trust)).outcome, 'not-trusted');

    // Suspended and revoked: the page knows the status as of its trust list; after a refresh it matches the cell.
    await setStatus(g.id, 'suspend', 'under-review');
    assert.equal((await verifyOffline(presentation, trust)).outcome, 'valid', 'the kept list predates the suspension');
    trust = await trustList();
    assert.equal((await verifyOffline(presentation, trust)).outcome, 'suspended');
    assert.equal(await online(), 'suspended');
    await setStatus(g.id, 'revoke', 'fraud');
    trust = await trustList();
    const revoked = await verifyOffline(presentation, trust);
    assert.equal(revoked.outcome, 'revoked');
    assert.equal(revoked.outcome, await online());
    assert.ok(revoked.statusAsOf && revoked.statusUntil && revoked.statusUntil > revoked.statusAsOf, 'the page shows how fresh the status is');

    // Too old: after the kept lists' expiry (plus the allowed clock skew) the page does not guess.
    const until = statusUsableUntil(trust)!;
    assert.ok(until > now(), JSON.stringify(trust).slice(0, 200));
    assert.equal((await verifyOffline(otherQr, trust, until + CLOCK_SKEW + 1)).outcome, 'status-unavailable');
    assert.equal((await verifyOffline(otherQr, trust, until - 10)).outcome, 'valid');
    // Expired: the diploma's own expiry (10 years) is checked before the status.
    const exp = (await verifyOffline(otherQr, trust)).expiresAt!;
    assert.equal((await verifyOffline(otherQr, trust, exp + CLOCK_SKEW + 1)).outcome, 'expired');

    assert.equal((await http('POST', `/v1/wallet/diplomas/${g.id}:present`, g.token, { claims: ['degree_title'] })).status, 409, 'a revoked diploma is not shown');
    assert.equal((await http('POST', `/v1/wallet/diplomas/${other.id}:present`, g.token, { claims: ['degree_title'] })).status, 404, 'another person\'s diploma');
    assert.equal((await http('POST', `/v1/wallet/diplomas/${other.id}:present`, other.token, { claims: ['national_id'] })).status, 400);
  });

  it('P9-T3: a diploma past its own expiry shows "expired" by its link and offline, and the graduate\'s log says so', async () => {
    const g = await graduateWithDiploma();
    const d = (await cell.admin.query('select claims, status_list_id, status_idx from wallet.diploma where id = $1', [g.id])).rows[0];
    // The same diploma signed by the university's key in the token (as the cell signs it) with an expiry a day ago:
    // the cell cannot issue one, so the test signs it and puts it in place of the stored credential.
    const signer = await pkcs11Signer({ module: MODULE!, tokenLabel: 'civora-wallet', keyId: '0a', pinEnv: 'CIVORA_HSM_PIN', kid: 'sim-university-1' });
    const past = now() - 86_400;
    const expired = await issueCredential(signer, {
      iss: `${PUBLIC}/issuers/${SLUG}`, vct: VCT, holderJwk: null, iat: past - 3600, exp: past,
      status: { status_list: { idx: d.status_idx, uri: `${PUBLIC}/v1/status-lists/${d.status_list_id}` } },
      claims: d.claims, selectivelyDisclosable: Object.keys(d.claims), decoys: 2,
    });
    await cell.admin.query('update wallet.diploma set credential = $2 where id = $1', [g.id, expired.sdJwt]);
    const link = await http('POST', `/v1/wallet/diplomas/${g.id}:share`, g.token, { claims: SHOWN });
    assert.equal(link.status, 201, JSON.stringify(link.body));
    const seen = await http('GET', `/v1/verify/${link.body.token}`);
    assert.equal(seen.status, 200);
    assert.equal(seen.body.result, 'expired');
    assert.equal(seen.body.claims, undefined, 'an expired diploma\'s claims are not shown by a link');
    const qr = await http('POST', `/v1/wallet/diplomas/${g.id}:present`, g.token, { claims: SHOWN });
    const offline = await verifyOffline(qr.body.presentation, await trustList());
    assert.equal(offline.outcome, 'expired', 'the same result offline');
    assert.deepEqual((await http('GET', `/v1/wallet/diplomas/${g.id}/checks`, g.token)).body.checks.map((c: { outcome: string }) => c.outcome), ['expired']);
  });

  it('P9-T3: a stored diploma that no longer verifies (altered) answers "invalid" by its link, shows nothing and is not counted as a check; offline too', async () => {
    const g = await graduateWithDiploma();
    const link = await http('POST', `/v1/wallet/diplomas/${g.id}:share`, g.token, { claims: SHOWN });
    assert.equal(link.status, 201, JSON.stringify(link.body));
    // One character of the issuer's signature changed in the stored credential: what a corrupted or tampered row is.
    const stored: string = (await cell.admin.query('select credential from wallet.diploma where id = $1', [g.id])).rows[0].credential;
    const [jwt, ...rest] = stored.split('~');
    const [h, p, sig] = jwt.split('.');
    const at = Math.floor(sig.length / 2);
    const altered = [`${h}.${p}.${sig.slice(0, at)}${sig[at] === 'A' ? 'B' : 'A'}${sig.slice(at + 1)}`, ...rest].join('~');
    await cell.admin.query('update wallet.diploma set credential = $2 where id = $1', [g.id, altered]);
    const seen = await http('GET', `/v1/verify/${link.body.token}`);
    assert.equal(seen.status, 200);
    assert.equal(seen.body.result, 'invalid');
    assert.equal(seen.body.claims, undefined, 'nothing is shown from a diploma that does not verify');
    assert.equal(seen.body.issuer, undefined);
    assert.deepEqual((await http('GET', `/v1/wallet/diplomas/${g.id}/checks`, g.token)).body.checks, [], 'not recorded as a check of the diploma');
    const qr = await http('POST', `/v1/wallet/diplomas/${g.id}:present`, g.token, { claims: SHOWN });
    assert.equal(qr.status, 200, JSON.stringify(qr.body));
    assert.equal((await verifyOffline(qr.body.presentation, await trustList())).outcome, 'invalid', 'the same result offline');
  });

  it('a copy bound to the wallet\'s key: taken by the holder library (OpenID4VCI), presented to a registered verifier (OpenID4VP), logged for the graduate; revoking the diploma reaches it', async () => {
    const g = await graduateWithDiploma();
    assert.equal((await http('POST', `/v1/wallet/diplomas/${g.id}:offer`, await cell.sign(`citizen-${randomUUID()}`))).status, 404, 'another person\'s diploma');
    const offer = await http('POST', `/v1/wallet/diplomas/${g.id}:offer`, g.token);
    assert.equal(offer.status, 201, JSON.stringify(offer.body));
    assert.equal(offer.headers.get('cache-control'), 'no-store');
    assert.match(offer.body.tx_code, /^[0-9]{6}$/);
    const store = new MemoryCredentialStore();
    const holder = new Holder({ fetch: mappedFetch(cell.base), keys: new MemoryKeyStore(), store });
    const copy = await holder.accept(offer.body.offer_uri, offer.body.tx_code);
    const claims = await holder.claims(copy.id);
    assert.equal(claims.vct, VCT);
    assert.ok(claims.cnf, 'bound to the wallet\'s key');
    assert.equal(claims.diploma_number, g.number);
    const d = (await cell.admin.query('select status_list_id, status_idx, expires_at from wallet.diploma where id = $1', [g.id])).rows[0];
    assert.deepEqual(copy.status, { idx: d.status_idx, uri: `${PUBLIC}/v1/status-lists/${d.status_list_id}` }, 'the diploma\'s own status entry');
    assert.equal(claims.exp, Math.floor(new Date(d.expires_at).getTime() / 1000), 'and its expiry');
    assert.equal((await cell.admin.query('select count(*)::int as n from wallet.diploma_copy where diploma_id = $1', [g.id])).rows[0].n, 1);
    assert.equal((await verifyOffline(copy.sdJwt, await trustList())).outcome, 'invalid', 'a key-bound copy is for wallet presentations, not the offline QR code');

    const requests = new PresentationRequests({
      fetch: mappedFetch(cell.base), store, holder,
      registry: async (clientId) => (await http('GET', `/v1/oid4vp/verifiers/${encodeURIComponent(clientId)}`)).body,
    });
    const employerSub = `staff-${randomUUID()}`;
    const employerToken = () => cell.sign(employerSub, { tenantId: EMPLOYER });
    const present = async () => {
      const q = await http('POST', '/v1/oid4vp/requests', await employerToken(), { client_id: VERIFIER, vct: VCT, claims: ['degree_title', 'field_of_study'] });
      assert.equal(q.status, 201, JSON.stringify(q.body));
      const req = await requests.read(q.body.authorization_request);
      assert.deepEqual(req.candidates.map((c) => c.id), [copy.id]);
      assert.equal(await requests.answer(req, copy.id), 200);
      return (await http('GET', `/v1/oid4vp/requests/${q.body.request_id}`, await employerToken())).body;
    };
    const accepted = await present();
    assert.equal(accepted.status, 'accepted', JSON.stringify(accepted));
    assert.deepEqual(accepted.claims, { degree_title: claims.degree_title, field_of_study: claims.field_of_study });

    await setStatus(g.id, 'revoke', 'issued-in-error');
    assert.deepEqual(await present(), { status: 'rejected', reason: 'revoked' }, 'the copy shares the diploma\'s status');
    assert.equal((await http('POST', `/v1/wallet/diplomas/${g.id}:offer`, g.token)).status, 409, 'no copy of a revoked diploma');

    const log = (await http('GET', `/v1/wallet/diplomas/${g.id}/checks`, g.token)).body.checks;
    assert.deepEqual(log.map((c: { channel: string; outcome: string }) => [c.channel, c.outcome]), [['wallet', 'revoked'], ['wallet', 'valid']]);
    assert.deepEqual(log[0].verifier, { id: VERIFIER, name: display('Simulated employer (verifier)') }, 'PV-30: the registered verifier\'s name');
    assert.ok(!JSON.stringify(log).includes(String(claims.degree_title)), 'no claim value in the log');
  });
});
