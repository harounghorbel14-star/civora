import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { issuedOf, offerables, offerOf, offerQr, outcomeOf, requestOf, requestQr, scannedPresentation, verifierAllowed } from './wallet';

const offerUri = (o: unknown) => `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify(o))}`;
const offer = { credential_issuer: 'https://wallet.civora-cell.invalid/issuers/demo-civil-registry', credential_configuration_ids: ['residence-certificate-1'],
  grants: { 'urn:ietf:params:oauth:grant-type:pre-authorized_code': { 'pre-authorized_code': 'A'.repeat(43), tx_code: { input_mode: 'numeric', length: 6 } } } };

describe('wallet pages (P4-F1, P4-F3, P4-F5, P4-D3)', () => {
  it('offerable credentials from the issuer metadata, named in the page language; unknown formats and bad ids left out', () => {
    const meta = { display: [{ name: 'السجل المدني', locale: 'ar' }, { name: 'Civil registry', locale: 'en' }], credential_configurations_supported: {
      'residence-certificate-1': { format: 'dc+sd-jwt', credential_metadata: { display: [{ name: 'شهادة إقامة', locale: 'ar' }, { name: 'Certificat de résidence', locale: 'fr' }, { name: 'Residence certificate', locale: 'en' }] } },
      'mdl-1': { format: 'mso_mdoc', credential_metadata: { display: [{ name: 'Driving licence', locale: 'en' }] } },
      'Bad Id': { format: 'dc+sd-jwt', credential_metadata: { display: [{ name: 'x', locale: 'en' }] } },
    } };
    assert.deepEqual(offerables('demo-civil-registry', meta, 'fr'), [{ slug: 'demo-civil-registry', configId: 'residence-certificate-1', name: 'Certificat de résidence', issuer: 'Civil registry' }]);
    assert.equal(offerables('demo-civil-registry', meta, 'ar')[0]!.name, 'شهادة إقامة');
    assert.deepEqual(offerables('../x', meta, 'en'), []);
    assert.deepEqual(offerables('demo', null, 'en'), []);
  });

  it('an offer: the URI for the QR and the 6-digit code separately; the code must not travel in the offer', () => {
    const o = offerOf({ offer_uri: offerUri(offer), tx_code: '493027', expires_at: '2026-11-28T10:10:00.000Z' });
    assert.ok(o && o.txCode === '493027');
    assert.equal(offerOf({ offer_uri: offerUri({ ...offer, tx_code_value: '493027' }), tx_code: '493027', expires_at: '2026-11-28T10:10:00Z' }), null);
    assert.equal(offerOf({ offer_uri: 'https://evil.invalid/x', tx_code: '493027', expires_at: '2026-11-28T10:10:00Z' }), null);
    assert.equal(offerOf({ offer_uri: offerUri(offer), tx_code: '49302', expires_at: '2026-11-28T10:10:00Z' }), null);
    const svg = offerQr(o!.offerUri, 'QR code of the offer');
    assert.match(svg, /^<svg [^>]*role="img" aria-label="QR code of the offer"/);
    assert.ok(!svg.includes('493027'));
    assert.throws(() => offerQr('https://example.invalid', 'x'));
  });

  it('issued credentials: well-formed entries only, no claim values', () => {
    const list = issuedOf([
      { id: '7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b', vct: 'urn:civora:tn:synthetic:residence-certificate:1', issuer: 'demo-civil-registry', status: 'valid', status_reason: null, issued_at: '2026-11-01T00:00:00Z', expires_at: '2027-11-01T00:00:00Z' },
      { id: 'not-a-uuid', vct: 'x', issuer: 'y', status: 'valid', issued_at: 'a', expires_at: 'b' },
      { id: '7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5c', vct: 'x', issuer: 'y', status: 'lost', issued_at: 'a', expires_at: 'b' },
    ]);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.status, 'valid');
    assert.deepEqual(issuedOf({}), []);
  });

  it('a presentation request QR: openid4vp:// with client_id and an https request_uri only', () => {
    const ok = `openid4vp://?client_id=verifier.demo-bank.civora-cell.invalid&request_uri=${encodeURIComponent('https://wallet.civora-cell.invalid/v1/oid4vp/requests/7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b/object')}`;
    assert.match(requestQr(ok, 'QR'), /^<svg/);
    assert.throws(() => requestQr(ok.replace('https', 'http'), 'QR'));
    assert.throws(() => requestQr(`${ok}&given_name=Amina`, 'QR'), /P4-SEC4/);
    assert.throws(() => requestQr('openid-credential-offer://?x=1', 'QR'));
    assert.deepEqual(requestOf({ request_id: '7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b', authorization_request: ok, expires_at: 'z' }), { id: '7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b', authorizationRequest: ok, expiresAt: 'z' });
    assert.equal(requestOf({ request_id: 'x', authorization_request: ok }), null);
  });

  it('outcomes: pending, expired, rejected with a known reason, accepted with claims as rows (once)', () => {
    assert.deepEqual(outcomeOf({ status: 'pending' }), { status: 'pending' });
    assert.deepEqual(outcomeOf({ status: 'rejected', reason: 'revoked' }), { status: 'rejected', reason: 'revoked' });
    assert.deepEqual(outcomeOf({ status: 'rejected', reason: '<script>' }), { status: 'rejected', reason: 'malformed' });
    assert.deepEqual(outcomeOf({ status: 'accepted', claims: { given_name: 'Amina', address: { locality: 'Sfax' } } }),
      { status: 'accepted', claims: [['given_name', 'Amina'], ['address/locality', 'Sfax']] });
    assert.deepEqual(outcomeOf({ status: 'accepted' }), { status: 'accepted', claims: null });
    assert.equal(outcomeOf({ status: 'other' }), null);
  });

  it('a scanned presentation: scanner whitespace dropped; anything outside the SD-JWT alphabet refused', () => {
    assert.equal(scannedPresentation(' eyJhbGciOiJFUzI1NiJ9.e30.c2ln~WyJzIl0~\n'), 'eyJhbGciOiJFUzI1NiJ9.e30.c2ln~WyJzIl0~');
    for (const bad of ['', 'short~', 'eyJ<script>alert(1)</script>~abcdefghijklmnop', 'no-tilde-here-at-all-xxxxxxxx', 'x'.repeat(40_000) + '~', 42]) assert.equal(scannedPresentation(bad), null);
  });

  it('what the verifier may ask, from its registry entry', () => {
    assert.deepEqual(verifierAllowed({ allowed: { vct: ['urn:civora:tn:synthetic:residence-certificate:1'], claims: ['given_name', 'address/locality', 'Bad Path'] } }),
      { vct: ['urn:civora:tn:synthetic:residence-certificate:1'], claims: ['given_name', 'address/locality'] });
    assert.equal(verifierAllowed({}), null);
  });
});
