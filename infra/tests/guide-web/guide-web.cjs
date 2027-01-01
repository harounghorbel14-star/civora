'use strict';
/**
 * The Guide in the citizen web app, in a real browser (Phase 10 work package 8, P10-D6; docs/phase-10/08).
 *
 *   - guide-ai on PostgreSQL with pgvector, the 26 Phase 5 drafts (dev and test only, P10-DEC2), and no model: every
 *     answer is quoted from the passages, so this run gives the same answers every time;
 *   - the web app's production build, started with GUIDE_URL (no Keycloak or core is needed: the Guide needs no sign-in);
 *   - Chromium (Playwright) with axe-core (WCAG 2.2 A and AA) in Arabic (right to left), French and English, with
 *     scripts and without.
 *
 * What it shows: answers with their passages and sources, marked with the language they are in; the draft label; a
 * refusal for an eligibility question with the way to the institution; personal details removed before anything is
 * stored; feedback reaching guide-ai's store; the conversation's token only in an HttpOnly cookie; the browser never
 * calling guide-ai; the page saying so when guide-ai is down. Work package 10b (P10-D9; docs/phase-10/14): a pasted
 * notice explained in each language, the personal details removed before anything reads it and never sent back to the
 * browser, nothing of it stored, with scripts and without.
 *
 * Needs GUIDE_E2E_ADMIN_URL (a PostgreSQL superuser, pgvector available), the guide and web packages built, and
 * Playwright (NODE_PATH in CI).
 */
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const GUIDE = path.join(REPO, 'services', 'guide');
const WEB = path.join(REPO, 'apps', 'web');
const { Client } = require(require.resolve('pg', { paths: [GUIDE] }));
const { chromium } = require('playwright');
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(REPO, 'apps', 'directory')] }), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const ADMIN = process.env.GUIDE_E2E_ADMIN_URL;
if (!ADMIN) { process.stderr.write('GUIDE_E2E_ADMIN_URL is not set (a PostgreSQL superuser URL)\n'); process.exit(64); }
const GUIDE_PORT = Number(process.env.GUIDE_E2E_GUIDE_PORT ?? 3390);
const WEB_PORT = Number(process.env.GUIDE_E2E_WEB_PORT ?? 3391);
const WEB_URL = `http://localhost:${WEB_PORT}`;
const TENANT = '7d1f3c2a-5b6e-4f80-9a1b-2c3d4e5f6a7b';
const SUFFIX = `${Date.now()}_${process.pid}`;
const PASSWORDS = { civora_guide_app: 'test-only-guide-web-app', civora_guide_store_app: 'test-only-guide-web-store' };
// A synthetic national identity number (99…): never a real person's.
const SYNTHETIC_CIN = '99000417';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? ` — ${detail}` : ''}\n`);
}

const children = [];
function start(name, cmd, args, opts) {
  const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = [];
  const keep = (b) => { log.push(b.toString()); if (log.length > 400) log.shift(); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  children.push({ name, child, log });
  return { child, log };
}
async function waitFor(url, label, ok = (s) => s === 200, seconds = 120) {
  for (let i = 0; i < seconds * 2; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(2000) }); if (ok(r.status)) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  for (const c of children) process.stderr.write(`--- ${c.name}\n${c.log.join('').slice(-4000)}\n`);
  throw new Error(`${label} did not answer at ${url}`);
}

async function admin(fn) {
  const c = new Client({ connectionString: ADMIN });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
const dbUrl = (db, role) => {
  const u = new URL(ADMIN);
  u.pathname = `/${db}`;
  if (role) { u.username = role; u.password = PASSWORDS[role]; }
  return u.toString();
};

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

/**
 * The audit of a page served to a browser without scripts: axe needs scripts, so the HTML the server sent is served
 * again, at its own address, to a page that has them; its stylesheets load, its scripts are refused (nothing hydrates).
 */
async function axeHtml(browser, url, html, label) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.route('**/*', (r) => {
    if (r.request().url() === url) return r.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    return r.request().resourceType() === 'script' ? r.abort() : r.continue();
  });
  await page.goto(url, { waitUntil: 'load' });
  const out = await axe(page, label);
  await context.close();
  return out;
}

async function ask(page, question) {
  const before = await page.locator('[data-testid=guide-exchange]').count();
  await page.fill('[data-testid=guide-question]', question);
  await page.click('[data-testid=guide-submit]');
  await page.waitForFunction((n) => document.querySelectorAll('[data-testid=guide-exchange]').length > n
    || document.querySelector('[role=alert][data-testid^=guide-error-]'), before, { timeout: 90_000 });
  return page.locator('[data-testid=guide-exchange]').last();
}

const PAGES = {
  ar: { dir: 'rtl', docs: 'ما هي الوثائق المطلوبة للنفاذ إلى المعلومة؟', eligibility: 'هل يحق لي الحصول على معلومة من هيكل عمومي؟', answerLang: 'ar-TN', dialect: 'شنوة الأوراق اللازمة باش نطلب النفاذ للمعلومة؟' },
  fr: { dir: 'ltr', docs: 'Quels documents faut-il pour demander l\'accès à l\'information ?', eligibility: 'Suis-je éligible pour obtenir une information d\'une administration ?', answerLang: 'fr-TN' },
  en: { dir: 'ltr', docs: 'What documents do I need to request access to information?', eligibility: 'Am I eligible to get information from a public body?', answerLang: 'fr-TN' },
};

async function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-web-'));
  const pub = `guide_web_pub_${SUFFIX}`;
  const store = `guide_web_store_${SUFFIX}`;
  let browser;
  try {
    // 1. The two databases (the corpus in pg-public, the conversations apart: P10-A2), their accounts, the migrations.
    await admin(async (c) => {
      await c.query(`create database ${pub}`);
      await c.query(`create database ${store}`);
      for (const [role, pw] of Object.entries(PASSWORDS)) {
        await c.query(`do $$ begin if not exists (select from pg_roles where rolname = '${role}') then create role ${role} login nobypassrls; end if; end $$`);
        await c.query(`alter role ${role} login nobypassrls password '${pw}'`);
      }
    });
    const migrate = (db, dir, table) => execFileSync(path.join(GUIDE, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', dir, '--migration-file-language', 'sql', '--migrations-table', table, '--check-order'],
      { cwd: GUIDE, env: { ...process.env, DATABASE_URL: dbUrl(db) }, stdio: 'pipe' });
    migrate(pub, 'migrations-public', 'schema_migrations_guide');
    migrate(store, 'migrations-store', 'schema_migrations_guide_store');
    const guideEnv = {
      ...process.env, CIVORA_ENV: 'test', PORT: String(GUIDE_PORT),
      GUIDE_PUBLIC_DATABASE_URL: dbUrl(pub, 'civora_guide_app'), GUIDE_STORE_DATABASE_URL: dbUrl(store, 'civora_guide_store_app'),
      GUIDE_DRAFTS_DIR: path.join(REPO, 'content', 'tn', 'curation'), GUIDE_OPERATOR_TENANT: TENANT,
      // No staff route is used here; the issuer is never reached.
      OIDC_ISSUER_STAFF: 'http://127.0.0.1:9/realms/civora-staff',
      // Every call comes from the web app, which names the person's address (docs/phase-10/08 §3).
      GUIDE_TRUST_PROXY: 'true',
    };
    delete guideEnv.GUIDE_MODELS_DIR;
    execFileSync(process.execPath, [path.join(GUIDE, 'dist', 'src', 'tools', 'load-drafts.js')], { cwd: REPO, env: guideEnv, stdio: 'pipe' });

    // 2. guide-ai and the web app.
    const guide = start('guide-ai', process.execPath, [path.join(GUIDE, 'dist', 'src', 'main.js')], { cwd: REPO, env: guideEnv });
    await waitFor(`http://127.0.0.1:${GUIDE_PORT}/healthz/ready`, 'guide-ai');
    const keyFile = path.join(work, 'web-client.pem');
    fs.writeFileSync(keyFile, crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    start('web', process.execPath, [path.join(WEB, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(WEB_PORT)], {
      cwd: WEB,
      env: {
        ...process.env, NEXT_TELEMETRY_DISABLED: '1', CIVORA_ENV: 'test', APP_ORIGIN: WEB_URL, OIDC_ISSUER: 'http://localhost:9/realms/civora-citizens',
        OIDC_CLIENT_KEY_FILE: keyFile, CORE_URL: 'http://127.0.0.1:9', GUIDE_URL: `http://127.0.0.1:${GUIDE_PORT}`,
      },
    });
    await waitFor(`${WEB_URL}/fr/guide`, 'the web app');

    browser = await chromium.launch();
    const a11y = [];
    const guideCalls = [];

    // 3. Each language, with scripts.
    for (const [lang, p] of Object.entries(PAGES)) {
      const context = await browser.newContext({ locale: lang === 'ar' ? 'ar-TN' : lang === 'fr' ? 'fr-TN' : 'en' });
      const page = await context.newPage();
      page.on('request', (r) => { if (new URL(r.url()).port === String(GUIDE_PORT)) guideCalls.push(r.url()); });
      await page.goto(`${WEB_URL}/${lang}/guide`);
      await page.waitForLoadState('networkidle');
      const html = await page.evaluate(() => ({ lang: document.documentElement.lang, dir: document.documentElement.dir, title: document.title }));
      check(`${lang}: the page is in its language and direction (${p.dir})`, html.dir === p.dir && html.lang.startsWith(lang), JSON.stringify(html));
      check(`${lang}: the disclaimer is shown before any question`, (await page.textContent('[data-testid=guide-disclaimer]'))?.length > 40);
      check(`${lang}: the Guide is in the navigation, marked as the current page`, await page.locator(`nav a[href="/${lang}/guide"][aria-current=page]`).count() === 1);
      a11y.push(...await axe(page, `${lang} empty`));

      const first = await ask(page, p.docs);
      const outcome = await first.getAttribute('data-outcome');
      check(`${lang}: a question about documents is answered (quoted: no model)`, outcome === 'answered' && await first.getAttribute('data-mode') === 'extractive', `${outcome}`);
      const answer = first.locator('[data-testid=guide-answer]');
      check(`${lang}: the answer is marked with the language it is in (${p.answerLang})`, await answer.getAttribute('lang') === p.answerLang
        && await answer.getAttribute('dir') === (p.answerLang === 'ar-TN' ? 'rtl' : 'ltr'));
      const cites = await first.locator('[data-testid=guide-cite]').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
      const targets = await Promise.all(cites.map((h) => page.locator(`[id="${h.slice(1)}"]`).count()));
      check(`${lang}: every citation links to its passage in the sources (${cites.length})`, cites.length >= 2 && targets.every((n) => n === 1), JSON.stringify(cites));
      check(`${lang}: each passage names an official source`, await first.locator('[data-testid=guide-sources] a[href^="https://"]').count() >= 1);
      const notices = await first.locator('[data-testid=guide-notice]').allTextContents();
      check(`${lang}: the draft label is shown, and on the procedure`, notices.some((n) => /draft|Brouillon|مسودة/i.test(n)) && await first.locator('[data-testid=guide-card-draft]').count() >= 1, JSON.stringify(notices));
      if (lang === 'en') check('en: an English question says the answer quotes the French text', notices.some((n) => /quotes the French text/.test(n)));
      if (cites.length) {
        await first.locator('[data-testid=guide-cite]').first().click();
        check(`${lang}: following a citation reaches its passage`, await page.evaluate(() => !!document.querySelector(':target')));
      }
      a11y.push(...await axe(page, `${lang} answered`));

      // Feedback into the review queue.
      await first.locator('[data-testid=guide-feedback-reason]').selectOption('incomplete');
      await first.locator('[data-testid=guide-feedback-down]').click();
      await first.locator('[data-testid=guide-feedback-sent]').waitFor({ timeout: 15_000 }).then(() => check(`${lang}: feedback is sent`, true), () => check(`${lang}: feedback is sent`, false));

      const second = await ask(page, p.eligibility);
      check(`${lang}: an eligibility question is refused, with the way to the institution`, await second.getAttribute('data-refusal') === 'eligibility'
        && await second.locator(`[data-testid=guide-contact] a[href="/${lang}/offices/"]`).count() === 1);
      check(`${lang}: the page keeps the conversation (2 exchanges)`, await page.locator('[data-testid=guide-exchange]').count() === 2);
      if (process.env.GUIDE_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.GUIDE_E2E_SHOTS, `guide-${lang}.png`), fullPage: true });
      a11y.push(...await axe(page, `${lang} refused`));

      if (p.dialect) {
        const third = await ask(page, p.dialect);
        check('ar: a question in Tunisian Arabic is answered from the Arabic text', await third.getAttribute('data-outcome') === 'answered'
          && await third.locator('[data-testid=guide-answer]').getAttribute('lang') === 'ar-TN');
      }

      const cookies = await context.cookies();
      const c = cookies.find((k) => /civora_guide$/.test(k.name));
      check(`${lang}: the conversation is in an HttpOnly, SameSite=Strict cookie, out of scripts' reach`, !!c && c.httpOnly && c.sameSite === 'Strict'
        && !(await page.content()).includes(c.value.split('.')[1]) && !(await page.evaluate(() => document.cookie)).includes('civora_guide'));
      await page.click('[data-testid=guide-new]');
      await page.waitForFunction(() => document.querySelectorAll('[data-testid=guide-exchange]').length === 0, null, { timeout: 15_000 }).catch(() => undefined);
      const after = (await context.cookies()).find((k) => /civora_guide$/.test(k.name));
      check(`${lang}: "new conversation" clears the page and the cookie`, await page.locator('[data-testid=guide-exchange]').count() === 0 && !after);
      await context.close();
    }

    // 4. Personal details: removed before anything is stored, and the person is told.
    {
      const context = await browser.newContext({ locale: 'fr-TN' });
      const page = await context.newPage();
      await page.goto(`${WEB_URL}/fr/guide`);
      const ex = await ask(page, `Mon numéro de CIN est ${SYNTHETIC_CIN}. Quels documents faut-il pour demander l'accès à l'information ?`);
      const notices = await ex.locator('[data-testid=guide-notice]').allTextContents();
      check('fr: an identity number in the question is removed, and the page says so', notices.some((n) => /données personnelles/.test(n)), JSON.stringify(notices));
      const c = new Client({ connectionString: dbUrl(store) });
      await c.connect();
      const stored = await (async () => {
        try {
          const q = await c.query('select question from guide_store.message');
          const f = await c.query('select rating, reason from guide_store.feedback');
          return { questions: q.rows.map((r) => r.question), feedback: f.rows };
        } finally { await c.end(); }
      })();
      check('guide-ai stored the questions without the identity number', stored.questions.length >= 8 && stored.questions.every((q) => !q.includes(SYNTHETIC_CIN)), `${stored.questions.length}`);
      check('each language’s feedback reached the review queue (down, incomplete)', stored.feedback.filter((f) => f.rating === 'down' && f.reason === 'incomplete').length === 3, JSON.stringify(stored.feedback));
      await context.close();
    }

    // 4b. A notice, explained (10b, P10-D9): the synthetic notices of guide-ai's tests, in each language.
    {
      const N = require(path.join(GUIDE, 'dist', 'src', 'notice.fixtures.js'));
      const NOTICES = {
        ar: { text: N.NOTICE_AR, gone: ['صالح بن', 'التجريبي', '98765432', '88812', 'نهج التجربة'] },
        fr: { text: N.NOTICE_FR, gone: ['Synthetique', 'Exemple', "rue de l'Essai", '99000418', 'AJ/2026/0417'] },
        en: { text: N.NOTICE_EN, gone: ['Synthetic Sample', 'synthetic.sample', '98 765 432', 'TX-2026-55120', '3 March 1985'] },
      };
      const count = async () => {
        const c = new Client({ connectionString: dbUrl(store) });
        await c.connect();
        try { return Number((await c.query('select count(*)::int as n from guide_store.message')).rows[0].n); } finally { await c.end(); }
      };
      const stored = await count();
      const leaks = [];
      for (const [lang, n] of Object.entries(NOTICES)) {
        const context = await browser.newContext({ locale: lang === 'ar' ? 'ar-TN' : lang === 'fr' ? 'fr-TN' : 'en' });
        const page = await context.newPage();
        page.on('request', (r) => { if (new URL(r.url()).port === String(GUIDE_PORT)) guideCalls.push(r.url()); });
        await page.goto(`${WEB_URL}/${lang}/guide`);
        await page.click('[data-testid=guide-notice-link]');
        await page.waitForSelector('[data-testid=gn-page]');
        check(`${lang}: the Guide page links to the notice page, in its language`, new URL(page.url()).pathname === `/${lang}/guide/notice`
          && await page.evaluate(() => document.documentElement.dir) === PAGES[lang].dir);
        check(`${lang}: signed out, the notice page offers no "keep", only the way to sign in`, await page.locator('[data-testid=gn-keep]').count() === 0
          && await page.locator('[data-testid=gn-sign-in]').count() === 1);
        a11y.push(...await axe(page, `${lang} notice form`));
        await page.fill('[data-testid=gn-notice]', n.text);
        await page.click('[data-testid=gn-submit]');
        await page.waitForSelector('[data-testid=gn-result], [role=alert][data-testid^=gn-error-]', { timeout: 90_000 });
        const result = page.locator('[data-testid=gn-result]');
        const read = (await page.textContent('[data-testid=gn-read]').catch(() => '')) ?? '';
        check(`${lang}: the notice is explained, with the text the Guide read`, await result.count() === 1 && /\[(name|reference|address|phone|national-id|email|date-of-birth)\]/.test(read), read.slice(0, 120));
        check(`${lang}: the personal details are not in the text the Guide read`, n.gone.every((g) => !read.includes(g)), n.gone.filter((g) => read.includes(g)).join(', '));
        const html = await page.content();
        const left = n.gone.filter((g) => html.includes(g) || html.includes(g.replace(/'/g, '&#x27;')));
        if (left.length) leaks.push(`${lang}: ${left.join(', ')}`);
        check(`${lang}: the pasted text does not come back to the page, nor stays in the form`, left.length === 0 && await page.inputValue('[data-testid=gn-notice]') === '', left.join(', '));
        check(`${lang}: the explanation ends with guide-ai's disclaimer, and says nothing was kept`, (await page.textContent('[data-testid=gn-disclaimer]'))?.length > 40
          && await result.getAttribute('data-kept') === 'no');
        if (lang !== 'en') {
          check(`${lang}: the procedure is found, quoted from its passages (no model), with its sources`, await result.getAttribute('data-outcome') === 'answered'
            && await result.getAttribute('data-mode') === 'extractive' && await result.locator('[data-testid=gn-sources] a[href^="https://"]').count() >= 1
            && await result.locator('[data-testid=guide-card-draft]').count() >= 1);
          const kinds = await result.locator('[data-testid=gn-point]').allTextContents();
          check(`${lang}: the notice's own request and deadline are quoted from it, not reworded`, kinds.length >= 1 && kinds.some((k) => /15 jours|30 يوما/.test(k)), JSON.stringify(kinds));
        }
        a11y.push(...await axe(page, `${lang} notice explained`));
        await context.close();
      }
      check('guide-ai stored nothing of the notices (no history asked)', await count() === stored, `${stored}`);
      // Without scripts: the form posts, and the explanation comes back on the page.
      const context = await browser.newContext({ javaScriptEnabled: false, locale: 'fr-TN' });
      const page = await context.newPage();
      await page.goto(`${WEB_URL}/fr/guide/notice`);
      await page.fill('[data-testid=gn-notice]', NOTICES.fr.text);
      await Promise.all([page.waitForLoadState('load'), page.click('[data-testid=gn-submit]')]);
      await page.waitForSelector('[data-testid=gn-result]', { timeout: 90_000 }).catch(() => undefined);
      const html = await page.content();
      check('fr, without scripts: the notice is explained on the page that comes back, without its personal details',
        await page.locator('[data-testid=gn-result]').count() === 1 && NOTICES.fr.gone.every((g) => !html.includes(g) && !html.includes(g.replace(/'/g, '&#x27;'))));
      a11y.push(...await axeHtml(browser, `${WEB_URL}/fr/guide/notice`, html, 'fr no-script notice'));
      await context.close();
    }

    // 4c. Talk to a person (11a, P10-D11): the request from the Guide's page, in each language; the agent's answer comes
    // back on the same page. The agent's side is the Workspace console's, tested with Keycloak (keycloak-realms
    // guide-history.cjs); here the store is given the answer as the console would leave it.
    {
      const answerAs = async (lang, text) => {
        const c = new Client({ connectionString: dbUrl(store) });
        await c.connect();
        try {
          const r = await c.query(`update guide_store.handoff set state = 'claimed', claimed_by = 'staff:journey-agent', claimed_at = now() - interval '1 minute'
                                    where state = 'waiting' and ui_language = $1 returning id`, [lang]);
          await c.query(`update guide_store.handoff set state = 'answered', answer = $2, answered_by = 'staff:journey-agent', answered_at = now() where id = $1`, [r.rows[0]?.id, text]);
          return r.rowCount;
        } finally { await c.end(); }
      };
      const ANSWERS = { ar: 'يمكنك تقديم المطلب إلى كتابة المحكمة الابتدائية التابعة لمقر سكناك.', fr: 'Déposez la demande au greffe du tribunal de première instance de votre domicile.',
        en: 'File the request at the registry of the court of first instance where you live.' };
      for (const lang of ['ar', 'fr', 'en']) {
        const context = await browser.newContext({ locale: lang === 'ar' ? 'ar-TN' : lang === 'fr' ? 'fr-TN' : 'en' });
        const page = await context.newPage();
        page.on('request', (r) => { if (new URL(r.url()).port === String(GUIDE_PORT)) guideCalls.push(r.url()); });
        await page.goto(`${WEB_URL}/${lang}/guide/handoff`);
        check(`${lang}: with no conversation yet, the hand-off page asks to ask the Guide first`, await page.locator('[data-testid=ho-none]').count() === 1
          && await page.locator('[data-testid=ho-form]').count() === 0);
        await page.goto(`${WEB_URL}/${lang}/guide`);
        await ask(page, PAGES[lang].docs);
        await page.click('[data-testid=guide-handoff-link]');
        await page.waitForSelector('[data-testid=ho-page]');
        check(`${lang}: the Guide page links to "talk to a person", in its language, with what the agent sees`, new URL(page.url()).pathname === `/${lang}/guide/handoff`
          && await page.evaluate(() => document.documentElement.dir) === PAGES[lang].dir && (await page.textContent('[data-testid=ho-privacy]'))?.length > 60
          && await page.locator('[data-testid=ho-form] [data-testid=ho-consent][required]').count() === 1);
        a11y.push(...await axe(page, `${lang} hand-off form`));
        await page.fill('[data-testid=ho-note]', `Ma CIN est ${SYNTHETIC_CIN}, merci.`);
        await page.check('[data-testid=ho-consent]');
        await Promise.all([page.waitForURL(/notice=handoffRequested/, { timeout: 15_000 }).catch(() => undefined), page.click('[data-testid=ho-submit]')]);
        check(`${lang}: the request is sent and waits for an agent; the page says to come back`, await page.locator('[data-testid=ho-status][data-state=waiting]').count() === 1
          && await page.locator('[data-notice=handoffRequested]').count() === 1 && await page.locator('[data-testid=ho-come-back]').count() === 1);
        a11y.push(...await axe(page, `${lang} hand-off waiting`));
        check(`${lang}: an agent answers (the store, as the console leaves it)`, await answerAs(lang, ANSWERS[lang]) === 1);
        await page.goto(`${WEB_URL}/${lang}/guide/handoff`);
        check(`${lang}: the agent's answer is on the page, said to be information and not a decision`, (await page.textContent('[data-testid=ho-answer-text]')) === ANSWERS[lang]
          && await page.locator('[data-testid=ho-answer-note]').count() === 1 && await page.locator('[data-testid=ho-withdraw]').count() === 0);
        a11y.push(...await axe(page, `${lang} hand-off answered`));
        await context.close();
      }
      const c = new Client({ connectionString: dbUrl(store) });
      await c.connect();
      const notes = await (async () => { try { return (await c.query('select note from guide_store.handoff')).rows.map((r) => r.note); } finally { await c.end(); } })();
      check('guide-ai stored each note without the identity number', notes.length === 3 && notes.every((n) => n && !n.includes(SYNTHETIC_CIN)), JSON.stringify(notes));
      // Without scripts: ask, ask for a person, withdraw.
      const context = await browser.newContext({ javaScriptEnabled: false, locale: 'fr-TN' });
      const page = await context.newPage();
      await page.goto(`${WEB_URL}/fr/guide`);
      await page.fill('[data-testid=guide-question]', PAGES.fr.docs);
      await Promise.all([page.waitForLoadState('load'), page.click('[data-testid=guide-submit]')]);
      await page.waitForSelector('[data-testid=guide-exchange]', { timeout: 90_000 }).catch(() => undefined);
      await page.goto(`${WEB_URL}/fr/guide/handoff`);
      await page.check('[data-testid=ho-consent]');
      await Promise.all([page.waitForLoadState('load'), page.click('[data-testid=ho-submit]')]);
      check('fr, without scripts: the request is sent from the form and waits', await page.locator('[data-testid=ho-status][data-state=waiting]').count() === 1);
      a11y.push(...await axeHtml(browser, `${WEB_URL}/fr/guide/handoff`, await page.content(), 'fr no-script hand-off'));
      await Promise.all([page.waitForLoadState('load'), page.click('[data-testid=ho-withdraw]')]);
      check('fr, without scripts: the person withdraws it, and the page offers a new conversation', await page.locator('[data-testid=ho-status][data-state=withdrawn]').count() === 1
        && await page.locator('[data-notice=handoffWithdrawn]').count() === 1 && await page.locator('[data-testid=ho-new]').count() === 1);
      await context.close();
    }

    // 5. Without scripts: the form posts, and the page shows the answer and takes feedback.
    {
      const context = await browser.newContext({ javaScriptEnabled: false, locale: 'ar-TN' });
      const page = await context.newPage();
      await page.goto(`${WEB_URL}/ar/guide`);
      await page.fill('[data-testid=guide-question]', PAGES.ar.docs);
      await Promise.all([page.waitForLoadState('load'), page.click('[data-testid=guide-submit]')]);
      await page.waitForSelector('[data-testid=guide-exchange]', { timeout: 90_000 }).catch(() => undefined);
      const ex = page.locator('[data-testid=guide-exchange]');
      check('ar, without scripts: the question is answered on the page that comes back', await ex.count() === 1 && await ex.getAttribute('data-outcome') === 'answered');
      a11y.push(...await axeHtml(browser, `${WEB_URL}/ar/guide`, await page.content(), 'ar no-script answered'));
      await context.close();
    }

    check('the browser never called guide-ai: only the web app\'s server did', guideCalls.length === 0, guideCalls.slice(0, 3).join(' '));

    // 6. guide-ai down: the page says so, and stays accessible.
    guide.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    {
      const context = await browser.newContext({ locale: 'fr-TN' });
      const page = await context.newPage();
      await page.goto(`${WEB_URL}/fr/guide`);
      await ask(page, PAGES.fr.docs);
      check('guide-ai down: the page says the Guide cannot answer now, and keeps the question', await page.locator('[data-testid=guide-error-unavailable]').count() === 1
        && await page.inputValue('[data-testid=guide-question]') === PAGES.fr.docs);
      a11y.push(...await axe(page, 'fr unavailable'));
      await context.close();
    }

    check(`axe-core (WCAG 2.2 A and AA): no violation on the Guide's pages in ar, fr and en (${a11y.length})`, a11y.length === 0, a11y.slice(0, 6).join(' | '));
  } finally {
    if (browser) await browser.close().catch(() => undefined);
    for (const c of children) c.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    await admin(async (c) => { for (const db of [pub, store]) await c.query(`drop database if exists ${db} with (force)`); }).catch(() => undefined);
    fs.rmSync(work, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(`\n${results.length - failed} of ${results.length} checks passed\n`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code), (e) => { process.stderr.write(`${e.stack ?? e}\n`); for (const c of children) c.child.kill('SIGTERM'); process.exit(1); });
