'use strict';
/**
 * Phase 7 week 9 (P7-AC1; doc phase-7/02): journey J6 and its break-glass variant end to end, through the citizen web
 * app (APP_MODE=citizen with a health bridge) and the clinic demo app (APP_MODE=clinic), against the real realms and
 * the health cluster (Medplum, the bridge, the SIMULATED record source). Synthetic data only (decision P7-DEC1).
 *   J6: a citizen links their account to record 99000001 through the SIMULATED national eID (finding PR-1: a fresh
 *       sign-in at the eID, the bridge's own client), gives Dr Karim (PR-99000101) 24 hours of access to
 *       allergies and prescriptions (step-up: a sign-in older than 30 s is asked again), passes the code shown once; the
 *       clinician asks for access with it and sees the allergies and medicines, not the conditions; the citizen sees the
 *       notice and the reads in the access log (hash chain verified); withdraws the consent; the clinic's next view
 *       says the access ended; the same code is refused afterwards.
 *       Another account that proves the same identity at the eID is refused (the record is linked already), and the
 *       first citizen sees that refused attempt in their access log.
 *   Break-glass: a citizen links record 99000004 with a synthetic number (dev and test only); Dr Leila (PR-99000102)
 *       looks up a patient and sees the name and year of birth only (finding PR-2), cancels when it is not the patient
 *       in her care, looks up the right one, opens an emergency access with a justification and sees the emergency
 *       dataset; each look-up is in that patient's access log; the citizen is told at once and sees the justification; a member of the
 *       supervising authority reviews it as justified (log integrity shown); the citizen sees the review.
 *   R-3: the supervising authority removes that link (wrong person; a note is required); the account loses the record,
 *       the right person links it again and sees the notice and the removal in the access log.
 *   Refusals: a code given to another clinician; a code of the wrong form; a consent to a suspended licence; a clinician
 *       on the supervision page; a supervisor opening an emergency access; the clinic app has no citizen pages and the
 *       citizen app no clinic pages.
 *   axe-core (WCAG 2.2 A and AA) on the patient's pages (with the draft privacy notice), the clinic page (with the
 *   patient confirmation) and the supervision page in every language of
 *   the cell; no Content Security Policy violation.
 * Run by run.sh (WEB_URL, CLINIC_URL, KC_URL, CORE_URL, MAIL_URL, KC_ADMIN_PASSWORD, REPO_DIR).
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const loss = require('./loss.cjs');
const { KC, WS_CB, LOCALES, check, info, stamp, sleep, admin, activationMail, newContext, addAuthenticator, waitFor, core, visible, submit, activate, tag, freshTotp, pw, pageLanguage, LANG } = lib;

const WEB = process.env.WEB_URL;
const CLINIC = process.env.CLINIC_URL;
const PACK = { ar: 'ar-TN', fr: 'fr-TN', en: 'en' };
// Synthetic tenants of the staff realm: a clinic, and the supervising authority the bridge is configured with (Q7-6).
const CLINIC_TENANT = 'c1a1c000-0000-4000-8000-000000000071';
const SUPERVISOR_TENANT = '7a1d0000-0000-4000-8000-000000000007';
const KARIM = 'PR-99000101';
const LEILA = 'PR-99000102';
const SAMI = 'PR-99000103'; // licence suspended in the synthetic register
const J6_PATIENT = '99000001';
const BG_PATIENT = '99000004';
const JUSTIFICATION = 'Unconscious patient brought in by ambulance, no relative present (synthetic test)';
const STEP_UP = Number(process.env.STEP_UP_MAX_AGE_SECONDS || 30);
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(process.env.REPO_DIR, 'apps', 'directory')] }), 'utf8');
const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);
const attr = (page, sel, name) => page.locator(sel).first().getAttribute(name).catch(() => null);
const text = (page, sel) => page.locator(sel).first().innerText().catch(() => '');

/** The apps' callbacks registered on their clients (deployment settings, like the production URLs). */
async function registerApps() {
  const add = async (realm, clientId, uri) => {
    const c = (await admin('GET', `${realm}/clients?clientId=${clientId}`))[0];
    await admin('PUT', `${realm}/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, uri])] });
  };
  await add('civora-citizens', 'civora-web', `${WEB}/auth/callback`);
  await add('civora-citizens', 'civora-health-web', `${WEB}/auth/health/callback`);
  await add('civora-staff', 'civora-clinic', `${CLINIC}/auth/callback`);
}

/** A staff account made by the cell operator (attributes and realm roles), activated with a security key first. */
async function staff(browser, kind, attributes, roles) {
  const email = `health.${kind}.${tag()}@example.invalid`;
  const id = await admin('POST', 'civora-staff/users', { username: email, email, enabled: true, attributes });
  for (const r of roles) await admin('POST', `civora-staff/users/${id}/role-mappings/realm`, [await admin('GET', `civora-staff/roles/${r}`)]);
  await admin('PUT', `civora-staff/users/${id}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
    ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
  const x = await newContext(browser, 'fr');
  await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  return { email, password: act.password, seen: act.seen, x };
}

/** Answers Keycloak's sign-in pages (password, authenticator app code, security key) until the browser leaves them. */
async function keycloak(page, who, ms = 30000) {
  const until = Date.now() + ms;
  const done = new Set();
  while (Date.now() < until && page.url().startsWith(KC)) {
    if (!done.has('password') && await visible(page, '#password')) {
      if (await visible(page, '#username')) await page.locator('#username').fill(who.email);
      await page.locator('#password').fill(who.password);
      done.add('password');
      await submit(page);
    } else if (!done.has('otp') && who.secret && await visible(page, '#otp')) {
      await page.locator('#otp').fill(await freshTotp(who.secret));
      done.add('otp');
      await submit(page);
    } else if (!done.has('key') && await visible(page, '#authenticateWebAuthnButton')) {
      done.add('key');
      await page.locator('#authenticateWebAuthnButton').click();
    } else await sleep(250);
  }
  return !page.url().startsWith(KC);
}

/** Opens a page of one of the apps; signs in on Keycloak's pages when sent there; waits for `ready`. */
async function open(who, url, ready) {
  const { page } = who.x;
  const res = await page.goto(url);
  await waitFor(async () => page.url().startsWith(KC) || (await visible(page, ready)), 8000);
  if (page.url().startsWith(KC)) await keycloak(page, who);
  return (await waitFor(() => visible(page, ready), 20000)) ? (res ?? true) : null;
}

/** A citizen registered through the core, with an authenticator app, signed in to the citizen web app. */
async function citizen(browser, lang) {
  const email = `health.${lang}.${tag()}@example.invalid`;
  await core(undefined, '/v1/registrations', json('POST', { email, locale: PACK[lang] }));
  const x = await newContext(browser, lang);
  const act = await activate(x.page, (await activationMail(email)).link);
  const who = { email, password: act.password, secret: act.secret, x, lang };
  await x.page.goto(`${WEB}/${lang}`);
  await x.page.locator('[data-testid=sign-in]').first().click();
  await waitFor(() => x.page.url().startsWith(KC), 10000);
  await keycloak(x.page, who);
  who.signedInAt = Date.now();
  who.ok = await waitFor(() => visible(x.page, '[data-testid=sign-out]'), 15000);
  return who;
}

/**
 * Submits a form of the page (server action, post/redirect/get) and returns the notice it leads to. The notice of an
 * earlier action is taken out of the address first, so only the answer to this submission counts (it may be the same).
 */
async function send(page, button, ms = 20000) {
  await page.evaluate(() => {
    const u = new URL(location.href);
    if (u.searchParams.has('notice')) { u.searchParams.delete('notice'); history.replaceState(history.state, '', u.pathname + u.search); }
  });
  await Promise.all([page.waitForURL((u) => u.searchParams.has('notice'), { timeout: ms }).catch(() => undefined), page.locator(button).click()]);
  return waitFor(async () => (new URL(page.url()).searchParams.has('notice') ? notice(page) : null), 10000);
}

/**
 * Sends a consent change from the patient's page; when the bridge asks for a recent sign-in, follows the step-up link,
 * signs in again (password and authenticator app) and sends it once more. Returns the final notice and whether step-up was asked.
 */
async function withStepUp(who, fill, button) {
  const { page } = who.x;
  let stepUp = false;
  for (let i = 0; i < 2; i++) {
    await fill();
    const n = await send(page, button);
    if (n !== 'healthStepUp' || i === 1) return { notice: n, stepUp };
    stepUp = true;
    await Promise.all([page.waitForURL((u) => u.href.startsWith(KC), { timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=health-step-up]').click()]);
    await keycloak(page, who);
    who.signedInAt = Date.now();
    await waitFor(() => visible(page, '[data-testid=health]'), 15000);
  }
  return { notice: null, stepUp };
}

/** Links the citizen's account to a synthetic record from the health page. */
async function link(who, nid) {
  const ready = await open(who, `${WEB}/${who.lang}/health`, '[data-testid=health-link-form], [data-testid=health-consents-empty], [data-testid=health-consents]');
  if (!ready || !(await visible(who.x.page, '[data-testid=health-link-form]'))) return null;
  await who.x.page.locator('#nationalId').fill(nid);
  return send(who.x.page, '[data-testid=health-link]');
}

/** A synthetic identity at the SIMULATED national eID (sim-national-eid realm): a national number, substantial level. */
async function eidIdentity(nid) {
  const u = { username: `eid.health.${tag()}`, password: pw() };
  await admin('POST', 'sim-national-eid/users', { username: u.username, enabled: true, attributes: { national_id: [nid], loa: ['substantial'] },
    credentials: [{ type: 'password', value: u.password, temporary: false }] });
  return u;
}

/**
 * Links the citizen's account through the SIMULATED national eID (finding PR-1): the button on the health page, the
 * sign-in at the eID (always asked again, prompt=login), back to the health page. Returns the notice and the eID page's language.
 */
async function eidLink(who, eidUser) {
  const { page } = who.x;
  const ready = await open(who, `${WEB}/${who.lang}/health`, '[data-testid=health-eid-link-form], [data-testid=health-consents-empty], [data-testid=health-consents]');
  if (!ready || !(await visible(page, '[data-testid=health-eid-link-form]'))) return { notice: null, eidLang: null };
  await Promise.all([page.waitForURL((u) => u.href.startsWith(KC), { timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=health-eid-link]').click()]);
  await waitFor(() => visible(page, '#username'), 10000);
  const eidLang = (await pageLanguage(page)).lang;
  await page.locator('#username').fill(eidUser.username);
  await page.locator('#password').fill(eidUser.password);
  await Promise.all([page.waitForURL((u) => u.href.startsWith(WEB) && u.searchParams.has('notice'), { timeout: 20000 }).catch(() => undefined), submit(page)]);
  return { notice: await waitFor(() => notice(page), 10000), eidLang };
}

/** The clinic's first step of an emergency access (finding PR-2): the patient looked up by their synthetic number. */
async function lookUp(who, nid) {
  const { page } = who.x;
  if (!(await visible(page, '[data-testid=clinic-identity-form]'))) await open(who, `${CLINIC}/${who.lang}/clinic`, '[data-testid=clinic-identity-form]');
  await page.locator('[data-testid=clinic-identity-form] #nationalId').fill(nid);
  return send(page, '[data-testid=clinic-identity-check]');
}

/** The consent form: a licence number, kinds of record, a duration. */
const grantForm = (who, licence, types, hours = '24') => async () => {
  const { page } = who.x;
  if (!(await visible(page, '[data-testid=health-grant-form]'))) await open(who, `${WEB}/${who.lang}/health`, '[data-testid=health-grant-form]');
  await page.locator('#practitionerId').fill(licence);
  for (const t of types) await page.locator(`[data-testid=grant-type-${t}]`).check();
  await page.locator('#hours').selectOption(hours);
};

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

/** The record lines the clinic page shows for a kind of record. */
const lines = (page, type) => page.locator(`[data-testid=clinic-type-${type}] li`).allInnerTexts().catch(() => []);

(async () => {
  await lib.refreshAdmin();
  await registerApps();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const csp = [];
  const watch = (x) => x.page.on('console', (msg) => { if (/Content Security Policy/i.test(msg.text())) csp.push(`${x.page.url()}: ${msg.text()}`); });
  const a11y = [];
  const L1 = LOCALES[0];
  const L2 = LOCALES[1] ?? LOCALES[0];
  try {
    stamp('the cell operator: two clinicians of a synthetic clinic and a member of the supervising authority, security key first');
    const karim = await staff(browser, 'karim', { tenant_id: [CLINIC_TENANT], practitioner_id: [KARIM] }, ['clinician']);
    const leila = await staff(browser, 'leila', { tenant_id: [CLINIC_TENANT], practitioner_id: [LEILA] }, ['clinician']);
    const sup = await staff(browser, 'supervisor', { tenant_id: [SUPERVISOR_TENANT] }, ['health-supervisor']);
    check('two clinicians and a supervisor enrolled a security key before a password',
      [karim, leila, sup].every((m) => m.seen.join('>') === 'SECURITY-KEY>PASSWORD'), [karim, leila, sup].map((m) => m.seen.join('>')).join(' / '));
    for (const m of [karim, leila, sup]) watch(m.x);

    // ------------------------------------------------------------------------------------------------ J6 (consent)
    stamp(`[${L1}] J6: a citizen links record ${J6_PATIENT} through the SIMULATED national eID and gives Dr Karim access to allergies and prescriptions`);
    const amira = await citizen(browser, L1);
    watch(amira.x);
    check(`[${L1}] the citizen is signed in to the web app (password and authenticator app)`, amira.ok);
    const amiraEid = await eidIdentity(J6_PATIENT);
    const linked = await eidLink(amira, amiraEid);
    let n = linked.notice;
    check(`[${L1}] the health area signs in to the health client silently; the eID asks for a sign-in in ${L1}; the account is linked through the eID (healthEidLinked)`,
      n === 'healthEidLinked' && linked.eidLang === L1, JSON.stringify(linked));
    check(`[${L1}] the health page says how the account is linked (national eID, simulated)`, (await attr(amira.x.page, '[data-testid=health-link-method]', 'data-method')) === 'eid-simulated');
    check(`[${L1}] no consent yet`, await visible(amira.x.page, '[data-testid=health-consents-empty]'));
    check(`[${L1}] the health page says it is a prototype on synthetic data, not a health service (P7-RISK)`, await visible(amira.x.page, '[data-testid=health-synthetic]'));
    check(`[${L1}] the consent form links the health privacy notice, marked as a draft not in force (finding PR-3)`, (await visible(amira.x.page, '[data-testid=health-grant-form] [data-testid=health-privacy-link]'))
      && !!(await open(amira, `${WEB}/${L1}/health/privacy`, '[data-testid=health-privacy-draft]')) && (await visible(amira.x.page, '[data-testid=health-privacy-basis]')));
    await open(amira, `${WEB}/${L1}/health`, '[data-testid=health-consents-empty]');
    const wait = amira.signedInAt + (STEP_UP + 2) * 1000 - Date.now();
    if (wait > 0) { info(`waiting ${Math.ceil(wait / 1000)} s so that the sign-in is older than the step-up limit (${STEP_UP} s)`); await sleep(wait); }
    let r = await withStepUp(amira, grantForm(amira, KARIM, ['AllergyIntolerance', 'MedicationRequest']), '[data-testid=health-grant]');
    check(`[${L1}] a consent needs a recent sign-in: step-up asked, signed in again, consent given (healthGranted)`, r.stepUp && r.notice === 'healthGranted', JSON.stringify(r));
    const code = (await text(amira.x.page, '[data-testid=patient-code]')).trim();
    check(`[${L1}] the code for the clinician is shown once (10 characters, no 0/O/1/I)`, /^[A-HJ-NP-Z2-9]{10}$/.test(code), code);
    check(`[${L1}] the consent is listed as active, for ${KARIM}`, (await attr(amira.x.page, `[data-testid=consent-${KARIM}]`, 'data-status')) === 'active');
    await amira.x.page.reload();
    check(`[${L1}] the code box is not shown again on reload (never in a URL)`, !(await visible(amira.x.page, '[data-testid=health-code-box]')) && !amira.x.page.url().includes(code));
    check(`[${L1}] the code is nowhere on the page after reload: not listed, kept only as a keyed hash (PR-6)`, !(await amira.x.page.content()).includes(code));
    r = await withStepUp(amira, grantForm(amira, SAMI, ['AllergyIntolerance']), '[data-testid=health-grant]');
    check(`[${L1}] a consent to a clinician whose licence is suspended is refused (healthLicenceInactive)`, r.notice === 'healthLicenceInactive', JSON.stringify(r));

    stamp(`[${L1}] J6: Dr Karim asks for access in the clinic app with the code and reads what the consent names`);
    check(`[${L1}] the clinician signs in to the clinic app (password and security key)`, !!(await open(karim, `${CLINIC}/${L1}/clinic`, '[data-testid=clinic-request-form]')));
    check(`[${L1}] the clinic app says it is a prototype on synthetic data, not a health service (P7-RISK)`, await visible(karim.x.page, '[data-testid=clinic-synthetic]'));
    await karim.x.page.locator('#patientCode').fill('abc');
    n = await send(karim.x.page, '[data-testid=clinic-request]');
    check(`[${L1}] a code of the wrong form is refused before the bridge (clinicInvalidCode)`, n === 'clinicInvalidCode', String(n));
    // Another clinician with this patient's code: the code is bound to the clinician the patient named.
    check(`[${L1}] Dr Leila signs in to the clinic app`, !!(await open(leila, `${CLINIC}/${L1}/clinic`, '[data-testid=clinic-request-form]')));
    await leila.x.page.locator('#patientCode').fill(code);
    n = await send(leila.x.page, '[data-testid=clinic-request]');
    check(`[${L1}] the patient's code is refused to another clinician (clinicNoConsent), no record shown`, n === 'clinicNoConsent' && !(await visible(leila.x.page, '[data-testid=clinic-record]')), String(n));
    await karim.x.page.locator('#patientCode').fill(code);
    n = await send(karim.x.page, '[data-testid=clinic-request]');
    check(`[${L1}] access granted with the code (clinicAccessGranted), purpose TREAT`, n === 'clinicAccessGranted' && (await attr(karim.x.page, '[data-testid=clinic-record]', 'data-purpose')) === 'TREAT', String(n));
    const allergies = (await lines(karim.x.page, 'AllergyIntolerance')).join(' | ');
    const meds = (await lines(karim.x.page, 'MedicationRequest')).join(' | ');
    check(`[${L1}] the clinician sees the allergies (penicillin, peanut)`, /penicillin/i.test(allergies) && /peanut/i.test(allergies), allergies);
    check(`[${L1}] and the prescriptions (metformin, amlodipine)`, /metformin/i.test(meds) && /amlodipine/i.test(meds), meds);
    check(`[${L1}] and nothing the consent does not name (no conditions)`, !(await visible(karim.x.page, '[data-testid=clinic-type-Condition]'))
      && !/Diabetes|Hypertensive/i.test(await text(karim.x.page, '[data-testid=clinic-record]')));

    stamp(`[${L1}] J6: the citizen sees the notice and the reads in the access log, then withdraws the consent`);
    await open(amira, `${WEB}/${L1}/health`, '[data-testid=health-consents]');
    const kinds = await amira.x.page.locator('[data-testid=health-notices] li').evaluateAll((ls) => ls.map((l) => l.getAttribute('data-kind')));
    check(`[${L1}] the citizen is told of the access (notice access-granted)`, kinds.includes('access-granted'), kinds.join(','));
    await open(amira, `${WEB}/${L1}/health/access-log`, '[data-testid=health-access-log]');
    const rows = await amira.x.page.locator('[data-testid=health-log-entries] tbody tr').evaluateAll((trs) => trs.map((t) => `${t.getAttribute('data-action')}/${t.getAttribute('data-outcome')}/${t.getAttribute('data-actor')}/${t.getAttribute('data-type')}`));
    // The clinic reads each kind of record with a FHIR search by patient (logged as "search", with the kind and the count).
    check(`[${L1}] the access log shows the consent, the request, the reads of allergies and prescriptions by ${KARIM}, and the refusal to ${LEILA}`,
      rows.some((x) => x.startsWith('consent-granted/allowed/')) && rows.some((x) => x.startsWith(`access-requested/allowed/${KARIM}/`))
      && rows.includes(`search/allowed/${KARIM}/AllergyIntolerance`) && rows.includes(`search/allowed/${KARIM}/MedicationRequest`)
      && !rows.some((x) => x.startsWith(`search/allowed/${KARIM}/Condition`)) && rows.some((x) => x.includes(`/refused/${LEILA}/`)), rows.join(' '));
    check(`[${L1}] its hash chain is verified`, (await attr(amira.x.page, '[data-testid=health-log-chain]', 'data-verified')) === 'yes');
    await open(amira, `${WEB}/${L1}/health`, '[data-testid=health-consents]');
    r = await withStepUp(amira, async () => {
      if (!(await visible(amira.x.page, `[data-testid=revoke-${KARIM}]`))) await open(amira, `${WEB}/${L1}/health`, `[data-testid=revoke-${KARIM}]`);
    }, `[data-testid=revoke-${KARIM}]`);
    check(`[${L1}] the consent is withdrawn (healthRevoked) and listed as revoked`, r.notice === 'healthRevoked'
      && (await attr(amira.x.page, `[data-testid=consent-${KARIM}]`, 'data-status')) === 'revoked', JSON.stringify(r));
    await karim.x.page.goto(`${CLINIC}/${L1}/clinic`);
    n = await waitFor(() => notice(karim.x.page), 15000);
    check(`[${L1}] the clinic's next view says the access ended (clinicAccessEnded), no record shown`, n === 'clinicAccessEnded' && !(await visible(karim.x.page, '[data-testid=clinic-record]')), String(n));
    await karim.x.page.locator('#patientCode').fill(code);
    n = await send(karim.x.page, '[data-testid=clinic-request]');
    check(`[${L1}] the code is refused after the withdrawal`, n !== 'clinicAccessGranted' && !(await visible(karim.x.page, '[data-testid=clinic-record]')), String(n));

    // ----------------------------------------------------------------------------------------------- break-glass
    stamp(`[${L2}] break-glass: another account proving the identity of ${J6_PATIENT} at the eID is refused; it links record ${BG_PATIENT} instead`);
    const hedi = await citizen(browser, L2);
    watch(hedi.x);
    n = (await eidLink(hedi, amiraEid)).notice;
    check(`[${L2}] a record already linked to another account is not linked again (healthLinkedElsewhere)`, n === 'healthLinkedElsewhere', String(n));
    await open(amira, `${WEB}/${L1}/health/access-log`, '[data-testid=health-log-entries]');
    const links = await amira.x.page.locator('[data-testid=health-log-entries] tr[data-action=account-linked]').evaluateAll((rs) => rs.map((r) => r.getAttribute('data-outcome')));
    check(`[${L1}] the first citizen's access log shows their link and the refused attempt of the other account`, links.includes('allowed') && links.includes('refused'), links.join(','));
    stamp(`[${L2}] break-glass: Dr Leila looks the patient up, confirms, and opens an emergency access with a justification`);
    n = await link(hedi, BG_PATIENT);
    check(`[${L2}] the second citizen links the synthetic record ${BG_PATIENT} (healthLinked)`, n === 'healthLinked', String(n));
    check(`[${L2}] no emergency access yet`, await visible(hedi.x.page, '[data-testid=health-emergencies-empty]'));
    await open(leila, `${CLINIC}/${L2}/clinic`, '[data-testid=clinic-identity-form]');
    check(`[${L2}] the emergency form asks for the patient first: no justification before a look-up`, !(await visible(leila.x.page, '[data-testid=clinic-emergency-form]')));
    n = await lookUp(leila, '99000005');
    const other = await text(leila.x.page, '[data-testid=clinic-identity-name]');
    check(`[${L2}] the look-up shows the name and year of birth of the patient found (clinicIdentityShown), and nothing of the record`,
      n === 'clinicIdentityShown' && /Nour/.test(other) && (await text(leila.x.page, '[data-testid=clinic-identity-birth-year]')).trim() === '2001'
      && !(await visible(leila.x.page, '[data-testid=clinic-record]')), `${n} ${other}`);
    n = await send(leila.x.page, '[data-testid=clinic-identity-cancel]');
    check(`[${L2}] not the patient in her care: cancelled, nothing opened (clinicIdentityCancelled)`, n === 'clinicIdentityCancelled'
      && (await visible(leila.x.page, '[data-testid=clinic-identity-form]')) && !(await visible(leila.x.page, '[data-testid=clinic-record]')), String(n));
    n = await lookUp(leila, BG_PATIENT);
    const lookedUpAt = Date.now();
    check(`[${L2}] the right patient: Hedi, born 1962`, n === 'clinicIdentityShown' && /Hedi/.test(await text(leila.x.page, '[data-testid=clinic-identity-name]'))
      && (await text(leila.x.page, '[data-testid=clinic-identity-birth-year]')).trim() === '1962', String(n));
    a11y.push(...await audit(leila.x.page, `${L2} clinic patient confirmation`));
    await leila.x.page.locator('#justification').fill('too short');
    await leila.x.page.locator('[data-testid=clinic-emergency-form]').evaluate((f) => { f.noValidate = true; });
    n = await send(leila.x.page, '[data-testid=clinic-emergency]');
    check(`[${L2}] a justification under 20 characters is refused by the server (clinicJustification); the confirmed patient is kept`,
      n === 'clinicJustification' && (await visible(leila.x.page, '[data-testid=clinic-identity]')), String(n));
    await leila.x.page.locator('#justification').fill(JUSTIFICATION);
    // ASVS V2.4.2: the bridge refuses an emergency access sooner than 3 s after the look-up (a person reads first).
    await sleep(Math.max(0, lookedUpAt + 3500 - Date.now()));
    n = await send(leila.x.page, '[data-testid=clinic-emergency]');
    check(`[${L2}] emergency access opened (clinicEmergencyOpened), purpose ETREAT, review date shown`, n === 'clinicEmergencyOpened'
      && (await attr(leila.x.page, '[data-testid=clinic-record]', 'data-purpose')) === 'ETREAT' && (await visible(leila.x.page, '[data-testid=clinic-record] [role=note]')), String(n));
    const dataset = await text(leila.x.page, '[data-testid=clinic-record]');
    check(`[${L2}] the emergency dataset: the allergy (peanut), the medicine (amlodipine), the active condition (hypertension)`,
      /peanut/i.test(dataset) && /amlodipine/i.test(dataset) && /Hypertensive/i.test(dataset), dataset.replace(/\s+/g, ' ').slice(0, 300));
    check(`[${L2}] and only this patient's record (nothing of ${J6_PATIENT}: no penicillin, no metformin)`, !/penicillin|metformin/i.test(dataset));

    stamp(`[${L2}] break-glass: the citizen is told at once; the supervising authority reviews it`);
    await open(hedi, `${WEB}/${L2}/health`, '[data-testid=health-emergencies]');
    const hkinds = await hedi.x.page.locator('[data-testid=health-notices] li').evaluateAll((ls) => ls.map((l) => l.getAttribute('data-kind')));
    check(`[${L2}] the citizen has a notice of the emergency access`, hkinds.includes('emergency-access'), hkinds.join(','));
    check(`[${L2}] and sees who, the justification and that the review is pending`, (await attr(hedi.x.page, `[data-testid=emergency-${LEILA}]`, 'data-reviewed')) === 'no'
      && (await text(hedi.x.page, `[data-testid=emergency-${LEILA}]`)).includes(JUSTIFICATION));
    check(`[${L2}] Dr Karim is not a supervisor: the supervision page refuses him`, !!(await open(karim, `${CLINIC}/${L2}/clinic/supervision`, '[data-testid=supervision-forbidden]')));
    check(`[${L2}] the supervisor signs in to the supervision page`, !!(await open(sup, `${CLINIC}/${L2}/clinic/supervision`, '[data-testid=supervision-list]')));
    check(`[${L2}] the access log's hash chain and signed checkpoints are verified`, (await attr(sup.x.page, '[data-testid=supervision-integrity]', 'data-chain')) === 'ok'
      && (await attr(sup.x.page, '[data-testid=supervision-integrity]', 'data-checkpoints')) === 'ok');
    const item = sup.x.page.locator('[data-testid=supervision-list] > li', { hasText: LEILA }).filter({ hasText: JUSTIFICATION }).first();
    const itemId = ((await item.getAttribute('data-testid').catch(() => '')) || '').replace(/^review-/, '');
    check(`[${L2}] the emergency access is listed with its justification, to review`, /^[0-9a-f-]{36}$/.test(itemId), itemId);
    if (itemId) {
      await sup.x.page.locator(`#j-${itemId}`).check();
      n = await send(sup.x.page, `[data-testid=review-submit-${itemId}]`);
      check(`[${L2}] reviewed as justified (clinicReviewed)`, n === 'clinicReviewed', String(n));
    }
    await open(sup, `${CLINIC}/${L2}/clinic`, '[data-testid=clinic-identity-form]');
    n = await lookUp(sup, '99000005');
    check(`[${L2}] a supervisor cannot look a patient up for an emergency access (clinicNotClinician)`, n === 'clinicNotClinician' && !(await visible(sup.x.page, '[data-testid=clinic-identity]')), String(n));
    await open(hedi, `${WEB}/${L2}/health`, `[data-testid=emergency-${LEILA}]`);
    const hkinds2 = await hedi.x.page.locator('[data-testid=health-notices] li').evaluateAll((ls) => ls.map((l) => l.getAttribute('data-kind')));
    await open(hedi, `${WEB}/${L2}/health/access-log`, '[data-testid=health-log-entries]');
    const shown = await hedi.x.page.locator('[data-testid=health-log-entries] tr[data-action=identity-shown]').evaluateAll((rs) => rs.map((r) => `${r.getAttribute('data-actor')}:${r.getAttribute('data-outcome')}`));
    check(`[${L2}] the patient's access log shows Dr Leila's look-up of their identity before the emergency access`, shown.includes(`${LEILA}:allowed`), shown.join(','));
    await open(hedi, `${WEB}/${L2}/health`, `[data-testid=emergency-${LEILA}]`);
    check(`[${L2}] the citizen sees the review (reviewed, notice review-done)`, (await attr(hedi.x.page, `[data-testid=emergency-${LEILA}]`, 'data-reviewed')) === 'yes' && hkinds2.includes('review-done'), hkinds2.join(','));

    // --------------------------------------------------------------------------------------- separation of the apps
    let res = await karim.x.page.goto(`${CLINIC}/${L1}/requests`);
    const res2 = await karim.x.page.goto(`${CLINIC}/${L1}/health`);
    check('the clinic app has no citizen pages (requests, health: 404)', res?.status() === 404 && res2?.status() === 404, `${res?.status()} ${res2?.status()}`);
    res = await amira.x.page.goto(`${WEB}/${L1}/clinic`);
    check('the citizen app has no clinic page (404)', res?.status() === 404, String(res?.status()));

    // ---------------------------------------------------------------------------------------------- accessibility
    stamp('axe-core (WCAG 2.2 A and AA) on the patient\'s pages, the clinic page with a record and the supervision page, in every language');
    await open(leila, `${CLINIC}/${L2}/clinic`, '[data-testid=clinic-record]');
    for (const lang of LOCALES) {
      if (await open(amira, `${WEB}/${lang}/health`, '[data-testid=health-consents]')) a11y.push(...await audit(amira.x.page, `${lang} health`));
      else a11y.push(`${lang} health: page not shown`);
      if (await open(amira, `${WEB}/${lang}/health/access-log`, '[data-testid=health-log-entries]')) a11y.push(...await audit(amira.x.page, `${lang} access log`));
      else a11y.push(`${lang} access log: page not shown`);
      if (await open(amira, `${WEB}/${lang}/health/privacy`, '[data-testid=health-privacy-draft]')) a11y.push(...await audit(amira.x.page, `${lang} privacy notice`));
      else a11y.push(`${lang} privacy notice: page not shown`);
      if (await open(hedi, `${WEB}/${lang}/health`, '[data-testid=health-emergencies]')) a11y.push(...await audit(hedi.x.page, `${lang} health (emergency)`));
      else a11y.push(`${lang} health (emergency): page not shown`);
      if (await open(leila, `${CLINIC}/${lang}/clinic`, '[data-testid=clinic-record]')) a11y.push(...await audit(leila.x.page, `${lang} clinic`));
      else a11y.push(`${lang} clinic: page not shown`);
      if (await open(sup, `${CLINIC}/${lang}/clinic/supervision?filter=all`, '[data-testid=supervision-list]')) a11y.push(...await audit(sup.x.page, `${lang} supervision`));
      else a11y.push(`${lang} supervision: page not shown`);
    }

    // ------------------------------------------------------------------------- finding R-3: removing a wrong link
    stamp(`[${L2}] R-3: the supervising authority removes the link of record ${BG_PATIENT}; the patient links again and sees why`);
    await open(sup, `${CLINIC}/${L2}/clinic/supervision`, '[data-testid=link-removal-form]');
    await sup.x.page.locator('#unlink-patient').fill(`sim-${BG_PATIENT}`);
    await sup.x.page.locator('#unlink-reason').selectOption('wrong-person');
    await sup.x.page.locator('#unlink-note').fill('too short');
    await sup.x.page.locator('[data-testid=link-removal-form]').evaluate((f) => { f.noValidate = true; });
    n = await send(sup.x.page, '[data-testid=link-removal-submit]');
    check(`[${L2}] a removal without a note of 10 characters is refused (clinicLinkNoteRequired)`, n === 'clinicLinkNoteRequired', String(n));
    await sup.x.page.locator('#unlink-patient').fill(`sim-${BG_PATIENT}`);
    await sup.x.page.locator('#unlink-reason').selectOption('wrong-person');
    await sup.x.page.locator('#unlink-note').fill('Journey test: the account was linked to the wrong person.');
    n = await send(sup.x.page, '[data-testid=link-removal-submit]');
    check(`[${L2}] the link is removed (clinicLinkRemoved) and listed with its reason`, n === 'clinicLinkRemoved'
      && (await visible(sup.x.page, '[data-testid=link-removals] li[data-reason=wrong-person]')), String(n));
    a11y.push(...await audit(sup.x.page, `${L2} supervision with a removed link`));
    await sup.x.page.locator('#unlink-patient').fill(`sim-${BG_PATIENT}`);
    await sup.x.page.locator('#unlink-note').fill('Journey test: the same record a second time.');
    n = await send(sup.x.page, '[data-testid=link-removal-submit]');
    check(`[${L2}] a record no longer linked cannot be unlinked again (clinicNotLinked)`, n === 'clinicNotLinked', String(n));
    check(`[${L2}] the account no longer reaches the record: the health page offers to link it again`,
      !!(await open(hedi, `${WEB}/${L2}/health`, '[data-testid=health-link-form]')) && !(await visible(hedi.x.page, '[data-testid=health-emergencies]')));
    n = await link(hedi, BG_PATIENT);
    check(`[${L2}] the right person links the record again (healthLinked)`, n === 'healthLinked', String(n));
    const hkinds3 = await hedi.x.page.locator('[data-testid=health-notices] li').evaluateAll((ls) => ls.map((l) => l.getAttribute('data-kind')));
    check(`[${L2}] and is told the earlier link was removed (notice link-removed)`, hkinds3.includes('link-removed'), hkinds3.join(','));
    await open(hedi, `${WEB}/${L2}/health/access-log`, '[data-testid=health-log-entries]');
    check(`[${L2}] the access log shows the removal by the supervising authority, with its reason`,
      await visible(hedi.x.page, '[data-testid=health-log-entries] tr[data-action=account-unlinked]'));
    check(`[${L2}] its hash chain is still verified`, (await attr(hedi.x.page, '[data-testid=health-log-chain]', 'data-verified')) === 'yes');

    // ------------------------------------------------------------- loss drill (P11-T4): the health key service goes away
    const KEYS = 'civora-health-health-openbao-1';
    stamp(`[${L2}] loss drill: a consent and an emergency access are open; then the health key service hangs, and is stopped`);
    r = await withStepUp(hedi, grantForm(hedi, KARIM, ['AllergyIntolerance']), '[data-testid=health-grant]');
    check(`[${L2}] before the loss: a consent for Dr Karim`, r.notice === 'healthGranted', JSON.stringify(r));
    await open(leila, `${CLINIC}/${L2}/clinic`, '[data-testid=clinic-identity-form]');
    if (await visible(leila.x.page, '[data-testid=clinic-close]')) await send(leila.x.page, '[data-testid=clinic-close]');
    await lookUp(leila, BG_PATIENT);
    await leila.x.page.locator('#justification').fill(JUSTIFICATION);
    await sleep(3500);
    n = await send(leila.x.page, '[data-testid=clinic-emergency]');
    check(`[${L2}] before the loss: an emergency access is open and its record is read`, n === 'clinicEmergencyOpened' && /peanut/i.test(await text(leila.x.page, '[data-testid=clinic-record]')), String(n));
    const consentsOf = async () => hedi.x.page.locator('[data-testid^=consent-]').count();
    await open(hedi, `${WEB}/${L2}/health`, '[data-testid=health-consents]');
    const before = await consentsOf();
    // Hanging first (paused: connected, never an answer): every page is opened while it lasts. Then stopped.
    loss.docker('pause', KEYS);
    try {
      // The bridge keeps the public keys for 60 s: the drill waits until it has to ask for them again.
      await sleep(62000);
      await withStepUp(hedi, grantForm(hedi, LEILA, ['AllergyIntolerance']), '[data-testid=health-grant]');
      const refused = async (how) => {
        await grantForm(hedi, LEILA, ['AllergyIntolerance'])();
        const asked = await loss.timed(() => send(hedi.x.page, '[data-testid=health-grant]'));
        check(`[${L2}] key service ${how}: a new consent is refused with "not available now" (healthUnavailable) in ${loss.seconds(loss.GONE_MS)}`, asked.value === 'healthUnavailable' && asked.ms < loss.GONE_MS, `${asked.value} ${asked.ms} ms`);
      };
      await sleep(5500); // and until the bridge asks the key service again: the longest wait, not the shortest
      await refused('hanging');
      await open(hedi, `${WEB}/${L2}/health`, '[data-testid=health-consents]');
      check(`[${L2}] key service hanging: no consent was half made`, (await consentsOf()) === before, String(await consentsOf()));
      const clinic = await loss.timed(async () => { await leila.x.page.goto(`${CLINIC}/${L2}/clinic`); return waitFor(() => visible(leila.x.page, '[data-testid=clinic]'), 20000); });
      check(`[${L2}] key service hanging: the clinic page says the record is not available now, and keeps the emergency access (it has not ended), in ${loss.seconds(loss.GONE_MS)}`,
        await visible(leila.x.page, '[data-testid=clinic-record-unavailable]') && !(await visible(leila.x.page, '[data-notice=clinicAccessEnded]')) && clinic.ms < loss.GONE_MS, `${clinic.ms} ms`);
      await sup.x.page.goto(`${CLINIC}/${L2}/clinic/supervision`);
      await waitFor(() => visible(sup.x.page, '[data-testid=supervision]'), 20000);
      check(`[${L2}] key service hanging: the supervising authority reads that the access log cannot be checked now, not that it was altered`,
        await visible(sup.x.page, '[data-testid=supervision-integrity-unavailable]') && !(await visible(sup.x.page, '[data-testid=supervision-integrity]')));
      r = await withStepUp(hedi, async () => { if (!(await visible(hedi.x.page, `[data-testid=revoke-${KARIM}]`))) await open(hedi, `${WEB}/${L2}/health`, `[data-testid=revoke-${KARIM}]`); }, `[data-testid=revoke-${KARIM}]`);
      check(`[${L2}] key service hanging: the patient can still withdraw a consent, at once`, r.notice === 'healthRevoked', JSON.stringify(r));
      for (const lang of LOCALES) {
        await hedi.x.page.goto(`${WEB}/${lang}/health?notice=healthUnavailable`);
        check(`[${lang}] the page says it in ${lang}`, LANG[lang].script.test(await text(hedi.x.page, '[data-notice=healthUnavailable]')));
      }
      loss.docker('unpause', KEYS);
      loss.docker('stop', KEYS);
      await refused('gone');
    } finally {
      try { loss.docker('unpause', KEYS); } catch { /* not paused */ }
      loss.docker('start', KEYS);
    }
    const back = await waitFor(async () => {
      await leila.x.page.goto(`${CLINIC}/${L2}/clinic`);
      return /peanut/i.test(await text(leila.x.page, '[data-testid=clinic-record]'));
    }, 90000);
    check(`[${L2}] key service back: the same emergency access reads the record again, the bridge not restarted`, !!back);
    await sup.x.page.goto(`${CLINIC}/${L2}/clinic/supervision`);
    check(`[${L2}] key service back: the access log and its signed checkpoints are verified`, !!(await waitFor(() => visible(sup.x.page, '[data-testid=supervision-integrity][data-chain=ok][data-checkpoints=ok]'), 30000)));
    r = await withStepUp(hedi, grantForm(hedi, KARIM, ['AllergyIntolerance']), '[data-testid=health-grant]');
    check(`[${L2}] key service back: a consent can be given again`, r.notice === 'healthGranted', JSON.stringify(r));

    check(`axe-core: no WCAG 2.2 A/AA violation on the health pages in ${LOCALES.join(', ')}`, a11y.length === 0, a11y.slice(0, 8).join('\n       '));
    check('no Content Security Policy violation in the browser console', csp.length === 0, csp.slice(0, 3).join('\n       '));
  } catch (e) {
    check('health journeys ran to the end', false, e.stack);
  } finally {
    await browser.close();
  }
  process.exit(lib.failures() ? 1 : 0);
})();
