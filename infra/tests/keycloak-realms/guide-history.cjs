'use strict';
/**
 * Phase 10, 10b (P10-D8, P10-DB6; doc phase-10/13): a signed-in person's history with the Guide, end to end, through the
 * citizen web app against the real citizens realm and guide-ai (PostgreSQL with pgvector, the 26 drafts, no model).
 * Synthetic people and questions only.
 *   A citizen signs in to the web app (password and authenticator app), connects the Guide without being asked again
 *   (the Guide's own client, civora-guide-web: PAR, DPoP, a pairwise subject; the web app checks it is the same Keycloak
 *   session), finds the history off, turns it on, asks a question with a synthetic phone number in it and is told the
 *   conversation is kept; the history lists it, without the number; the conversation reads back, read-only.
 *   Another citizen, with a history of their own, cannot open the first one's conversation ("not found").
 *   The first deletes that conversation; turning the history off is refused without the confirmation and done with it;
 *   the next conversation is not kept.
 *   10b part b (P10-D9; doc phase-10/14): the second citizen keeps an explained notice (with the synthetic number in it)
 *   in their history; it is listed as a notice and reads back without the number. With the history off, asking to keep
 *   a notice keeps nothing, and the page says so.
 *   The browser never calls guide-ai and holds no token. axe-core (WCAG 2.2 A and AA) on the history's pages in ar, fr, en.
 * Writes GUIDE_HISTORY_OUT (JSON): the synthetic phone number and the citizens' Keycloak ids, for run.sh to check that
 * neither is in guide-ai's databases (a pairwise subject is not the core's) and that the number is in no log.
 * Run by run.sh (WEB_URL, GUIDE_URL, KC_URL, CORE_URL, MAIL_URL, KC_ADMIN_PASSWORD, REPO_DIR, GUIDE_HISTORY_OUT).
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const lib = require('./lib.cjs');
const loss = require('./loss.cjs');
const { KC, check, stamp, sleep, admin, activationMail, newContext, waitFor, core, visible, submit, activate, tag, freshTotp, userByEmail } = lib;

const WEB = process.env.WEB_URL;
const GUIDE_PORT = new URL(process.env.GUIDE_URL).port;
const PACK = { ar: 'ar-TN', fr: 'fr-TN', en: 'en' };
const DIR = { ar: 'rtl', fr: 'ltr', en: 'ltr' };
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(process.env.REPO_DIR, 'apps', 'directory')] }), 'utf8');
// A synthetic number (2 and seven digits from the clock), never a real person's.
const PHONE = `2${String(Date.now() + 7).slice(-7)}`;
const json = (method, body) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const notice = (page) => page.locator('[data-notice]').first().getAttribute('data-notice').catch(() => null);

/**
 * The web app's callbacks on its clients (deployment settings, like the production URLs). The Guide's client has a
 * pairwise subject without a sector identifier, so Keycloak keeps all its callbacks on one host: the web app's. Its
 * list is replaced, and Keycloak's refusal of a second host is checked.
 */
async function registerApps() {
  const client = async (clientId) => (await admin('GET', `civora-citizens/clients?clientId=${clientId}`))[0];
  const web = await client('civora-web');
  await admin('PUT', `civora-citizens/clients/${web.id}`, { ...web, redirectUris: [...new Set([...web.redirectUris, `${WEB}/auth/callback`])] });
  const guide = await client('civora-guide-web');
  const secondHost = await admin('PUT', `civora-citizens/clients/${guide.id}`, { ...guide, redirectUris: [...guide.redirectUris, `${WEB}/auth/guide/callback`] })
    .then(() => false, (e) => /400/.test(String(e)));
  await admin('PUT', `civora-citizens/clients/${guide.id}`, { ...guide, redirectUris: [`${WEB}/auth/guide/callback`] });
  return secondHost;
}

/** Answers Keycloak's sign-in pages (password, authenticator app code) until the browser leaves them. */
async function keycloak(page, who, ms = 30000) {
  const until = Date.now() + ms;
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
  return !page.url().startsWith(KC);
}

/** A Keycloak account id, which is a UUID; anything else is refused, so only that shape reaches GUIDE_HISTORY_OUT. */
const KEYCLOAK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function keycloakId(v) {
  return typeof v === 'string' && KEYCLOAK_ID.test(v) ? v : null;
}

/** A citizen registered through the core, with an authenticator app, signed in to the citizen web app. */
async function citizen(browser, lang) {
  const email = `guide.history.${lang}.${tag()}@example.invalid`;
  await core(undefined, '/v1/registrations', json('POST', { email, locale: PACK[lang] }));
  const x = await newContext(browser, lang);
  const act = await activate(x.page, (await activationMail(email)).link);
  const who = { email, password: act.password, secret: act.secret, x, lang, guideCalls: [], keycloakAsked: 0 };
  x.page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.port === GUIDE_PORT) who.guideCalls.push(r.url());
  });
  await x.page.goto(`${WEB}/${lang}`);
  await x.page.locator('[data-testid=sign-in]').first().click();
  await waitFor(() => x.page.url().startsWith(KC), 10000);
  await keycloak(x.page, who);
  who.ok = await waitFor(() => visible(x.page, '[data-testid=sign-out]'), 15000);
  who.id = keycloakId((await userByEmail('civora-citizens', email))?.id);
  return who;
}

/** Opens a page; counts a stop on Keycloak's sign-in pages (there should be none once the person is signed in). */
async function open(who, url, ready) {
  const { page } = who.x;
  await page.goto(url);
  await waitFor(async () => (page.url().startsWith(KC) && await visible(page, '#password, #otp')) || (await visible(page, ready)), 15000);
  if (page.url().startsWith(KC) && await visible(page, '#password, #otp')) { who.keycloakAsked++; await keycloak(page, who); }
  return waitFor(() => visible(page, ready), 20000);
}

/** Submits a form (server action, post/redirect/get) and returns the notice it leads to. */
async function send(page, button, ms = 20000) {
  await page.evaluate(() => {
    const u = new URL(location.href);
    if (u.searchParams.has('notice')) { u.searchParams.delete('notice'); history.replaceState(history.state, '', u.pathname + u.search); }
  });
  await Promise.all([page.waitForURL((u) => u.searchParams.has('notice'), { timeout: ms }).catch(() => undefined), page.locator(button).first().click()]);
  return waitFor(async () => (new URL(page.url()).searchParams.has('notice') ? notice(page) : null), 10000);
}

/** Connects the Guide from the history page: through the Guide client's sign-in (silent) and back, history off or on. */
async function connect(who) {
  const { page } = who.x;
  if (!(await open(who, `${WEB}/${who.lang}/guide/history`, '[data-testid=gh-connect], [data-testid=gh-status]'))) return false;
  if (await visible(page, '[data-testid=gh-status]')) return true;
  await page.locator('[data-testid=gh-connect-link]').click();
  await waitFor(async () => (page.url().startsWith(KC) && await visible(page, '#password, #otp')) || (await visible(page, '[data-testid=gh-status]')), 20000);
  if (page.url().startsWith(KC)) { who.keycloakAsked++; await keycloak(page, who); }
  return waitFor(() => visible(page, '[data-testid=gh-status]'), 20000);
}

/** Asks the Guide a question from its page; true when an answer (or a refusal) is shown. */
async function ask(who, question) {
  const { page } = who.x;
  if (!(await open(who, `${WEB}/${who.lang}/guide`, '[data-testid=guide-form]'))) return false;
  await page.locator('[data-testid=guide-question]').fill(question);
  await page.locator('[data-testid=guide-submit]').click();
  return waitFor(() => visible(page, '[data-testid=guide-exchange]'), 60000);
}

/** Has a pasted notice explained (10b part b), kept in the history if asked; true when the explanation is shown. */
async function explain(who, text, keep) {
  const { page } = who.x;
  if (!(await open(who, `${WEB}/${who.lang}/guide/notice`, '[data-testid=gn-form]'))) return false;
  await page.locator('[data-testid=gn-notice]').fill(text);
  if (keep) await page.locator('[data-testid=gn-keep]').check();
  await page.locator('[data-testid=gn-submit]').click();
  return waitFor(() => visible(page, '[data-testid=gn-result]'), 60000);
}

/** A synthetic notice (made-up institution wording, name and file number), with the synthetic number in it. */
const NOTICE = `الشركة الوطنية لاستغلال وتوزيع المياه
عدد الملف: 2026/70011
إلى السيد منير بن علي التجريبي المحترم
الهاتف: ${PHONE}
وبعد، نعلمكم أن مطلب الاشتراك في الماء الصالح للشرب الذي تقدمتم به غير مكتمل. يرجى الحضور بمقر الإقليم في أجل أقصاه 30 يوما مصحوبين بنسخة من بطاقة التعريف الوطنية.`;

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
  if (await page.evaluate(() => document.documentElement.dir) !== DIR[label.slice(0, 2)]) out.push(`${label}: direction`);
  return out;
}

(async () => {
  await lib.refreshAdmin();
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const a11y = [];
  const ids = [];
  try {
    check('the Guide\'s client keeps its callbacks on one host (pairwise subject): Keycloak refuses a second', await registerApps());
    stamp('two synthetic citizens (password and authenticator app), signed in to the citizen web app');
    const a = await citizen(browser, 'fr');
    const b = await citizen(browser, 'ar');
    ids.push(a.id, b.id);
    check('[fr] [ar] two citizens signed in to the web app', a.ok && b.ok && a.id && b.id);
    const ap = a.x.page;

    check('[fr] the history page offers to connect the Guide; connecting it signs in to its own client without asking again (same Keycloak session)',
      await connect(a) && a.keycloakAsked === 0, `asked ${a.keycloakAsked}`);
    check('[fr] off by default', await ap.locator('[data-testid=gh-page]').getAttribute('data-history') === 'off' && await visible(ap, '[data-testid=gh-turn-on]'));
    await a11y.push(...await axe(ap, 'fr history off'));
    check('[fr] turned on', await send(ap, '[data-testid=gh-turn-on]') === 'guideHistoryOn'
      && await ap.locator('[data-testid=gh-page]').getAttribute('data-history') === 'on' && await visible(ap, '[data-testid=gh-empty]'));

    const question = `Quels documents faut-il pour demander l'accès à l'information ? Mon numéro est ${PHONE}`;
    check('[fr] a question asked with the history on: answered, and the page says the conversation is kept', await ask(a, question) && await visible(ap, '[data-testid=guide-kept]'));
    await open(a, `${WEB}/fr/guide/history`, '[data-testid=gh-list]');
    const items = ap.locator('[data-testid=gh-item]');
    const first = await ap.locator('[data-testid=gh-open]').first().innerText().catch(() => '');
    check('[fr] the history lists it, the number taken out', await items.count() === 1 && first.includes('accès à l\'information') && !first.includes(PHONE), first);
    const href = await ap.locator('[data-testid=gh-open]').first().getAttribute('href');
    const conversation = (href ?? '').split('/').pop();
    await a11y.push(...await axe(ap, 'fr history list'));
    await ap.locator('[data-testid=gh-open]').first().click();
    check('[fr] the conversation reads back: the question without the number, the Guide\'s answer; read-only',
      await waitFor(() => visible(ap, '[data-testid=gh-conversation]'), 15000) && await ap.locator('[data-testid=gh-exchange]').count() === 1
        && !(await ap.locator('[data-testid=gh-question]').first().innerText()).includes(PHONE)
        && await visible(ap, '[data-testid=gh-answer], [data-testid=gh-refused]') && await ap.locator('textarea').count() === 0);
    await a11y.push(...await axe(ap, 'fr history conversation'));
    for (const l of ['en']) {
      await open(a, `${WEB}/${l}/guide/history`, '[data-testid=gh-list]');
      await a11y.push(...await axe(ap, `${l} history list`));
      await open(a, `${WEB}/${l}/guide/history/${conversation}`, '[data-testid=gh-conversation]');
      await a11y.push(...await axe(ap, `${l} history conversation`));
    }

    const bp = b.x.page;
    check('[ar] another citizen connects the Guide and turns their own history on', await connect(b) && await send(bp, '[data-testid=gh-turn-on]') === 'guideHistoryOn');
    check('[ar] an empty history of their own; the first citizen\'s conversation is "not found" for them',
      await visible(bp, '[data-testid=gh-empty]') && await open(b, `${WEB}/ar/guide/history/${conversation}`, '[data-notice]') && await notice(bp) === 'guideHistoryNotFound');
    await a11y.push(...await axe(bp, 'ar history on'));
    check('[ar] a question of theirs goes into their history only', await ask(b, 'Comment obtenir un certificat de nationalité ?') && await visible(bp, '[data-testid=guide-kept]')
      && await open(b, `${WEB}/ar/guide/history`, '[data-testid=gh-list]') && await bp.locator('[data-testid=gh-item]').count() === 1);
    await open(b, `${WEB}/ar/guide/history/${(await bp.locator('[data-testid=gh-open]').first().getAttribute('href')).split('/').pop()}`, '[data-testid=gh-conversation]');
    await a11y.push(...await axe(bp, 'ar history conversation'));
    check('[ar] signed in and connected, the notice page offers to keep the notice', await open(b, `${WEB}/ar/guide/notice`, '[data-testid=gn-form]')
      && await visible(bp, '[data-testid=gn-keep]') && !(await visible(bp, '[data-testid=gn-sign-in]')));
    await a11y.push(...await axe(bp, 'ar notice form signed in'));
    check('[ar] a notice explained and kept: the page says so, and the number is not in the text the Guide read', await explain(b, NOTICE, true)
      && await bp.locator('[data-testid=gn-result]').getAttribute('data-kept') === 'yes' && await visible(bp, '[data-testid=gn-kept]')
      && !(await bp.locator('[data-testid=gn-read]').innerText()).includes(PHONE) && (await bp.locator('[data-testid=gn-read]').innerText()).includes('[phone]'));
    await a11y.push(...await axe(bp, 'ar notice kept'));
    await open(b, `${WEB}/ar/guide/history`, '[data-testid=gh-list]');
    const kept = bp.locator('[data-testid=gh-item]', { has: bp.locator('[data-testid=gh-kind-notice]') });
    check('[ar] the history lists it as a notice, beside the conversation', await bp.locator('[data-testid=gh-item]').count() === 2 && await kept.count() === 1);
    await kept.locator('[data-testid=gh-open]').click();
    check('[ar] the notice reads back without the number or the name, with its explanation; read-only',
      await waitFor(() => visible(bp, '[data-testid=gh-conversation]'), 15000) && await bp.locator('[data-testid=gh-exchange]').count() === 1
        && !/منير|70011/.test(await bp.locator('[data-testid=gh-question]').innerText()) && !(await bp.locator('[data-testid=gh-question]').innerText()).includes(PHONE)
        && await visible(bp, '[data-testid=gh-answer], [data-testid=gh-refused]') && await bp.locator('textarea').count() === 0);
    await a11y.push(...await axe(bp, 'ar history notice'));

    await open(a, `${WEB}/fr/guide/history/${conversation}`, '[data-testid=gh-conversation]');
    check('[fr] the first citizen deletes that conversation; it is gone', await send(ap, '[data-testid=gh-delete]') === 'guideHistoryDeleted' && await visible(ap, '[data-testid=gh-empty]'));
    check('[fr] a second question is kept', await ask(a, 'Quels sont les frais pour un extrait de casier judiciaire ?') && await visible(ap, '[data-testid=guide-kept]'));
    await open(a, `${WEB}/fr/guide/history`, '[data-testid=gh-off-form]');
    // The box is required in the page; without it the server refuses too.
    await ap.locator('[data-testid=gh-confirm]').evaluate((el) => el.removeAttribute('required'));
    check('[fr] turning it off without the confirmation is refused; the history stays', await send(ap, '[data-testid=gh-turn-off]') === 'guideHistoryConfirm'
      && await ap.locator('[data-testid=gh-item]').count() === 1);
    await ap.locator('[data-testid=gh-confirm]').check();
    check('[fr] turned off with it: the history is deleted', await send(ap, '[data-testid=gh-turn-off]') === 'guideHistoryOff'
      && await ap.locator('[data-testid=gh-page]').getAttribute('data-history') === 'off');
    check('[fr] the next conversation is not kept', await ask(a, 'Comment renouveler un passeport ?') && !(await visible(ap, '[data-testid=guide-kept]')));
    check('[fr] with the history off, asking to keep a notice keeps nothing, and the page says so', await explain(a, NOTICE, true)
      && await ap.locator('[data-testid=gn-result]').getAttribute('data-kept') === 'no' && await visible(ap, '[data-testid=gn-history-off]'));
    await a11y.push(...await axe(ap, 'fr notice not kept'));
    check('[ar] the other citizen\'s history is untouched', await open(b, `${WEB}/ar/guide/history`, '[data-testid=gh-list]') && await bp.locator('[data-testid=gh-item]').count() === 2);

    // ------------------------------------------------------------------ loss drill (P11-T4): guide-ai goes away, then hangs
    const asking = 'كيف أحصل على شهادة الجنسية؟';
    for (const [how, limit] of [['gone', loss.GONE_MS], ['hanging', loss.HANGS_MS]]) {
      stamp(`loss drill: guide-ai is ${how}`);
      // A new conversation: the next question has to start one.
      await open(b, `${WEB}/ar/guide`, '[data-testid=guide-form]');
      loss.guide.signal(how === 'gone' ? 'SIGKILL' : 'SIGSTOP');
      let back = false;
      try {
        await b.x.context.clearCookies({ name: /guide/i });
        const page = await loss.timed(() => open(b, `${WEB}/ar/guide`, '[data-testid=guide-form]'));
        check(`[ar] guide-ai ${how}: the Guide's page opens all the same`, page.value && page.ms < loss.GONE_MS, `${page.ms} ms`);
        await bp.locator('[data-testid=guide-question]').fill(asking);
        const asked = await loss.timed(async () => { await bp.locator('[data-testid=guide-submit]').click(); return waitFor(() => visible(bp, '[data-testid=guide-error-unavailable]'), 150000); });
        check(`[ar] guide-ai ${how}: "the Guide cannot answer now", the question kept, in ${loss.seconds(limit)}`, asked.value && asked.ms < limit
          && await bp.locator('[data-testid=guide-question]').inputValue() === asking, `${asked.value} ${asked.ms} ms`);
        await a11y.push(...await axe(bp, `ar guide-ai ${how}`));
        const h = await loss.timed(() => open(b, `${WEB}/ar/guide/history`, '[data-testid=gh-unavailable], [data-testid=gh-list], [data-testid=gh-connect]'));
        check(`[ar] guide-ai ${how}: the history says it is not available now (not that it is empty, not a new sign-in), in ${loss.seconds(limit)}`, await visible(bp, '[data-testid=gh-unavailable]') && h.ms < limit, `${h.ms} ms`);
        const other = await loss.timed(() => open(b, `${WEB}/ar/requests`, '[data-testid=requests], [data-testid=requests-empty], main h1'));
        check(`[ar] guide-ai ${how}: the person's requests open as before`, other.value && other.ms < loss.GONE_MS, `${other.ms} ms`);
      } finally {
        if (how === 'gone') back = await loss.guide.start(process.env.GUIDE_URL); else { loss.guide.signal('SIGCONT'); back = true; }
      }
      check(`[ar] guide-ai back after it was ${how}: a question is answered and kept in the history, the web app not restarted`, back && await ask(b, asking) && await visible(bp, '[data-testid=guide-kept]'));
      check(`[ar] guide-ai back after it was ${how}: nothing of the history was lost`, await open(b, `${WEB}/ar/guide/history`, '[data-testid=gh-list]')
        && await bp.locator('[data-testid=gh-item]').count() >= 2 && await bp.locator('[data-testid=gh-item]', { has: bp.locator('[data-testid=gh-kind-notice]') }).count() === 1, String(await bp.locator('[data-testid=gh-item]').count()));
    }

    const people = [a, b];
    check('the browser never calls guide-ai', people.every((p) => p.guideCalls.length === 0), people.flatMap((p) => p.guideCalls).slice(0, 3).join(' '));
    const jars = (await Promise.all(people.map((p) => p.x.context.cookies(WEB)))).flat();
    check('the browser holds no token: the web app\'s cookies are HttpOnly and none is a JWT', jars.every((c) => !/^eyJ/.test(c.value) && (c.name.includes('civora') ? c.httpOnly : true)),
      jars.map((c) => c.name).join(' '));
    check(`axe-core: no WCAG 2.2 A/AA violation on the history's pages (${a11y.length})`, a11y.length === 0, a11y.slice(0, 6).join('; '));
  } catch (e) {
    check('the history journey ran to its end', false, e && e.stack ? e.stack.split('\n').slice(0, 4).join(' ') : String(e));
  } finally {
    fs.writeFileSync(process.env.GUIDE_HISTORY_OUT, JSON.stringify({ phone: PHONE, keycloakIds: ids.map(keycloakId).filter(Boolean) }));
    await browser.close();
  }
  process.exit(lib.failures() ? 1 : 0);
})();
