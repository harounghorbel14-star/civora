'use strict';
/**
 * Phase 6 weeks 7-8 (P6-D1, D2, D6, F9; doc phase-6/07): the citizen request flow and the officers' Workspace end to
 * end, in the same web app deployed twice (APP_MODE=citizen and APP_MODE=workspace), against the real realms, the core,
 * an S3-compatible object store (SeaweedFS) and ClamAV, in every language of the cell.
 *   - An institution's administrator (staff realm, tenant-admin) creates a branch, declares it an office serving a
 *     jurisdiction, offers the birth-extract case type, and invites an officer and a supervisor (security key first).
 *   - In each language a citizen files a request from the form built from the country pack (server-side validation
 *     first), uploads a PDF (the EICAR test file and a text file are refused), is asked for a correction with a reason,
 *     reads it in the inbox, resubmits; the officer claims, starts the review, asks for the correction (a reason is
 *     required), approves and closes; the officer downloads the document as an attachment.
 *   - Another citizen cannot open the request or its document. The supervisor assigns a case to the officer, reads the
 *     office dashboard and the alerts page.
 *   - Recovery at a counter (R2, doc phase-6/08): an agent with the recovery role checks a document; a staff member
 *     without it is refused; other names or an unknown address give the same "no match"; the citizen re-enrols.
 *   - axe-core (WCAG 2.2 A and AA) on every page of both apps in every language; no Content Security Policy violation.
 *   - J4 on the synthetic institution (week 9, doc phase-6/08): a consular office with a calendar; a citizen files a
 *     consular transcription request in French and books a time from its page; another citizen is not offered that time;
 *     the request and "my appointments" show it; it is moved, seen by the consulate's agent in the office's day (not by
 *     another office's officer), reaches the inbox, is cancelled, and the place is free again.
 *   - Phase 8 week 3 (P8-F1, P8-F4; doc phase-8/01 §3.3), when SIM_PSP_URL is set: in each language the citizen pays
 *     the request's synthetic fee on the SIMULATED provider's page (no money, no card): in the first language a payment
 *     is declined first, after a sign-in older than the step-up limit (the core asks for a recent sign-in); the payment
 *     page here, the request page, the inbox and the officer's case page (every change with its source) show it; another
 *     citizen cannot see it.
 *   - Phase 8 week 4 (P8-F2, P8-F3; doc phase-8/01 §2.5, §2.6), with SIM_PSP_URL: in each language the paid fee links to
 *     its receipt (a PROTOTYPE, simulated) and the list of receipts shows it; with RECEIPT_WALLET set, the citizen adds
 *     the receipt to their digital documents (an offer, QR and code). A supervisor of the office starts a partial refund
 *     (after a step-up); an officer is not offered one; the supervisor cannot approve their own; a second supervisor
 *     approves it; the simulated provider settles it; the citizen sees it on the payment page, its receipt and the inbox.
 * Synthetic people and documents only. Run by run.sh (WEB_URL, WORKSPACE_URL, KC_URL, CORE_URL, MAIL_URL,
 * KC_ADMIN_PASSWORD, REPO_DIR, DOC_MARKER_OUT).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const loss = require('./loss.cjs');
const { KC, WS_CB, TENANT, LANG, LOCALES, check, info, stamp, sleep, admin, activationMail, newContext, addAuthenticator, waitFor, codeFrom,
  exchange, authorize, core, visible, submit, activate, tag, freshTotp, claims } = lib;

const WEB = process.env.WEB_URL;
const WS = process.env.WORKSPACE_URL;
const PACK = { ar: 'ar-TN', fr: 'fr-TN', en: 'en' };
const BIRTH = 'CT-TN-CIV-BIRTH-EXTRACT';
// Phase 8: the birth extract's synthetic fee, paid on the simulated provider's pages (the core's /sim-psp) when set.
const FEE = 'SYNTHETIC-FEE';
const SIM = process.env.SIM_PSP_URL || '';
const RECEIPT_WALLET = process.env.RECEIPT_WALLET === '1';
const AREA = 'TN-11';
// J4: the synthetic institution's consular office (a post abroad, area FR-75) and its synthetic case type.
const CONSULAR = 'CT-TN-CON-BIRTH-TRANSCRIPTION';
const CONSUL_AREA = 'FR-75';
const TZ = 'Africa/Tunis';
const localDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(process.env.REPO_DIR, 'apps', 'directory')] }), 'utf8');
const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);
const hasNotice = (page, n, ms = 15000) => waitFor(async () => (await notice(page)) === n, ms);
const attr = (page, sel, name) => page.locator(sel).first().getAttribute(name).catch(() => null);
// The EICAR anti-malware TEST file (not malware), assembled so that this file is not itself flagged.
const EICAR = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''), 'ascii');
const MARKER = `CIVORA-SYNTHETIC-DOCUMENT-${tag()}${tag()}`;
const pdf = (lang) => Buffer.from(`%PDF-1.4\n% ${MARKER} ${lang}\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`, 'latin1');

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

/**
 * Phase 8 week 3: pays the request's synthetic fee on the SIMULATED provider's page, once per outcome ('decline' or
 * 'approve'), signing in again when the core asks for a recent sign-in. Each attempt: where it ended (the payment page
 * back here, its state) and the language of the provider's page. The provider's page and the payment page are audited.
 */
async function payFee(who, req, outcomes, a11y) {
  const { page } = who.x;
  const lang = who.lang;
  const out = { stepUp: false, attempts: [] };
  const pay = `[data-testid=request-pay-${FEE}]`;
  for (const outcome of outcomes) {
    if (!await citizenOpen(who, `/${lang}/requests/${req.id}`, pay)) {
      out.attempts.push({ outcome, reached: false, url: page.url(), fee: await attr(page, `[data-testid="request-fee-${FEE}"]`, 'data-status') });
      break;
    }
    let onSim = false;
    for (let i = 0; i < 2 && !onSim; i++) {
      await Promise.all([
        page.waitForURL((u) => u.href.startsWith(SIM) || /notice=/.test(u.search), { timeout: 20000 }).catch(() => undefined),
        page.locator(pay).click({ timeout: 10000 }).catch(() => undefined),
      ]);
      onSim = page.url().startsWith(SIM);
      if (onSim || (await notice(page)) !== 'stepUp') break;
      out.stepUp = true;
      await page.locator('[data-testid=step-up]').click({ timeout: 10000 }).catch(() => undefined);
      await keycloakSignIn(who);
      await waitFor(() => visible(page, pay), 15000);
    }
    if (!onSim) {
      out.attempts.push({ outcome, reached: false, url: page.url(), notice: await notice(page) });
      break;
    }
    const simLang = await page.evaluate(() => document.documentElement.lang).catch(() => '');
    if (!out.attempts.length) a11y.push(...await audit(page, `simulated provider ${lang}`));
    await Promise.all([
      page.waitForURL((u) => u.href.startsWith(`${WEB}/${lang}/payments/`), { timeout: 30000 }).catch(() => undefined),
      page.locator(`button[name=outcome][value=${outcome}]`).click({ timeout: 10000 }).catch(() => undefined),
    ]);
    const back = await waitFor(() => visible(page, '[data-testid=payment]'), 15000);
    const id = (page.url().match(/\/payments\/([0-9a-f-]{36})/) ?? [])[1];
    out.attempts.push({ outcome, reached: true, back: !!back, id, simLang, state: await attr(page, '[data-testid=payment]', 'data-state'), url: page.url().replace(WEB, '') });
    if (back) a11y.push(...await audit(page, `citizen ${lang} payment ${outcome}`));
  }
  return out;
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

/** Signs in again on Keycloak's pages (password, then the security key) after a step-up link (prompt=login). */
async function staffReauth(m) {
  const page = m.x.page;
  await waitFor(() => page.url().startsWith(KC), 10000);
  if (await waitFor(() => visible(page, '#password'), 10000)) {
    if (await visible(page, '#username')) await page.locator('#username').fill(m.email);
    await page.locator('#password').fill(m.password);
    await submit(page);
  }
  if (await waitFor(() => visible(page, '#authenticateWebAuthnButton'), 10000)) await page.locator('#authenticateWebAuthnButton').click();
  m.signedInAt = Date.now();
  return waitFor(() => page.url().startsWith(WS), 15000);
}

/**
 * Phase 8 week 4: on a case page of the Workspace, fills a form (`fill`) and clicks its button `button`; when the core
 * asks for a recent sign-in (the notice and its link), signs in again, opens the case again and sends the form once
 * more (the page is drawn again, so a refund form carries a new Idempotency-Key: the first send made nothing).
 */
async function caseForm(m, casePage, button, fill) {
  const page = m.x.page;
  let stepUp = false;
  for (let i = 0; i < 2; i++) {
    if (!await staffOpen(m, casePage, button)) return { notice: null, stepUp, missing: true };
    if (fill) await fill(page);
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator(button).first().click()]);
    await waitFor(async () => !!(await notice(page)), 10000);
    const n = await notice(page);
    if (n !== 'stepUp' || i === 1) return { notice: n, stepUp };
    stepUp = true;
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=step-up]').click()]);
    await staffReauth(m);
  }
  return { notice: null, stepUp };
}

/**
 * Recovery at a counter from the Workspace page: fills the form and sends it; when the core asks for a recent sign-in
 * (the notice and its link), signs in again and sends it once more. Returns the final notice and whether a step-up was asked.
 */
async function counterRecover(m, lang, v) {
  const page = m.x.page;
  let stepUp = false;
  for (let i = 0; i < 2; i++) {
    await staffOpen(m, `/${lang}/workspace/recovery`, '[data-testid=ws-recovery-form]');
    await page.locator('[data-testid=ws-recovery-email]').fill(v.email);
    await page.locator(`[data-testid=ws-recovery-${v.documentType}]`).check();
    await page.locator('[data-testid=ws-recovery-number]').fill(v.documentNumber);
    await page.locator('[data-testid=ws-recovery-first]').fill(v.firstName);
    await page.locator('[data-testid=ws-recovery-last]').fill(v.lastName);
    await Promise.all([page.waitForNavigation({ timeout: 20000 }).catch(() => undefined), page.locator('[data-testid=ws-recovery-submit]').click()]);
    const n = await waitFor(() => notice(page), 10000);
    if (n !== 'stepUp' || i === 1) return { notice: n, stepUp, url: page.url() };
    stepUp = true;
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=step-up]').click()]);
    await staffReauth(m);
  }
  return { notice: null, stepUp };
}

/** Records a step from the Workspace case page: the radio of the step, a reason if given, a note if given. */
async function recordStep(page, step, reason, note) {
  await page.locator(`[data-testid=ws-step-${step}]`).check();
  if (reason) await page.locator('[data-testid=ws-reason]').selectOption(reason);
  if (note) await page.locator('[data-testid=ws-note]').fill(note);
  await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=ws-record]').click()]);
}
/** The first reason of a group offered by the reason select (correction or rejection). */
const firstReason = (page, group) => page.locator(`[data-testid=ws-reason] optgroup[data-group=${group}] option`).first().getAttribute('value').catch(() => null);

/** Uploads a file from the request page; returns the notice. */
async function upload(page, code, name, mimeType, buffer) {
  await page.locator('[data-testid=request-upload-code]').selectOption(code);
  await page.locator('[data-testid=request-upload-file]').setInputFiles({ name, mimeType, buffer });
  await Promise.all([page.waitForNavigation({ timeout: 30000 }).catch(() => undefined), page.locator('[data-testid=request-upload-submit]').click()]);
  return waitFor(() => notice(page), 10000);
}

/**
 * Loss drill (P11-T4): the object store of the case documents goes away while a citizen and an officer are at work:
 * stopped (the connection is refused), then hanging (paused: connected, never an answer), then back.
 */
async function storeLoss(who, req, off) {
  const { page } = who.x;
  const l = who.lang;
  const at = `/${l}/requests/${req.id}`;
  const documents = () => page.locator('a[href^="/case-documents/"]').count();
  const objects = () => /(\d+) files?\b/.exec(loss.docker('exec', 'kr-s3', 'sh', '-c', 'echo "fs.tree /buckets/civora-case-documents" | weed shell 2>/dev/null'))?.[1] ?? '?';
  await citizenOpen(who, at, '[data-testid=request]');
  const stored = await upload(page, 'applicant-id', 'avant.pdf', 'application/pdf', pdf('before-loss'));
  const link = await page.locator('a[href^="/case-documents/"]').first().getAttribute('href').catch(() => null);
  if (!check(`loss drill, file storage: a document stored before the loss`, stored === 'documentAdded' && !!link, String(stored))) return;
  const get = (base, x, href) => loss.timed(async () => { const r = await x.page.request.get(`${base}${href}`, { maxRedirects: 0, timeout: 60000 }); return { status: r.status(), body: await r.body() }; });
  const shown = await documents();
  for (const [how, stop, start, limit] of [['gone', 'stop', 'start', loss.GONE_MS], ['hanging', 'pause', 'unpause', loss.HANGS_MS]]) {
    stamp(`loss drill: the file storage is ${how}`);
    loss.docker(stop, 'kr-s3');
    try {
      await citizenOpen(who, at, '[data-testid=request]');
      const sent = await loss.timed(() => upload(page, 'proof-of-relationship', 'pendant.pdf', 'application/pdf', pdf(`during-${how}`)));
      check(`file storage ${how}: a new document is refused with "not stored, try again later" (documentUnavailable), in ${loss.seconds(limit)}`,
        sent.value === 'documentUnavailable' && sent.ms < limit, `${sent.value} ${sent.ms} ms`);
      check(`file storage ${how}: the request does not list it: nothing is half done`, (await documents()) === shown, String(await documents()));
      const got = await get(WEB, who.x, link);
      check(`file storage ${how}: a stored document answers "not available now" (503), not an error, in ${loss.seconds(limit)}`, got.value.status === 503 && got.ms < limit, `${got.value.status} ${got.ms} ms`);
      check(`file storage ${how}: the officer's queue and the request still work`, await staffOpen(off, `/${l}/workspace?filter=unassigned`, `[data-testid="ws-row-${req.reference}"]`)
        && await staffOpen(off, `/${l}/workspace/cases/${req.id}`, '[data-testid=ws-case]'));
    } finally { loss.docker(start, 'kr-s3'); }
    const back = await waitFor(async () => (await get(WEB, who.x, link)).value.status === 200, 60000);
    check(`file storage back: the document stored before is served whole, the core not restarted`, !!back && (await get(WEB, who.x, link)).value.body.includes(MARKER));
  }
  await citizenOpen(who, at, '[data-testid=request]');
  const after = await upload(page, 'proof-of-relationship', 'apres.pdf', 'application/pdf', pdf('after-loss'));
  check('file storage back: a new document is stored again', after === 'documentAdded' && (await documents()) === shown + 1, `${after} ${await documents()}`);
  info(`objects in the store: ${objects()} (an upload cut off while the store hangs may leave one that no request lists: sealed, unreadable without its record)`);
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

/** Chooses the first open time on the page (other than `not`), looking at later weeks if needed; returns its start. */
async function chooseSlot(page, not) {
  for (let week = 0; week < 3; week++) {
    const free = page.locator(`[data-testid=slot]:not([disabled])${not ? `:not([data-starts="${not}"])` : ''}`);
    if (await free.count()) {
      const startsAt = await free.first().getAttribute('data-starts');
      await free.first().check();
      return startsAt;
    }
    if (!(await visible(page, '[data-testid=slots-later]'))) return null;
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=slots-later]').click()]);
  }
  return null;
}

(async () => {
  await lib.refreshAdmin();
  await registerWorkspaceApp();
  await registerWebApp();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const csp = [];
  const watch = (x) => x.page.on('console', (msg) => { if (/Content Security Policy/i.test(msg.text())) csp.push(`${x.page.url()}: ${msg.text()}`); });
  const a11y = [];
  try {
    stamp('the institution\'s administrator: an office serving a jurisdiction, the case type offered, an officer and a supervisor invited');
    const adminEmail = `ws.admin.${tag()}@example.invalid`;
    const adminId = await admin('POST', 'civora-staff/users', { username: adminEmail, email: adminEmail, enabled: true, attributes: { tenant_id: [TENANT] } });
    await admin('POST', `civora-staff/users/${adminId}/role-mappings/realm`, [await admin('GET', 'civora-staff/roles/tenant-admin')]);
    await admin('PUT', `civora-staff/users/${adminId}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
      ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
    const adm = await acceptInvitation(browser, adminEmail);
    const at = await adminToken(adm);
    check('administrator signed in with a security key (token of the staff realm, role tenant-admin)', !!at && claims(at).realm_access?.roles?.includes('tenant-admin'));
    let r = await core(at, '/v1/org/units', json('POST', { kind: 'branch', name: `Bureau synthétique ${tag()}` }));
    const unitId = r.body?.id;
    check('a branch is created (201)', r.status === 201 && !!unitId, r.raw.slice(0, 200));
    const officeName = { ar: 'مكتب تجريبي للحالة المدنية', fr: 'Bureau d\'état civil (test)', en: 'Civil status office (test)' };
    r = await core(at, `/v1/workspace/offices/${unitId}`, json('PUT', { name: officeName, jurisdictions: [AREA], active: true }));
    check(`declared an office serving ${AREA} (204)`, r.status === 204, r.raw.slice(0, 200));
    r = await core(at, `/v1/workspace/offerings/${BIRTH}`, json('PUT', { institution: { ar: 'بلدية تجريبية', fr: 'Commune de test', en: 'Test municipality' }, active: true }));
    check('the birth extract is offered by the institution (204)', r.status === 204, r.raw.slice(0, 200));
    // J4: a consular office of the same synthetic institution, taking appointments (P6-D4, P6-F7).
    r = await core(at, '/v1/org/units', json('POST', { kind: 'branch', name: `Consulat synthétique ${tag()}` }));
    const consulUnit = r.body?.id;
    r = await core(at, `/v1/workspace/offices/${consulUnit}`, json('PUT', { name: { ar: 'قنصلية تجريبية', fr: 'Consulat (test)', en: 'Consulate (test)' }, jurisdictions: [CONSUL_AREA], active: true }));
    const r3 = await core(at, `/v1/workspace/offerings/${CONSULAR}`, json('PUT', { institution: { ar: 'مؤسسة تجريبية', fr: 'Institution de test', en: 'Test institution' }, active: true }));
    const week = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((d) => [String(d), [['08:00', '18:00']]]));
    const cal = await core(at, `/v1/workspace/offices/${consulUnit}/calendar`, json('PUT', {
      name: { ar: 'قنصلية تجريبية', fr: 'Consulat (test)', en: 'Consulate (test)' }, hours: week, slotMinutes: 60, capacity: 1, horizonDays: 21,
      minNoticeMinutes: 0, maxPerPerson: 1, active: true, expectedVersion: 0,
    }));
    check(`J4 setup: a consular office serving ${CONSUL_AREA}, the consular transcription offered, a calendar of one place an hour`,
      !!consulUnit && r.status === 204 && r3.status === 204 && cal.status === 200, `${r.raw.slice(0, 120)} ${r3.raw.slice(0, 120)} ${cal.status} ${cal.raw.slice(0, 200)}`);
    const consulEmail = `ws.consul.${tag()}@example.invalid`;
    r = await core(at, '/v1/staff/invitations', json('POST', { email: consulEmail, unitId: consulUnit, role: 'member', locale: 'fr-TN' }));
    check('a consular agent of that office is invited (201)', r.status === 201, r.raw.slice(0, 120));
    {
      const u = await lib.userByEmail('civora-staff', consulEmail);
      await admin('POST', `civora-staff/users/${u.id}/role-mappings/realm`, [await admin('GET', 'civora-staff/roles/case-handler')]);
    }
    const consul = await acceptInvitation(browser, consulEmail);
    watch(consul.x);

    const officerEmail = `ws.officer.${tag()}@example.invalid`;
    const supEmail = `ws.supervisor.${tag()}@example.invalid`;
    r = await core(at, '/v1/staff/invitations', json('POST', { email: officerEmail, unitId, role: 'member', locale: 'fr-TN' }));
    const r2 = await core(at, '/v1/staff/invitations', json('POST', { email: supEmail, unitId, role: 'supervisor', locale: 'fr-TN' }));
    check('an officer (member) and a supervisor of the office are invited (201)', r.status === 201 && r2.status === 201, `${r.raw.slice(0, 120)} ${r2.raw.slice(0, 120)}`);
    // Case roles are realm roles, granted by the cell operator in Keycloak (no screen for it yet: doc phase-6/07 §6).
    for (const [email, role] of [[officerEmail, 'case-handler'], [supEmail, 'supervisor']]) {
      const u = await lib.userByEmail('civora-staff', email);
      await admin('POST', `civora-staff/users/${u.id}/role-mappings/realm`, [await admin('GET', `civora-staff/roles/${role}`)]);
    }
    const off = await acceptInvitation(browser, officerEmail);
    const sup = await acceptInvitation(browser, supEmail);
    check('both enrolled a security key before a password', off.seen.join('>') === 'SECURITY-KEY>PASSWORD' && sup.seen.join('>') === 'SECURITY-KEY>PASSWORD', `${off.seen} / ${sup.seen}`);
    for (const m of [off, sup]) watch(m.x);
    // Phase 8 week 4: a second supervisor of the office, for the four eyes on a refund (P8-F3).
    let sup2 = null;
    if (SIM) {
      const sup2Email = `ws.supervisor2.${tag()}@example.invalid`;
      const r3 = await core(at, '/v1/staff/invitations', json('POST', { email: sup2Email, unitId, role: 'supervisor', locale: 'fr-TN' }));
      check('a second supervisor of the office is invited (201), for the four eyes on refunds', r3.status === 201, r3.raw.slice(0, 120));
      const u = await lib.userByEmail('civora-staff', sup2Email);
      await admin('POST', `civora-staff/users/${u.id}/role-mappings/realm`, [await admin('GET', 'civora-staff/roles/supervisor')]);
      sup2 = await acceptInvitation(browser, sup2Email);
      watch(sup2.x);
      // The membership of the office starts at the first sign-in to the core (iam.staff_invitation).
      check('the second supervisor signs in to the Workspace (their membership of the office starts then)',
        await staffOpen(sup2, '/fr/workspace', '[data-testid=ws-queue]'), sup2.x.page.url());
    }
    const offerings = await core(undefined, '/v1/case-offerings');
    check('the public list of offerings shows it (configuration only)', offerings.status === 200 && offerings.raw.includes(BIRTH) && offerings.raw.includes(TENANT));

    const people = [];
    let first = true;
    for (const lang of LOCALES) {
      stamp(`[${lang}] a citizen's request, the officer's handling, the correction loop`);
      const who = await citizen(browser, lang);
      watch(who.x);
      people.push(who);
      check(`[${lang}] the citizen is signed in to the web app`, await visible(who.x.page, '[data-testid=sign-out]'));
      const { page } = who.x;

      if (first) {
        // The server checks the answers too: the browser's own checks are switched off for this one submission.
        await citizenOpen(who, `/${lang}/requests/new?caseType=${BIRTH}`, '[data-testid=request-form]');
        await page.locator('[data-testid=request-where]').selectOption(`${TENANT}|${AREA}`);
        await page.locator('[data-testid=field-birthDate]').fill('1990-01-31');
        await page.locator('[data-testid=request-form] form').evaluate((f) => { f.noValidate = true; });
        const seen = [];
        const log = (r) => { if (r.request().method() === 'POST' || /notice=/.test(r.url())) seen.push(`${r.request().method()} ${r.status()} ${r.url().replace(WEB, '')}`); };
        page.on('response', log);
        await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=request-submit]').click()]);
        const invalid = await waitFor(() => visible(page, '[data-testid=request-invalid]'), 10000);
        page.off('response', log);
        const marked = await page.locator('[aria-invalid=true]').count();
        const kept = await page.locator('[data-testid=field-birthDate]').inputValue().catch(() => '');
        const described = await attr(page, '[data-testid=field-fullName]', 'aria-describedby');
        check(`[${lang}] an incomplete form is refused by the server: the fields marked, described, the answers kept`,
          !!invalid && marked >= 3 && kept === '1990-01-31' && /err-fullName/.test(described ?? ''), `${marked} ${kept} ${described} ${page.url()} ${await notice(page)} | ${seen.join(' | ')}`);
        if (!invalid) await lib.shot(page, `request-invalid-${lang}`);
      }

      const values = { relationship: 'self', fullName: `Personne Synthétique ${lang}`, birthDate: '1990-01-31', birthMunicipality: 'Ville de test', copies: 1, delivery: 'pickup' };
      const req = await fileRequest(who, values);
      check(`[${lang}] the request is filed (notice, its page, a reference)`, req.sent && !!req.id && /\S/.test(req.reference), `${page.url()} ${req.reference}`);
      check(`[${lang}] its status: received; the identity document is still missing`, (await attr(page, '[data-testid=request]', 'data-status')) === 'received'
        && (await attr(page, '[data-testid=request-checklist]', 'data-complete')) === 'no');

      if (first) {
        check(`[${lang}] the EICAR test file is refused by the scanner (ClamAV)`, (await upload(page, 'applicant-id', 'scan.pdf', 'application/pdf', EICAR)) === 'documentRefused');
        check(`[${lang}] a text file named .pdf is refused (recognised by content)`, (await upload(page, 'applicant-id', 'note.pdf', 'application/pdf', Buffer.from('not a pdf'))) === 'documentType');
      }
      const added = await upload(page, 'applicant-id', 'identite.pdf', 'application/pdf', pdf(lang));
      check(`[${lang}] a PDF is uploaded (scanned, stored sealed)`, added === 'documentAdded'
        && (await attr(page, '[data-testid=request-checklist]', 'data-complete')) === 'yes', String(added));
      a11y.push(...await audit(page, `citizen ${lang} request`));
      if (SIM) {
        // Phase 8 week 3: the synthetic fee, paid on the SIMULATED provider's page (P8-F1, P8-F4). In the first language a
        // payment is declined first, after a sign-in older than the step-up limit of this run (30 s).
        check(`[${lang}] the request shows its synthetic fee, not paid, a Pay button and that payments here are simulated`,
          (await attr(page, `[data-testid="request-fee-${FEE}"]`, 'data-status')) === 'unpaid' && await visible(page, `[data-testid=request-pay-${FEE}]`)
          && await visible(page, '[data-testid=request-fees-simulated]'));
        if (first) { const wait = (who.signedInAt ?? 0) + 31000 - Date.now(); if (wait > 0) await sleep(wait); }
        const paid = await payFee(who, req, first ? ['decline', 'approve'] : ['approve'], a11y);
        const last = paid.attempts[paid.attempts.length - 1];
        if (first) {
          check(`[${lang}] paying asked for a recent sign-in first (step-up), then went on to the provider`, paid.stepUp, JSON.stringify(paid.attempts));
          check(`[${lang}] declined on the provider's page: back here, the payment declined`, paid.attempts[0]?.state === 'failed', JSON.stringify(paid.attempts[0]));
        }
        check(`[${lang}] approved on the provider's page (in ${lang}): back here in ${lang}, the payment accepted`,
          last?.state === 'succeeded' && last.simLang === lang, JSON.stringify(last));
        await citizenOpen(who, `/${lang}/requests/${req.id}`, '[data-testid=request]');
        check(`[${lang}] the request shows the fee paid (no Pay button) and the payment in its history`,
          (await attr(page, `[data-testid="request-fee-${FEE}"]`, 'data-status')) === 'paid' && !(await visible(page, `[data-testid=request-pay-${FEE}]`))
          && await visible(page, '[data-testid=request-payments] li[data-kind=succeeded]'));
        who.paymentId = last?.id;
        // Week 4 (P8-F2): the paid fee's receipt, a PROTOTYPE (Q8-4), from the request page; the list of receipts.
        const rcpt = await page.locator(`[data-testid=request-receipt-${FEE}]`).getAttribute('href').catch(() => null);
        check(`[${lang}] the paid fee links to its receipt`, !!rcpt && new RegExp(`^/${lang}/receipts/[0-9a-f-]{36}$`).test(rcpt), String(rcpt));
        if (rcpt) {
          await citizenOpen(who, rcpt, '[data-testid=receipt]');
          check(`[${lang}] the receipt: a payment, its reference, labelled a prototype and simulated`,
            (await attr(page, '[data-testid=receipt]', 'data-kind')) === 'payment' && await visible(page, '[data-testid=receipt-prototype]')
            && await visible(page, '[data-testid=receipt-simulated]') && /^PAY-/.test((await page.locator('[data-testid=receipt-payment-reference]').innerText().catch(() => '')).trim()));
          a11y.push(...await audit(page, `citizen ${lang} receipt`));
          if (first && RECEIPT_WALLET) {
            await Promise.all([page.waitForURL(`${WEB}/${lang}/wallet`, { timeout: 20000 }).catch(() => undefined), page.locator('[data-testid=receipt-wallet]').click()]);
            check(`[${lang}] the receipt is offered to the citizen's wallet: back on the wallet page, a QR and a six-digit code`,
              await waitFor(() => visible(page, '[data-testid=wallet-offer] [data-testid=offer-qr]'), 10000)
              && /^[0-9]{6}$/.test((await page.locator('[data-testid=offer-code]').innerText().catch(() => '')).trim()), `${page.url()} ${await notice(page)}`);
            a11y.push(...await audit(page, `citizen ${lang} wallet receipt offer`));
          }
          check(`[${lang}] the list of receipts shows it`, await citizenOpen(who, `/${lang}/receipts`, `[data-testid=receipts-list] a[href="${rcpt}"]`));
          a11y.push(...await audit(page, `citizen ${lang} receipts`));
        }
      }
      if (first) {
        // The receipt steps above leave the citizen on another page: back to the request, which lists the documents.
        await citizenOpen(who, `/${lang}/requests/${req.id}`, '[data-testid=request]');
        const link = await page.locator('a[href^="/case-documents/"]').first().getAttribute('href').catch(() => null);
        const res = link ? await page.request.get(`${WEB}${link}`, { maxRedirects: 0 }) : null;
        const h = res ? res.headers() : {};
        check(`[${lang}] the citizen downloads their own document: an attachment with a sandboxing policy`, res?.status() === 200
          && /^attachment;/.test(h['content-disposition'] ?? '') && /^default-src 'none'; sandbox/.test(h['content-security-policy'] ?? '')
          && (await res.body()).includes(MARKER), `${res?.status()} ${h['content-security-policy']}`);
        who.documentLink = link;
      }

      // The officer: the queue, the case, claim, review, a correction that needs a reason.
      check(`[${lang}] the officer signs in to the Workspace (security key) and finds it in the queue, documents complete`,
        await staffOpen(off, `/${lang}/workspace?filter=unassigned`, `[data-testid="ws-row-${req.reference}"]`)
        && (await attr(off.x.page, `[data-testid="ws-row-${req.reference}"] [data-missing]`, 'data-missing')) === '0');
      if (first) {
        const h = await off.x.page.evaluate(() => ({ lang: document.documentElement.lang, dir: document.documentElement.dir }));
        check(`[${lang}] the session is the staff realm's through the staff client (the core answered the queue)`, !(await visible(off.x.page, '[data-testid=ws-unavailable]')), JSON.stringify(h));
      }
      a11y.push(...await audit(off.x.page, `workspace ${lang} queue`));
      await staffOpen(off, `/${lang}/workspace/cases/${req.id}`, '[data-testid=ws-case]');
      if (SIM) {
        check(`[${lang}] the officer sees the fee paid and every change of its payments with its source (Cedar payment:view)`,
          (await attr(off.x.page, `[data-testid="ws-fee-${FEE}"]`, 'data-status')) === 'paid'
          && await visible(off.x.page, '[data-testid=ws-payment-history] tr[data-kind=sent-to-provider][data-source=api]')
          && await visible(off.x.page, '[data-testid=ws-payment-history] tr[data-kind=succeeded][data-source=provider]'));
      }
      await Promise.all([off.x.page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), off.x.page.locator('[data-testid=ws-claim]').click()]);
      check(`[${lang}] claimed`, await hasNotice(off.x.page, 'wsClaimed') && !(await visible(off.x.page, '[data-testid=ws-claim]')));
      await recordStep(off.x.page, 'start-review');
      check(`[${lang}] review started`, await hasNotice(off.x.page, 'wsRecorded') && (await attr(off.x.page, '[data-testid=ws-case]', 'data-state')) === 'in-review');
      await recordStep(off.x.page, 'request-correction');
      check(`[${lang}] a correction without a reason is refused before reaching the core`, await hasNotice(off.x.page, 'wsReasonNeeded')
        && (await attr(off.x.page, '[data-testid=ws-case]', 'data-state')) === 'in-review');
      const reason = await firstReason(off.x.page, 'correction');
      await recordStep(off.x.page, 'request-correction', reason, 'Note interne : la copie est illisible (test).');
      check(`[${lang}] correction requested with reason ${reason}`, !!reason && await hasNotice(off.x.page, 'wsRecorded')
        && (await attr(off.x.page, '[data-testid=ws-case]', 'data-state')) === 'correction-requested');
      const history = await off.x.page.locator('[data-testid=ws-history]').innerText().catch(() => '');
      check(`[${lang}] the history shows the officer's steps and the internal note, in ${lang}`, /Note interne/.test(history) && LANG[lang].script.test(history));
      const fileLink = await off.x.page.locator('[data-testid^=ws-file-]').first().getAttribute('href').catch(() => null);
      if (first && check('the document is linked from the case', !!fileLink)) {
        const res = await off.x.page.request.get(`${WS}${fileLink}`, { maxRedirects: 0 });
        const body = await res.body();
        const h = res.headers();
        check('the officer downloads it through the backend: an attachment, nosniff, a sandboxing CSP, the original bytes',
          res.status() === 200 && /^attachment;/.test(h['content-disposition'] ?? '') && h['x-content-type-options'] === 'nosniff'
          && /sandbox/.test(h['content-security-policy'] ?? '') && h['content-type'] === 'application/pdf' && body.includes(MARKER),
          `${res.status()} ${h['content-type']} ${h['content-disposition']} ${h['content-security-policy']} ${body.subarray(0, 40).toString('latin1')}`);
      }
      a11y.push(...await audit(off.x.page, `workspace ${lang} case`));

      // The citizen: the inbox (the relay runs every 2 s), the reason, the resubmission.
      const inboxed = await waitFor(async () => {
        await citizenOpen(who, `/${lang}/notifications`, '[data-testid=inbox], [data-testid=inbox-empty]');
        return visible(page, `[data-testid=inbox-item][data-template="case.information-requested"][data-about="${req.id}"][data-read=no]`);
      }, 60000);
      check(`[${lang}] the request for information reaches the inbox within a minute, unread, in ${lang}`, !!inboxed
        && LANG[lang].script.test(await page.locator(`[data-testid=inbox-item][data-template="case.information-requested"][data-about="${req.id}"]`).first().innerText().catch(() => '')));
      if (SIM && who.paymentId) {
        const paidMsg = `[data-testid=inbox-item][data-template="payment.succeeded"][data-about="${who.paymentId}"]`;
        const got = await waitFor(async () => {
          await citizenOpen(who, `/${lang}/notifications`, '[data-testid=inbox], [data-testid=inbox-empty]');
          return visible(page, `${paidMsg} [data-testid=inbox-open-payment]`);
        }, 30000);
        check(`[${lang}] the accepted payment reaches the inbox in ${lang}, with a link to it`, !!got
          && LANG[lang].script.test(await page.locator(paidMsg).first().innerText().catch(() => '')));
      }
      const unreadBefore = Number(await attr(page, '[data-testid=inbox-unread]', 'data-unread'));
      a11y.push(...await audit(page, `citizen ${lang} inbox`));
      const item = page.locator(`[data-testid=inbox-item][data-template="case.information-requested"][data-about="${req.id}"]`).first();
      if (inboxed) await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), item.locator('[data-testid=inbox-mark-read]').click()]);
      check(`[${lang}] marked as read`, !!inboxed && await hasNotice(page, 'messageRead') && Number(await attr(page, '[data-testid=inbox-unread]', 'data-unread')) === unreadBefore - 1);
      await citizenOpen(who, `/${lang}/requests/${req.id}`, '[data-testid=request]');
      check(`[${lang}] the request page: information requested, with the reason`, (await attr(page, '[data-testid=request]', 'data-status')) === 'information-requested'
        && await visible(page, '[data-testid=request-reason]'));
      check(`[${lang}] the internal note is never shown to the citizen`, !/Note interne/.test(await page.locator('main').innerText()));
      const again = await upload(page, 'proof-of-relationship', 'lien.pdf', 'application/pdf', pdf(`${lang}-2`));
      check(`[${lang}] a second document while information is requested`, again === 'documentAdded', String(again));
      await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=request-step-resubmit]').click()]);
      check(`[${lang}] resubmitted`, await hasNotice(page, 'requestUpdated') && (await attr(page, '[data-testid=request]', 'data-status')) === 'in-analysis');

      // The officer decides and closes.
      await staffOpen(off, `/${lang}/workspace/cases/${req.id}`, '[data-testid=ws-case][data-state=in-review]');
      await recordStep(off.x.page, 'approve');
      check(`[${lang}] approved`, await hasNotice(off.x.page, 'wsRecorded') && (await attr(off.x.page, '[data-testid=ws-case]', 'data-state')) === 'ready');
      await recordStep(off.x.page, 'mark-delivered');
      check(`[${lang}] delivered: the case is closed, no step offered`, await hasNotice(off.x.page, 'wsRecorded') && await visible(off.x.page, '[data-testid=ws-case-closed]')
        && !(await visible(off.x.page, '[data-testid=ws-record]')));
      await citizenOpen(who, `/${lang}/requests/${req.id}`, '[data-testid=request]');
      check(`[${lang}] the citizen sees it decided`, (await attr(page, '[data-testid=request]', 'data-status')) === 'decided');
      // Phase 11, S11-3: who was given the request, when and why; not who they are. The officer does not see the list.
      const readRows = await page.locator('[data-testid=request-reads] tbody tr').evaluateAll((rs) => rs.map((r) => `${r.dataset.what}:${r.dataset.purpose}`));
      const readText = await page.locator('[data-testid=request-reads]').innerText().catch(() => '');
      check(`[${lang}] the citizen sees that staff opened the request before and after it was assigned${first ? ', and its document' : ''}, in ${lang}, without names`,
        (await attr(page, '[data-testid=request-reads]', 'data-state')) === 'intact' && readRows.includes('request:queue') && readRows.includes('request:handling')
        && (!first || readRows.includes('document:handling')) && LANG[lang].script.test(readText) && !/[0-9a-f]{8}|@/.test(readText), readRows.join(' '));
      check(`[${lang}] the officer's page has no such list`, !(await visible(off.x.page, '[data-testid=request-reads]')));
      a11y.push(...await audit(page, `citizen ${lang} request with its reads`));
      await citizenOpen(who, `/${lang}/requests`, '[data-testid=requests]');
      check(`[${lang}] the citizen's list shows it`, (await attr(page, `[data-testid="request-${req.reference}"]`, 'data-status')) === 'decided');
      a11y.push(...await audit(page, `citizen ${lang} list`));
      await citizenOpen(who, `/${lang}/requests/new?caseType=${BIRTH}`, '[data-testid=request-form]');
      a11y.push(...await audit(page, `citizen ${lang} form`));
      who.request = req;
      first = false;
    }

    stamp('isolation: another citizen; the supervisor assigns, reads the figures and the alerts');
    if (people.length >= 2) {
      const [a, b] = people;
      await b.x.page.goto(`${WEB}/${b.lang}/requests/${a.request.id}`);
      check('another citizen cannot open the request (not found)', !(await visible(b.x.page, '[data-testid=request]')));
      if (SIM && a.paymentId) {
        await b.x.page.goto(`${WEB}/${b.lang}/payments/${a.paymentId}`);
        check('nor see its payment (not found)', await visible(b.x.page, '[data-testid=payment-missing]') && !(await visible(b.x.page, '[data-testid=payment]')));
      }
      if (a.documentLink) {
        const res = await b.x.page.request.get(`${WEB}${a.documentLink}`, { maxRedirects: 0 });
        check('nor download its document (404, nothing said about the case)', res.status() === 404, String(res.status()));
      }
      const docs = await core(undefined, `/v1/cases/${a.request.id}`);
      check('nor can anyone without a session (401)', docs.status === 401, String(docs.status));
    }
    const last = people[people.length - 1];
    const second = await fileRequest(last, { relationship: 'parent', fullName: 'Enfant Synthétique', birthDate: '2015-06-01', birthMunicipality: 'Ville de test', copies: 2, delivery: 'pickup' });
    check('a second request is filed', second.sent && !!second.id);
    const lang = last.lang;
    await storeLoss(last, second, off);
    const supSees = await staffOpen(sup, `/${lang}/workspace?filter=unassigned`, `[data-testid="ws-row-${second.reference}"]`);
    check('the supervisor signs in and sees it unassigned', supSees,
      `${second.reference} ${sup.x.page.url()} rows=${await sup.x.page.locator('[data-testid^=ws-row-]').count()} ${await notice(sup.x.page)}`);
    if (!supSees) await lib.shot(sup.x.page, 'supervisor-queue');
    await staffOpen(sup, `/${lang}/workspace/cases/${second.id}`, '[data-testid=ws-case]');
    await staffOpen(sup, `/${lang}/workspace/cases/${last.request.id}`, '[data-testid=ws-case]');
    check('the supervisor sees who read a request of their office (S11-3)', (await attr(sup.x.page, '[data-testid=request-reads]', 'data-state')) === 'intact'
      && await visible(sup.x.page, '[data-testid=request-reads] tr[data-purpose=handling]'));
    a11y.push(...await audit(sup.x.page, `workspace ${lang} reads`));
    await staffOpen(sup, `/${lang}/workspace/cases/${second.id}`, '[data-testid=ws-case]');
    const options = await sup.x.page.locator('[data-testid=ws-assignee] option').evaluateAll((os) => os.map((o) => ({ value: o.value, role: o.dataset.role })));
    const target = options.find((o) => o.role === 'member');
    if (check('the supervisor is offered the office\'s members (the officer and the supervisors)', options.length === (sup2 ? 3 : 2) && !!target, JSON.stringify(options))) {
      await sup.x.page.locator('[data-testid=ws-assignee]').selectOption(target.value);
      await Promise.all([sup.x.page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), sup.x.page.locator('[data-testid=ws-assign]').click()]);
      check('assigned to the officer', await hasNotice(sup.x.page, 'wsAssigned'));
      check('the officer finds it under "mine"', await staffOpen(off, `/${lang}/workspace?filter=mine`, `[data-testid="ws-row-${second.reference}"]`));
    }
    for (const l of LOCALES) {
      check(`[${l}] the supervisor reads the office dashboard`, await staffOpen(sup, `/${l}/workspace/dashboard?days=30`, `[data-testid=ws-office-${unitId}]`));
      const figures = await sup.x.page.locator(`[data-testid=ws-office-${unitId}]`).innerText().catch(() => '');
      check(`[${l}] the figures are in ${l} and count the requests of this run`, LANG[l].script.test(figures) && await visible(sup.x.page, '[data-testid=ws-fig-outcomes]'), figures.slice(0, 200));
      a11y.push(...await audit(sup.x.page, `workspace ${l} dashboard`));
      check(`[${l}] the supervisor's alerts page answers`, await staffOpen(sup, `/${l}/workspace/alerts`, '[data-testid=ws-alerts], [data-testid=ws-alerts-empty]'));
      a11y.push(...await audit(sup.x.page, `workspace ${l} alerts`));
      const h = await sup.x.page.evaluate(() => ({ lang: document.documentElement.lang, dir: document.documentElement.dir }));
      check(`[${l}] Workspace page: ${PACK[l]}, ${LANG[l].dir}`, h.lang === PACK[l] && h.dir === LANG[l].dir, JSON.stringify(h));
    }
    await staffOpen(off, `/${lang}/workspace/dashboard`, '[data-testid=ws-dashboard]');
    check('the officer sees their own figures and the office\'s, but not the workload of each colleague (supervisors only)',
      await visible(off.x.page, '[data-testid=ws-dash-mine]') && await visible(off.x.page, `[data-testid=ws-office-${unitId}]`) && !(await visible(off.x.page, '[data-testid=ws-fig-workload]')));
    await staffOpen(sup, `/${lang}/workspace/dashboard`, '[data-testid=ws-dashboard]');
    check('the supervisor sees the workload of each officer', await visible(sup.x.page, '[data-testid=ws-fig-workload]'));

    if (SIM && sup2 && people[0]?.paymentId) {
      stamp('Phase 8 week 4: a refund asked by one supervisor and approved by another (four eyes); the citizen sees it and its receipt');
      const who = people[0];
      const l = who.lang;
      const casePage = `/${l}/workspace/cases/${who.request.id}`;
      await staffOpen(sup, casePage, '[data-testid=ws-charges]');
      const formId = await sup.x.page.locator('[data-testid^=ws-refund-form-]').first().getAttribute('data-testid').catch(() => null);
      const ref = (formId ?? '').replace('ws-refund-form-', '');
      check(`[${l}] the supervisor sees the case's charge and may start a refund of it (Cedar payment:refund)`, /^PAY-/.test(ref), String(formId));
      a11y.push(...await audit(sup.x.page, `workspace ${l} charges`));
      await staffOpen(off, casePage, '[data-testid=ws-charges]');
      check(`[${l}] an officer who is not a supervisor sees the charge but is not offered a refund`,
        await visible(off.x.page, `[data-testid="ws-charge-${ref}"]`) && !(await visible(off.x.page, '[data-testid^=ws-refund-form-]')));
      const asked = await caseForm(sup, casePage, `[data-testid="ws-refund-submit-${ref}"]`, async (pg) => {
        await pg.locator(`[data-testid="ws-refund-amount-${ref}"]`).fill('1');
        await pg.locator(`[data-testid="ws-refund-reason-${ref}"]`).selectOption('institution-decision');
      });
      check(`[${l}] a partial refund (1 of the fee), asked with a recent sign-in, waits for a second supervisor (every refund: proposed default, Q8-5)`,
        asked.notice === 'refundAwaiting', JSON.stringify(asked));
      const item = sup.x.page.locator(`[data-testid="ws-charge-${ref}"] li[data-testid^=ws-refund-RFD-]`).first();
      const rref = ((await item.getAttribute('data-testid').catch(() => null)) ?? '').replace('ws-refund-', '');
      check(`[${l}] it is listed awaiting approval; the supervisor who asked is not offered to approve it`,
        /^RFD-/.test(rref) && (await item.getAttribute('data-state').catch(() => null)) === 'awaiting-approval'
        && !(await visible(sup.x.page, `[data-testid="ws-refund-approve-${rref}"]`)), rref);
      const decided = await caseForm(sup2, casePage, `[data-testid="ws-refund-approve-${rref}"]`);
      check(`[${l}] a second supervisor approves it (four eyes)`, decided.notice === 'refundApproved', JSON.stringify(decided));
      a11y.push(...await audit(sup2.x.page, `workspace ${l} refund approved`));
      const settled = await waitFor(async () => {
        await sup2.x.page.goto(`${WS}${casePage}`);
        return (await attr(sup2.x.page, `[data-testid="ws-refund-${rref}"]`, 'data-state')) === 'succeeded';
      }, 60000);
      check(`[${l}] the simulated provider settles the refund (its webhook): the payment partly refunded`, !!settled
        && (await attr(sup2.x.page, `[data-testid="ws-charge-${ref}"]`, 'data-state')) === 'partially-refunded');
      const pg = who.x.page;
      await citizenOpen(who, `/${l}/payments/${who.paymentId}`, '[data-testid=payment]');
      check(`[${l}] the citizen's payment page shows the refund made and the amount refunded`,
        (await attr(pg, `[data-testid="payment-refund-${rref}"]`, 'data-state')) === 'succeeded' && await visible(pg, '[data-testid=payment-refunded]')
        && (await attr(pg, '[data-testid=payment]', 'data-state')) === 'partially-refunded');
      a11y.push(...await audit(pg, `citizen ${l} payment refunded`));
      const rr = await pg.locator(`[data-testid="payment-refund-receipt-${rref}"]`).getAttribute('href').catch(() => null);
      check(`[${l}] the refund has its own receipt, which names the payment's receipt`, !!rr && await citizenOpen(who, rr, '[data-testid=receipt][data-kind=refund]')
        && /^RFD-/.test((await pg.locator('[data-testid=receipt-refund-reference]').innerText().catch(() => '')).trim()) && await visible(pg, '[data-testid=receipt-refers-to]'), String(rr));
      a11y.push(...await audit(pg, `citizen ${l} refund receipt`));
      const refundMsg = `[data-testid=inbox-item][data-template="payment.refund-succeeded"][data-about="${who.paymentId}"]`;
      const told = await waitFor(async () => {
        await citizenOpen(who, `/${l}/notifications`, '[data-testid=inbox], [data-testid=inbox-empty]');
        return visible(pg, refundMsg);
      }, 30000);
      check(`[${l}] the refund made reaches the citizen's inbox in ${l}`, !!told && LANG[l].script.test(await pg.locator(refundMsg).first().innerText().catch(() => '')));
    }

    let fin = null;
    if (SIM && people.some((p) => p.paymentId)) {
      stamp('Phase 8 week 5: the institution\'s finance staff reconcile today with the provider\'s settlement file (simulated provider, synthetic data)');
      // A member of the institution given the finance role by the cell operator (no screen for roles yet: doc phase-6/07 §6).
      const finEmail = `ws.finance.${tag()}@example.invalid`;
      // The administrator signed in minutes ago: a new sign-in, or the core refuses the invitation (401, recent sign-in needed).
      const at2 = await adminToken(adm, { prompt: 'login' });
      const rf = await core(at2, '/v1/staff/invitations', json('POST', { email: finEmail, unitId, role: 'member', locale: 'fr-TN' }));
      check('a member of the institution\'s finance staff is invited (201)', rf.status === 201, rf.raw.slice(0, 120));
      // Without the invitation the rest of this part cannot run; the journey goes on with J4 and the counter recovery.
      const fu = rf.status === 201 ? await lib.userByEmail('civora-staff', finEmail) : null;
      if (fu) {
        await admin('POST', `civora-staff/users/${fu.id}/role-mappings/realm`, [await admin('GET', 'civora-staff/roles/finance')]);
        fin = await acceptInvitation(browser, finEmail);
        watch(fin.x);
        const page = fin.x.page;
        const today = new Date().toISOString().slice(0, 10); // the simulated provider's days are UTC days

        check('[en] an officer without the finance role is told reconciliation is for finance staff, and is offered no run (Cedar reconciliation:view, 403)',
          await staffOpen(off, '/en/workspace/reconciliation', '[data-testid=ws-unavailable]') && !(await visible(off.x.page, '[data-testid=recon-run]'))
          && !(await visible(off.x.page, '[data-testid=recon-batches]')));
        a11y.push(...await audit(off.x.page, 'workspace en reconciliation refused'));

        // Reconcile today: the finance member sends the form; when the core asks for a recent sign-in, signs in again and sends it once more.
        let ran = null, stepUp = false;
        for (let i = 0; i < 2 && !ran; i++) {
          if (!await staffOpen(fin, `/fr/workspace/reconciliation?${new URLSearchParams({ day: today })}`, '[data-testid=recon-run]')) break;
          await page.locator('[data-testid=recon-day]').fill(today);
          await Promise.all([page.waitForNavigation({ timeout: 20000 }).catch(() => undefined), page.locator('[data-testid=recon-run-submit]').click()]);
          await waitFor(async () => !!(await notice(page)), 15000);
          const n = await notice(page);
          if (n === 'stepUp' && i === 0) {
            stepUp = true;
            await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=step-up]').click()]);
            await staffReauth(fin);
            continue;
          }
          ran = { notice: n, url: page.url() };
        }
        const reportUrl = ran ? new URL(ran.url).pathname : '';
        check('[fr] the finance member reconciles today (a recent sign-in asked first when the last one is older): the report of the new run is shown',
          !!ran && /^\/fr\/workspace\/reconciliation\/[0-9a-f-]{36}$/.test(reportUrl) && await visible(page, '[data-testid=ws-reconciliation-report]'),
          `${JSON.stringify(ran)} stepUp=${stepUp}`);
        const open = Number(await attr(page, '[data-testid=ws-reconciliation-report]', 'data-open'));
        const paid = people.filter((p) => p.paymentId).length;
        const found = Number(await attr(page, '[data-testid=recon-totals-payments]', 'data-found'));
        const expected = Number(await attr(page, '[data-testid=recon-totals-payments]', 'data-expected'));
        const refunds = Number(await attr(page, '[data-testid=recon-totals-refunds]', 'data-found'));
        check(`[fr] the settlement file and CIVORA's record agree: no difference, the run is the current one (${found} payments, ${refunds} refunds in the file)`,
          ran?.notice === 'reconMatched' && (await attr(page, '[data-testid=ws-reconciliation-report]', 'data-state')) === 'matched' && open === 0
          && (await attr(page, '[data-testid=ws-reconciliation-report]', 'data-current')) === 'true' && await visible(page, '[data-testid=recon-none]'),
          `${JSON.stringify(ran)} open=${open}`);
        check(`[fr] the file holds every fee the journey's citizens paid today (at least ${paid}), as many as CIVORA expected, and the refund made (week 4)`,
          found >= paid && found === expected && refunds >= (sup2 ? 1 : 0), `found=${found} expected=${expected} paid=${paid} refunds=${refunds}`);
        check('[fr] the report says the provider is simulated', await visible(page, '[data-testid=recon-simulated]'));

        for (const l of LOCALES) {
          const listed = await staffOpen(fin, `/${l}/workspace/reconciliation`, '[data-testid=recon-batches]');
          const row = page.locator(`[data-testid=recon-batch][data-day="${today}"][data-current=true]`);
          check(`[${l}] the list of the last 31 days shows today's run as the current one, matching, in ${l}`, listed && (await row.count()) === 1
            && (await row.getAttribute('data-state').catch(() => null)) === 'matched' && LANG[l].script.test(await page.locator('h1').innerText().catch(() => '')));
          a11y.push(...await audit(page, `workspace ${l} reconciliation list`));
          check(`[${l}] the report of today opens from the list`, await staffOpen(fin, reportUrl.replace(/^\/fr\//, `/${l}/`), '[data-testid=ws-reconciliation-report]'));
          a11y.push(...await audit(page, `workspace ${l} reconciliation report`));
        }
        check('[en] a range of more than 92 days, or in the wrong order, is refused on the page (nothing asked of the core)',
          await staffOpen(fin, `/en/workspace/reconciliation?${new URLSearchParams({ from: today, to: '2000-01-01' })}`, '[data-testid=recon-range-invalid]')
          && !(await visible(page, '[data-testid=recon-batches]')));
        check('[en] a reconciliation that does not exist is not found', await staffOpen(fin, '/en/workspace/reconciliation/00000000-0000-4000-8000-000000000000', '[data-testid=ws-unavailable]'));

        // Week 6 (P8-SEC4; doc phase-8/01 §7): the fraud check. Here it runs every 60 s and the institution's attempts
        // threshold is 1 (run.sh; the defaults are PROPOSED, Q8-8), so the attempts of this run make a signal.
        stamp('Phase 8 week 6: the institution\'s finance staff see the fraud check\'s payment alerts (PROPOSED thresholds, simulated provider)');
        check('[en] an officer without the finance role is told payment alerts are for finance staff (Cedar payment-alerts:view, 403)',
          await staffOpen(off, '/en/workspace/payment-alerts', '[data-testid=ws-unavailable]') && !(await visible(off.x.page, '[data-testid=pay-alerts]')));
        a11y.push(...await audit(off.x.page, 'workspace en payment alerts refused'));
        const alertRow = '[data-testid=pay-alert][data-rule=attempts-per-institution][data-subject=institution]';
        // The check runs every 60 s: the page is opened again until the signal is there (at most 3 minutes).
        const until = Date.now() + 180000;
        let alerted = false;
        while (!alerted && Date.now() < until) {
          if (await staffOpen(fin, '/fr/workspace/payment-alerts', '[data-testid=pay-alerts], [data-testid=pay-alerts-empty]')) alerted = (await page.locator(alertRow).count()) > 0;
          if (!alerted) await sleep(10000);
        }
        const attempts = people.filter((p) => p.paymentId).length;
        const observed = Number(await attr(page, alertRow, 'data-observed'));
        const shown = Number(await attr(page, alertRow, 'data-payments'));
        check(`[fr] the institution's payment attempts above its threshold (1 here) made one alert, with its count and its payments (${observed} attempts, ${shown} shown)`,
          alerted && (await page.locator(alertRow).count()) === 1 && Number(await attr(page, alertRow, 'data-threshold')) === 1 && observed >= 2
          && shown === Math.min(observed, 50), `alerted=${alerted} observed=${observed} shown=${shown} paid=${attempts}`);
        const refs = await page.locator(`${alertRow} [data-testid=pay-alert-payment]`).evaluateAll((els) => els.map((e) => e.getAttribute('data-reference')));
        check('[fr] its payments are listed by their reference (PAY-…) only', refs.length === shown && refs.every((r) => /^PAY-[0-9A-Z-]+$/.test(r ?? '')), JSON.stringify(refs));
        // What the provider knows each attempt by (its order reference, CIVORA's intent id), for the provider's fraud team.
        const orders = await page.locator(`${alertRow} [data-testid=pay-alert-payment]`).evaluateAll((els) => els.map((e) => e.getAttribute('data-intent')));
        check('[fr] each payment shows its order reference at the provider, one per attempt',
          orders.length === shown && new Set(orders).size === shown && orders.every((o) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(o ?? '')), JSON.stringify(orders));
        check('[fr] the page says the thresholds are proposed defaults and the provider simulated',
          await visible(page, '[data-testid=pay-alerts-proposed]') && await visible(page, '[data-testid=pay-alerts-simulated]')
          && (await page.locator(`${alertRow} [data-testid=pay-alert-proposed]`).count()) === 1);
        const html = await page.content();
        check('[fr] the alert names no payer (none of the journey\'s citizens appears on the page)', !people.some((p) => html.includes(p.email)));
        for (const l of LOCALES) {
          const ok = await staffOpen(fin, `/${l}/workspace/payment-alerts`, '[data-testid=pay-alerts]');
          check(`[${l}] the payment alerts in ${l}`, ok && (await page.locator(alertRow).count()) === 1 && LANG[l].script.test(await page.locator('h1').innerText().catch(() => '')));
          // The payments of an alert are in a closed details element: opened, so that axe-core checks them too.
          await page.locator(`${alertRow} details summary`).first().click().catch(() => undefined);
          a11y.push(...await audit(page, `workspace ${l} payment alerts`));
        }
        check('[en] a range of more than 92 days, or in the wrong order, is refused on the page (nothing asked of the core)',
          await staffOpen(fin, `/en/workspace/payment-alerts?${new URLSearchParams({ from: today, to: '2000-01-01' })}`, '[data-testid=pay-alerts-range-invalid]')
          && !(await visible(page, '[data-testid=pay-alerts]')));
        check('[en] days before this run show no alert', await staffOpen(fin, `/en/workspace/payment-alerts?${new URLSearchParams({ from: '2020-01-01', to: '2020-01-31' })}`, '[data-testid=pay-alerts-empty]'));
      }
    }

    stamp('J4 on the synthetic institution: a consular transcription request in French and an appointment at the consulate (P6-F7)');
    {
      const yassine = people.find((p) => p.lang === 'fr') ?? people[0];
      const other = people.find((p) => p !== yassine) ?? people[0];
      const l = yassine.lang;
      const pg = yassine.x.page;
      const con = await fileRequest(yassine, { childFullName: 'Enfant Synthétique', childBirthDate: '2024-03-15', birthCountry: 'FR', birthCity: 'Ville de test',
        foreignCertificateNumber: `SYN-${tag()}`, parent1Name: 'Parent Synthétique', consularPost: 'Consulat de test' }, CONSULAR, CONSUL_AREA);
      check(`[${l}] J4: the consular transcription request is filed in French (synthetic case type)`, con.sent && !!con.id, `${pg.url()} ${await notice(pg)}`);
      const offered = await waitFor(() => visible(pg, '[data-testid=request-appointment-book]'), 5000);
      check(`[${l}] J4: its page offers an appointment at the office handling it`, offered);
      let apptId = null, apptRef = '', startsAt = null, moved = null;
      if (offered) {
        await Promise.all([pg.waitForNavigation({ timeout: 15000 }).catch(() => undefined), pg.locator('[data-testid=request-appointment-book]').click()]);
        const ready = await waitFor(() => visible(pg, '[data-testid=appointment-book]'), 10000);
        const forReq = await pg.locator('[data-testid=appointment-new-request]').innerText().catch(() => '');
        const office = await pg.locator('[data-testid=appointment-new-office]').innerText().catch(() => '');
        check(`[${l}] J4: the booking page names the consulate and the request, and shows times by day in French`,
          ready && forReq.includes(con.reference) && /Consulat \(test\)/.test(office) && (await pg.locator('[data-testid=slots] fieldset legend').count()) > 0, `${office} | ${forReq}`);
        a11y.push(...await audit(pg, `citizen ${l} booking`));
        startsAt = await chooseSlot(pg);
        check(`[${l}] J4: an open time is offered`, !!startsAt);
        if (startsAt) {
          await Promise.all([pg.waitForNavigation({ timeout: 15000 }).catch(() => undefined), pg.locator('[data-testid=appointment-book-submit]').click()]);
          const booked = await hasNotice(pg, 'appointmentBooked');
          apptId = (pg.url().match(/\/appointments\/([0-9a-f-]{36})/) ?? [])[1] ?? null;
          apptRef = (await pg.locator('[data-testid=appointment-reference]').innerText().catch(() => '')).trim();
          check(`[${l}] J4: booked: a reference, the time chosen, linked to the request`, booked && !!apptId && /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(apptRef)
            && (await attr(pg, '[data-testid=appointment]', 'data-state')) === 'booked' && (await attr(pg, '[data-testid=appointment]', 'data-starts')) === new Date(startsAt).toISOString()
            && (await pg.locator('[data-testid=appointment-request]').innerText().catch(() => '')).includes(con.reference),
          `${pg.url()} ${await notice(pg)} ${apptRef} ${await attr(pg, '[data-testid=appointment]', 'data-starts')} ${startsAt}`);
          a11y.push(...await audit(pg, `citizen ${l} appointment`));
        }
      }
      if (apptId) {
        const day = localDay(startsAt);
        await citizenOpen(other, `/${other.lang}/appointments/new?office=${consulUnit}&from=${day}`, '[data-testid=appointment-book]');
        // The core offers only times with a free place: the time taken is not offered to anyone else.
        const offered = await other.x.page.locator('[data-testid=slot]').count();
        const taken = await other.x.page.locator(`[data-testid=slot][data-starts="${startsAt}"]`).count();
        check(`[${other.lang}] another citizen is not offered that time any more (one place), other times still are`, taken === 0 && offered > 0,
          `taken ${taken}, offered ${offered}`);
        a11y.push(...await audit(other.x.page, `citizen ${other.lang} booking`));

        check(`[${l}] J4: the request page shows the appointment and its reference`,
          await citizenOpen(yassine, `/${l}/requests/${con.id}`, '[data-testid=request-appointment-booked]')
          && (await pg.locator('[data-testid=request-appointment-booked]').innerText().catch(() => '')).includes(apptRef));
        check(`[${l}] J4: "my appointments" lists it, booked, with its request`,
          await citizenOpen(yassine, `/${l}/appointments`, `[data-testid="appointment-${apptRef}"]`)
          && (await attr(pg, `[data-testid="appointment-${apptRef}"]`, 'data-state')) === 'booked'
          && (await pg.locator(`[data-testid="appointment-${apptRef}"]`).innerText().catch(() => '')).includes(con.reference));
        a11y.push(...await audit(pg, `citizen ${l} appointments`));

        await citizenOpen(yassine, `/${l}/appointments/${apptId}`, '[data-testid=appointment-move]');
        moved = await chooseSlot(pg, startsAt);
        if (moved) await Promise.all([pg.waitForNavigation({ timeout: 15000 }).catch(() => undefined), pg.locator('[data-testid=appointment-move-submit]').click()]);
        check(`[${l}] J4: moved to another time of the same office; the history says so`, !!moved && await hasNotice(pg, 'appointmentMoved')
          && (await attr(pg, '[data-testid=appointment]', 'data-starts')) === new Date(moved).toISOString() && await visible(pg, '[data-testid=appointment-history] li[data-kind=rescheduled]'),
          `${moved} ${await notice(pg)} ${await attr(pg, '[data-testid=appointment]', 'data-starts')}`);

        const movedDay = localDay(moved ?? startsAt);
        const seen = await staffOpen(consul, `/${l}/workspace/appointments?date=${movedDay}`, `[data-testid="ws-appt-${apptRef}"]`);
        const caseLink = await attr(consul.x.page, `[data-testid="ws-appt-${apptRef}"] [data-testid=ws-appt-case]`, 'href');
        check(`[${l}] J4: the consulate's agent sees it in the office's day in the Workspace, with a link to the request`, seen && (caseLink ?? '').includes(con.id),
          `${consul.x.page.url()} ${caseLink}`);
        a11y.push(...await audit(consul.x.page, `workspace ${l} appointments`));
        await staffOpen(off, `/${l}/workspace/appointments?date=${movedDay}`, '[data-testid=ws-appointments]');
        check(`[${l}] an officer of another office of the same institution does not see the consulate's appointments`,
          !(await visible(off.x.page, `[data-testid=ws-appt-office-${consulUnit}]`)) && !(await visible(off.x.page, `[data-testid="ws-appt-${apptRef}"]`)));

        const inboxed = await waitFor(async () => {
          await citizenOpen(yassine, `/${l}/notifications`, '[data-testid=inbox], [data-testid=inbox-empty]');
          return visible(pg, `[data-testid=inbox-item][data-template="appointment.rescheduled"][data-about="${apptId}"]`);
        }, 60000);
        check(`[${l}] J4: the booking and the move reach the inbox, in French, with a link to the appointment`, !!inboxed
          && await visible(pg, `[data-testid=inbox-item][data-template="appointment.booked"][data-about="${apptId}"]`)
          && (await attr(pg, `[data-testid=inbox-item][data-about="${apptId}"] [data-testid=inbox-open-appointment]`, 'href') ?? '').endsWith(`/appointments/${apptId}`));

        await citizenOpen(yassine, `/${l}/appointments/${apptId}`, '[data-testid=appointment-cancel]');
        await Promise.all([pg.waitForNavigation({ timeout: 15000 }).catch(() => undefined), pg.locator('[data-testid=appointment-cancel-submit]').click()]);
        check(`[${l}] J4: cancelled; it can no longer be moved`, await hasNotice(pg, 'appointmentCancelled')
          && (await attr(pg, '[data-testid=appointment]', 'data-state')) === 'cancelled' && !(await visible(pg, '[data-testid=appointment-move]')));
        await citizenOpen(other, `/${other.lang}/appointments/new?office=${consulUnit}&from=${movedDay}`, '[data-testid=appointment-book]');
        check(`[${other.lang}] the place is free again for another citizen`,
          (await attr(other.x.page, `[data-testid=slot][data-starts="${moved ?? startsAt}"]`, 'data-available')) === '1');
        check(`[${l}] J4: the request page offers booking again`, await citizenOpen(yassine, `/${l}/requests/${con.id}`, '[data-testid=request-appointment-book]'));
      }
      for (const who of people) {
        check(`[${who.lang}] the appointments page answers in ${who.lang}`, await citizenOpen(who, `/${who.lang}/appointments`, '[data-testid=appointments]')
          && LANG[who.lang].script.test(await who.x.page.locator('[data-testid=appointments] h1').innerText().catch(() => '')));
        a11y.push(...await audit(who.x.page, `citizen ${who.lang} appointments list`));
      }
    }

    stamp('account recovery at a counter (R2): an agent checks an identity document; the citizen sets up new ways to sign in');
    {
      const who = people[0];
      const kcUser = await lib.userByEmail('civora-citizens', who.email);
      // The names on the profile, as the national eID or a counter would have recorded them (the web app has no screen
      // for names yet: doc phase-6/08 §2). Written with accents and a hyphen; typed at the counter without them.
      await admin('PUT', `civora-citizens/users/${kcUser.id}`, { ...kcUser, firstName: 'Amira-Léa', lastName: 'Ben Salah' });
      const cin = `99${String(crypto.randomInt(0, 1e6)).padStart(6, '0')}`;
      if (process.env.RECOVERY_MARKER_OUT) fs.writeFileSync(process.env.RECOVERY_MARKER_OUT, cin);
      const good = { email: who.email.toUpperCase(), documentType: 'cin', documentNumber: `${cin.slice(0, 4)} ${cin.slice(4)}`, firstName: 'amira lea', lastName: 'BEN SALAH' };
      const agentUser = await lib.userByEmail('civora-staff', officerEmail);
      await admin('POST', `civora-staff/users/${agentUser.id}/role-mappings/realm`, [await admin('GET', 'civora-staff/roles/recovery-agent')]);
      const l = who.lang;

      // The core asks for a recent sign-in when the last one is older than STEP_UP_MAX_AGE_SECONDS (30 s here); the
      // supervisor may have signed in again for the refund (week 4) a moment ago: wait until that sign-in is older.
      const since = Date.now() - (sup.signedInAt ?? 0);
      if (since < 32_000) await new Promise((r) => setTimeout(r, 32_000 - since));
      let res = await counterRecover(sup, l, good);
      check(`[${l}] a staff member without the recovery role is refused (403), after a fresh sign-in`, res.notice === 'wsRecoveryNotAllowed', JSON.stringify(res));
      check(`[${l}] the core asked for a recent sign-in first (step-up, then the same form again)`, res.stepUp, JSON.stringify(res));
      a11y.push(...await audit(sup.x.page, `workspace ${l} counter recovery`));
      const credsBefore = await lib.credentialTypes('civora-citizens', kcUser.id);

      res = await counterRecover(off, l, { ...good, lastName: 'Ben Salem' });
      check(`[${l}] the agent: other names than the profile's give "no match", nothing changed`, res.notice === 'wsRecoveryNoMatch'
        && JSON.stringify(await lib.credentialTypes('civora-citizens', kcUser.id)) === JSON.stringify(credsBefore), JSON.stringify(res));
      res = await counterRecover(off, l, { ...good, email: `nobody.${tag()}@example.invalid` });
      check(`[${l}] an address without an account gives the same "no match" (no account enumeration)`, res.notice === 'wsRecoveryNoMatch', JSON.stringify(res));

      const before = (await lib.mails(who.email)).length;
      res = await counterRecover(off, l, good);
      const creds = await lib.credentialTypes('civora-citizens', kcUser.id);
      const sessions = await admin('GET', `civora-citizens/users/${kcUser.id}/sessions`);
      check(`[${l}] the agent recovers the account (case, accents and spaces ignored): every way to sign in removed, every session ended`,
        res.notice === 'wsRecovered' && creds.length === 0 && Array.isArray(sessions) && sessions.length === 0,
        `${JSON.stringify(res)} before=${credsBefore} after=${creds} sessions=${sessions?.length}`);
      const got = await lib.recoveryMails(who.email, before);
      check(`[${l}] the citizen gets an activation link and a notice in ${l} saying it was done at a counter`,
        !!got.activation?.link && LANG[l].script.test(got.notice?.subject ?? '') && /CIVORA/.test(got.notice?.subject ?? ''),
        JSON.stringify({ activation: !!got.activation, notice: got.notice?.subject }));
      if (got.activation?.link) {
        const x = await newContext(browser, l);
        watch(x);
        const act = await activate(x.page, got.activation.link);
        check(`[${l}] the citizen sets up a new authenticator app and a new password from the link`,
          act.seen.includes('TOTP') && act.seen.includes('PASSWORD') && !!act.secret, act.seen.join('>'));
        const again = { ...who, password: act.password, secret: act.secret, x };
        check(`[${l}] signs in with them and finds their request, unchanged`, await citizenSignIn(again)
          && await citizenOpen(again, `/${l}/requests/${who.request.id}`, '[data-testid=request][data-status=decided]'));
        const types = await lib.credentialTypes('civora-citizens', kcUser.id);
        check(`[${l}] only the new credentials exist (the old password and app are gone)`, types.join(',') === 'otp,password', types.join(','));
        await x.context.close();
      }
    }

    check('no WCAG 2.2 A/AA violation found by axe-core on the request and Workspace pages, in every language', a11y.length === 0, a11y.slice(0, 8).join(' | '));
    check('no Content Security Policy violation on these pages', csp.length === 0, csp.slice(0, 2).join(' | '));
    if (process.env.DOC_MARKER_OUT) fs.writeFileSync(process.env.DOC_MARKER_OUT, MARKER);
    info(`office ${unitId}; ${people.length} citizens, ${people.length + 1} requests (synthetic)`);
    for (const x of [adm.x, off.x, sup.x, ...(sup2 ? [sup2.x] : []), ...(fin ? [fin.x] : []), ...people.map((p) => p.x)]) await x.context.close();
  } finally {
    await browser.close();
  }
  stamp('citizen requests and the Workspace: done');
  process.exit(lib.failures() ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
