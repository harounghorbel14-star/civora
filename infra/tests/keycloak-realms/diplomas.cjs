'use strict';
/**
 * Phase 9 week 8 (P9-D3, P9-D4, P9-F4, P9-F5, P9-AC2; docs phase-9/09, phase-9/10, phase-9/11): diplomas of the SIMULATED
 * university end to end in Chromium, against the real realms, the core with the wallet on (the university's key made on
 * SoftHSM by the ceremony script) and the web app deployed twice (citizen and Workspace). Synthetic people only.
 *   1. The university's diploma officer (staff realm, role diploma-officer, security key) sends a CSV file of two
 *      diplomas from the issuer portal; the officer is not offered approval of their own file (FED1).
 *   2. A diploma approver (a second person, role diploma-approver) approves it, after a recent sign-in when the core asks,
 *      and downloads the collection codes, once.
 *   3. A graduate (citizens realm) collects their diploma in the wallet with their code; a wrong code is refused.
 *   4. The graduate makes a link (the default claims), shown once. Opened in a browser with no session, the public page
 *      says "valid", names the SIMULATED university and shows only the chosen claims; an unknown link "does not work".
 *   5. The graduate shows a QR code. The employer's page keeps the trust list; then, with no network, it reads a picture
 *      of the QR code and says "valid" with the chosen claims, sending nothing; its service worker kept the page.
 *   6. The approver revokes the diploma: the link says "revoked"; the employer's page, its list updated, says "revoked"
 *      for the same QR code. The graduate's log shows each link check, newest first, naming no one, and no offline check.
 *   axe-core (WCAG 2.2 A and AA) on each page; the public pages in Arabic (right to left); no Content Security Policy
 *   violation.
 * Run by run.sh (WEB_URL, WORKSPACE_URL, KC_URL, CORE_URL, MAIL_URL, KC_ADMIN_PASSWORD, REPO_DIR, UNIVERSITY_TENANT,
 * STEP_UP_MAX_AGE_SECONDS).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const { KC, WS_CB, check, info, stamp, sleep, admin, activationMail, newContext, addAuthenticator, waitFor, visible, submit, activate, tag,
  freshTotp, core } = lib;

const WEB = process.env.WEB_URL;
const WS = process.env.WORKSPACE_URL;
const UNIVERSITY = process.env.UNIVERSITY_TENANT;
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(process.env.REPO_DIR, 'apps', 'directory')] }), 'utf8');
const jsQR = require(require.resolve('jsqr', { paths: [path.join(process.env.REPO_DIR, 'apps', 'web')] }));
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);
const attr = (page, sel, name) => page.locator(sel).first().getAttribute(name).catch(() => null);
const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const COLUMNS = ['given_name', 'family_name', 'birth_date', 'degree_level', 'degree_title', 'field_of_study', 'award_date', 'diploma_number', 'honours'];
/** What a link and a QR code show unless the graduate chooses otherwise (apps/web/lib/diploma-share.ts, PV-29). */
const DEFAULT_SHOWN = ['given_name', 'family_name', 'degree_level', 'degree_title', 'field_of_study', 'award_date'];

async function audit(page, label) {
  await page.waitForFunction(() => document.title.trim() !== '', null, { timeout: 5000 }).catch(() => undefined);
  await page.evaluate(AXE);
  const r = await page.evaluate(async (tags) => globalThis.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'passes'], preload: false }), TAGS);
  const out = r.violations.map((v) => `${label}: ${v.id} (${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')}`);
  if (r.passes.length < 10) out.push(`${label}: axe ran only ${r.passes.length} checks`);
  return out;
}

/** Decodes the QR code a page drew: the SVG path's modules → pixels → jsQR (not the encoder that drew it). */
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

async function registerApps() {
  const s = (await admin('GET', 'civora-staff/clients?clientId=civora-staff-web'))[0];
  await admin('PUT', `civora-staff/clients/${s.id}`, { ...s, redirectUris: [...new Set([...s.redirectUris, `${WS}/auth/callback`])] });
  const c = (await admin('GET', 'civora-citizens/clients?clientId=civora-web'))[0];
  await admin('PUT', `civora-citizens/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, `${WEB}/auth/callback`])] });
}

/** A member of the university's staff with one role, enrolled with a security key. */
async function staffMember(browser, role) {
  const email = `dipl.${role}.${tag()}@example.invalid`;
  const id = await admin('POST', 'civora-staff/users', { username: email, email, enabled: true, attributes: { tenant_id: [UNIVERSITY] } });
  await admin('POST', `civora-staff/users/${id}/role-mappings/realm`, [await admin('GET', `civora-staff/roles/${role}`)]);
  await admin('PUT', `civora-staff/users/${id}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
    ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
  const x = await newContext(browser, 'fr');
  await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  return { email, password: act.password, x };
}
async function staffKeycloak(m) {
  const page = m.x.page;
  if (await waitFor(() => visible(page, '#password'), 10000)) {
    if (await visible(page, '#username')) await page.locator('#username').fill(m.email);
    await page.locator('#password').fill(m.password);
    await submit(page);
  }
  if (await waitFor(() => visible(page, '#authenticateWebAuthnButton'), 10000)) await page.locator('#authenticateWebAuthnButton').click();
  return waitFor(() => page.url().startsWith(WS), 15000);
}
async function staffOpen(m, p, ready) {
  await m.x.page.goto(`${WS}${p}`);
  if (m.x.page.url().startsWith(KC) || (await waitFor(() => m.x.page.url().startsWith(KC), 3000))) await staffKeycloak(m);
  return waitFor(() => visible(m.x.page, ready), 20000);
}
/**
 * Clicks a server-action button on a Workspace page (`button`: a selector, or a function of the page giving a locator);
 * signs in again once when the core asks for a recent sign-in.
 */
async function staffAct(m, p, ready, button) {
  const page = m.x.page;
  for (let i = 0; i < 2; i++) {
    await staffOpen(m, p, ready);
    const target = typeof button === 'function' ? button(page) : page.locator(button).first();
    await Promise.all([page.waitForNavigation({ timeout: 20000 }).catch(() => undefined), target.click()]);
    await waitFor(async () => !!(await notice(page)), 10000);
    const n = await notice(page);
    if (n !== 'stepUp' || i === 1) return { notice: n, stepUp: i === 1 };
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=step-up]').click()]);
    await staffKeycloak(m);
  }
  return { notice: null };
}

/** A graduate: a citizen account (password and authenticator app), signed in to the citizen web app. */
async function graduate(browser) {
  const email = `graduate.${tag()}@example.invalid`;
  await core(undefined, '/v1/registrations', post({ email, locale: 'fr-TN' }));
  const x = await newContext(browser, 'fr');
  const act = await activate(x.page, (await activationMail(email)).link);
  const who = { email, password: act.password, secret: act.secret, x };
  const page = x.page;
  await page.goto(`${WEB}/fr`);
  await page.locator('[data-testid=sign-in]').first().click();
  await page.waitForURL((u) => u.href.startsWith(KC), { timeout: 10000 }).catch(() => undefined);
  const until = Date.now() + 25000;
  const done = new Set();
  while (Date.now() < until && page.url().startsWith(KC)) {
    if (!done.has('password') && await visible(page, '#password')) {
      if (await visible(page, '#username')) await page.locator('#username').fill(email);
      await page.locator('#password').fill(who.password);
      done.add('password');
      await submit(page);
    } else if (!done.has('otp') && await visible(page, '#otp')) {
      await page.locator('#otp').fill(await freshTotp(who.secret));
      done.add('otp');
      await submit(page);
    } else await sleep(250);
  }
  who.signedIn = await waitFor(() => visible(page, '[data-testid=sign-out]'), 15000);
  return who;
}
async function send(page, button) {
  await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator(button).first().click()]);
  await waitFor(async () => !!(await notice(page)), 10000);
  return notice(page);
}

(async () => {
  stamp('diplomas: start');
  check('the SIMULATED university\'s institution is given to this test', /^[0-9a-f-]{36}$/.test(UNIVERSITY || ''), String(UNIVERSITY));
  await registerApps();
  const browser = await chromium.launch();
  const csp = [];
  const watch = (page) => page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
  const a11y = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diplomas-'));
  try {
    // 1. The diploma officer sends a file of two diplomas.
    const officer = await staffMember(browser, 'diploma-officer');
    watch(officer.x.page);
    check('the officer opens the issuer portal: the SIMULATED university, and may send a file',
      await staffOpen(officer, '/fr/workspace/issuer', '[data-testid=ws-issuer]') && await visible(officer.x.page, '[data-testid=dipl-issuer]')
      && await visible(officer.x.page, '[data-testid=dipl-simulated]') && await visible(officer.x.page, '[data-testid=dipl-new]'),
      await officer.x.page.locator('[data-testid=ws-issuer]').innerText().catch(() => officer.x.page.url()));
    a11y.push(...await audit(officer.x.page, 'workspace fr issuer'));
    const run = crypto.randomBytes(3).toString('hex').toUpperCase();
    const numbers = [`SIM-CHR-${run}-1`, `SIM-CHR-${run}-2`];
    const rows = [
      { given_name: 'Amira', family_name: 'Ben Salah', birth_date: '2001-03-14', degree_level: 'master', degree_title: 'Mastère de recherche en informatique (synthétique)',
        field_of_study: 'Informatique', award_date: '2026-07-01', diploma_number: numbers[0], honours: 'bien' },
      { given_name: 'Youssef', family_name: 'Trabelsi', birth_date: '2000-11-02', degree_level: 'licence', degree_title: 'Licence fondamentale en mathématiques (synthétique)',
        field_of_study: 'Mathématiques', award_date: '2026-06-30', diploma_number: numbers[1], honours: '' },
    ];
    const file = path.join(dir, 'diplomes.csv');
    fs.writeFileSync(file, `${COLUMNS.join(',')}\r\n${rows.map((r) => COLUMNS.map((c) => r[c]).join(',')).join('\r\n')}\r\n`);
    check('the officer opens the form to send a file', await staffOpen(officer, '/fr/workspace/issuer/batches/new', '[data-testid=dipl-send]'));
    a11y.push(...await audit(officer.x.page, 'workspace fr new batch'));
    await officer.x.page.locator('[data-testid=dipl-file]').setInputFiles(file);
    await Promise.all([officer.x.page.waitForNavigation({ timeout: 20000 }).catch(() => undefined), officer.x.page.locator('[data-testid=dipl-send-submit]').click()]);
    check('the file is sent: its batch, awaiting a second person', await waitFor(() => visible(officer.x.page, '[data-testid=dipl-summary][data-status=prepared]'), 15000)
      && (await notice(officer.x.page)) === 'diplomaBatchSent', `${officer.x.page.url()} ${await notice(officer.x.page)}`);
    const batchPath = new URL(officer.x.page.url()).pathname;
    const batchId = batchPath.split('/').pop();
    check('the officer is not offered approval of their own file (FED1)', !(await visible(officer.x.page, '[data-testid=dipl-decide]')));
    check('the two diplomas are listed, not yet signed', (await officer.x.page.locator('[data-testid=dipl-row][data-status=prepared]').count()) === 2);
    a11y.push(...await audit(officer.x.page, 'workspace fr batch sent'));

    // 2. A second person approves it and downloads the codes, once.
    const approver = await staffMember(browser, 'diploma-approver');
    watch(approver.x.page);
    check('the approver is offered the decision', await staffOpen(approver, batchPath, '[data-testid=dipl-decide]'));
    a11y.push(...await audit(approver.x.page, 'workspace fr batch to decide'));
    const ok = await staffAct(approver, batchPath, '[data-testid=dipl-decide]', '[data-testid=dipl-approve]');
    info(`approval needed a fresh sign-in: ${ok.stepUp ? 'yes' : 'no'}`);
    check('the approver approves the file: every diploma signed, the codes ready to download', ok.notice === 'diplomaBatchApproved'
      && await visible(approver.x.page, '[data-testid=dipl-codes]'), JSON.stringify(ok));
    check('the batch is issued; both diplomas valid', await visible(approver.x.page, '[data-testid=dipl-summary][data-status=issued]')
      && (await approver.x.page.locator('[data-testid=dipl-row][data-status=valid]').count()) === 2);
    a11y.push(...await audit(approver.x.page, 'workspace fr batch issued'));
    const [download] = await Promise.all([approver.x.page.waitForEvent('download', { timeout: 15000 }), approver.x.page.locator('[data-testid=dipl-codes-download]').click()]);
    const csv = fs.readFileSync(await download.path(), 'utf8');
    // Every cell is quoted (apps/web/lib/diplomas.ts, csvCell); none of these holds a comma or a quote.
    const lines = csv.split(/\r?\n/).filter(Boolean).map((l) => l.split(',').map((c) => c.replace(/^"(.*)"$/, '$1')));
    const code = lines.find((l) => l[1] === numbers[0])?.[2];
    check('the codes file: a header, then one code for each diploma, with its row and number', lines[0]?.join(',') === 'row,diploma_number,collection_code' && lines.length === 3
      && lines.slice(1).map((l) => l[1]).sort().join(' ') === [...numbers].sort().join(' ') && /^[0-9A-Z]{5}(-[0-9A-Z]{5}){3}$/.test(code || ''), lines.map((l) => l.join(',').replace(/[0-9A-Z]{5}(-[0-9A-Z]{5}){3}/, '<code>')).join(' / '));
    const again = await approver.x.page.request.get(`${WS}/issuer-codes/${batchId}`, { maxRedirects: 0 });
    check('the codes are given once: a second download finds nothing', again.status() === 404, String(again.status()));

    // 3. The graduate collects the diploma.
    const g = await graduate(browser);
    watch(g.x.page);
    check('the graduate is signed in', g.signedIn);
    const page = g.x.page;
    await page.goto(`${WEB}/fr/wallet`);
    check('the wallet offers to collect a diploma with a code', await waitFor(() => visible(page, '[data-testid=diploma-collect]'), 15000), page.url());
    await page.locator('[data-testid=diploma-code]').fill('AAAAA-AAAAA-AAAAA-AAAAA');
    check('a wrong code is refused', (await send(page, '[data-testid=diploma-collect-submit]')) === 'diplomaWrongCode', await notice(page));
    await page.goto(`${WEB}/fr/wallet`);
    await page.locator('[data-testid=diploma-code]').fill(String(code).toLowerCase().replace(/-/g, ' '));
    check('the right code, typed in lower case with spaces: the diploma is in the wallet', (await send(page, '[data-testid=diploma-collect-submit]')) === 'diplomaCollected', await notice(page));
    a11y.push(...await audit(page, 'citizen fr wallet with a diploma'));
    const openId = (await attr(page, '[data-testid^=diploma-open-]', 'data-testid'))?.replace('diploma-open-', '');
    check('the wallet lists it, with a link to its page', /^[0-9a-f-]{36}$/.test(openId || ''), String(openId));
    const diplomaPage = `${WEB}/fr/wallet/diplomas/${openId}`;
    await page.goto(diplomaPage);
    check('the diploma\'s page: valid, from the SIMULATED university', await waitFor(() => visible(page, '[data-testid=diploma-status][data-status=valid]'), 10000)
      && await visible(page, '[data-testid=diploma-simulated]'));
    a11y.push(...await audit(page, 'citizen fr diploma'));

    // 4. A link, shown once; opened with no session.
    const defaults = await page.locator('[data-testid^=share-claim-]').evaluateAll((els) => els.map((e) => [e.value, e.checked]));
    check('a link shows, unless the graduate chooses otherwise, the names, the degree and its date: not the birth date, the number or the honours',
      defaults.length === 9 && defaults.every(([c, on]) => on === DEFAULT_SHOWN.includes(c)), JSON.stringify(defaults));
    check('the graduate makes a link', (await send(page, '[data-testid=diploma-share-submit]')) === 'diplomaShared', await notice(page));
    const link = await page.locator('[data-testid=diploma-link-url]').inputValue().catch(() => '');
    check('the link is this web app\'s check page, with a 43-character token', link.startsWith(`${WEB}/fr/verify/`) && /\/verify\/[A-Za-z0-9_-]{43}$/.test(link), link.replace(/[A-Za-z0-9_-]{43}$/, '…'));
    await page.reload();
    check('the link is shown once (gone after a reload); the list shows it open', !(await visible(page, '[data-testid=diploma-link-url]'))
      && (await page.locator('[data-testid=diploma-links] li[data-state=open]').count()) === 1);
    const employer = await newContext(browser, 'fr');
    watch(employer.page);
    const checksExpected = [];
    const opened = await employer.page.goto(link);
    check('opened with no session: "valid", now', await waitFor(() => visible(employer.page, '[data-testid=verify-result][data-result=valid]'), 10000), employer.page.url());
    checksExpected.unshift('link:valid');
    const shownText = await employer.page.locator('[data-testid=verify-claims]').innerText().catch(() => '');
    check('the SIMULATED university is said; the chosen claims are shown, not the birth date or the number',
      await visible(employer.page, '[data-testid=verify-simulated]') && shownText.includes('Amira') && shownText.includes('Mastère') && !shownText.includes('2001') && !shownText.includes(numbers[0]),
      shownText.replace(/\s+/g, ' ').slice(0, 120));
    const h = opened ? opened.headers() : {};
    check('the check page sends no referrer, is not stored and not indexed', h['referrer-policy'] === 'no-referrer' && /no-store/.test(h['cache-control'] || '') && /noindex/.test(h['x-robots-tag'] || ''),
      JSON.stringify({ r: h['referrer-policy'], c: h['cache-control'], x: h['x-robots-tag'] }));
    a11y.push(...await audit(employer.page, 'public fr verify'));
    await employer.page.goto(link.replace(/[A-Za-z0-9_-]{43}$/, 'A'.repeat(43)));
    check('an unknown link: "this link does not work"', await waitFor(() => visible(employer.page, '[data-testid=verify-gone]'), 10000));
    await employer.page.goto(link.replace('/fr/verify/', '/ar/verify/'));
    const rtl = await employer.page.evaluate(() => document.documentElement.dir);
    check('the check page in Arabic, right to left', rtl === 'rtl' && await waitFor(() => visible(employer.page, '[data-testid=verify-result][data-result=valid]'), 10000), rtl);
    checksExpected.unshift('link:valid');
    a11y.push(...await audit(employer.page, 'public ar verify'));

    // 5. The QR code, checked with no network on the employer's page.
    await page.goto(diplomaPage);
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=diploma-qr-submit]').click()]);
    check('a QR code is shown, for checks with no network', await waitFor(() => visible(page, '[data-testid=diploma-qr] svg'), 10000),
      `${await notice(page)} ${await visible(page, '[data-testid=diploma-qr-too-long]') ? 'too long' : ''}`);
    const svg = await page.locator('[data-testid=diploma-qr] figure').innerHTML().catch(() => '');
    const presentation = decodeSvg(svg);
    check('an independent decoder reads it: an SD-JWT presentation with no key binding', typeof presentation === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+~/.test(presentation) && presentation.endsWith('~'),
      String(presentation).slice(0, 24));
    a11y.push(...await audit(page, 'citizen fr diploma with its QR code'));
    // The "photo": the QR code drawn with a whole number of pixels a module (at a fractional scale, modules of uneven
    // width made jsQR miss codes of this size in a trial: 2 of 3 sizes; a real phone photo is the readiness item).
    const picture = path.join(dir, 'qr.png');
    const modules = Number(/viewBox="0 0 (\d+)/.exec(svg)?.[1]) || 177;
    const side = modules * Math.max(4, Math.ceil(960 / modules));
    const shot = await browser.newPage({ viewport: { width: side + 40, height: side + 40 } });
    await shot.setContent(`<body style="margin:0;background:#fff"><div style="padding:20px">${svg.replace('<svg', `<svg width="${side}" height="${side}"`)}</div></body>`);
    await shot.screenshot({ path: picture });
    await shot.close();

    await employer.page.goto(`${WEB}/fr/employer`);
    check('the employer\'s page: no trust list kept yet', await waitFor(() => visible(employer.page, '[data-testid=trust-none]'), 10000));
    await employer.page.locator('[data-testid=trust-refresh]').click();
    check('the trust list is kept, with the revocations known until a date to come', await waitFor(() => visible(employer.page, '[data-testid=trust-kept]'), 10000)
      && (await attr(employer.page, '[data-testid=trust-until]', 'data-stale')) === 'false', await employer.page.locator('[data-testid=trust-list]').innerText().catch(() => ''));
    a11y.push(...await audit(employer.page, 'public fr employer'));
    const controlled = async () => waitFor(() => employer.page.evaluate(() => !!navigator.serviceWorker?.controller).catch(() => false), 10000);
    let sw = await controlled();
    if (!sw) { await employer.page.reload(); sw = await controlled(); }
    check('the employer\'s service worker controls the page', sw);
    const kept = await waitFor(async () => {
      const k = await employer.page.evaluate(async () => {
        const c = await caches.open('civora-employer-v1');
        return { page: !!(await c.match(location.pathname)), keys: (await c.keys()).map((r) => new URL(r.url).pathname) };
      }).catch(() => null);
      return k && k.page ? k : null;
    }, 10000);
    check('it keeps the page and this site\'s own static files, nothing else', !!kept && kept.keys.every((p) => /^\/(ar|fr|en)\/employer\/?$/.test(p) || p.startsWith('/_next/static/')),
      kept ? kept.keys.filter((p) => !p.startsWith('/_next/static/')).join(' ') : 'nothing kept');
    await employer.context.setOffline(true);
    await employer.page.reload().catch(() => undefined);
    check('with no network, the page still opens, with the kept trust list', await waitFor(() => visible(employer.page, '[data-testid=trust-kept]'), 10000));
    // What the page asks for during the check: with no network, anything not answered by its service worker from the
    // device would have had to reach a server.
    const asked = [];
    const onRequest = (r) => { if (!/^(data|blob):/.test(r.url())) asked.push(r); };
    employer.page.on('request', onRequest);
    await employer.page.locator('[data-testid=employer-photo]').setInputFiles(picture);
    check('with no network: the picture of the QR code is read and the diploma is "valid"', await waitFor(() => visible(employer.page, '[data-testid=employer-result][data-outcome=valid]'), 15000),
      `${await attr(employer.page, '[data-testid=employer-result]', 'data-outcome')} ${await employer.page.locator('[data-testid=employer-message]').innerText().catch(() => '')}`);
    const offlineClaims = await employer.page.locator('[data-testid=employer-claims]').innerText().catch(() => '');
    check('with no network: the chosen claims only', offlineClaims.includes('Amira') && !offlineClaims.includes(numbers[0]) && !offlineClaims.includes('2001'), offlineClaims.replace(/\s+/g, ' ').slice(0, 120));
    employer.page.off('request', onRequest);
    const left = [];
    for (const r of asked) {
      const res = await r.response().catch(() => null);
      if (!res || !res.fromServiceWorker()) {
        const h = r.headers();
        left.push(`${r.method()} ${r.url().replace(WEB, '')} [${r.resourceType()}${h.rsc ? ' rsc' : ''}${h['next-router-prefetch'] ? ' prefetch' : ''}${r.failure() ? ` ${r.failure().errorText}` : ''}]`);
      }
    }
    check('with no network: the check reached no server (whatever the page asked for came from its service worker, on the device)', left.length === 0,
      `${left.slice(0, 3).join(' ')} (${asked.length} asked)`);
    a11y.push(...await audit(employer.page, 'public fr employer, a result'));
    await employer.context.setOffline(false);
    await employer.page.goto(`${WEB}/ar/employer`);
    check('the employer\'s page in Arabic, right to left', (await employer.page.evaluate(() => document.documentElement.dir)) === 'rtl'
      && await waitFor(() => visible(employer.page, '[data-testid=trust-kept]'), 10000));
    a11y.push(...await audit(employer.page, 'public ar employer'));

    // 6. Revocation reaches the link and, once its list is updated, the employer's page.
    const revoked = await staffAct(approver, batchPath, '[data-testid=dipl-rows]',
      (p) => p.locator('[data-testid=dipl-row]').filter({ hasText: numbers[0] }).locator('[data-testid=dipl-revoke]'));
    check('the approver revokes the collected diploma', revoked.notice === 'diplomaRevoked', JSON.stringify(revoked));
    check('the batch shows it revoked', (await approver.x.page.locator('[data-testid=dipl-row][data-status=revoked]').count()) === 1);
    await employer.page.goto(link);
    check('the link now says "revoked"', await waitFor(() => visible(employer.page, '[data-testid=verify-result][data-result=revoked]'), 10000),
      await attr(employer.page, '[data-testid=verify-result]', 'data-result'));
    checksExpected.unshift('link:revoked');
    const revokedText = await employer.page.locator('[data-testid=verify-claims]').innerText().catch(() => '');
    check('a revoked diploma\'s link says so beside the claims the graduate chose, and no others (doc phase-9/10 §2.1)',
      revokedText.includes('Amira') && !revokedText.includes('2001') && !revokedText.includes(numbers[0]), revokedText.replace(/\s+/g, ' ').slice(0, 120));
    await employer.page.goto(`${WEB}/fr/employer`);
    await waitFor(() => visible(employer.page, '[data-testid=trust-kept]'), 10000);
    await employer.page.locator('[data-testid=trust-refresh]').click();
    await waitFor(() => visible(employer.page, '[data-testid=employer-message]'), 10000);
    await employer.page.locator('[data-testid=employer-presentation]').fill(String(presentation));
    await employer.page.locator('[data-testid=employer-check]').click();
    check('the employer\'s page, its list updated: the same QR code is "revoked"', await waitFor(() => visible(employer.page, '[data-testid=employer-result][data-outcome=revoked]'), 10000),
      await attr(employer.page, '[data-testid=employer-result]', 'data-outcome'));

    await page.goto(diplomaPage);
    const outcomes = await page.locator('[data-testid=diploma-checks] tbody tr').evaluateAll((trs) => trs.map((t) => `${t.dataset.channel}:${t.dataset.outcome}`)).catch(() => []);
    check('the graduate\'s log: each link check, newest first; the checks with no network are not in it', outcomes.join(' ') === checksExpected.join(' '),
      `${outcomes.join(' ')} (expected ${checksExpected.join(' ')})`);
    const logText = await page.locator('[data-testid=diploma-checks]').innerText().catch(() => '');
    check('the log names no one who opened the link', logText !== '' && !/example\.invalid|127\.0\.0\.1|localhost|::1/.test(logText));
    check('the diploma\'s page shows it revoked, with nothing to share it by', await visible(page, '[data-testid=diploma-status][data-status=revoked]')
      && await visible(page, '[data-testid=diploma-not-shareable]') && !(await visible(page, '[data-testid=diploma-qr-form]')));
    a11y.push(...await audit(page, 'citizen fr diploma revoked'));

    check('axe-core (WCAG 2.2 A and AA): no violation on these pages', a11y.length === 0, a11y.slice(0, 6).join(' | '));
    check('no Content Security Policy violation on these pages', csp.length === 0, csp.slice(0, 2).join(' | '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await browser.close();
  }
  stamp('diplomas: done');
  process.exit(lib.failures() ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
