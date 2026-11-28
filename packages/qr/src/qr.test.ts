import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import jsQR from 'jsqr';
import { CAPACITY, QrError, qrMatrix, qrSvg } from './index';

/** Renders the modules (with a quiet zone) to RGBA pixels and decodes them with an independent decoder (jsQR). */
function decode(text: string, ecc: 'L' | 'M' | 'Q' | 'H' = 'M'): string | null {
  const m = qrMatrix(text, ecc);
  const scale = 4, quiet = 4, n = m.length + quiet * 2, w = n * scale;
  const px = new Uint8ClampedArray(w * w * 4).fill(255);
  m.forEach((row, r) => row.forEach((dark, c) => {
    if (!dark) return;
    for (let y = 0; y < scale; y++) for (let x = 0; x < scale; x++) {
      const i = (((r + quiet) * scale + y) * w + (c + quiet) * scale + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = 0;
    }
  }));
  return jsQR(px, w, w)?.data ?? null;
}

describe('QR codes for offers and presentation requests (P4-F1, P4-F3)', () => {
  const offer = `openid-credential-offer://?credential_offer=${encodeURIComponent(JSON.stringify({
    credential_issuer: 'https://wallet.civora-cell.invalid/issuers/demo-civil-registry', credential_configuration_ids: ['residence-certificate-1'],
    grants: { 'urn:ietf:params:oauth:grant-type:pre-authorized_code': { 'pre-authorized_code': 'Qm9vdHN0cmFwLWNvZGUtZm9yLXRoZS10ZXN0LW9ubHk', tx_code: { input_mode: 'numeric', length: 6 } } },
  }))}`;
  const request = `openid4vp://?client_id=verifier.demo-bank.civora-cell.invalid&request_uri=${encodeURIComponent('https://wallet.civora-cell.invalid/v1/oid4vp/requests/7d3f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b/object')}`;

  it('an offer and a presentation request decode back to exactly the same text (independent decoder)', () => {
    assert.equal(decode(offer), offer);
    assert.equal(decode(request), request);
  });

  it('a presentation of 1,500 characters (QR presentation) fits at level M and decodes; the limits are refused clearly', () => {
    const vp = 'eyJ'.padEnd(1500, 'aBcD-_x9.~');
    assert.equal(decode(vp, 'L'), vp);
    assert.throws(() => qrMatrix('x'.repeat(CAPACITY.M + 1)), QrError);
    assert.throws(() => qrMatrix(''), QrError);
    assert.throws(() => qrMatrix('nom: أمينة'), /printable ASCII/);
    assert.throws(() => qrMatrix('line\nbreak'), /printable ASCII/);
  });

  it('the SVG: static markup (no script, no style element, no external reference), quiet zone, labelled, escaped', () => {
    const svg = qrSvg(request, { label: 'Code "QR" <de la demande>' });
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 (\d+) \1" role="img"/);
    const n = Number(/viewBox="0 0 (\d+)/.exec(svg)![1]);
    assert.equal(n, qrMatrix(request).length + 8, 'four modules of quiet zone on each side');
    assert.ok(svg.includes('aria-label="Code &quot;QR&quot; &lt;de la demande&gt;"'));
    assert.ok(!/<script|<style|href=|xlink|on[a-z]+=/i.test(svg));
    assert.ok(!svg.includes(request), 'the content is in the modules, not in the markup');
  });
});
