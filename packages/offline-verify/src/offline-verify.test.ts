import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { parseTrustList, statusUsableUntil, type TrustList, TRUST_LIST_TYPE, verifyOffline } from './index';

/*
 * An issuer written here with Web Crypto alone (not @civora/credentials), so these tests also show the checker agrees
 * with a second, independent way of making SD-JWT VCs and status lists. The core's e2e test checks it against diplomas
 * signed in the HSM by the core itself (docs/phase-9/10 §8).
 */
const enc = new TextEncoder();
const b64u = (b: Uint8Array | string): string => Buffer.from(typeof b === 'string' ? enc.encode(b) : b).toString('base64url');
const sha = async (s: string) => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s))));
const ISS = 'https://wallet.civora-cell.invalid/issuers/sim-university';
const VCT = 'urn:civora:tn:synthetic:diploma:1';
const LIST = 'https://wallet.civora-cell.invalid/v1/status-lists/7';
const NOW = 1_800_000_000;

async function keyPair(kid: string) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as { privateKey: CryptoKey; publicKey: CryptoKey };
  const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
  return { kid, priv: kp.privateKey, pub: { kty: 'EC' as const, crv: 'P-256' as const, x: jwk.x!, y: jwk.y!, kid } };
}
type Key = Awaited<ReturnType<typeof keyPair>>;

async function jws(key: Key, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
  const input = `${b64u(JSON.stringify({ alg: 'ES256', kid: key.kid, ...header }))}.${b64u(JSON.stringify(payload))}`;
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.priv, enc.encode(input)));
  return `${input}.${b64u(sig)}`;
}

const CLAIMS = { given_name: 'Amira', family_name: 'Synthetic', degree_level: 'licence', degree_title: 'Licence en informatique', award_date: '2024-07-15' };

/** A diploma with every claim selectively disclosable, and two decoy digests. */
async function diploma(key: Key, over: Record<string, unknown> = {}, idx = 3) {
  const disclosures: Record<string, string> = {};
  const digests: string[] = [];
  for (const [k, v] of Object.entries(CLAIMS)) {
    const d = b64u(JSON.stringify([b64u(crypto.getRandomValues(new Uint8Array(16))), k, v]));
    disclosures[k] = d;
    digests.push(await sha(d));
  }
  digests.push(await sha('decoy-1'), await sha('decoy-2'));
  digests.sort();
  const jwt = await jws(key, { typ: 'dc+sd-jwt' }, {
    iss: ISS, vct: VCT, iat: NOW - 1000, exp: NOW + 86_400, _sd_alg: 'sha-256', _sd: digests, status: { status_list: { idx, uri: LIST } }, ...over,
  });
  return { jwt, disclosures, present: (names: string[]) => [jwt, ...names.map((n) => disclosures[n]!)].join('~') + '~' };
}

async function statusList(key: Key, values: Record<number, number>, opts: { exp?: number; sub?: string } = {}) {
  const bytes = new Uint8Array(64); // 2 bits per entry: 256 entries
  for (const [i, v] of Object.entries(values)) { const bit = Number(i) * 2; bytes[bit >> 3]! |= v << (bit & 7); }
  const z = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  return jws(key, { typ: 'statuslist+jwt' }, { sub: opts.sub ?? LIST, iat: NOW - 60, exp: opts.exp ?? NOW + 86_400, ttl: 300, status_list: { bits: 2, lst: b64u(z) } });
}

async function trust(key: Key, list: string): Promise<TrustList> {
  return parseTrustList({
    type: TRUST_LIST_TYPE, version: 1, issued_at: NOW - 60,
    issuers: [{ id: 'sim-university', issuer: ISS, name: { ar: 'جامعة (محاكاة)', fr: 'Université (simulée)', en: 'University (simulated)' }, simulated: true, keys: [key.pub], vct: [VCT] }],
    status_lists: { [LIST]: list },
  })!;
}

describe('offline verification of a diploma (P9-AC2)', () => {
  it('valid: only the claims the graduate chose; the issuer, SIMULATED; the status list\'s dates', async () => {
    const k = await keyPair('uni-1');
    const d = await diploma(k);
    const t = await trust(k, await statusList(k, {}));
    const r = await verifyOffline(d.present(['degree_level', 'degree_title']), t, NOW);
    assert.equal(r.outcome, 'valid', String(r.reason));
    assert.deepEqual(r.claims, { degree_level: 'licence', degree_title: 'Licence en informatique' });
    assert.equal(r.issuer?.simulated, true);
    assert.equal(r.statusUntil, NOW + 86_400);
    assert.equal(statusUsableUntil(t), NOW + 86_400);
    // Nothing disclosed is still a valid diploma (the page then shows only the issuer and the type).
    assert.equal((await verifyOffline(d.present([]), t, NOW)).outcome, 'valid');
  });

  it('revoked, suspended, expired; a status list past its exp, missing, of another URI or another key: status unavailable', async () => {
    const k = await keyPair('uni-1');
    const other = await keyPair('uni-1');
    const d = await diploma(k, {}, 5);
    const all = ['given_name', 'degree_title'];
    assert.equal((await verifyOffline(d.present(all), await trust(k, await statusList(k, { 5: 1 })), NOW)).outcome, 'revoked');
    assert.equal((await verifyOffline(d.present(all), await trust(k, await statusList(k, { 5: 2 })), NOW)).outcome, 'suspended');
    assert.equal((await verifyOffline(d.present(all), await trust(k, await statusList(k, { 4: 1, 6: 1 })), NOW)).outcome, 'valid');
    const old = await verifyOffline(d.present(all), await trust(k, await statusList(k, {}, { exp: NOW - 1 })), NOW);
    assert.deepEqual([old.outcome, old.reason], ['status-unavailable', 'status-list-expired']);
    assert.equal(old.claims?.given_name, 'Amira', 'the signature is checked, so the claims are shown with the unknown status');
    const t = await trust(k, await statusList(k, {}));
    t.status_lists = {};
    assert.equal((await verifyOffline(d.present(all), t, NOW)).reason, 'status-list-missing');
    assert.equal((await verifyOffline(d.present(all), await trust(k, await statusList(k, {}, { sub: `${LIST}0` })), NOW)).reason, 'status-list-uri');
    assert.equal((await verifyOffline(d.present(all), await trust(k, await statusList(other, {})), NOW)).reason, 'status-list-signature');
    const expired = await verifyOffline(d.present(all), await trust(k, await statusList(k, {})), NOW + 86_400 + 61);
    assert.equal(expired.outcome, 'expired');
  });

  it('altered: a changed claim, signature, an unreferenced, repeated or reserved disclosure, a key-bound or cnf credential', async () => {
    const k = await keyPair('uni-1');
    const t = await trust(k, await statusList(k, {}));
    const d = await diploma(k);
    const ok = d.present(['degree_title']);
    const [h, p, s] = d.jwt.split('.');
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString());
    const forged = `${h}.${b64u(JSON.stringify({ ...payload, exp: payload.exp + 1 }))}.${s}~`;
    assert.equal((await verifyOffline(forged, t, NOW)).reason, 'signature');
    // The second-to-last character of the signature carries six signed bits (the last one carries padding bits too).
    // Its replacement is chosen from that same character, so the signature always changes: chosen from the last one,
    // the "flip" wrote A over an A about once in 64 runs, and the unchanged signature verified.
    const flipped = d.jwt.slice(0, -2) + (d.jwt.at(-2) === 'A' ? 'B' : 'A') + d.jwt.slice(-1);
    assert.notEqual(flipped, d.jwt);
    assert.equal((await verifyOffline(`${flipped}~`, t, NOW)).outcome, 'invalid');
    const stranger = b64u(JSON.stringify(['salt', 'degree_title', 'Doctorat']));
    assert.equal((await verifyOffline(`${d.jwt}~${stranger}~`, t, NOW)).reason, 'disclosure');
    assert.equal((await verifyOffline(`${d.jwt}~${d.disclosures.degree_title}~${d.disclosures.degree_title}~`, t, NOW)).reason, 'disclosure');
    assert.equal((await verifyOffline(`${ok}eyJhbGciOiJFUzI1NiJ9.e30.AAAA`, t, NOW)).reason, 'key-binding');
    // A disclosure naming a claim that may never be disclosed, even when the issuer signed its digest.
    const iss = b64u(JSON.stringify(['salt', 'iss', 'https://elsewhere.invalid']));
    const bad = await jws(k, { typ: 'dc+sd-jwt' }, { ...payload, _sd: [...payload._sd, await sha(iss)].sort() });
    assert.equal((await verifyOffline(`${bad}~${iss}~`, t, NOW)).reason, 'disclosure');
    const bound = await diploma(k, { cnf: { jwk: k.pub } });
    assert.equal((await verifyOffline(bound.present(['degree_title']), t, NOW)).reason, 'key-binding');
    const typ = await jws(k, { typ: 'JWT' }, payload);
    assert.equal((await verifyOffline(`${typ}~`, t, NOW)).outcome, 'invalid');
    // Base64url written another way (a padding character) is not the same value.
    assert.equal((await verifyOffline(`${d.jwt}~${d.disclosures.degree_title}=~`, t, NOW)).outcome, 'invalid');
    assert.equal((await verifyOffline('', t, NOW)).outcome, 'invalid');
    assert.equal((await verifyOffline('x'.repeat(9000), t, NOW)).outcome, 'invalid');
  });

  it('not trusted: another issuer, another type, an unknown key; the trust list refuses anything but public P-256 keys over https', async () => {
    const k = await keyPair('uni-1');
    const t = await trust(k, await statusList(k, {}));
    assert.equal((await verifyOffline((await diploma(k, { iss: 'https://other.invalid/issuers/x' })).present([]), t, NOW)).reason, 'issuer');
    assert.equal((await verifyOffline((await diploma(k, { vct: 'urn:civora:tn:synthetic:residence-certificate:1' })).present([]), t, NOW)).reason, 'type');
    const stranger = await keyPair('uni-2');
    assert.equal((await verifyOffline((await diploma(stranger)).present([]), t, NOW)).reason, 'issuer-key');
    const same = await keyPair('uni-1'); // the same kid, another key: the signature fails
    assert.equal((await verifyOffline((await diploma(same)).present([]), t, NOW)).reason, 'signature');

    const good = { type: TRUST_LIST_TYPE, version: 1, issued_at: 1, issuers: [{ id: 'u', issuer: ISS, name: { ar: 'a', fr: 'f', en: 'e' }, simulated: true, keys: [k.pub], vct: [VCT] }], status_lists: {} };
    assert.ok(parseTrustList(good));
    assert.equal(parseTrustList({ ...good, version: 2 }), null);
    assert.equal(parseTrustList({ ...good, issuers: [{ ...good.issuers[0], keys: [{ ...k.pub, d: 'secret' }] }] }), null);
    assert.equal(parseTrustList({ ...good, issuers: [{ ...good.issuers[0], issuer: 'http://wallet.invalid' }] }), null);
    assert.equal(parseTrustList({ ...good, status_lists: { 'http://x.invalid/1': 'a.b.c' } }), null);
    assert.equal(parseTrustList(null), null);
  });
});
