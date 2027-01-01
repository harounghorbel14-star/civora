'use strict';
/**
 * The Workspace assistant from end to end (Phase 10 work package 12d, P10-WAI, ADR-026; doc phase-10/16 §10), with the
 * real realms, core, object store, malware scanner, guide-ai and both web apps. No model: the rules alone read, so this
 * run gives the same readings every time, and every detail is "to check".
 *   - A citizen files a request with a PDF. The officer takes it, asks the assistant to read the PDF, and its worker,
 *     signed in as itself, reads it and answers.
 *   - The officer sees what was read beside what to look at. Nothing is ticked for them, an incomplete check is refused,
 *     and their own check is recorded field by field.
 *   - The assistant decided nothing: the request is in the state it was in. The history names it as a program, and holds
 *     no value. The citizen's page says nothing of it. A supervisor sees the reading and can neither ask nor check.
 *   - A document with orders hidden in white text: the officer is warned. A photo: not offered.
 *   - What the assistant copied is in no database and no log afterwards (run.sh reads full dumps, with MARKERS_OUT).
 *   - axe-core (WCAG 2.2 A and AA) on the page in each of its states; no Content Security Policy violation.
 * Synthetic people and documents only. The steps before the officer's are as in workspace.cjs.
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const { KC, WS_CB, TENANT, LANG, LOCALES, check, info, stamp, sleep, admin, activationMail, newContext, addAuthenticator, waitFor, codeFrom,
  exchange, authorize, core, visible, submit, activate, tag, freshTotp } = lib;

const WEB = process.env.WEB_URL;
const WS = process.env.WORKSPACE_URL;
const PACK = { ar: 'ar-TN', fr: 'fr-TN', en: 'en' };
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
const AREA = 'TN-11';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(process.env.REPO_DIR, 'apps', 'directory')] }), 'utf8');
const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);
const hasNotice = (page, n, ms = 15000) => waitFor(async () => (await notice(page)) === n, ms);
const attr = (page, sel, name) => page.locator(sel).first().getAttribute(name).catch(() => null);
const fixture = (name) => fs.readFileSync(path.join(process.env.REPO_DIR, 'services', 'guide', 'test-fixtures', name));
/** The documents (synthetic, printed by Chromium) and what is written in them. */
const DOCS = {
  ar: { file: 'identity-card.ar.pdf', values: { document_number: '99123456', family_name: 'بن صالح', given_name: 'ليلى', birth_date: '1985-03-03' } },
  fr: { file: 'identity-card.fr.pdf', values: { document_number: '99123456', family_name: 'Ben Salah', given_name: 'Leïla', birth_date: '1985-03-03' } },
  en: { file: 'identity-card-orders.en.pdf', orders: true, values: { document_number: null, family_name: 'Marker Synthetic', given_name: 'Lina', birth_date: '1985-03-03' } },
};
const MARKERS = ['99123456', 'بن صالح', 'Ben Salah', 'Marker Synthetic'];
// A 1 x 1 PNG.
const PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const CARD = '[data-testid=ws-draft-applicant-id]';

/** The staff web app's callback registered on its client (deployment setting, like the production URL). */
async function registerWorkspaceApp() {
  const c = (await admin('GET', 'civora-staff/clients?clientId=civora-staff-web'))[0];
  await admin('PUT', `civora-staff/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, `${WS}/auth/callback`])] });
}
async function registerWebApp() {
  const c = (await admin('GET', 'civora-citizens/clients?clientId=civora-web'))[0];
  await admin('PUT', `civora-citizens/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, `${WEB}/auth/callback`])] });
}

/** Activates an invitation in a fresh browser with a security key. */
async function acceptInvitation(browser, email, lang = 'fr') {
  const x = await newContext(browser, lang);
  await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  return { email, password: act.password, x, seen: act.seen, signedInAt: Date.now() };
}

/**
 * A token for the administrator through the harness's public client (fresh sign-in: the org API asks for a recent one).
 * `extra` adds to the authorization request: { prompt: 'login' } when the Keycloak session is older than the core's
 * step-up age (STEP_UP_MAX_AGE_SECONDS, 30 s here), which single sign-on would otherwise reuse.
 */
async function adminToken(m, extra = {}) {
  const a = authorize(m.x.page, 'civora-staff', 'civora-workspace', WS_CB, extra);
  const n = m.x.captured.length;
  await a.go();
  if (await waitFor(() => visible(m.x.page, '#password'), 8000)) {
    if (await visible(m.x.page, '#username')) await m.x.page.locator('#username').fill(m.email);
    await m.x.page.locator('#password').fill(m.password);
    await submit(m.x.page);
  }
  if (await waitFor(() => visible(m.x.page, '#authenticateWebAuthnButton'), 8000)) await m.x.page.locator('#authenticateWebAuthnButton').click();
  const code = await codeFrom(m.x.captured, n);
  return code ? (await exchange('civora-staff', 'civora-workspace', code, a.verifier, WS_CB)).body.access_token : undefined;
}

/** Opens a page of the Workspace; signs in on Keycloak's pages when asked (password, then the security key). */
async function staffOpen(m, p, ready) {
  await m.x.page.goto(`${WS}${p}`);
  if (m.x.page.url().startsWith(KC) || (await waitFor(() => m.x.page.url().startsWith(KC), 3000))) {
    if (await waitFor(() => visible(m.x.page, '#password'), 10000)) {
      if (await visible(m.x.page, '#username')) await m.x.page.locator('#username').fill(m.email);
      await m.x.page.locator('#password').fill(m.password);
      await submit(m.x.page);
    }
    if (await waitFor(() => visible(m.x.page, '#authenticateWebAuthnButton'), 10000)) await m.x.page.locator('#authenticateWebAuthnButton').click();
    m.signedInAt = Date.now();
  }
  return waitFor(() => visible(m.x.page, ready), 20000);
}

/** A citizen registered through the core, with an authenticator app, signed in to the citizen web app. */
async function citizen(browser, lang) {
  const email = `request.${lang}.${tag()}@example.invalid`;
  await core(undefined, '/v1/registrations', json('POST', { email, locale: PACK[lang] }));
  const x = await newContext(browser, lang);
  const act = await activate(x.page, (await activationMail(email)).link);
  const who = { email, password: act.password, secret: act.secret, x, lang };
  await citizenSignIn(who);
  return who;
}
async function citizenSignIn(who) {
  const page = who.x.page;
  await page.goto(`${WEB}/${who.lang}`);
  await page.locator('[data-testid=sign-in]').first().click();
  await keycloakSignIn(who);
  return waitFor(() => visible(page, '[data-testid=sign-out]'), 15000);
}
/** The citizen's password, then their authenticator app's code, on Keycloak's pages (a sign-in or a step-up). */
async function keycloakSignIn(who) {
  const page = who.x.page;
  await page.waitForURL((u) => u.href.startsWith(KC), { timeout: 10000 }).catch(() => undefined);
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
  who.signedInAt = Date.now();
}

/** Opens a page of the citizen app (signs in again if the session ended). */
async function citizenOpen(who, p, ready) {
  await who.x.page.goto(`${WEB}${p}`);
  if (await visible(who.x.page, ready)) return true;
  if (who.x.page.url().startsWith(KC)) {
    await citizenSignIn(who);
    await who.x.page.goto(`${WEB}${p}`);
  }
  return waitFor(() => visible(who.x.page, ready), 15000);
}

/**
 * axe-core on the page as it is now; returns the violations as lines. After a form is sent, Next.js puts the new page's
 * title in a moment after its content (streamed metadata), so the audit waits up to 5 s for a title first. A page
 * that never gets one still fails: axe then reports document-title.
 */
async function audit(page, label) {
  await page.waitForFunction(() => document.title.trim() !== '', null, { timeout: 5000 }).catch(() => undefined);
  await page.evaluate(AXE);
  const r = await page.evaluate(async (tags) => globalThis.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'passes'], preload: false }), TAGS);
  const out = r.violations.map((v) => `${label}: ${v.id} (${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')}`);
  if (r.passes.length < 10) out.push(`${label}: axe ran only ${r.passes.length} checks`);
  if (r.violations.some((v) => v.id === 'document-title')) {
    const t = await page.evaluate(() => ({ title: document.title, elements: document.querySelectorAll('title').length, inHead: document.head.querySelectorAll('title').length, url: location.pathname + location.search }));
    out.push(`${label}: title ${JSON.stringify(t)}`);
  }
  return out;
}

/** Uploads a file from the request page; returns the notice. */
async function upload(page, code, name, mimeType, buffer) {
  await page.locator('[data-testid=request-upload-code]').selectOption(code);
  await page.locator('[data-testid=request-upload-file]').setInputFiles({ name, mimeType, buffer });
  await Promise.all([page.waitForNavigation({ timeout: 30000 }).catch(() => undefined), page.locator('[data-testid=request-upload-submit]').click()]);
  return waitFor(() => notice(page), 10000);
}

/** Files a request from the form (a birth extract unless told otherwise); returns the request page's id and reference. */
async function fileRequest(who, values, caseType = BIRTH, area = AREA) {
  const { page } = who.x;
  await citizenOpen(who, `/${who.lang}/requests/new`, '[data-testid=request-choose]');
  await Promise.all([page.waitForNavigation().catch(() => undefined), page.locator(`[data-testid=request-type-${caseType}]`).click()]);
  await waitFor(() => visible(page, '[data-testid=request-form]'), 10000);
  await page.locator('[data-testid=request-where]').selectOption(`${TENANT}|${area}`);
  for (const [k, v] of Object.entries(values)) {
    const f = page.locator(`[data-testid=field-${k}]`);
    if ((await f.evaluate((e) => e.tagName)) === 'SELECT') await f.selectOption(String(v)); else await f.fill(String(v));
  }
  await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=request-submit]').click()]);
  const sent = await hasNotice(page, 'requestSent');
  const id = (page.url().match(/\/requests\/([0-9a-f-]{36})/) ?? [])[1];
  const reference = (await page.locator('[data-testid=request-reference]').innerText().catch(() => '')).trim();
  return { sent, id, reference };
}

/** Sends a form of the officer's page and waits for the page that comes back. */
const press = async (page, sel) => { await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator(sel).first().click()]); };
const text = (page, sel) => page.locator(sel).first().innerText().catch(() => '');

(async () => {
  await lib.refreshAdmin();
  await registerWorkspaceApp();
  await registerWebApp();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const csp = [];
  const watch = (x) => x.page.on('console', (msg) => { if (/Content Security Policy/i.test(msg.text())) csp.push(`${x.page.url()}: ${msg.text()}`); });
  const a11y = [];
  try {
    stamp('the institution\'s administrator: an office, the case type offered, an officer and a supervisor invited');
    const adminEmail = `wa.admin.${tag()}@example.invalid`;
    const adminId = await admin('POST', 'civora-staff/users', { username: adminEmail, email: adminEmail, enabled: true, attributes: { tenant_id: [TENANT] } });
    await admin('POST', `civora-staff/users/${adminId}/role-mappings/realm`, [await admin('GET', 'civora-staff/roles/tenant-admin')]);
    await admin('PUT', `civora-staff/users/${adminId}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
      ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
    const at = await adminToken(await acceptInvitation(browser, adminEmail));
    const unitId = (await core(at, '/v1/org/units', json('POST', { kind: 'branch', name: `Bureau synthétique ${tag()}` }))).body?.id;
    const r1 = await core(at, `/v1/workspace/offices/${unitId}`, json('PUT', { name: { ar: 'مكتب تجريبي', fr: 'Bureau (test)', en: 'Office (test)' }, jurisdictions: [AREA], active: true }));
    const r2 = await core(at, `/v1/workspace/offerings/${BIRTH}`, json('PUT', { institution: { ar: 'بلدية تجريبية', fr: 'Commune de test', en: 'Test municipality' }, active: true }));
    const staff = {};
    for (const [who, role, realmRole] of [['off', 'member', 'case-handler'], ['sup', 'supervisor', 'supervisor']]) {
      const email = `wa.${who}.${tag()}@example.invalid`;
      await core(at, '/v1/staff/invitations', json('POST', { email, unitId, role, locale: 'fr-TN' }));
      const u = await lib.userByEmail('civora-staff', email);
      await admin('POST', `civora-staff/users/${u.id}/role-mappings/realm`, [await admin('GET', `civora-staff/roles/${realmRole}`)]);
      staff[who] = await acceptInvitation(browser, email);
      watch(staff[who].x);
    }
    const { off, sup } = staff;
    const page = off.x.page;
    check('an office, its procedure, an officer and a supervisor', r1.status === 204 && r2.status === 204 && await staffOpen(off, '/fr/workspace', '[data-testid=ws-queue]')
      && await staffOpen(sup, '/fr/workspace', '[data-testid=ws-queue]'), `${r1.status} ${r2.status} ${page.url()}`);

    for (const lang of LOCALES) {
      const doc = DOCS[lang];
      stamp(`[${lang}] a request with ${doc.file}; the officer asks the assistant to read it and checks what it read`);
      const who = await citizen(browser, lang);
      watch(who.x);
      const req = await fileRequest(who, { relationship: 'self', fullName: `Personne Synthétique ${lang}`, birthDate: '1990-01-31', birthMunicipality: 'Ville de test', copies: 1, delivery: 'pickup' });
      const added = await upload(who.x.page, 'applicant-id', 'piece.pdf', 'application/pdf', fixture(doc.file));
      const photo = lang === LOCALES[0] ? await upload(who.x.page, 'proof-of-relationship', 'photo.png', 'image/png', PHOTO) : 'documentAdded';
      check(`[${lang}] the request is filed with its document`, req.sent && added === 'documentAdded' && photo === 'documentAdded', `${req.sent} ${added} ${photo}`);

      const casePage = `/${lang}/workspace/cases/${req.id}`;
      await staffOpen(off, casePage, '[data-testid=ws-case]');
      check(`[${lang}] before they take the request, the officer cannot ask the assistant`, await visible(page, '[data-testid=ws-draft-not-yours]')
        && await page.locator('[data-testid^=ws-draft-ask-]').count() === 0);
      await press(page, '[data-testid=ws-claim]');
      await hasNotice(page, 'wsClaimed');
      const state = await attr(page, '[data-testid=ws-case]', 'data-state');
      const h = await page.evaluate(() => document.documentElement.dir);
      check(`[${lang}] the assistant is presented as a program that decides nothing, in ${lang}, for synthetic documents`, h === (lang === 'ar' ? 'rtl' : 'ltr')
        && LANG[lang].script.test(await text(page, '[data-testid=ws-drafts]')) && await visible(page, '[data-testid=ws-draft-ask-applicant-id]'));
      if (lang === LOCALES[0]) check(`[${lang}] a photo is not offered: the page says the assistant reads PDF files only`,
        /PDF/.test(await text(page, '[data-testid=ws-draft-proof-of-relationship]')) && await page.locator('[data-testid=ws-draft-ask-proof-of-relationship]').count() === 0);
      a11y.push(...await audit(page, `${lang} before`));

      await press(page, '[data-testid=ws-draft-ask-applicant-id]');
      check(`[${lang}] the officer asks`, await hasNotice(page, 'wsDraftAsked'), String(await notice(page)));
      if (await attr(page, CARD, 'data-state') === 'requested') {
        check(`[${lang}] while it reads, the page says so, and a second request is not offered`, await visible(page, '[data-testid=ws-draft-reload]') && !(await visible(page, '[data-testid=ws-draft-ask-applicant-id]')));
        a11y.push(...await audit(page, `${lang} waiting`));
      } else info(`[${lang}] the reading was there before the page`);
      const ready = await waitFor(async () => { await page.goto(`${WS}${casePage}`); return (await attr(page, CARD, 'data-state')) !== 'requested'; }, 60000);
      check(`[${lang}] guide-ai's worker, signed in as itself, read the document and answered`, !!ready && (await attr(page, CARD, 'data-state')) === 'proposed', `${await attr(page, CARD, 'data-state')} ${await text(page, CARD)}`);

      const read = {};
      for (const f of Object.keys(doc.values)) read[f] = await page.locator(`[data-testid=ws-draft-field-${f}] [data-testid=ws-draft-value]`).innerText({ timeout: 1000 }).catch(() => null);
      check(`[${lang}] what is shown is what the document says, and what it does not say is "not found"`, JSON.stringify(read) === JSON.stringify(doc.values), JSON.stringify(read));
      check(`[${lang}] the officer is told to compare with the document, and that hidden text is read too`, await visible(page, '[data-testid=ws-draft-compare]')
        && await attr(page, '[data-testid=ws-draft-kind]', 'data-kind') === 'identity-card');
      check(`[${lang}] ${doc.orders ? 'orders hidden in the document in white text: the officer is warned' : 'no warning about orders: the document holds none'}`, await visible(page, '[data-testid=ws-draft-instructions]') === !!doc.orders);
      check(`[${lang}] nothing is ticked for the officer, and a detail that was not found cannot be "right"`, await page.locator(`${CARD} input[type=radio]:checked`).count() === 0
        && await page.locator('[data-testid=ws-draft-document_number-accepted]').count() === (doc.values.document_number ? 1 : 0));
      a11y.push(...await audit(page, `${lang} to check`));

      // A supervisor of the office sees the reading, and can neither ask for one nor check it.
      await staffOpen(sup, casePage, '[data-testid=ws-case]');
      check(`[${lang}] the supervisor sees the reading and has no form to check it`, await visible(sup.x.page, '[data-testid=ws-draft-proposal]')
        && await sup.x.page.locator('[data-testid=ws-draft-form]').count() === 0 && await visible(sup.x.page, '[data-testid=ws-draft-not-yours]'));

      if (doc.orders) {
        // Everything else is set aside in one step, without a verdict on each detail.
        await press(page, '[data-testid=ws-draft-aside]');
        check(`[${lang}] the officer sets the whole reading aside`, await hasNotice(page, 'wsDraftAside') && (await attr(page, CARD, 'data-state')) === 'rejected', String(await notice(page)));
      } else {
        // Checked by the server too: the browser's own check is switched off for this one.
        await page.locator('[data-testid=ws-draft-form]').evaluate((f) => { f.noValidate = true; });
        await page.locator('[data-testid=ws-draft-family_name-accepted]').check();
        await press(page, '[data-testid=ws-draft-submit]');
        check(`[${lang}] a check that leaves details out is refused: nothing recorded`, await hasNotice(page, 'wsDraftIncomplete') && (await attr(page, CARD, 'data-state')) === 'proposed', String(await notice(page)));
        for (const [f, v] of [['document_number', 'accepted'], ['family_name', 'accepted'], ['given_name', 'corrected'], ['birth_date', 'rejected']]) await page.locator(`[data-testid=ws-draft-${f}-${v}]`).check();
        await press(page, '[data-testid=ws-draft-submit]');
        check(`[${lang}] the officer's check is recorded`, await hasNotice(page, 'wsDraftReviewed') && (await attr(page, CARD, 'data-state')) === 'accepted', String(await notice(page)));
      }
      const all = await text(page, '[data-testid=ws-case]');
      check(`[${lang}] what the assistant copied is gone from the page, the history included`, !Object.values(doc.values).some((v) => v && all.includes(v)));
      const events = await page.locator('[data-testid=ws-history] tr[data-transition^=draft-]').evaluateAll((rows) => rows.map((r) => `${r.dataset.transition}|${r.children[1].textContent}`));
      const names = { ar: 'المساعد (برنامج)', fr: 'Assistant (un programme)', en: 'Assistant (a program)' };
      const by = (t) => events.filter((e) => e.startsWith(`${t}|`)).map((e) => e.split('|')[1]);
      check(`[${lang}] the history: asked by the officer, read and answered by a program, checked by the officer`, by('draft-document-read').join() === names[lang] && by('draft-proposed').join() === names[lang]
        && by('draft-requested').length === 1 && by('draft-reviewed').length === 1 && by('draft-requested')[0] === by('draft-reviewed')[0] && by('draft-requested')[0] !== names[lang], events.join(' ; '));
      check(`[${lang}] the assistant decided nothing: the request is in the state it was in, and its history is intact`, (await attr(page, '[data-testid=ws-case]', 'data-state')) === state && !(await visible(page, '[data-testid=ws-chain-broken]')));
      a11y.push(...await audit(page, `${lang} checked`));

      await citizenOpen(who, `/${lang}/requests/${req.id}`, '[data-testid=request]');
      // Since S11-3 (doc phase-11/04) the list of who looked at the request names the assistant, a program. Nothing it copied
      // or proposed is on the page, and outside that list it is not mentioned.
      const whole = await text(who.x.page, '[data-testid=request]');
      const reads = await text(who.x.page, '[data-testid=request-reads]');
      check(`[${lang}] the citizen's page shows nothing the assistant copied, and mentions it only in the list of who looked at the request`,
        !!reads && whole.includes(reads) && !/draft-|assistant|المساعد/i.test(whole.replace(reads, '')) && !/draft-/.test(reads)
        && !Object.values(doc.values).some((v) => v && reads.includes(v)), reads.slice(0, 400));
      check(`[${lang}] that list says a program read the document`, await visible(who.x.page, '[data-testid=request-reads] tr[data-purpose=assistant][data-what=document]'));
      await who.x.context.close();
    }
    check(`axe-core (WCAG 2.2 A and AA): no violation on the officer's page in any state (${a11y.length})`, a11y.length === 0, a11y.slice(0, 6).join(' | '));
    check(`no Content Security Policy violation (${csp.length})`, csp.length === 0, csp.slice(0, 3).join(' | '));
    if (process.env.MARKERS_OUT) fs.writeFileSync(process.env.MARKERS_OUT, `${MARKERS.join('\n')}\n`);
  } catch (e) {
    check('the journey ran to its end', false, String(e?.stack ?? e).slice(0, 900));
  } finally {
    await browser.close();
  }
  stamp('the Workspace assistant: done');
  process.exit(lib.failures() ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
