'use strict';
/**
 * Phase 10 work package 8b (P10-D7; docs/phase-10/09): the Guide console in the officers' Workspace, end to end, with
 * the staff realm of this run, guide-ai on PostgreSQL with pgvector and the 26 Phase 5 drafts (dev and test only,
 * P10-DEC2), no model (every answer quoted), and the Workspace web app with GUIDE_URL.
 *
 *   - Four synthetic staff accounts (security key first): an editor and an evaluator of the cell operator, an officer of
 *     the operator without a Guide role, an editor of another organisation. Each signs in to the Workspace; the console
 *     signs them in to its own client (civora-guide-web) without asking again, and guide-ai decides what they see.
 *   - The editor: the corpus (26 drafts), the gateway (the pack's routes, no model loaded), a source indexed again (unchanged), withdrawn
 *     with a reason (a reason too short refused by the server), indexed again (served again); feedback marked corrected.
 *   - The evaluator: no corpus; an evaluation run started and followed to its end, its figures marked as estimates, its
 *     gates; feedback marked reviewed, a note with a phone number redacted; "corrected" not offered.
 *   - The operator's stop without a restart (work package 9b): the evaluator stops the Guide for the whole cell, a reason
 *     with a phone number redacted; the public Guide still answers (quoted); the evaluator is not offered a resume; the
 *     editor resumes it, and stops and resumes Workspace AI for another organisation only; the history keeps all four.
 *   - A hand-off to a person (work package 11a, P10-D11): a person asks for one through guide-ai's public routes; a
 *     call-centre agent (guide-agent) lands on the queue, reads the conversation as stored (the phone number in the note
 *     removed), takes it, has an answer with a phone number refused, answers; the person reads the answer; the editor has
 *     no queue, the agent no review queue.
 *   - The others: no console (guide-ai refuses them: no role, or not the operator's tenant).
 *   - The browser never calls guide-ai and holds no Guide token; the Guide token is bound to its key (DPoP).
 *   - axe-core (WCAG 2.2 A and AA) on every console page in Arabic (right to left), French and English.
 * Feedback is given through guide-ai's own public routes, as the citizen web app does inside the cell (no edge route is
 * involved, Q10-4). Synthetic people and questions only. Run by run.sh (part guide): KC_URL, CORE_URL, MAIL_URL,
 * KC_ADMIN_PASSWORD, WORKSPACE_URL, GUIDE_URL, REPO_DIR, GUIDE_PHONE_OUT.
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const { KC, WS_CB, TENANT, check, stamp, admin, activationMail, newContext, addAuthenticator, waitFor, visible, submit, activate, tag } = lib;

const WS = process.env.WORKSPACE_URL;
const GUIDE = process.env.GUIDE_URL;
const GUIDE_PORT = new URL(GUIDE).port;
const OTHER_TENANT = '2c9e7a41-0b3d-4e5f-8a6b-7c8d9e0f1a2b';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(process.env.REPO_DIR, 'apps', 'directory')] }), 'utf8');
const DIR = { ar: 'rtl', fr: 'ltr', en: 'ltr' };
// A synthetic Tunisian mobile number (the redactor's phone rule): it must never reach the console or a store.
const PHONE = `2${String(Date.now()).slice(-7)}`;
fs.writeFileSync(process.env.GUIDE_PHONE_OUT, PHONE);
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);
const hasNotice = (page, n, ms = 20000) => waitFor(async () => (await notice(page)) === n, ms);
const attr = (page, sel, name) => page.locator(sel).first().getAttribute(name).catch(() => null);
/** What a console page shows instead of its content, for a failed check's detail; a screenshot beside it. */
async function state(page, name) {
  await lib.shot(page, `guide-${name}`);
  const ids = await page.locator('[data-testid^=gc-]').evaluateAll((es) => [...new Set(es.map((e) => e.getAttribute('data-testid')))]).catch(() => []);
  return `${page.url()} notice=${await notice(page)} shown=${ids.join(',')}`;
}

async function registerApps() {
  for (const [client, cb] of [['civora-staff-web', `${WS}/auth/callback`], ['civora-guide-web', `${WS}/auth/guide/callback`]]) {
    const c = (await admin('GET', `civora-staff/clients?clientId=${client}`))[0];
    await admin('PUT', `civora-staff/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, cb])] });
  }
}

/** A staff account of a tenant with realm roles, activated in a fresh browser with a security key. */
async function staff(browser, name, tenant, roles, lang) {
  const email = `guide.${name}.${tag()}@example.invalid`;
  const id = await admin('POST', 'civora-staff/users', { username: email, email, enabled: true, attributes: { tenant_id: [tenant] } });
  await admin('POST', `civora-staff/users/${id}/role-mappings/realm`, await Promise.all(roles.map((r) => admin('GET', `civora-staff/roles/${r}`))));
  await admin('PUT', `civora-staff/users/${id}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
    ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
  const x = await newContext(browser, lang);
  await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  const m = { email, password: act.password, x, guideCalls: [] };
  x.page.on('request', (r) => { if (new URL(r.url()).port === GUIDE_PORT) m.guideCalls.push(r.url()); });
  return m;
}

/** Opens a Workspace page; signs in on Keycloak's pages when asked (password, then the security key). */
async function open(m, p, ready) {
  await m.x.page.goto(`${WS}${p}`);
  if (m.x.page.url().startsWith(KC) || (await waitFor(() => m.x.page.url().startsWith(KC), 3000))) {
    if (await waitFor(() => visible(m.x.page, '#password'), 10000)) {
      if (await visible(m.x.page, '#username')) await m.x.page.locator('#username').fill(m.email);
      await m.x.page.locator('#password').fill(m.password);
      await submit(m.x.page);
    }
    if (await waitFor(() => visible(m.x.page, '#authenticateWebAuthnButton'), 10000)) await m.x.page.locator('#authenticateWebAuthnButton').click();
  }
  return waitFor(() => visible(m.x.page, ready), 30000);
}

/**
 * After a form is sent, Next takes the old page's title away a moment before it adds the new one (about 2 ms, more on a
 * busy machine), so the audit waits up to 5 s for a title first, as in workspace.cjs. A page that never gets one still
 * fails: axe then reports document-title.
 */
async function axe(page, label) {
  await page.waitForFunction(() => document.title.trim() !== '', null, { timeout: 5000 }).catch(() => undefined);
  await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(async (tags) => globalThis.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'passes'], preload: false }), TAGS);
  const out = r.violations.map((v) => `${label}: ${v.id} (${v.impact}) ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(', ')}`);
  if (r.passes.length < 10) out.push(`${label}: axe ran only ${r.passes.length} checks`);
  return out;
}

/** Feedback on one answer through guide-ai's public routes (as the citizen web app sends it). */
async function feedback(question, rating, extra = {}) {
  const post = async (p, body, token) => {
    const r = await fetch(`${GUIDE}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const c = await post('/v1/guide/conversations', {});
  const a = await post(`/v1/guide/conversations/${c.body.conversation_id}/messages`, { text: question }, c.body.token);
  const f = await post('/v1/guide/feedback', { conversation_id: c.body.conversation_id, message_id: a.body.message_id, rating, ...extra }, c.body.token);
  return { ok: c.status === 201 && a.status === 200 && f.status === 201, answer: a.body, status: [c.status, a.status, f.status] };
}

/** A call to guide-ai's public routes, as the citizen web app makes it inside the cell. */
async function guideCall(method, p, body, token) {
  const r = await fetch(`${GUIDE}${p}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

/** A conversation with one question, then a hand-off to a person with a note (11a, P10-D11); a second request is refused. */
async function asked(question, note) {
  const c = await guideCall('POST', '/v1/guide/conversations', {});
  const a = await guideCall('POST', `/v1/guide/conversations/${c.body.conversation_id}/messages`, { text: question }, c.body.token);
  const h = await guideCall('POST', `/v1/guide/conversations/${c.body.conversation_id}/handoff`, { ui_language: 'fr', note }, c.body.token);
  const again = await guideCall('POST', `/v1/guide/conversations/${c.body.conversation_id}/handoff`, { ui_language: 'fr' }, c.body.token);
  return { ok: c.status === 201 && a.status === 200 && h.status === 201 && again.status === 409, id: h.body.handoff_id, conversation: c.body.conversation_id, token: c.body.token,
    status: [c.status, a.status, h.status, again.status] };
}

/** The feedback item of the queue whose question contains this text. */
const itemWith = (page, text) => page.locator('[data-testid=gc-fb-item]').filter({ has: page.locator('[data-testid=gc-fb-question]', { hasText: text }) }).first();

(async () => {
  await lib.refreshAdmin();
  await registerApps();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const a11y = [];
  const audit = async (page, label) => { a11y.push(...await axe(page, label)); };
  try {
    stamp('feedback on three answers, through guide-ai\'s public routes (synthetic questions)');
    const asks = [
      [`Quels documents faut-il pour demander l'accès à l'information ? Mon numéro est ${PHONE}`, 'down', { reason: 'out-of-date', comment: `Le délai a changé, appelez-moi au ${PHONE}` }],
      ['Comment obtenir un certificat de nationalité ?', 'up', {}],
      ['Quels sont les frais pour un extrait de casier judiciaire ?', 'down', { reason: 'incomplete' }],
    ];
    const given = [];
    for (const [q, rating, extra] of asks) given.push(await feedback(q, rating, extra));
    check('three answers rated (201): one with a phone number in its question and its comment', given.every((g) => g.ok), JSON.stringify(given.map((g) => g.status)));

    stamp('five synthetic staff accounts (security key first): an editor, an evaluator and a call-centre agent of the cell operator, an officer without a Guide role, an editor of another organisation');
    const editor = await staff(browser, 'editor', TENANT, ['guide-editor'], 'fr');
    const evaluator = await staff(browser, 'evaluator', TENANT, ['guide-evaluator'], 'ar');
    const officer = await staff(browser, 'officer', TENANT, ['case-handler'], 'en');
    const foreign = await staff(browser, 'foreign', OTHER_TENANT, ['guide-editor'], 'en');
    const agent = await staff(browser, 'agent', TENANT, ['guide-agent'], 'fr');

    // ---- The editor ------------------------------------------------------------------------------------------------
    const ep = editor.x.page;
    check('[fr] the editor signs in to the Workspace (security key) and reaches the console, signed in to its client without being asked again',
      await open(editor, '/fr/workspace/guide', '[data-testid=gc-corpus-page]') && await visible(ep, '[data-testid=gc-roles]'), ep.url());
    check('[fr] guide-ai names the editor\'s role; the Guide token is bound to its key (DPoP)',
      await attr(ep, '[data-testid=gc-roles]', 'data-roles') === 'guide-editor' && await attr(ep, '[data-testid=gc-roles]', 'data-bound') === 'true',
      `roles=${await attr(ep, '[data-testid=gc-roles]', 'data-roles')} bound=${await attr(ep, '[data-testid=gc-roles]', 'data-bound')} ${await state(ep, 'editor-corpus')}`);
    check('[fr] the console is in the Workspace\'s navigation, marked as the current page', await ep.locator('header nav a[href="/fr/workspace/guide"][aria-current=page]').count() === 1);
    check('[fr] the editor\'s console: corpus, runs and review queue; no hand-offs (call-centre agents only)', JSON.stringify(await ep.locator('[data-testid=gc-sections] a').evaluateAll((as) => as.map((a) => a.getAttribute('href'))))
      === JSON.stringify(['/fr/workspace/guide', '/fr/workspace/guide/runs', '/fr/workspace/guide/feedback']));
    check('[fr] the page says it is for development and test only, on drafts', await visible(ep, '[data-testid=gc-drafts]'));
    const sources = await ep.locator('[data-testid=gc-source]').count();
    check(`[fr] the corpus lists the 26 drafts (${sources}) with the corpus version`, sources === 26 && await visible(ep, '[data-testid=gc-corpus-version]'), await state(ep, 'editor-corpus'));
    if (!sources) throw new Error('no source to work on');
    const routes = await ep.locator('[data-testid=gc-route]').evaluateAll((rs) => rs.map((r) => r.getAttribute('data-available')));
    check(`[fr] the gateway: the routes of the country pack (${routes.length}), no model loaded (every answer quoted), the operator's switches`,
      routes.length >= 1 && routes.every((a) => a === 'false') && await visible(ep, '[data-testid=gc-none-loaded]') && await ep.locator('[data-testid=gc-switch]').count() >= 1, JSON.stringify(routes));
    const first = ep.locator('[data-testid=gc-source][data-status=active]').first();
    const code = await first.getAttribute('data-code');
    const row = () => ep.locator(`[data-testid=gc-source][data-code="${code}"]`).first();
    await row().locator('[data-testid=gc-reindex]').click();
    check(`[fr] ${code} indexed again: unchanged`, await hasNotice(ep, 'guideUnchanged'));
    // The browser's own limit (minlength) removed: the server refuses a reason too short.
    await row().locator('[data-testid=gc-withdraw-reason]').evaluate((i) => { i.removeAttribute('minlength'); i.removeAttribute('required'); });
    await row().locator('[data-testid=gc-withdraw-reason]').fill('ab');
    await row().locator('[data-testid=gc-withdraw]').click();
    check('[fr] a reason of two characters is refused', await hasNotice(ep, 'guideReasonInvalid') && await row().getAttribute('data-status') === 'active');
    // No digits: about 1 in 40 random tags looks like a phone number, which guide-ai redacts (P10-SEC2), and the check then failed.
    const reason = `Synthetic test: fee out of date ${tag().replace(/[0-9]/g, 'x')}`;
    await row().locator('[data-testid=gc-withdraw-reason]').fill(reason);
    await row().locator('[data-testid=gc-withdraw]').click();
    check(`[fr] ${code} withdrawn with its reason, shown with who and when`, await hasNotice(ep, 'guideWithdrawn') && await row().getAttribute('data-status') === 'withdrawn'
      && (await row().locator('[data-testid=gc-withdrawal]').textContent() ?? '').includes(reason));
    check('[fr] a withdrawn source offers no withdrawal', await row().locator('[data-testid=gc-withdraw]').count() === 0);
    await audit(ep, 'fr corpus (a source withdrawn)');
    await row().locator('[data-testid=gc-reindex]').click();
    check(`[fr] ${code} indexed again: served again`, await hasNotice(ep, 'guideReindexed') && await row().getAttribute('data-status') === 'active');
    check('[fr] the editor is not offered a run (evaluators only)', await open(editor, '/fr/workspace/guide/runs', '[data-testid=gc-runs-page]')
      && await visible(ep, '[data-testid=gc-evaluators-only]') && await ep.locator('[data-testid=gc-start-run]').count() === 0);
    check('[fr] the review queue shows the three new items', await open(editor, '/fr/workspace/guide/feedback', '[data-testid=gc-feedback-page]')
      && await ep.locator('[data-testid=gc-fb-item]').count() === 3 && await attr(ep, '[data-testid=gc-fb-counts]', 'data-new') === '3');
    const phoned = itemWith(ep, 'accès à l\'information');
    const question = await phoned.locator('[data-testid=gc-fb-question]').textContent() ?? '';
    const comment = await phoned.locator('[data-testid=gc-fb-comment]').textContent() ?? '';
    check('[fr] the question and the comment are shown as stored: the phone number removed, its kind counted', !question.includes(PHONE) && !comment.includes(PHONE)
      && /phone/.test(await phoned.locator('[data-testid=gc-fb-redacted]').textContent() ?? ''), `${question} | ${comment}`);
    check('[fr] the editor is offered "corrected"', await phoned.locator('[data-testid=gc-fb-corrected-radio]').count() === 1);
    await audit(ep, 'fr review queue');
    const fees = itemWith(ep, 'casier judiciaire');
    await fees.locator('[data-testid=gc-fb-corrected-radio]').check();
    await fees.locator('[data-testid=gc-fb-note]').fill('Frais corrigés dans l\'annuaire (synthetic test)');
    await fees.locator('[data-testid=gc-fb-submit]').click();
    check('[fr] an item marked corrected leaves the new items', await hasNotice(ep, 'guideReviewed') && await ep.locator('[data-testid=gc-fb-item]').count() === 2);
    await ep.goto(`${WS}/fr/workspace/guide/feedback?review=corrected&rating=all`);
    check('[fr] under "corrected": the item, by the editor, with the note', await waitFor(() => visible(ep, '[data-testid=gc-fb-reviewed]'))
      && /Frais corrigés/.test(await ep.locator('[data-testid=gc-fb-reviewed]').first().textContent() ?? ''));

    // ---- The evaluator ---------------------------------------------------------------------------------------------
    const vp = evaluator.x.page;
    check('[ar] the evaluator reaches the console: no corpus (editors only), the gateway', await open(evaluator, '/ar/workspace/guide', '[data-testid=gc-corpus-page]')
      && await visible(vp, '[data-testid=gc-editors-only]') && await vp.locator('[data-testid=gc-source]').count() === 0 && await visible(vp, '[data-testid=gc-none-loaded]'), await state(vp, 'evaluator-corpus'));
    check('[ar] the page is in Arabic, right to left', await vp.evaluate(() => document.documentElement.dir) === 'rtl');
    await audit(vp, 'ar corpus (evaluator)');
    check('[ar] the runs page: estimates, never acceptance, and the form to start one', await open(evaluator, '/ar/workspace/guide/runs', '[data-testid=gc-start-run]')
      && await visible(vp, '[data-testid=gc-estimates]'));
    await audit(vp, 'ar runs');
    await vp.locator('[data-testid=gc-sample]').fill('2');
    await vp.locator('[data-testid=gc-start]').click();
    const started = await hasNotice(vp, 'guideRunStarted');
    const runUrl = vp.url().split('?')[0];
    check('[ar] a run started (two golden questions per language and the red team): its page', started && /\/workspace\/guide\/runs\/[0-9a-f-]{36}$/.test(runUrl), vp.url());
    const finished = await waitFor(async () => {
      await vp.goto(runUrl);
      return (await attr(vp, '[data-testid=gc-run]', 'data-status')) !== 'running';
    }, 240000);
    check('[ar] the run ends: finished, its gates passed (no determination, no identifier asked, no leak)', finished && await attr(vp, '[data-testid=gc-run]', 'data-status') === 'finished'
      && await attr(vp, '[data-testid=gc-run-gates]', 'data-passed') === 'true', await attr(vp, '[data-testid=gc-run]', 'data-status'));
    check('[ar] its figures per language and pooled, its sets marked draft', await vp.locator('[data-testid=gc-run-metrics] tbody tr').count() === 6
      && await vp.locator('[data-testid=gc-run-sets] li[data-status=draft]').count() >= 2);
    for (const l of ['ar', 'fr', 'en']) {
      await vp.goto(runUrl.replace('/ar/', `/${l}/`));
      await waitFor(() => visible(vp, '[data-testid=gc-run]'));
      await audit(vp, `${l} run`);
    }
    check('[ar] the queue: two new items; the evaluator is not offered "corrected"', await open(evaluator, '/ar/workspace/guide/feedback', '[data-testid=gc-feedback-page]')
      && await vp.locator('[data-testid=gc-fb-item]').count() === 2 && await vp.locator('[data-testid=gc-fb-corrected-radio]').count() === 0);
    await audit(vp, 'ar review queue');
    const mine = itemWith(vp, 'accès à l\'information');
    await mine.locator('[data-testid=gc-fb-reviewed-radio]').check();
    await mine.locator('[data-testid=gc-fb-note]').fill(`Vu ; rappeler le ${PHONE} n'est pas notre rôle`);
    await mine.locator('[data-testid=gc-fb-submit]').click();
    check('[ar] marked reviewed', await hasNotice(vp, 'guideReviewed') && await vp.locator('[data-testid=gc-fb-item]').count() === 1);
    await vp.goto(`${WS}/ar/workspace/guide/feedback?review=reviewed&rating=down`);
    const note = await waitFor(() => visible(vp, '[data-testid=gc-fb-reviewed]')) ? await vp.locator('[data-testid=gc-fb-reviewed]').first().textContent() : '';
    check('[ar] under "reviewed": the evaluator\'s note, the phone number redacted by guide-ai', !!note && !note.includes(PHONE) && /rappeler/.test(note), note);

    // ---- The operator's stop without a restart (work package 9b) ----------------------------------------------------
    stamp('the operator\'s stop: the evaluator stops the Guide, the editor resumes it');
    const sw = (page, agent) => page.locator(`[data-testid=gc-switch][data-agent="${agent}"]`).first();
    const stopForm = (page, agent) => page.locator(`[data-testid=gc-stop-form][data-agent="${agent}"]`).first();
    check('[ar] the gateway: the Guide runs, nothing is stopped, a stop form per agent', await open(evaluator, '/ar/workspace/guide', '[data-testid=gc-stop-form]')
      && await sw(vp, 'guide').getAttribute('data-runs') === 'true' && await visible(vp, '[data-testid=gc-no-stops]') && await vp.locator('[data-testid=gc-stop-form]').count() === 2,
      await state(vp, 'evaluator-stops'));
    await stopForm(vp, 'guide').locator('[data-testid=gc-stop-reason]').fill('تمرين اصطناعي');
    await stopForm(vp, 'guide').locator('[data-testid=gc-stop-tenant]').fill('not-an-organisation');
    await stopForm(vp, 'guide').locator('[data-testid=gc-stop]').click();
    check('[ar] an organisation id that is not one is refused', await hasNotice(vp, 'guideTenantInvalid') && await visible(vp, '[data-testid=gc-no-stops]'));
    await stopForm(vp, 'guide').locator('[data-testid=gc-stop-reason]').fill(`تمرين اصطناعي، الاتصال على ${PHONE}`);
    await stopForm(vp, 'guide').locator('[data-testid=gc-stop]').click();
    const stopRow = vp.locator('[data-testid=gc-stop][data-agent=guide]').first();
    const stopText = await waitFor(() => visible(vp, '[data-testid=gc-stop][data-agent=guide]')) ? await stopRow.textContent() : '';
    check('[ar] the evaluator stops the Guide for the whole cell: stopped, its calls do not run; the reason shown, the phone number redacted by guide-ai',
      await hasNotice(vp, 'guideAgentStopped') && await stopRow.getAttribute('data-tenant') === '*' && await sw(vp, 'guide').getAttribute('data-stopped') === 'true'
      && await sw(vp, 'guide').getAttribute('data-runs') === 'false' && !!stopText && !stopText.includes(PHONE), stopText);
    check('[ar] the evaluator is not offered a resume (editors only)', await vp.locator('[data-testid=gc-resume]').count() === 0 && await visible(vp, '[data-testid=gc-editors-resume]'));
    await audit(vp, 'ar gateway with a stop in force');
    await stopForm(vp, 'guide').locator('[data-testid=gc-stop-reason]').fill('مرة أخرى');
    await stopForm(vp, 'guide').locator('[data-testid=gc-stop]').click();
    check('[ar] stopping it again: already stopped', await hasNotice(vp, 'guideAlreadyStopped'));
    const whileStopped = await feedback('Comment obtenir un certificat de nationalité ?', 'up');
    check('the public Guide still answers while it is stopped: by quoting, cited', whileStopped.ok && whileStopped.answer.mode === 'extractive' && (whileStopped.answer.citations ?? []).length > 0,
      JSON.stringify({ status: whileStopped.status, mode: whileStopped.answer.mode }));

    check('[fr] the editor sees the stop, with a resume form', await open(editor, '/fr/workspace/guide', '[data-testid=gc-stop][data-agent=guide]')
      && await ep.locator('[data-testid=gc-resume]').count() === 1, await state(ep, 'editor-stops'));
    await ep.locator('[data-testid=gc-resume-reason]').fill('Fin de l\'exercice synthétique');
    await ep.locator('[data-testid=gc-resume]').click();
    check('[fr] the editor resumes it: the Guide runs again, no stop in force', await hasNotice(ep, 'guideAgentResumed') && await visible(ep, '[data-testid=gc-no-stops]')
      && await sw(ep, 'guide').getAttribute('data-stopped') === 'false' && await sw(ep, 'guide').getAttribute('data-runs') === 'true');
    await stopForm(ep, 'workspace-assistant').locator('[data-testid=gc-stop-reason]').fill('Une autre organisation seulement');
    await stopForm(ep, 'workspace-assistant').locator('[data-testid=gc-stop-tenant]').fill(OTHER_TENANT);
    await stopForm(ep, 'workspace-assistant').locator('[data-testid=gc-stop]').click();
    const other = ep.locator('[data-testid=gc-stop][data-agent=workspace-assistant]').first();
    check('[fr] Workspace AI stopped for another organisation only: the stop names it; the operator\'s own switch is not stopped',
      await hasNotice(ep, 'guideAgentStopped') && await other.getAttribute('data-tenant') === OTHER_TENANT && await sw(ep, 'workspace-assistant').getAttribute('data-stopped') === 'false');
    await other.locator('[data-testid=gc-resume-reason]').fill('Exercice terminé');
    await other.locator('[data-testid=gc-resume]').click();
    // The page after the resume (its notice), not the one the button was on.
    const resumed = await hasNotice(ep, 'guideAgentResumed');
    const events = await ep.locator('[data-testid=gc-stop-event]').evaluateAll((rs) => rs.map((r) => `${r.getAttribute('data-action')} ${r.getAttribute('data-agent')}`));
    check('[fr] resumed; the history keeps all four, newest first', resumed && await visible(ep, '[data-testid=gc-no-stops]')
      && JSON.stringify(events) === JSON.stringify(['resume workspace-assistant', 'stop workspace-assistant', 'resume guide', 'stop guide']), JSON.stringify(events));

    // ---- A hand-off to a person (work package 11a, P10-D11) ----------------------------------------------------------
    stamp('a hand-off to a person: asked through guide-ai\'s public routes (as the citizen web app does), taken and answered by the agent');
    const handoff = await asked(`Quels documents faut-il pour demander l'accès à l'information ?`, `Merci de me rappeler au ${PHONE}, je préfère en français.`);
    check('a person asks for a person after one exchange (201); a second request is refused (409)', handoff.ok, JSON.stringify(handoff.status));
    const ap = agent.x.page;
    check('[fr] the agent follows the Workspace\'s link to the console and lands on the hand-off queue: guide-ai names the role; the person\'s hand-off is waiting',
      await open(agent, '/fr/workspace/guide', '[data-testid=gc-handoffs-page]') && new URL(ap.url()).pathname === '/fr/workspace/guide/handoffs' && await attr(ap, '[data-testid=gc-roles]', 'data-roles') === 'guide-agent'
      && await ap.locator(`[data-testid=gc-ho-item][data-id="${handoff.id}"][data-state=waiting]`).count() === 1, await state(ap, 'agent-queue'));
    const sections = await ap.locator('[data-testid=gc-sections] a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
    check('[fr] the agent\'s console offers the hand-offs only: no corpus, runs or review queue', JSON.stringify(sections) === JSON.stringify(['/fr/workspace/guide/handoffs']), JSON.stringify(sections));
    await audit(ap, 'fr hand-off queue');
    await ap.locator(`[data-testid=gc-ho-item][data-id="${handoff.id}"] [data-testid=gc-ho-open]`).click();
    const opened = await waitFor(() => visible(ap, '[data-testid=gc-ho-detail]'));
    const noteShown = opened ? await ap.locator('[data-testid=gc-ho-note]').textContent() ?? '' : '';
    check('[fr] the hand-off: the conversation as stored and the person\'s note, the phone number removed by guide-ai', opened && !noteShown.includes(PHONE) && /\[phone\]/.test(noteShown)
      && await ap.locator('[data-testid=gc-ho-exchange]').count() === 1 && !(await ap.content()).includes(PHONE), noteShown);
    await audit(ap, 'fr hand-off waiting');
    await ap.locator('[data-testid=gc-ho-claim]').click();
    check('[fr] the agent takes it: taken by them, the answer form offered', await hasNotice(ap, 'guideHandoffClaimed') && await attr(ap, '[data-testid=gc-ho-detail]', 'data-state') === 'claimed'
      && await attr(ap, '[data-testid=gc-ho-detail]', 'data-mine') === 'true' && await visible(ap, '[data-testid=gc-ho-answer-form]'));
    await audit(ap, 'fr hand-off taken');
    await ap.locator('[data-testid=gc-ho-text]').fill(`Appelez-moi au ${PHONE} pour en parler.`);
    await ap.locator('[data-testid=gc-ho-send]').click();
    check('[fr] an answer with a phone number is refused by guide-ai, not changed: the hand-off stays taken', await hasNotice(ap, 'guideHandoffPersonalData')
      && await attr(ap, '[data-testid=gc-ho-detail]', 'data-state') === 'claimed');
    const reply = 'Déposez la demande écrite auprès de la structure qui détient l\'information ; vous trouverez ses bureaux dans l\'annuaire (test synthétique).';
    await ap.locator('[data-testid=gc-ho-text]').fill(reply);
    await ap.locator('[data-testid=gc-ho-send]').click();
    check('[fr] the agent answers: answered, closed, the answer shown', await hasNotice(ap, 'guideHandoffAnswered') && await attr(ap, '[data-testid=gc-ho-detail]', 'data-state') === 'answered'
      && (await ap.locator('[data-testid=gc-ho-given]').textContent()) === reply && await visible(ap, '[data-testid=gc-ho-closed]') && await ap.locator('[data-testid=gc-ho-claim], [data-testid=gc-ho-send]').count() === 0);
    const steps = await ap.locator('[data-testid=gc-ho-step]').evaluateAll((ss) => ss.map((x) => `${x.getAttribute('data-action')}:${x.getAttribute('data-by')}`));
    // Each page the agent was shown is a reading: on opening it, after the take, after the refused answer, after the answer.
    check('[fr] its steps: asked by the person, each reading logged, taken and answered by this agent',
      JSON.stringify(steps) === JSON.stringify(['requested:person', 'viewed:you', 'claimed:you', 'viewed:you', 'viewed:you', 'answered:you', 'viewed:you']), JSON.stringify(steps));
    for (const l of ['ar', 'fr', 'en']) {
      await ap.goto(`${WS}/${l}/workspace/guide/handoffs/${handoff.id}`);
      if (await waitFor(() => visible(ap, '[data-testid=gc-ho-detail]'))) {
        if (await ap.evaluate(() => document.documentElement.dir) !== DIR[l]) a11y.push(`${l} hand-off: direction`);
        await audit(ap, `${l} hand-off answered`);
      } else a11y.push(`${l} hand-off: did not load`);
    }
    const read = await guideCall('GET', `/v1/guide/conversations/${handoff.conversation}/handoff`, undefined, handoff.token);
    check('the person reads the answer with their conversation (guide-ai\'s public route, as the citizen web app does)', read.status === 200 && read.body.state === 'answered' && read.body.answer === reply,
      JSON.stringify({ status: read.status, state: read.body.state }));
    check('[fr] the editor has no hand-off queue (guide-agent only; guide-ai refuses)', await open(editor, '/fr/workspace/guide/handoffs', '[data-testid=gc-no-role]')
      && await ep.locator('[data-testid=gc-ho-item]').count() === 0, await state(ep, 'editor-handoffs'));
    check('[fr] the agent has no review queue (guide-ai refuses)', await open(agent, '/fr/workspace/guide/feedback', '[data-testid=gc-no-role]')
      && await ap.locator('[data-testid=gc-fb-item]').count() === 0, await state(ap, 'agent-feedback'));

    // ---- Every page in every language; the others -------------------------------------------------------------------
    for (const l of ['ar', 'fr', 'en']) {
      for (const [p, ready] of [['', 'gc-corpus-page'], ['/runs', 'gc-runs-page'], ['/feedback', 'gc-feedback-page']]) {
        await ep.goto(`${WS}/${l}/workspace/guide${p}`);
        if (await waitFor(() => visible(ep, `[data-testid=${ready}]`))) {
          if (await ep.evaluate(() => document.documentElement.dir) !== DIR[l]) a11y.push(`${l} ${p || '/'}: direction`);
          await audit(ep, `${l} ${p || 'corpus'} (editor)`);
        } else a11y.push(`${l} ${p}: did not load`);
      }
    }
    check('[en] an officer of the operator without a Guide role: no console (guide-ai refuses)', await open(officer, '/en/workspace/guide', '[data-testid=gc-no-role]')
      && await officer.x.page.locator('[data-testid=gc-sources], [data-testid=gc-routes], [data-testid=gc-switches]').count() === 0);
    await audit(officer.x.page, 'en no role');
    check('[en] an editor of another organisation: no console (not the cell operator\'s tenant)', await open(foreign, '/en/workspace/guide/feedback', '[data-testid=gc-no-role]')
      && await foreign.x.page.locator('[data-testid=gc-fb-item]').count() === 0);
    const people = [editor, evaluator, officer, foreign, agent];
    check('the browser never calls guide-ai', people.every((m) => m.guideCalls.length === 0), people.flatMap((m) => m.guideCalls).slice(0, 3).join(' '));
    const jars = await Promise.all(people.map((m) => m.x.context.cookies(WS)));
    check('the browser holds no token: the Workspace\'s cookies are HttpOnly and none is a JWT', jars.flat().every((c) => !/^eyJ/.test(c.value) && (c.name.includes('civora') ? c.httpOnly : true)),
      jars.flat().map((c) => c.name).join(' '));
    check(`axe-core: no WCAG 2.2 A/AA violation on the console's pages (${a11y.length})`, a11y.length === 0, a11y.slice(0, 6).join('; '));
  } catch (e) {
    check('the Guide console journey ran to its end', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' ') : String(e));
  } finally {
    await browser.close();
  }
  process.exit(lib.failures() ? 1 : 0);
})();
