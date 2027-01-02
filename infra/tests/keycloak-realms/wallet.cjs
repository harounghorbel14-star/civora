'use strict';
/**
 * Phase 4 (doc phase-4/09): the citizen web app's digital documents page end to end, against the real citizens realm,
 * the core with the wallet on (issuer key on SoftHSM, made by the ceremony script) and the holder library as the wallet:
 * the offer's QR code read from the page by an independent decoder (P4-F1), the six-digit code shown once and never in
 * the QR, the credential issued to the wallet, listed on the page, then revoked by its holder after a fresh sign-in
 * (P4-F5); the page in Arabic (right to left), French and English; no Content Security Policy violation.
 * Phase 11 (docs/phase-11/07): the verifier's pages too (P4-D3): a member of staff asks for two claims, the holder's wallet
 * answers the request, and the result is shown; what is typed while waiting stays; every page checked for accessibility.
 * Run by run.sh (WEB_URL, VERIFIER_URL, KC_URL, CORE_URL, MAIL_URL, KC_ADMIN_PASSWORD, REPO_DIR, STEP_UP_MAX_AGE_SECONDS).
 */
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const { audit, auditLanguages, finish } = require('../accessibility/audit.cjs');
const { KC, WS_CB, TENANT, addAuthenticator, check, info, stamp, sleep, admin, freshTotp, activationMail, newContext, waitFor, core, visible, submit, activate, tag } = lib;

const WEB = process.env.WEB_URL;
const CORE = process.env.CORE_URL;
const REPO = process.env.REPO_DIR;
const PUBLIC = 'https://wallet.civora-cell.invalid';
const VP = process.env.VERIFIER_URL;
const { Holder, MemoryCredentialStore, MemoryKeyStore, PresentationRequests } = require(path.join(REPO, 'packages', 'holder', 'dist', 'index.js'));
const jsQR = require(path.join(REPO, 'packages', 'qr', 'node_modules', 'jsqr'));
const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** The holder library's fetch: the cell's public wallet URL is served by the core under test. */
const walletFetch = async (url, init) => {
  const r = await fetch(new URL(url).origin === PUBLIC ? CORE + url.slice(PUBLIC.length) : url, init);
  return { status: r.status, text: () => r.text() };
};

/** Decodes the QR code drawn by the page: the SVG path's modules → pixels → jsQR (not the encoder that drew it). */
function decodeSvg(svg) {
  const n = Number(/viewBox="0 0 (\d+) \d+"/.exec(svg)?.[1]);
  if (!n) return null;
  const scale = 4, w = n * scale;
  const px = new Uint8ClampedArray(w * w * 4).fill(255);
  for (const m of svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    const x0 = Number(m[1]) * scale, y0 = Number(m[2]) * scale;
    for (let y = 0; y < scale; y++) for (let x = 0; x < scale; x++) { const i = ((y0 + y) * w + x0 + x) * 4; px[i] = px[i + 1] = px[i + 2] = 0; }
  }
  return jsQR(px, w, w)?.data ?? null;
}

async function keycloakSignIn(page, who) {
  const until = Date.now() + 25000;
  const done = new Set();
  while (Date.now() < until && page.url().startsWith(KC)) {
    if (!done.has('password') && await visible(page, '#password')) {
      if (await visible(page, '#username')) await page.locator('#username').fill(who.email);
      await page.locator('#password').fill(who.password);
      done.add('password');
      await submit(page);
    } else if (!done.has('otp') && await visible(page, '#otp')) {
      await page.locator('#otp').fill(await freshTotp(who.secret));
      done.add('otp');
      await submit(page);
    } else await sleep(250);
  }
  return [...done].join('+');
}

/** A member of the test institution's staff, with a security key, signed in to the verifier app. */
async function verifierStaff(browser) {
  const c = (await admin('GET', 'civora-staff/clients?clientId=civora-staff-web'))[0];
  await admin('PUT', `civora-staff/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, `${VP}/auth/callback`])] });
  const email = `verifier.${tag()}@example.invalid`;
  const id = await admin('POST', 'civora-staff/users', { username: email, email, enabled: true, attributes: { tenant_id: [TENANT] } });
  await admin('PUT', `civora-staff/users/${id}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
    ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
  const x = await newContext(browser, 'fr');
  await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  await x.page.goto(`${VP}/fr/verifier`);
  if (await waitFor(() => visible(x.page, '#password'), 10000)) {
    if (await visible(x.page, '#username')) await x.page.locator('#username').fill(email);
    await x.page.locator('#password').fill(act.password);
    await submit(x.page);
  }
  if (await waitFor(() => visible(x.page, '#authenticateWebAuthnButton'), 10000)) await x.page.locator('#authenticateWebAuthnButton').click();
  await waitFor(() => visible(x.page, '[data-testid=verifier-form]'), 20000);
  return x;
}

(async () => {
  stamp('digital documents: start');
  const c = (await admin('GET', 'civora-citizens/clients?clientId=civora-web'))[0];
  await admin('PUT', `civora-citizens/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, `${WEB}/auth/callback`])] });
  const browser = await chromium.launch();
  try {
    const email = `wallet.${tag()}@example.invalid`;
    await core(undefined, '/v1/registrations', post({ email, locale: 'fr-TN' }));
    const reg = await newContext(browser, 'fr');
    const act = await activate(reg.page, (await activationMail(email)).link);
    await reg.context.close();
    const who = { email, password: act.password, secret: act.secret };

    const x = await newContext(browser, 'fr');
    const csp = [];
    x.page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
    await x.page.goto(`${WEB}/fr/wallet`);
    await waitFor(() => x.page.url().startsWith(KC), 10000);
    await keycloakSignIn(x.page, who);
    check('signed in and back on the wallet page', await waitFor(() => visible(x.page, '[data-testid=offer-residence-certificate-1]'), 15000), x.page.url());
    check('the page lists the offerable document in French (from the issuer metadata)',
      /Certificat de résidence \(démo\)/.test(await x.page.locator('[data-testid=offer-residence-certificate-1]').textContent()));
    check('nothing issued yet', !(await visible(x.page, '[data-testid=issued-list]')));

    await x.page.locator('[data-testid=offer-residence-certificate-1]').click();
    check('the offer is shown: a QR code and a six-digit code', await waitFor(() => visible(x.page, '[data-testid=offer-qr] svg'), 10000));
    await audit(x.page, 'fr wallet, an offer shown');
    const svg = await x.page.locator('[data-testid=offer-qr]').innerHTML();
    const code = (await x.page.locator('[data-testid=offer-code]').textContent()).trim();
    const offerUri = decodeSvg(svg);
    check('an independent decoder reads the QR as a credential offer', typeof offerUri === 'string' && offerUri.startsWith('openid-credential-offer://?credential_offer='), String(offerUri).slice(0, 60));
    check('the six-digit code is not in the QR, the page markup of the QR, or the URL', /^\d{6}$/.test(code) && !offerUri.includes(code) && !svg.includes(code) && !x.page.url().includes(code));
    check('the QR names no person and no claim (P4-SEC4)', !/given_name|family_name|@example\.invalid/.test(decodeURIComponent(offerUri)));
    await x.page.reload();
    check('the offer is shown once (gone after a reload)', !(await visible(x.page, '[data-testid=wallet-offer]')));

    const store = new MemoryCredentialStore();
    const wallet = new Holder({ fetch: walletFetch, keys: new MemoryKeyStore(), store });
    const held = await wallet.accept(offerUri, code);
    check('the wallet accepted the offer with the code: a residence certificate (synthetic) bound to its key', held.vct === 'urn:civora:tn:synthetic:residence-certificate:1');
    await x.page.reload();
    const entry = x.page.locator('[data-testid=issued-list] li').first();
    check('the page lists the issued document as valid', await waitFor(() => visible(x.page, '[data-testid=issued-list] li[data-status=valid]'), 10000));
    const id = (await entry.getAttribute('data-testid')).replace('issued-', '');

    await auditLanguages(x.page, 'wallet with a document');

    stamp('the verifier (P4-D3): a request shown as a QR code, answered by the holder\'s wallet');
    const v = await verifierStaff(browser);
    v.page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
    check('a member of staff signs in to the verifier app and may ask for the registered claims only',
      await visible(v.page, '[data-testid="claim-address/locality"]') && !(await visible(v.page, '[data-testid=claim-birthdate]')), v.page.url());
    await auditLanguages(v.page, 'verifier form');
    await v.page.goto(`${VP}/fr`);
    await auditLanguages(v.page, 'verifier home');
    const ask = async () => {
      await v.page.goto(`${VP}/fr/verifier`);
      for (const k of ['given_name', 'address/locality']) await v.page.locator(`[data-testid="claim-${k}"]`).check();
      await v.page.locator('[data-testid=verifier-create]').click();
      await waitFor(() => visible(v.page, '[data-testid=request-qr] svg'), 15000);
      return decodeSvg(await v.page.locator('[data-testid=request-qr]').innerHTML());
    };
    const requestUri = await ask();
    check('the request is a QR code any wallet reads, with no claim in it', /^openid4vp:\/\/\?/.test(requestUri ?? '') && !/given_name|locality/.test(requestUri ?? ''), String(requestUri).slice(0, 60));
    // Someone who types slowly, or whose screen reader is part way through the page, must not lose their place while waiting.
    await v.page.locator('[data-testid=scanned]').fill('typed while waiting');
    await sleep(8000);
    const kept = await v.page.evaluate(() => ({ typed: document.querySelector('[data-testid=scanned]')?.value, focus: document.activeElement?.getAttribute('data-testid') }));
    check('after 8 s of waiting, what was typed and the place in the page are kept (WCAG 2.2.1, 2.2.2, 3.2.5)', kept.typed === 'typed while waiting' && kept.focus === 'scanned', JSON.stringify(kept));
    await auditLanguages(v.page, 'verifier waiting');
    const asked = new PresentationRequests({ fetch: walletFetch, store, holder: wallet, registry: async (c) => (await core(undefined, `/v1/oid4vp/verifiers/${c}`)).body });
    const request = await asked.read(requestUri);
    check('the wallet shows who asks, and for what', request.verifierName.fr === 'Institution de test (vérification)' && request.claims.join() === 'given_name,address/locality' && request.candidates.length === 1, JSON.stringify({ c: request.claims, n: request.candidates.length }));
    check('the wallet answers', (await asked.answer(request, request.candidates[0].id)) === 200);
    check('the verifier\'s page shows the result by itself, with the two claims and no other', await waitFor(() => visible(v.page, '[data-testid=verifier-request][data-status=accepted] [data-testid=claims]'), 15000)
      && (await v.page.locator('[data-testid=claims] tr').count()) === 2, await v.page.locator('main').innerText().catch(() => ''));
    await audit(v.page, 'fr verifier, the result');
    await v.context.close();

    // Revocation by the holder (P4-F5): the core wants a sign-in younger than STEP_UP_MAX_AGE_SECONDS (30 s here).
    await sleep(Number(process.env.STEP_UP_MAX_AGE_SECONDS || 30) * 1000 + 2000);
    await x.page.locator(`[data-testid=revoke-${id}]`).click();
    check('an old sign-in: the page asks to confirm with a fresh sign-in', await waitFor(async () => (await x.page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null)) === 'stepUp', 10000));
    await x.page.locator('[data-testid=step-up]').click();
    await waitFor(() => x.page.url().startsWith(KC), 10000);
    info(`re-authentication: ${await keycloakSignIn(x.page, who)}`);
    await waitFor(() => visible(x.page, `[data-testid=revoke-${id}]`), 15000);
    await x.page.locator(`[data-testid=revoke-${id}]`).click();
    check('revoked after the fresh sign-in', await waitFor(async () => (await x.page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null)) === 'walletRevoked', 10000));
    check('the document is listed as revoked, with no revoke button', await visible(x.page, `[data-testid=issued-${id}][data-status=revoked]`) && !(await visible(x.page, `[data-testid=revoke-${id}]`)));
    const sl = await walletFetch(held.status.uri);
    check('the issuer\'s status list is served for the wallet\'s credential', sl.status === 200);

    for (const [lang, dir, word] of [['ar', 'rtl', 'وثائقك الرقمية'], ['en', 'ltr', 'Your digital documents']]) {
      await x.page.goto(`${WEB}/${lang}/wallet`);
      const h = await x.page.evaluate(() => ({ dir: document.documentElement.dir, h1: document.querySelector('h1')?.textContent }));
      check(`the page in ${lang}: direction ${dir}, its own title`, h.dir === dir && h.h1 === word, JSON.stringify(h));
    }
    finish('wallet', check);
    check('no Content Security Policy violation on the wallet pages', csp.length === 0, csp.slice(0, 2).join(' | '));
    await x.context.close();
  } finally {
    await browser.close();
  }
  stamp('digital documents: done');
  process.exit(lib.failures() ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
