import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import jsQR from 'jsqr';
import { qrMatrix } from '@civora/qr';
import { checksOf, chosenClaims, daysOf, EMPLOYER_OUTCOMES, EMPLOYER_TEXTS, linkResultOf, linksOf, presentationOf, presentationQr, QR_MAX, SHAREABLE, sharedOf, shareNotice, verifyUrl } from './diploma-share';
import { CATALOGUES } from './messages';
import { NOTICES } from './notices';

const TOKEN = 'Ab3_-'.repeat(8) + 'xyz';
const ID = '6f1c2a9e-1b7d-4e2a-9c3f-0d8e7b6a5c41';
/** A presentation's form (header.payload.signature~disclosures~) with made-up bytes: these tests check the page's handling, not signatures. */
const fake = (bytes: number) => {
  const part = (n: number) => 'A'.repeat(n);
  const disclosures = Math.max(0, Math.floor((bytes - 160) / 60));
  return `${part(40)}.${part(80)}.${part(36)}~${Array.from({ length: disclosures }, () => `${part(58)}~`).join('')}`;
};

describe('sharing a diploma: what the page sends and reads (Phase 9 week 7)', () => {
  it('the claims chosen in the form: diploma claims only, each once, in the form\'s order; the days of a link: 1, 7, 30 or 90 (PV-29)', () => {
    assert.deepEqual(chosenClaims(['award_date', 'degree_title', 'award_date']), ['degree_title', 'award_date']);
    assert.equal(chosenClaims([]), null);
    assert.equal(chosenClaims(['degree_title', 'national_id']), null);
    assert.equal(chosenClaims([new File([], 'x')]), null);
    assert.deepEqual(['1', '7', '30', '90', '2', '', '30.5', '090'].map(daysOf), [1, 7, 30, 90, null, null, null, null]);
  });

  it('a new link: its token is taken only in its exact form; the page\'s address never takes anything else', () => {
    const body = { token: TOKEN, link: { id: ID, claims: ['degree_title'], expiresAt: '2027-01-17T10:00:00.000Z' } };
    assert.deepEqual(sharedOf(body), { id: ID, token: TOKEN, claims: ['degree_title'], expiresAt: '2027-01-17T10:00:00.000Z' });
    assert.equal(sharedOf({ ...body, token: `${TOKEN}/../x` }), null);
    assert.equal(sharedOf({ ...body, link: { ...body.link, claims: ['password'] } }), null);
    assert.equal(verifyUrl('https://app.civora-cell.invalid/', 'fr', TOKEN), `https://app.civora-cell.invalid/fr/verify/${TOKEN}`);
    assert.throws(() => verifyUrl('https://app.civora-cell.invalid', 'fr', '../admin'));
  });

  it('links and checks: what does not fit is left out; a check by link names no one (PV-30)', () => {
    const links = linksOf({ links: [
      { id: ID, claims: ['degree_title'], state: 'open', createdAt: '2026-12-01T10:00:00Z', expiresAt: '2026-12-31T10:00:00Z', checks: 3, lastCheck: null },
      { id: 'nope', claims: [], state: 'open', createdAt: 'x', expiresAt: 'y' },
      { id: ID, claims: ['degree_title'], state: 'hacked', createdAt: '2026-12-01T10:00:00Z', expiresAt: '2026-12-31T10:00:00Z' },
    ] });
    assert.equal(links.length, 1);
    assert.equal(links[0]!.checks, 3);
    const checks = checksOf({ checks: [
      { at: '2026-12-02T10:00:00Z', channel: 'link', outcome: 'valid', link: ID },
      { at: '2026-12-03T10:00:00Z', channel: 'wallet', outcome: 'revoked', verifier: { id: 'verifier.sim-employer.civora-cell.invalid', name: { en: 'Employer', ar: 'مشغّل', x: 1 } } },
      { at: '2026-12-03T10:00:00Z', channel: 'email', outcome: 'valid' },
    ] });
    assert.deepEqual(checks.map((c) => [c.channel, c.outcome, c.verifier?.name]), [['link', 'valid', undefined], ['wallet', 'revoked', { ar: 'مشغّل', en: 'Employer' }]]);
    assert.deepEqual(linksOf(null), []);
    assert.deepEqual(checksOf({ checks: 'x' }), []);
  });

  it('the offline QR code (PV-32): an SD-JWT without key binding only; up to the capacity of a QR code at level L, which a reader decodes back exactly', () => {
    const p = fake(1700);
    assert.equal(presentationOf({ presentation: p }), p);
    assert.equal(presentationOf({ presentation: `${p}eyJraWQiOiJrYiJ9.e30.c2ln` }), null, 'a key-bound presentation is not for the QR code');
    assert.equal(presentationOf({ presentation: '<script>' }), null);
    const svg = presentationQr(p, 'QR');
    assert.ok(svg?.startsWith('<svg'));
    assert.equal(presentationQr(fake(QR_MAX + 100), 'QR'), null, 'too long for one code: the page asks for fewer claims');
    // The code as a phone reads it: the matrix drawn at 4 pixels a module, decoded by the same reader the employer's page uses.
    const m = qrMatrix(p, 'L');
    const scale = 4, quiet = 4, size = (m.length + 2 * quiet) * scale;
    const px = new Uint8ClampedArray(size * size * 4).fill(255);
    m.forEach((row, y) => row.forEach((dark, x) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const i = (((y + quiet) * scale + dy) * size + (x + quiet) * scale + dx) * 4;
        px[i] = px[i + 1] = px[i + 2] = 0;
      }
    }));
    assert.equal(jsQR(px, size, size)?.data, p);
  });

  it('a link\'s result: the result and checked time are required; the issuer is taken as SIMULATED unless the core says otherwise; diploma claims only', () => {
    const r = linkResultOf({ result: 'valid', checkedAt: '2026-12-18T10:00:00Z', linkExpiresAt: '2027-01-17T10:00:00Z',
      issuer: { id: 'sim-university', name: { en: 'Simulated University', fr: 'Université simulée' } }, claims: { degree_title: 'Master', script: '<x>' }, expiresAt: '2036-07-01T00:00:00Z' });
    assert.equal(r?.issuer?.simulated, true);
    assert.deepEqual(r?.claims, { degree_title: 'Master' });
    assert.equal(linkResultOf({ result: 'maybe', checkedAt: '2026-12-18T10:00:00Z' }), null);
    assert.equal(linkResultOf({ result: 'invalid', checkedAt: '2026-12-18T10:00:00Z' })?.issuer, null);
  });

  it('the notices from the core\'s answers', () => {
    assert.deepEqual([shareNotice(201, null), shareNotice(429, 'too-many-links'), shareNotice(429, 'too-many-offers'), shareNotice(409, 'diploma-not-valid'),
      shareNotice(400, 'claims-required'), shareNotice(404, null), shareNotice(502, null)],
    ['diplomaShared', 'diplomaTooManyLinks', 'diplomaTooManyOffers', 'diplomaNotShareable', 'diplomaInvalid', 'diplomaNotAllowed', 'diplomaUnavailable']);
    for (const n of ['diplomaShared', 'diplomaTooManyLinks', 'diplomaTooManyOffers', 'diplomaNotShareable', 'diplomaChooseClaims', 'diplomaLinkStopped', 'diplomaLinkGone']) assert.ok(NOTICES[n], n);
  });
});

describe('checking a diploma: every text the pages use exists in Arabic, French and English', () => {
  it('the keys written in the pages, the keys made from a claim, a state or an outcome, and the employer page\'s client texts', () => {
    const web = join(__dirname, '..', '..');
    const pages = ['app/[lang]/wallet/diplomas/[id]/page.tsx', 'app/[lang]/verify/[token]/page.tsx', 'app/[lang]/employer/page.tsx', 'app/[lang]/wallet/page.tsx']
      .map((f) => readFileSync(join(web, f), 'utf8')).join('\n');
    const keys = new Set([...pages.matchAll(/t\.t\('((?:dipl|verify|employer|wallet)\.[A-Za-z0-9.-]+)'/g)].map((m) => m[1]!));
    for (const c of SHAREABLE) keys.add(`dipl.claim.${c}`);
    for (const d of [1, 7, 30, 90]) keys.add(`dipl.share.days.${d}`);
    for (const s of ['open', 'stopped', 'expired']) keys.add(`dipl.links.state.${s}`);
    for (const o of ['valid', 'suspended', 'revoked', 'expired', 'invalid']) { keys.add(`dipl.result.${o}`); keys.add(`verify.explain.${o}`); }
    for (const o of EMPLOYER_OUTCOMES) keys.add(`employer.result.${o}`);
    for (const k of Object.values(EMPLOYER_TEXTS)) keys.add(k);
    for (const n of Object.keys(NOTICES).filter((n) => n.startsWith('diploma'))) keys.add(NOTICES[n]!.key);
    assert.ok(keys.size > 120, String(keys.size));
    for (const lang of ['ar', 'fr', 'en'] as const) for (const k of keys) assert.ok(CATALOGUES[lang][k], `${lang} ${k}`);
  });
});
