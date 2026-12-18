'use strict';
/**
 * Phase 9 week 3 (P9-T1; doc phase-9/06): journey J3 end to end in Chromium, "Hédi gets reimbursed, with help from his
 * daughter" (Phase 0 doc 07), on synthetic people and the SIMULATED fund only, against the real realms, the core and the
 * web app deployed twice (citizen and Workspace).
 *   1. At a counter, an agent of the synthetic institution (staff realm, role mandate-agent, security key, recent
 *      sign-in) checks Hédi's identity document and the PROPOSED anti-abuse statements (PV-7, Q9-8), and sets up a
 *      mandate for his daughter: claims (view and follow) and appointments, for 12 months. Other names give "no match"
 *      and nothing is created. Hédi is told at once by SMS (simulated) and e-mail, in Arabic.
 *   2. His daughter accepts it in the app with the printed code, acts on his behalf (the banner), follows his claim at
 *      the SIMULATED fund with the reference and check code he was given, and sees its timeline.
 *   3. The fund's signed callbacks: "action needed", then "paid". Hédi is told by SMS, e-mail and the inbox in Arabic;
 *      his daughter by e-mail and the inbox in French, never by SMS (PV-11, PV-12). The claim page shows each.
 *   4. Hédi's mandate log shows it was set up at a counter, accepted, and each use by his daughter. He revokes it; his
 *      daughter can no longer see the claim.
 *   Week 4 (doc phase-9/07; PROPOSED rules PV-16..PV-20):
 *   5. A second mandate is set up at the counter and, before his daughter accepts it, Hédi revokes it at the counter
 *      with his identity document (other names: "no match", nothing revoked). He is told by SMS and e-mail; his log
 *      shows "revoked at a counter"; a second request finds nothing open.
 *   6. At the counter, Hédi is given a guardianship mandate for a synthetic grandchild (the child's document and birth
 *      date, the court decision naming him checked): active at once, until the child turns 18. He is told by SMS and
 *      e-mail; his mandates page shows it as guardianship. The same child and guardian again gives "already exists".
 *   axe-core (WCAG 2.2 A and AA) on every page; no Content Security Policy violation. The document numbers are written
 *   to J3_MARKER_OUT, one a line, so that run.sh can check they are in neither the database nor the logs.
 * Run by run.sh (WEB_URL, WORKSPACE_URL, KC_URL, CORE_URL, MAIL_URL, KC_ADMIN_PASSWORD, REPO_DIR, STATUS_FEED_SIM_SECRET).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const { KC, WS_CB, TENANT, LANG, check, info, stamp, sleep, admin, activationMail, newContext, addAuthenticator, waitFor, visible, submit,
  activate, tag, freshTotp, core } = lib;

const WEB = process.env.WEB_URL;
const WS = process.env.WORKSPACE_URL;
const SECRET = Buffer.from(process.env.STATUS_FEED_SIM_SECRET || '', 'utf8');
const PACK = { ar: 'ar-TN', fr: 'fr-TN', en: 'en' };
const DAY = 86_400_000;
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(process.env.REPO_DIR, 'apps', 'directory')] }), 'utf8');
const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);
const attr = (page, sel, name) => page.locator(sel).first().getAttribute(name).catch(() => null);
const smsBox = (phone) => `sms.${phone.replace(/\D/g, '')}@sms.civora-cell.invalid`;

/**
 * The SIMULATED fund's arithmetic (simulated-fund.adapter.ts), from the secret this run gave the core: what the fund
 * "printed" for Hédi (the check code), the claim's path, the handle the core keeps, and a signed callback. A real fund
 * gives the person their reference and code; none is connected (S-01 to S-03).
 */
const fund = {
  digest: (kind, ref) => crypto.createHmac('sha256', SECRET).update(`${kind}:${ref}`).digest(),
  check: (ref) => String(fund.digest('check', ref).readUInt32BE(0) % 1_000_000).padStart(6, '0'),
  /** A reference whose path is "received, under review" and never ends: the callbacks then tell the rest. */
  reference() {
    for (;;) {
      const ref = `SIM-${crypto.randomBytes(6).toString('base64url').toUpperCase().replace(/[^A-Z0-9]/g, '7').slice(0, 8)}`;
      if (/^SIM-[A-Z0-9]{8}$/.test(ref) && fund.digest('claim', ref)[0] % 4 === 3) return ref;
    }
  },
  handle(ref, at = Date.now()) {
    const day = Math.floor(at / DAY).toString(36);
    return `${ref}.${day}.${fund.digest('handle', `${ref}.${day}`).subarray(0, 16).toString('base64url')}`;
  },
  /** POSTs a callback signed as the simulated fund signs (x-sim-fund-signature: t=<s>,v1=<HMAC of "t.body">). */
  async callback(handle, state) {
    const key = crypto.createHmac('sha256', SECRET).update('simulated-fund callback key').digest();
    const body = JSON.stringify({ eventId: `j3-${crypto.randomUUID()}`, fund: 'sim-fund', handle, state });
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', key).update(`${t}.`).update(body).digest('hex');
    return core(undefined, '/v1/webhooks/status-feed/simulated-fund', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sim-fund-signature': `t=${t},v1=${sig}` }, body });
  },
};

async function registerApps() {
  const s = (await admin('GET', 'civora-staff/clients?clientId=civora-staff-web'))[0];
  await admin('PUT', `civora-staff/clients/${s.id}`, { ...s, redirectUris: [...new Set([...s.redirectUris, `${WS}/auth/callback`])] });
  const c = (await admin('GET', 'civora-citizens/clients?clientId=civora-web'))[0];
  await admin('PUT', `civora-citizens/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, `${WEB}/auth/callback`])] });
}

/** axe-core on the page as it is now; returns the violations as lines (see workspace.cjs). */
async function audit(page, label) {
  await page.waitForFunction(() => document.title.trim() !== '', null, { timeout: 5000 }).catch(() => undefined);
  await page.evaluate(AXE);
  const r = await page.evaluate(async (tags) => globalThis.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'passes'], preload: false }), TAGS);
  const out = r.violations.map((v) => `${label}: ${v.id} (${v.impact}) ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(', ')}`);
  if (r.passes.length < 10) out.push(`${label}: axe ran only ${r.passes.length} checks`);
  return out;
}

/** The counter agent: a staff account of the synthetic institution, enrolled with a security key, then the Workspace. */
async function counterAgent(browser) {
  const email = `j3.agent.${tag()}@example.invalid`;
  const id = await admin('POST', 'civora-staff/users', { username: email, email, enabled: true, attributes: { tenant_id: [TENANT] } });
  await admin('POST', `civora-staff/users/${id}/role-mappings/realm`, [await admin('GET', 'civora-staff/roles/mandate-agent')]);
  await admin('PUT', `civora-staff/users/${id}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
    ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
  const x = await newContext(browser, 'ar');
  await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  return { email, password: act.password, x, seen: act.seen };
}

/** Opens a Workspace page; signs in on Keycloak's pages when asked (password, then the security key). */
async function staffOpen(m, p, ready) {
  await m.x.page.goto(`${WS}${p}`);
  if (m.x.page.url().startsWith(KC) || (await waitFor(() => m.x.page.url().startsWith(KC), 3000))) await staffKeycloak(m);
  return waitFor(() => visible(m.x.page, ready), 20000);
}
async function staffKeycloak(m) {
  const page = m.x.page;
  if (await waitFor(() => visible(page, '#password'), 10000)) {
    if (await visible(page, '#username')) await page.locator('#username').fill(m.email);
    await page.locator('#password').fill(m.password);
    await submit(page);
  }
  if (await waitFor(() => visible(page, '#authenticateWebAuthnButton'), 10000)) await page.locator('#authenticateWebAuthnButton').click();
  m.signedInAt = Date.now();
  return waitFor(() => page.url().startsWith(WS), 15000);
}

/** The counter form: fills and sends it; signs in again once when the core asks for a recent sign-in. */
async function counterMandate(m, lang, v) {
  const page = m.x.page;
  let stepUp = false;
  for (let i = 0; i < 2; i++) {
    await staffOpen(m, `/${lang}/workspace/counter-mandate`, '[data-testid=ws-counter-mandate-form]');
    await page.locator('[data-testid=ws-cm-email]').fill(v.email);
    await page.locator(`[data-testid=ws-cm-${v.documentType}]`).check();
    await page.locator('[data-testid=ws-cm-number]').fill(v.documentNumber);
    await page.locator('[data-testid=ws-cm-first]').fill(v.firstName);
    await page.locator('[data-testid=ws-cm-last]').fill(v.lastName);
    for (const s of v.scopes) await page.locator(`[data-testid=ws-counter-mandate-form] input[data-scope="${s}"]`).check();
    await page.locator('[data-testid=ws-cm-expires]').fill(v.expires);
    await page.locator('[data-testid=ws-cm-alone]').check();
    await page.locator('[data-testid=ws-cm-readback]').check();
    await Promise.all([page.waitForNavigation({ timeout: 20000 }).catch(() => undefined), page.locator('[data-testid=ws-cm-submit]').click()]);
    await waitFor(async () => !!(await notice(page)) || await visible(page, '[data-testid=ws-counter-mandate-created]'), 10000);
    const n = await notice(page);
    if (n !== 'stepUp' || i === 1) {
      const created = await visible(page, '[data-testid=ws-counter-mandate-created]');
      return {
        notice: n, stepUp, created,
        id: created ? (await page.locator('[data-testid=ws-counter-mandate-id]').innerText()).trim() : null,
        code: created ? (await page.locator('[data-testid=ws-counter-mandate-code]').innerText()).trim() : null,
        sms: await visible(page, '[data-testid=ws-counter-mandate-sms]'), email: await visible(page, '[data-testid=ws-counter-mandate-email]'),
      };
    }
    stepUp = true;
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=step-up]').click()]);
    await staffKeycloak(m);
  }
  return { notice: null, stepUp };
}

/**
 * A Workspace counter form (week 4): opens it, fills it with `fill(page)`, sends it, signs in again once when the core
 * asks for a recent sign-in. Returns the notice and whether `done` (the result block) is shown.
 */
async function counterForm(m, lang, p, form, submitSel, done, fill) {
  const page = m.x.page;
  let stepUp = false;
  for (let i = 0; i < 2; i++) {
    await staffOpen(m, `/${lang}/workspace/${p}`, `[data-testid=${form}]`);
    await fill(page);
    await Promise.all([page.waitForNavigation({ timeout: 20000 }).catch(() => undefined), page.locator(`[data-testid=${submitSel}]`).click()]);
    await waitFor(async () => !!(await notice(page)) || await visible(page, `[data-testid=${done}]`), 10000);
    const n = await notice(page);
    if (n !== 'stepUp' || i === 1) return { notice: n, stepUp, done: await visible(page, `[data-testid=${done}]`) };
    stepUp = true;
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator('[data-testid=step-up]').click()]);
    await staffKeycloak(m);
  }
  return { notice: null, stepUp, done: false };
}
async function counterRevoke(m, lang, v) {
  const res = await counterForm(m, lang, 'counter-revocation', 'ws-counter-revocation-form', 'ws-cr-submit', 'ws-counter-revoked', async (page) => {
    await page.locator('[data-testid=ws-cr-email]').fill(v.email);
    await page.locator(`[data-testid=ws-cr-${v.documentType}]`).check();
    await page.locator('[data-testid=ws-cr-number]').fill(v.documentNumber);
    await page.locator('[data-testid=ws-cr-first]').fill(v.firstName);
    await page.locator('[data-testid=ws-cr-last]').fill(v.lastName);
    if (v.mandateId) {
      await page.locator('[data-testid=ws-cr-one]').check();
      await page.locator('[data-testid=ws-cr-mandate]').fill(v.mandateId);
    } else await page.locator('[data-testid=ws-cr-all]').check();
  });
  const page = m.x.page;
  return { ...res, count: res.done ? Number(await attr(page, '[data-testid=ws-counter-revoked]', 'data-count')) : 0,
    sms: await visible(page, '[data-testid=ws-counter-revoked-sms]'), email: await visible(page, '[data-testid=ws-counter-revoked-email]') };
}
async function minorMandate(m, lang, v) {
  const res = await counterForm(m, lang, 'minor-mandate', 'ws-minor-mandate-form', 'ws-mm-submit', 'ws-minor-mandate-granted', async (page) => {
    await page.locator('[data-testid=ws-mm-email]').fill(v.email);
    await page.locator(`[data-testid=ws-mm-${v.documentType}]`).check();
    await page.locator('[data-testid=ws-mm-number]').fill(v.documentNumber);
    await page.locator('[data-testid=ws-mm-first]').fill(v.firstName);
    await page.locator('[data-testid=ws-mm-last]').fill(v.lastName);
    await page.locator(`[data-testid=ws-mm-${v.basis}]`).check();
    await page.locator('[data-testid=ws-mm-minor-number]').fill(v.minorNumber);
    await page.locator('[data-testid=ws-mm-minor-birth]').fill(v.minorBirth);
    for (const s of v.scopes) await page.locator(`[data-testid=ws-minor-mandate-form] input[data-scope="${s}"]`).check();
    await page.locator('[data-testid=ws-mm-link]').check();
  });
  const page = m.x.page;
  return { ...res, basis: res.done ? await attr(page, '[data-testid=ws-minor-mandate-granted]', 'data-basis') : null,
    id: res.done ? (await page.locator('[data-testid=ws-minor-mandate-id]').innerText()).trim() : null,
    sms: await visible(page, '[data-testid=ws-minor-mandate-sms]'), email: await visible(page, '[data-testid=ws-minor-mandate-email]') };
}

/** A citizen registered through the core, with an authenticator app, signed in to the citizen web app. */
async function citizen(browser, lang, who) {
  const email = `j3.${who}.${tag()}@example.invalid`;
  await core(undefined, '/v1/registrations', json('POST', { email, locale: PACK[lang] }));
  const x = await newContext(browser, lang);
  const act = await activate(x.page, (await activationMail(email)).link);
  const c = { email, password: act.password, secret: act.secret, x, lang };
  await citizenSignIn(c);
  return c;
}
async function citizenSignIn(who) {
  const page = who.x.page;
  await page.goto(`${WEB}/${who.lang}`);
  await page.locator('[data-testid=sign-in]').first().click();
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
  return waitFor(() => visible(page, '[data-testid=sign-out]'), 15000);
}
async function citizenOpen(who, p, ready) {
  await who.x.page.goto(`${WEB}${p}`);
  if (await visible(who.x.page, ready)) return true;
  if (who.x.page.url().startsWith(KC)) {
    await citizenSignIn(who);
    await who.x.page.goto(`${WEB}${p}`);
  }
  return waitFor(() => visible(who.x.page, ready), 15000);
}
async function send(page, button) {
  await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => undefined), page.locator(button).first().click()]);
  await waitFor(async () => !!(await notice(page)), 10000);
  return notice(page);
}
/** The newest mail to `to` matching `re` among those that arrived after `before` mails, or null. */
async function newMail(to, before, re, ms = 20000) {
  return lib.mailMatching(to, before, re, ms);
}
/** The inbox lists a message about the claim whose subject matches `re`. */
async function inboxHas(who, re) {
  if (!await citizenOpen(who, `/${who.lang}/notifications`, '[data-testid=inbox]')) return false;
  return waitFor(async () => {
    const items = await who.x.page.locator('[data-testid=inbox-item]').allInnerTexts().catch(() => []);
    if (items.some((t) => re.test(t))) return true;
    await who.x.page.reload();
    return false;
  }, 20000);
}

(async () => {
  if (SECRET.length < 32) throw new Error('STATUS_FEED_SIM_SECRET (the simulated fund\'s secret given to the core) is needed');
  await lib.refreshAdmin();
  await registerApps();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const csp = [];
  const watch = (x) => x.page.on('console', (msg) => { if (/Content Security Policy/i.test(msg.text())) csp.push(`${x.page.url()}: ${msg.text()}`); });
  const a11y = [];
  try {
    stamp('J3 setup: a counter agent (role mandate-agent, security key); Hédi (Arabic) with a verified phone; his daughter (French)');
    const agent = await counterAgent(browser);
    watch(agent.x);
    check('the counter agent enrolled a security key before a password', agent.seen.join('>') === 'SECURITY-KEY>PASSWORD', agent.seen.join('>'));
    const hedi = await citizen(browser, 'ar', 'hedi');
    const daughter = await citizen(browser, 'fr', 'daughter');
    for (const c of [hedi, daughter]) watch(c.x);
    // Hédi's names and verified phone, as the national eID and an earlier SMS code would have recorded them (the web
    // part of the realms test covers the phone check itself). Synthetic.
    const kcHedi = await lib.userByEmail('civora-citizens', hedi.email);
    const phone = `+2160${String(crypto.randomInt(0, 10_000_000)).padStart(7, '0')}`; // synthetic numbers only (simulated SMS)
    await admin('PUT', `civora-citizens/users/${kcHedi.id}`, { ...kcHedi, firstName: 'Hédi', lastName: 'Ben Ammar',
      attributes: { ...(kcHedi.attributes ?? {}), phone_number: [phone], phone_number_verified: ['true'] } });
    const cin = `98${String(crypto.randomInt(0, 1e6)).padStart(6, '0')}`;
    // The child's document number (week 4): synthetic, and as distinctive as the parent's, for the same check.
    const minorNumber = `SYNTHM${String(crypto.randomInt(0, 1e6)).padStart(6, '0')}`;
    if (process.env.J3_MARKER_OUT) fs.writeFileSync(process.env.J3_MARKER_OUT, `${cin}\n${minorNumber}\n`);
    const inYear = new Date(Date.now() + 365 * DAY).toISOString().slice(0, 10);
    const good = { email: hedi.email, documentType: 'cin', documentNumber: cin, firstName: 'HEDI', lastName: 'ben ammar',
      scopes: ['benefits:read', 'benefits:submit', 'appointments:manage'], expires: inYear };

    stamp('J3 step 1: the mandate is set up at a counter');
    let res = await counterMandate(agent, 'ar', { ...good, lastName: 'Ben Amor' });
    check('[ar] other names than the profile\'s give "no match"; no mandate is created', res.notice === 'wsCounterMandateNoMatch' && !res.created, JSON.stringify(res));
    a11y.push(...await audit(agent.x.page, 'workspace ar counter mandate'));
    res = await counterMandate(agent, 'ar', { ...good, email: `nobody.${tag()}@example.invalid` });
    check('[ar] an address without an account gives the same "no match" (no account enumeration)', res.notice === 'wsCounterMandateNoMatch', JSON.stringify(res));
    const smsBefore = (await lib.mails(smsBox(phone))).length;
    const mailBefore = (await lib.mails(hedi.email)).length;
    res = await counterMandate(agent, 'ar', good);
    check('[ar] with the document\'s names (case and accents ignored) the mandate is set up: its number and one-time code to print; Hédi told by SMS and e-mail',
      res.created && /^[0-9a-f-]{36}$/.test(res.id ?? '') && /^[A-Za-z0-9_-]{43}$/.test(res.code ?? '') && res.sms && res.email, JSON.stringify({ ...res, code: res.code ? '…' : null }));
    a11y.push(...await audit(agent.x.page, 'workspace ar counter mandate created'));
    const mandateId = res.id;
    const code = res.code;
    await agent.x.page.reload();
    check('the code is shown once: reloading the page no longer shows it', !(await visible(agent.x.page, '[data-testid=ws-counter-mandate-code]')));
    const sms = await newMail(smsBox(phone), smsBefore, /SMS/);
    const mail = await newMail(hedi.email, mailBefore, /توكيل/);
    check('Hédi gets an SMS (simulated) in Arabic saying a mandate was set up at a counter, and how to revoke it', !!sms && LANG.ar.script.test(sms.text) && /شبّاك/.test(sms.text), sms?.text?.slice(0, 160));
    check('...and an e-mail in Arabic with what the agent may do and until when; neither carries the code or the document number',
      !!mail && LANG.ar.script.test(mail.subject) && /المنح والمستحقات/.test(mail.text) && !mail.text.includes(code) && !mail.text.includes(cin) && !sms?.text.includes(code),
      mail?.subject);

    stamp('J3 step 2: his daughter accepts the mandate in the app and follows his claim');
    const dp = daughter.x.page;
    await citizenOpen(daughter, '/fr/mandates', '[data-testid=mandate-accept]');
    await dp.locator('[data-testid=accept-id]').fill(mandateId ?? '');
    await dp.locator('[data-testid=accept-code]').fill(code ?? '');
    check('[fr] the daughter accepts it with the number and the code', (await send(dp, '[data-testid=accept-submit]')) === 'mandateAccepted');
    await citizenOpen(daughter, '/fr/mandates', `[data-mandate="${mandateId}"] [data-testid=act]`);
    await Promise.all([dp.waitForNavigation({ timeout: 15000 }).catch(() => undefined), dp.locator(`[data-mandate="${mandateId}"] [data-testid=act]`).click()]);
    check('[fr] she acts on his behalf: the banner is on every page', await waitFor(() => visible(dp, '[data-testid=acting-banner]'), 10000));
    const reference = fund.reference();
    await citizenOpen(daughter, '/fr/benefits', '[data-testid=claim-follow]');
    check('[fr] the claims page says she acts for someone, and that the fund is simulated', await visible(dp, '[data-testid=claims-acting]') && await visible(dp, '[data-testid=claims-simulated]'));
    await dp.locator('#claim-reference').fill(reference);
    await dp.locator('#claim-check').fill(fund.check(reference));
    const followedAt = Date.now();
    await Promise.all([dp.waitForNavigation({ timeout: 15000 }).catch(() => undefined), dp.locator('[data-testid=claim-follow-submit]').click()]);
    // Following a claim opens its page (notice claimFollowed); the list then shows it.
    await waitFor(async () => /\/fr\/benefits\/[0-9a-f-]{36}\?notice=claimFollowed/.test(dp.url()), 15000);
    const claimId = (dp.url().match(/\/benefits\/([0-9a-f-]{36})/) ?? [])[1];
    const row = `[data-testid="claim-${reference}"]`;
    await citizenOpen(daughter, '/fr/benefits', '[data-testid=claim-follow]');
    check('[fr] she follows Hédi\'s claim with the reference and check code the fund gave him', !!claimId && await waitFor(() => visible(dp, row), 15000), dp.url());
    a11y.push(...await audit(dp, 'citizen fr claims (acting)'));
    await citizenOpen(daughter, `/fr/benefits/${claimId}`, '[data-testid=claim]');
    check('[fr] the claim page shows its status and the steps at the fund', /^(received|under-review)$/.test(await attr(dp, '[data-testid=claim]', 'data-status') ?? '')
      && await visible(dp, '[data-testid=claim-history]'), await attr(dp, '[data-testid=claim]', 'data-status'));
    a11y.push(...await audit(dp, 'citizen fr claim (acting)'));

    stamp('J3 step 3: the fund asks for a document, then pays');
    const handle = fund.handle(reference, followedAt);
    const h0 = new Date(Date.now() - 20 * DAY);
    const history = [{ status: 'received', at: h0.toISOString() }, { status: 'under-review', at: new Date(h0.getTime() + 3 * DAY).toISOString() }];
    const smsN = (await lib.mails(smsBox(phone))).length;
    const hediN = (await lib.mails(hedi.email)).length;
    const dN = (await lib.mails(daughter.email)).length;
    const asked = new Date(Date.now() - 60_000).toISOString();
    let cb = await fund.callback(handle, { status: 'action-needed', statusAt: asked, action: 'missing-document', history: [...history, { status: 'action-needed', at: asked }] });
    check('the fund\'s signed callback "action needed" is accepted', cb.status === 200 || cb.status === 204, `${cb.status} ${cb.raw.slice(0, 200)}`);
    check('[fr] the claim page shows "action needed" and what the fund asks', await citizenOpen(daughter, `/fr/benefits/${claimId}`, '[data-testid=claim][data-status="action-needed"]')
      && await visible(dp, '[data-testid=claim-action]'));
    let s1 = await newMail(smsBox(phone), smsN, /SMS/);
    let m1 = await newMail(hedi.email, hediN, /الصندوق ينتظر منك إجراءً/);
    let d1 = await newMail(daughter.email, dN, /action attendue/);
    check('Hédi is told in Arabic by SMS and e-mail; the text names the claim', !!s1 && s1.text.includes(reference) && !!m1 && m1.text.includes(reference), `${s1?.text?.slice(0, 80)} | ${m1?.subject}`);
    check('his daughter is told in French by e-mail, without his name', !!d1 && d1.text.includes(reference) && !/H[ée]di|Ammar/i.test(d1.text), d1?.subject);
    check('both inboxes list it, each in their language', await inboxHas(hedi, /ينتظر/) && await inboxHas(daughter, /attend une action/));
    a11y.push(...await audit(hedi.x.page, 'citizen ar inbox'), ...await audit(dp, 'citizen fr inbox (acting)'));
    const smsAfterAction = (await lib.mails(smsBox(phone))).length;
    const paidAt = new Date().toISOString();
    cb = await fund.callback(handle, { status: 'paid', statusAt: paidAt, amount: 84_500, currency: 'TND',
      history: [...history, { status: 'action-needed', at: asked }, { status: 'approved', at: new Date(Date.now() - 30_000).toISOString() }, { status: 'paid', at: paidAt }] });
    check('the fund\'s signed callback "paid" is accepted', cb.status === 200 || cb.status === 204, `${cb.status} ${cb.raw.slice(0, 200)}`);
    check('[fr] the claim page shows "paid" and the amount', await citizenOpen(daughter, `/fr/benefits/${claimId}`, '[data-testid=claim][data-status="paid"]')
      && await visible(dp, '[data-testid=claim-amount]'));
    s1 = await newMail(smsBox(phone), smsAfterAction, /SMS/);
    m1 = await newMail(hedi.email, hediN, /دُفع/);
    d1 = await newMail(daughter.email, dN, /pay|vers/i);
    check('the payment notice: Hédi by SMS and e-mail in Arabic, his daughter by e-mail in French', !!s1 && LANG.ar.script.test(s1.text) && !!m1 && !!d1, `${!!s1} ${!!m1} ${d1?.subject}`);
    check('his daughter never gets an SMS (PV-11): she has no phone on file and the agent channel is inbox and e-mail', (await lib.mails(daughter.email)).every((x) => !/^SMS/.test(x.Subject ?? '')));

    stamp('J3 step 4: Hédi reads his mandate\'s log and revokes it');
    const hp = hedi.x.page;
    await citizenOpen(hedi, '/ar/mandates', `[data-mandate="${mandateId}"]`);
    const actions = await hp.locator(`[data-mandate="${mandateId}"] [data-testid=mandate-events] li`).evaluateAll((els) => els.map((e) => e.getAttribute('data-action')));
    check('[ar] his log shows: set up at a counter, accepted, and each use by his daughter (benefits)',
      actions.includes('created-at-counter') && actions.includes('accepted') && actions.some((a) => /^benefits:/.test(a ?? '')), actions.join(','));
    a11y.push(...await audit(hp, 'citizen ar mandates'));
    check('[ar] he revokes it', (await send(hp, `[data-mandate="${mandateId}"] [data-testid=revoke]`)) === 'mandateRevoked', await notice(hp));
    await citizenOpen(daughter, '/fr/benefits', '[data-testid=claims]');
    check('[fr] his daughter no longer sees his claims (the mandate is revoked)', await waitFor(() => visible(dp, '[data-testid=claims-not-allowed]'), 10000)
      || !(await visible(dp, '[data-testid=acting-banner]')), dp.url());

    stamp('J3 step 5 (week 4): a second mandate set up at the counter, then revoked at the counter before it is accepted');
    res = await counterMandate(agent, 'ar', { ...good, scopes: ['benefits:read'] });
    check('[ar] a second mandate is set up at the counter (not yet accepted)', res.created && /^[0-9a-f-]{36}$/.test(res.id ?? ''), JSON.stringify({ ...res, code: res.code ? '…' : null }));
    const second = res.id;
    let rv = await counterRevoke(agent, 'ar', { ...good, lastName: 'Ben Amor', mandateId: second });
    check('[ar] revocation at the counter with other names than the profile\'s: "no match", nothing revoked', rv.notice === 'wsCounterMandateNoMatch' && !rv.done, JSON.stringify(rv));
    a11y.push(...await audit(agent.x.page, 'workspace ar counter revocation'));
    const smsBefore2 = (await lib.mails(smsBox(phone))).length;
    const mailBefore2 = (await lib.mails(hedi.email)).length;
    rv = await counterRevoke(agent, 'ar', { ...good, mandateId: second });
    check('[ar] with his document and its names, the mandate is revoked at the counter (one); he is told by SMS and e-mail',
      rv.done && rv.count === 1 && rv.sms && rv.email, JSON.stringify(rv));
    a11y.push(...await audit(agent.x.page, 'workspace ar counter revocation done'));
    check('[ar] the SMS (simulated) reached Hédi\'s number', !!(await newMail(smsBox(phone), smsBefore2, /./)), smsBox(phone));
    check('[ar] the e-mail reached Hédi', !!(await newMail(hedi.email, mailBefore2, /./)), hedi.email);
    rv = await counterRevoke(agent, 'ar', { ...good });
    check('[ar] asking again to revoke all finds nothing open (the first mandate he revoked in the app, the second at the counter)', rv.notice === 'wsCounterRevocationNothingOpen' && !rv.done, JSON.stringify(rv));
    await citizenOpen(hedi, '/ar/mandates', `[data-mandate="${second}"]`);
    const second$ = hp.locator(`[data-mandate="${second}"]`);
    const secondActions = await second$.locator('[data-testid=mandate-events] li').evaluateAll((els) => els.map((e) => e.getAttribute('data-action')));
    check('[ar] his log shows the second mandate set up and revoked at a counter, and it is revoked',
      (await second$.getAttribute('data-status')) === 'revoked' && secondActions.includes('created-at-counter') && secondActions.includes('revoked-at-counter'), secondActions.join(','));

    stamp('J3 step 6 (week 4): a guardianship mandate for a synthetic grandchild, at the counter');
    const birth = new Date(Date.now() - 10 * 365 * DAY).toISOString().slice(0, 10);
    const guardian = { ...good, basis: 'guardianship', minorNumber, minorBirth: birth, scopes: ['benefits:read'] };
    const smsBefore3 = (await lib.mails(smsBox(phone))).length;
    const mailBefore3 = (await lib.mails(hedi.email)).length;
    let mm = await minorMandate(agent, 'ar', guardian);
    check('[ar] the guardianship mandate is granted at once; Hédi told by SMS and e-mail',
      mm.done && mm.basis === 'guardianship' && /^[0-9a-f-]{36}$/.test(mm.id ?? '') && mm.sms && mm.email, JSON.stringify(mm));
    a11y.push(...await audit(agent.x.page, 'workspace ar minor mandate granted'));
    check('[ar] the SMS (simulated) and the e-mail reached Hédi', !!(await newMail(smsBox(phone), smsBefore3, /./)) && !!(await newMail(hedi.email, mailBefore3, /./)), hedi.email);
    const minorId = mm.id;
    mm = await minorMandate(agent, 'ar', guardian);
    check('[ar] the same child and guardian again: "already exists", nothing new', mm.notice === 'wsMinorMandateExists' && !mm.done, JSON.stringify(mm));
    await citizenOpen(hedi, '/ar/mandates', `[data-mandate="${minorId}"]`);
    const minor$ = hp.locator(`[data-mandate="${minorId}"]`);
    check('[ar] his mandates page shows it: active, he acts for the child, guardianship',
      (await minor$.getAttribute('data-status')) === 'active' && (await minor$.getAttribute('data-role')) === 'agent' && (await minor$.getAttribute('data-basis')) === 'guardianship'
        && await visible(hp, `[data-mandate="${minorId}"] [data-testid=mandate-basis]`), await minor$.evaluate((e) => e.outerHTML.slice(0, 300)).catch(() => 'missing'));
    a11y.push(...await audit(hp, 'citizen ar mandates with a guardianship mandate'));

    check('no WCAG 2.2 A/AA violation found by axe-core on the J3 pages', a11y.length === 0, a11y.slice(0, 8).join(' | '));
    check('no Content Security Policy violation on these pages', csp.length === 0, csp.slice(0, 2).join(' | '));
    info(`J3: claim ${reference} at the SIMULATED fund; mandate ${mandateId?.slice(0, 8)} (synthetic)`);
    for (const x of [agent.x, hedi.x, daughter.x]) await x.context.close();
  } finally {
    await browser.close();
  }
  stamp('J3: done');
  process.exit(lib.failures() ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
