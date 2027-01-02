'use strict';
/**
 * Phase 5 (P5-D2; doc phase-5/07): the services directory's editors' screens end to end, in the web app deployed for
 * the cell operator's staff (APP_MODE=editor), against the real staff realm, the core and its catalogue database, with
 * the cell's content key on SoftHSM. Two staff members of the operator's institution enrol a security key from their
 * invitation; the editor registers a source, writes a procedure and submits it; the author is never offered the
 * approval; the approver sends it back with a comment, then attests the human review and legal verification, approves it (signed in the HSM) and publishes it; the
 * public API serves the signed version; a reader's error report is decided; a new version starts from the published
 * one. Synthetic content only: a test procedure citing a test source on an invalid domain.
 * Run by run.sh (EDITOR_URL, KC_URL, CORE_URL, MAIL_URL, KC_ADMIN_PASSWORD).
 */
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const { audit, auditLanguages, finish } = require('../accessibility/audit.cjs');
const { KC, WS_CB, TENANT, check, info, stamp, admin, activationMail, newContext, addAuthenticator, waitFor, core, visible, submit, activate, tag } = lib;

const ED = process.env.EDITOR_URL;
const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);
const hasNotice = (page, n, ms = 15000) => waitFor(async () => (await notice(page)) === n, ms);
const state = (page) => page.locator('[data-testid=editor-version]').getAttribute('data-state').catch(() => null);

/** The staff web app's callback registered on its client (deployment setting, like the production URL). */
async function registerEditorApp() {
  const c = (await admin('GET', 'civora-staff/clients?clientId=civora-staff-web'))[0];
  await admin('PUT', `civora-staff/clients/${c.id}`, { ...c, redirectUris: [...new Set([...c.redirectUris, `${ED}/auth/callback`])] });
}

/** A staff member of the operator's institution with the given realm roles, who enrols a security key from the invitation. */
async function staffMember(browser, who, roles) {
  const email = `${who}.${tag()}@example.invalid`;
  const id = await admin('POST', 'civora-staff/users', { username: email, email, enabled: true, attributes: { tenant_id: [TENANT] } });
  const rs = await Promise.all(roles.map((r) => admin('GET', `civora-staff/roles/${r}`)));
  await admin('POST', `civora-staff/users/${id}/role-mappings/realm`, rs);
  await admin('PUT', `civora-staff/users/${id}/execute-actions-email?lifespan=3600&client_id=civora-workspace&redirect_uri=${encodeURIComponent(WS_CB)}`,
    ['VERIFY_EMAIL', 'webauthn-register', 'UPDATE_PASSWORD']);
  const x = await newContext(browser, 'fr');
  await addAuthenticator(x.page, 'usb');
  const act = await activate(x.page, (await activationMail(email)).link);
  return { email, password: act.password, x, seen: act.seen };
}

/** Opens a page of the editor app; signs in on Keycloak's pages if asked (password, then the security key). */
async function open(m, path, ready) {
  await m.x.page.goto(`${ED}${path}`);
  if (m.x.page.url().startsWith(KC) || (await waitFor(() => m.x.page.url().startsWith(KC), 3000))) {
    if (await waitFor(() => visible(m.x.page, '#password'), 10000)) {
      if (await visible(m.x.page, '#username')) await m.x.page.locator('#username').fill(m.email);
      await m.x.page.locator('#password').fill(m.password);
      await submit(m.x.page);
    }
    if (await waitFor(() => visible(m.x.page, '#authenticateWebAuthnButton'), 10000)) await m.x.page.locator('#authenticateWebAuthnButton').click();
  }
  return waitFor(() => visible(m.x.page, ready), 20000);
}

/** One step of the workflow from the version page (the button of its form). */
async function act(m, action, extra) {
  const form = m.x.page.locator(`[data-testid=form-${action}]`);
  if (!(await form.isVisible().catch(() => false))) return false;
  if (extra) await extra(form);
  await form.locator(`[data-testid=action-${action}]`).click();
  return true;
}

(async () => {
  await lib.refreshAdmin();
  await registerEditorApp();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const csp = [];
  try {
    stamp('two staff members of the operator\'s institution: an editor, and an approver (who also edits)');
    const ed = await staffMember(browser, 'editor', ['catalogue-editor']);
    const ap = await staffMember(browser, 'approver', ['catalogue-approver', 'catalogue-editor']);
    check('each enrolled a security key and a password from the invitation', ed.seen.includes('SECURITY-KEY') && ap.seen.includes('SECURITY-KEY'), `${ed.seen} / ${ap.seen}`);
    for (const m of [ed, ap]) m.x.page.on('console', (msg) => { if (/Content Security Policy/i.test(msg.text())) csp.push(msg.text()); });

    check('the editor signs in to the staff web app (security key) and sees the work in progress', await open(ed, '/fr/editor', '[data-testid=editor-worklist]'));
    check('the session is the staff realm\'s, through the staff client: the core accepts it (the worklist answered)',
      !(await visible(ed.x.page, '[data-testid=editor-unavailable]')), await ed.x.page.locator('main').innerText().catch(() => ''));

    await auditLanguages(ed.x.page, 'editor worklist');
    for (const [p, ready, label] of [['', '[data-testid=sign-out]', 'editor home'], ['/security', '[data-testid=sessions]', 'editor security']]) {
      await open(ed, `/fr${p}`, ready);
      await auditLanguages(ed.x.page, label);
    }
    stamp('a source, then a procedure citing it');
    await open(ed, '/fr/editor/sources', '[data-testid=source-form]');
    const url = `https://procedures.civora-cell.invalid/source-${tag()}`;
    await ed.x.page.locator('[data-testid=source-title]').fill('Page de test des démarches');
    await ed.x.page.locator('[data-testid=source-publisher]').fill('Ministère de test');
    await ed.x.page.locator('[data-testid=source-url]').fill(url);
    await ed.x.page.locator('[data-testid=source-add]').click();
    check('the source is registered (notice, listed with its identifier)', await hasNotice(ed.x.page, 'editorSaved'));
    await auditLanguages(ed.x.page, 'editor sources');
    const sourceId = await ed.x.page.locator(`li:has(a[href="${url}"]) [data-testid=source-id]`).innerText().catch(() => '');
    check('its identifier is shown, to cite it', /^[0-9a-f-]{36}$/.test(sourceId), sourceId);

    const n = String(Math.floor(Math.random() * 900) + 100);
    const code = `TN-EDT-${n}`;
    const today = new Date().toISOString().slice(0, 10);
    const draft = {
      title: { ar: 'شهادة تجريبية للاختبار', fr: 'Attestation de test' }, summary: { ar: 'ملخّص تجريبي لهذا الإجراء', fr: 'Résumé de démonstration' },
      institution: { ar: 'بلدية تجريبية', fr: 'Municipalité de test' }, online_url: null, processing_time: null, change_note: 'Première version', last_verified_on: today,
      requirements: [
        { kind: 'step', position: 1, text: { ar: 'تقديم الطلب', fr: 'Déposer la demande' }, source_ids: [sourceId] },
        { kind: 'document', position: 1, text: { ar: 'بطاقة التعريف الوطنية', fr: 'Carte d’identité nationale' }, source_ids: [sourceId] },
        { kind: 'fee', position: 1, text: { ar: 'معلوم الطابع', fr: 'Droit de timbre' }, amount_tnd: 2, source_ids: [sourceId] },
      ],
      office_ids: [],
    };
    await open(ed, '/fr/editor/new', '[data-testid=new-form]');
    await auditLanguages(ed.x.page, 'editor new procedure');
    await ed.x.page.locator('[data-testid=new-code]').fill(code);
    await ed.x.page.locator('[data-testid=new-slug]').fill(`editor-test-${n}`);
    await ed.x.page.locator('[data-testid=new-category]').fill('civil-status');
    await ed.x.page.locator('[data-testid=draft-text]').fill('{ not json');
    await ed.x.page.locator('[data-testid=new-create]').click();
    check('a draft that is not JSON is refused, and kept in the form', await hasNotice(ed.x.page, 'editorDraftNotJson')
      && (await ed.x.page.locator('[data-testid=draft-text]').inputValue()) === '{ not json');
    await audit(ed.x.page, 'editor new procedure, refused');
    await ed.x.page.locator('[data-testid=new-code]').fill(code);
    await ed.x.page.locator('[data-testid=new-slug]').fill(`editor-test-${n}`);
    await ed.x.page.locator('[data-testid=new-category]').fill('civil-status');
    await ed.x.page.locator('[data-testid=draft-text]').fill(JSON.stringify(draft, null, 2));
    await ed.x.page.locator('[data-testid=new-create]').click();
    check('the procedure is created with its first draft (version page, notice)', await hasNotice(ed.x.page, 'editorSaved') && (await state(ed.x.page)) === 'draft');
    const versionUrl = ed.x.page.url().split('?')[0];
    await auditLanguages(ed.x.page, 'editor draft');
    check('the content checks: nothing blocks the approval', await visible(ed.x.page, '[data-testid=qa-clear]'));
    check('the test source is flagged for the reviewers (not an official .tn address)', await visible(ed.x.page, '[data-testid=qa-reviews]'));
    check('nothing is missing before review', !(await visible(ed.x.page, '[data-testid=missing]')));

    await ed.x.page.locator('[data-testid=draft-text]').fill(JSON.stringify({ ...draft, change_note: 'Première version, relue' }, null, 2));
    await ed.x.page.locator('[data-testid=action-save]').click();
    check('the draft is saved again', await hasNotice(ed.x.page, 'editorSaved'));
    check('submitted for review', await act(ed, 'submit') && await hasNotice(ed.x.page, 'editorSubmitted') && (await state(ed.x.page)) === 'in-review');
    check('four-eyes: the author is not offered the approval', !(await visible(ed.x.page, '[data-testid=form-approve]')) && await visible(ed.x.page, '[data-testid=form-request-changes]'));

    stamp('the approver: changes requested, then approved (signed in the HSM) and published');
    check('the approver signs in and finds it waiting', await open(ap, '/fr/editor', `[data-testid=work-${code}-1][data-state=in-review]`));
    await open(ap, versionUrl.slice(ED.length), '[data-testid=editor-version]');
    check('the approver is offered the approval', await visible(ap.x.page, '[data-testid=form-approve]'));
    check('a request for changes needs a comment', await act(ap, 'request-changes', (f) => f.locator('[data-testid=comment]').fill('Préciser le montant du droit de timbre.'))
      && await hasNotice(ap.x.page, 'editorChangesRequested') && (await state(ap.x.page)) === 'draft');
    check('the log shows the request with its comment', /Préciser le montant/.test(await ap.x.page.locator('[data-testid=review-log]').innerText().catch(() => '')));
    await open(ed, '/fr/editor', `[data-testid=work-${code}-1][data-state=draft]`);
    check('the editor sees it back, with the comment, on the worklist', /Préciser le montant/.test(await ed.x.page.locator(`[data-testid=work-${code}-1]`).innerText()));
    await open(ed, versionUrl.slice(ED.length), '[data-testid=editor-version]');
    check('resubmitted', await act(ed, 'submit') && await hasNotice(ed.x.page, 'editorSubmitted'));
    await open(ap, versionUrl.slice(ED.length), '[data-testid=editor-version]');
    check('the approval asks for the attestation of the human review and legal verification', await visible(ap.x.page, '[data-testid=attestation]'));
    await auditLanguages(ap.x.page, 'editor version to approve');
    const attest = async (f) => {
      for (const k of ['sources', 'legal', 'findings']) await f.locator(`[data-testid=attest-${k}]`).check();
      await f.locator('[data-testid=attest-note]').fill('Chaque partie comparée à sa source ; texte en vigueur (données de test).');
    };
    check('approved: attested, then signed with the cell\'s content key', await act(ap, 'approve', attest) && await hasNotice(ap.x.page, 'editorApproved', 20000) && (await state(ap.x.page)) === 'approved');
    check('published', await act(ap, 'publish') && await hasNotice(ap.x.page, 'editorPublished') && (await state(ap.x.page)) === 'published');

    await auditLanguages(ap.x.page, 'editor version published');
    const pub = await core(undefined, `/v1/services/${code}/versions/1/content`);
    const keys = await core(undefined, '/v1/catalogue/keys');
    check('the public API serves the published version and its detached signature', pub.status === 200 && /^[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]+$/.test(pub.body?.signature ?? ''), pub.raw.slice(0, 200));
    check('the content key is published for anyone checking a page', keys.status === 200 && keys.body?.keys?.[0]?.kid === 'catalogue-content-1', keys.raw.slice(0, 200));
    check('the log of version 1: submitted, changes requested, submitted, approved, published',
      /Soumise[\s\S]*Modifications demandées[\s\S]*Soumise[\s\S]*Approuvée[\s\S]*Publiée/.test(await ap.x.page.locator('[data-testid=review-log]').innerText().catch(() => '')));

    stamp('a reader\'s error report, decided by the editor; a new version from the published one');
    const rep = await core(undefined, '/v1/feedback/content-errors', post({ service_code: code, version: 1, message: 'Le montant du timbre a changé.' }));
    check('a reader reports an error on the published version', rep.status === 201, rep.raw.slice(0, 200));
    await open(ed, '/fr/editor/reports', '[data-testid=editor-reports]');
    const item = ed.x.page.locator('li.card', { hasText: 'Le montant du timbre a changé.' });
    if (check('the editor sees the report', await waitFor(() => item.isVisible().catch(() => false), 10000))) {
      await auditLanguages(ed.x.page, 'editor reports');
      await item.locator('input[name=note]').fill('Corrigé dans la version 2.');
      await item.locator('button[value=accept]').click();
      check('the report is accepted with a note', await hasNotice(ed.x.page, 'editorReportDecided'));
    }
    await open(ed, versionUrl.slice(ED.length), '[data-testid=editor-version]');
    check('a new version starts from the published one', await act(ed, 'new-version') && await hasNotice(ed.x.page, 'editorNewVersion')
      && (await state(ed.x.page)) === 'draft' && /\/v\/2$/.test(ed.x.page.url().split('?')[0]));

    for (const [lang, dir, locale] of [['ar', 'rtl', 'ar-TN'], ['en', 'ltr', 'en']]) {
      await open(ed, `/${lang}/editor`, '[data-testid=editor-worklist]');
      const h = await ed.x.page.evaluate(() => ({ lang: document.documentElement.lang, dir: document.documentElement.dir }));
      check(`the worklist in ${lang}: ${locale}, ${dir}`, h.lang === locale && h.dir === dir, JSON.stringify(h));
    }
    await open(ed, '/fr/services/search?q=attestation', '[data-testid=services-search-results]');
    await auditLanguages(ed.x.page, 'service search with results');
    finish('editor', check);
    check('no Content Security Policy violation on the editors\' pages', csp.length === 0, csp.slice(0, 2).join(' | '));
    info(`procedure ${code} (synthetic) published by the journey`);
    for (const m of [ed, ap]) await m.x.context.close();
  } finally {
    await browser.close();
  }
  stamp('services directory editors: done');
  process.exit(lib.failures() ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
