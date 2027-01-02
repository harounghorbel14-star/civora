'use strict';
/**
 * The accessibility check every browser journey uses (Phase 11 work package 6, P11-D2; docs/phase-11/07; ADR-014: "axe
 * checks for every page in CI"). One copy, so every screen is held to the same rules, and it writes down what it saw:
 * screens.json lists every screen a person can open and the journeys that must check it. A journey that leaves one of
 * its screens out, in any language, fails; so does a screen that is not on the list.
 *
 * Each time a page is checked, as it is at that moment:
 *   - axe-core, WCAG 2.2 A and AA (and the 2.1 and 2.0 rules beneath them);
 *   - the language and the direction the page declares (3.1.1), when the journey says which language it is in;
 *   - no sideways scrolling at 320 CSS px (1.4.10);
 *   - no control that is only drawn as one: a <div> with role=button or onclick, which Enter and Space do not press (2.1.1).
 * The first time a screen is checked in a language, also:
 *   - the spacing a reader may set (1.4.12) cuts nothing off.
 * The first time a screen is checked at all, also:
 *   - Tab goes through every control and out again, each with a visible mark, the skip link first (2.1.1, 2.1.2, 2.4.1, 2.4.7);
 *   - the app's own "high contrast" and "x-large text" settings (docs/phase-3) keep the contrast and the reflow.
 *
 * What a program cannot judge (does it make sense read aloud, is the order right, are the words plain) is in the manual
 * checklist (docs/phase-11/07 §4) and needs people.
 */
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const AXE = fs.readFileSync(require.resolve('axe-core/axe.min.js', { paths: [path.join(REPO, 'apps', 'directory')] }), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const INVENTORY = JSON.parse(fs.readFileSync(path.join(__dirname, 'screens.json'), 'utf8'));
const LANGS = (process.env.LOCALES || 'ar,fr,en').split(',');
const DIR = { ar: 'rtl', fr: 'ltr', en: 'ltr' };
/** Where each app is in this run: the variables run.sh gives a journey, and what a journey adds with `origins`. */
const origins = {
  citizen: process.env.WEB_URL, workspace: process.env.WORKSPACE_URL, editor: process.env.EDITOR_URL, clinic: process.env.CLINIC_URL,
  verifier: process.env.VERIFIER_URL, keycloak: process.env.KC_URL, core: process.env.CORE_URL,
};

/** '/[lang]/requests/[id]' → a pattern; the more exact route wins ('/requests/new' before '/requests/[id]'). */
const patterns = INVENTORY.screens.filter((s) => s.route.startsWith('/')).map((s) => ({
  screen: s, fixed: s.route.split('/').filter((x) => x && !x.startsWith('[')).length,
  re: new RegExp(`^${s.route.split('/').map((x) => (x === '[lang]' ? '(?:ar|fr|en)' : x.startsWith('[') ? '[^/]+' : x.replace(/[.*+?^${}()|\\]/g, '\\$&'))).join('/')}/?$`),
})).sort((a, b) => b.fixed - a.fixed);

/** The screen a page is: by its address, or for Keycloak by the name its theme puts on <body>; null when it is none. */
async function screenOf(page) {
  const u = new URL(page.url());
  const app = Object.entries(origins).find(([, o]) => o && new URL(o).origin === u.origin)?.[0];
  if (!app) return null;
  if (app === 'keycloak') {
    const id = await page.evaluate(() => document.body?.getAttribute('data-page-id') ?? null);
    const s = INVENTORY.screens.find((x) => x.route === `keycloak:${id}`);
    return { app, route: `keycloak:${id}`, screen: s ?? null };
  }
  if (await page.locator('[data-testid=not-found]').count()) return { app, route: '/[lang]/(not found)', screen: INVENTORY.screens.find((x) => x.route === '/[lang]/(not found)') ?? null };
  if (await page.locator('[data-testid=error-page]').count()) return { app, route: '/[lang]/(error)', screen: INVENTORY.screens.find((x) => x.route === '/[lang]/(error)') ?? null };
  const m = patterns.find((p) => p.re.test(u.pathname) && p.screen.apps.includes(app));
  return { app, route: m ? m.screen.route : u.pathname, screen: m?.screen ?? null };
}

const seen = []; // one record for each page checked
const problems = [];

const describe = (n) => n.target.join(' ');
async function runAxe(page, rules) {
  await page.evaluate(AXE); // through the DevTools protocol: the page's own policy (no foreign script) stays as it is
  return page.evaluate(async ({ tags, only }) => {
    const r = await globalThis.axe.run(document, {
      runOnly: only ? { type: 'rule', values: only } : { type: 'tag', values: tags }, resultTypes: ['violations', 'passes', 'incomplete'],
      preload: false, // axe would otherwise fetch the stylesheet again from the page, which its policy forbids
    });
    const short = (v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.slice(0, 3).map((n) => ({ target: n.target.map(String) })), count: v.nodes.length });
    return { violations: r.violations.map(short), incomplete: r.incomplete.map(short), passes: r.passes.length };
  }, { tags: TAGS, only: rules ?? null });
}

const overflow = (page) => page.evaluate(() => {
  const d = document.documentElement;
  const over = d.scrollWidth - d.clientWidth;
  if (over <= 1) return null;
  const rtl = getComputedStyle(d).direction === 'rtl';
  const inScroller = (e) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) return true; return false; };
  const wide = [...document.body.querySelectorAll('*')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (rtl ? r.left < -1 : r.right > d.clientWidth + 1) && !inScroller(e); });
  const name = (e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}${e.dataset.testid ? `[${e.dataset.testid}]` : ''}`;
  return `${over} px (${wide.slice(-3).map(name).join(', ') || 'no single element'})`;
});
async function reflow(page) {
  const size = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width: 320, height: size.height });
  try { return await overflow(page); } finally { await page.setViewportSize(size); }
}

/** Things to press that are not buttons, links or fields: the focus may reach them, but the keyboard does not press them. */
const drawnControls = (page) => page.evaluate(() => [...document.querySelectorAll('[role=button],[role=link],[onclick]')]
  .filter((e) => !e.matches('button,input,select,textarea,summary,option,a[href],label') && !e.onkeydown && !e.onkeyup && e.checkVisibility({ visibilityProperty: true }))
  .map((e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}`));

/** WCAG 1.4.12: line height 1.5, paragraphs 2, letters .12, words .16 (em). Set on each element, then taken off again. */
const spacing = (page) => page.evaluate(() => {
  const props = { 'line-height': '1.5', 'letter-spacing': '.12em', 'word-spacing': '.16em' };
  const all = [...document.body.querySelectorAll('*')].filter((e) => e instanceof HTMLElement);
  const before = all.map((e) => (e.hasAttribute('style') ? e.style.cssText : null));
  const cut = (e) => {
    const s = getComputedStyle(e);
    if (!/hidden|clip/.test(`${s.overflowX} ${s.overflowY}`) || s.clipPath !== 'none' || e.clientWidth <= 1) return false;
    return e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1;
  };
  const was = new Set(all.filter(cut));
  for (const e of all) { for (const [k, v] of Object.entries(props)) e.style.setProperty(k, v, 'important'); if (e.tagName === 'P') e.style.setProperty('margin-bottom', '2em', 'important'); }
  const now = all.filter((e) => cut(e) && !was.has(e)).map((e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}`);
  all.forEach((e, i) => { if (before[i] === null) e.removeAttribute('style'); else e.style.cssText = before[i]; }); // not setAttribute: the page's policy forbids a style attribute
  return now;
});

/** Tab from the top of the page to its end. Nothing is pressed or changed: focus only. */
async function keyboard(page, { skipLink }) {
  const out = [];
  const handle = await page.evaluateHandle(() => {
    const radios = new Set();
    const wanted = [...document.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]')].filter((e) => {
      if (e.disabled || e.tabIndex < 0 || e.type === 'hidden' || e.matches(':disabled') || !e.checkVisibility({ visibilityProperty: true })) return false;
      if (e.type === 'radio') { const k = `${e.form?.id ?? ''}|${[...document.forms].indexOf(e.form)}|${e.name}`; if (radios.has(k)) return false; radios.add(k); }
      return true;
    });
    document.activeElement?.blur?.();
    const at = document.createElement('span'); // where Tab starts from: the top, whatever had the focus before
    at.tabIndex = -1; document.body.prepend(at); at.focus(); at.remove();
    const label = (e) => e.tagName.toLowerCase() + (e.id ? `#${e.id}` : '') + (e.dataset.testid ? `[${e.dataset.testid}]` : '') + (e.name ? `{${e.name}}` : '');
    return { wanted, label, reached: new Set(), stops: 0 };
  });
  const total = await handle.evaluate((s) => s.wanted.length);
  let ended = false;
  const unmarked = [];
  for (let i = 0; i < total * 5 + 20; i++) {
    await page.keyboard.press('Tab');
    const r = await handle.evaluate((s) => {
      const e = document.activeElement;
      // A date or time field holds several stops (day, month, year, calendar): the focus stays on the same element.
      if (e && e === s.last && /^(date|time|datetime-local|month|week)$/.test(e.type)) return { inside: true };
      if (!e || e === document.body || e === document.documentElement || s.reached.has(e)) return { end: true };
      s.last = e;
      s.reached.add(e); s.stops++;
      const c = getComputedStyle(e);
      const b = e.getBoundingClientRect();
      const marked = (c.outlineStyle !== 'none' && parseFloat(c.outlineWidth) > 0) || c.boxShadow !== 'none';
      return { name: s.label(e), marked, shown: b.width > 1 && b.height > 1 && b.bottom > 0 && b.top < innerHeight, skip: e.matches('a[href^="#"]'), first: s.stops === 1 };
    });
    if (r.end) { ended = true; break; }
    if (r.inside) continue;
    if (r.first && skipLink && !r.skip) out.push(`keyboard: the first stop is ${r.name}, not the skip link`);
    if (!r.marked) unmarked.push(`${r.name} (no visible focus)`); else if (!r.shown) unmarked.push(`${r.name} (focused off screen)`);
  }
  if (!ended) out.push('keyboard: Tab never leaves the page');
  if (unmarked.length) out.push(`keyboard: ${unmarked.slice(0, 4).join(', ')}${unmarked.length > 4 ? ` and ${unmarked.length - 4} more` : ''}`);
  const missed = await handle.evaluate((s) => {
    const group = (e) => [...s.reached].some((x) => x.type === 'radio' && x.name === e.name && x.form === e.form);
    return s.wanted.filter((e) => e.isConnected && !s.reached.has(e) && !(e.type === 'radio' && group(e))).map(s.label);
  });
  if (missed.length) out.push(`keyboard: Tab does not reach ${missed.slice(0, 4).join(', ')}`);
  await handle.evaluate(() => { document.activeElement?.blur?.(); scrollTo(0, 0); });
  await handle.dispose();
  return out;
}

/** The person's own settings (profile page): set on the page as the server would, checked, put back. */
async function preferences(page) {
  const out = [];
  const had = await page.evaluate(() => { const d = document.documentElement.dataset; return d.contrast === undefined ? null : { contrast: d.contrast, textSize: d.textSize }; });
  if (!had) return out;
  const set = (v) => page.evaluate((x) => Object.assign(document.documentElement.dataset, x), v);
  try {
    await set({ contrast: 'high', textSize: 'x-large' });
    const r = await runAxe(page, ['color-contrast', 'target-size']);
    for (const v of r.violations) out.push(`high contrast and x-large text: ${v.id} ${v.nodes.map(describe).join(', ')}`);
    const o = await reflow(page);
    if (o) out.push(`x-large text at 320 px: sideways scrolling, ${o}`);
  } finally { await set(had); }
  return out;
}

/**
 * Checks the page as it is now; returns what is wrong, as lines. `label` says where in the journey. After a form is sent,
 * Next.js puts the new page's title in a moment after its content (streamed metadata), so a title is waited for first, up
 * to 5 s. A page that never gets one still fails: axe then reports document-title.
 */
async function audit(page, label) {
  await page.waitForFunction(() => document.title.trim() !== '', null, { timeout: 5000 }).catch(() => undefined);
  const where = await screenOf(page);
  const declared = await page.evaluate(() => ({ lang: document.documentElement.lang.slice(0, 2), dir: getComputedStyle(document.documentElement).direction }));
  const out = [];
  const r = await runAxe(page);
  for (const v of r.violations) out.push(`${v.id} (${v.impact}) ${v.nodes.map(describe).join(', ')}${v.count > v.nodes.length ? ` and ${v.count - v.nodes.length} more` : ''}`);
  if (r.passes < 10) out.push(`axe ran only ${r.passes} checks`);
  if (r.violations.some((v) => v.id === 'document-title')) out.push(`title ${JSON.stringify(await page.evaluate(() => ({ title: document.title, elements: document.querySelectorAll('title').length, url: location.pathname })))}`);
  const inUrl = /^\/(ar|fr|en)(\/|$)/.exec(new URL(page.url()).pathname)?.[1];
  if (inUrl && declared.lang !== inUrl) out.push(`the page says it is in "${declared.lang}", its address "${inUrl}"`);
  if (DIR[declared.lang] && declared.dir !== DIR[declared.lang]) out.push(`direction ${declared.dir} in ${declared.lang}`);
  const o = await reflow(page);
  if (o) out.push(`sideways scrolling at 320 px: ${o}`);
  const drawn = await drawnControls(page);
  if (drawn.length) out.push(`keyboard: cannot be pressed without a mouse: ${[...new Set(drawn)].join(', ')} (${drawn.length})`);
  const key = where?.route ?? label;
  if (!seen.some((s) => s.route === key && s.language === declared.lang)) for (const c of await spacing(page)) out.push(`text spacing cuts off ${c}`);
  if (!seen.some((s) => s.route === key && s.app === (where?.app ?? null))) {
    out.push(...await keyboard(page, { skipLink: !['keycloak', 'core'].includes(where?.app) }));
    out.push(...await preferences(page));
  }
  if (where && !where.screen) out.push(`this screen is not in infra/tests/accessibility/screens.json: ${where.app} ${where.route}`);
  seen.push({ app: where?.app ?? null, route: key, language: declared.lang, label, problems: out, toReview: [...new Set(r.incomplete.map((v) => v.id))] });
  const lines = out.map((x) => `${label}: ${x}`);
  problems.push(...lines);
  return lines;
}

/** The same page in each language of this run (the one it is in included), then back. For a page that can be opened again. */
async function auditLanguages(page, label) {
  const at = page.url();
  const out = [];
  for (const l of LANGS) {
    const u = new URL(at);
    u.pathname = u.pathname.replace(/^\/(ar|fr|en)(?=\/|$)/, `/${l}`);
    u.searchParams.delete('notice');
    await page.goto(u.href);
    out.push(...await audit(page, `${label} (${l})`));
  }
  await page.goto(at);
  return out;
}

/** As `audit`, but only the first time this screen is seen in this language: for a step many journeys pass through. */
async function auditOnce(page, label) {
  const where = await screenOf(page).catch(() => null);
  if (!where) return [];
  const language = await page.evaluate(() => document.documentElement.lang.slice(0, 2));
  return seen.some((s) => s.route === where.route && s.language === language) ? [] : audit(page, label);
}

/**
 * At the end of a journey: writes what it saw (ARTIFACT_DIR/accessibility/<journey>.json), and two checks. `check` is the
 * journey's own; `more` is what it noticed itself (a page that did not open). Every screen the inventory gives this
 * journey must have been seen in every language of the run.
 */
function finish(journey, check, more = [], dir = process.env.ARTIFACT_DIR) {
  for (const x of more) if (!problems.includes(x)) problems.push(x);
  const mine = INVENTORY.screens.filter((s) => s.checkedBy.includes(journey));
  const missing = [];
  for (const s of mine) for (const l of LANGS) if (!seen.some((x) => x.route === s.route && x.language === l)) missing.push(`${s.route} in ${l}`);
  const extra = [...new Set(seen.filter((x) => { const s = INVENTORY.screens.find((y) => y.route === x.route); return s && !s.checkedBy.includes(journey); }).map((x) => x.route))];
  if (dir) {
    const to = path.join(dir, 'accessibility');
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, `${journey}.json`), `${JSON.stringify({ journey, languages: LANGS, checks: seen }, null, 1)}\n`);
  }
  check(`accessibility (WCAG 2.2 A and AA, keyboard, 320 px, text spacing): nothing found on ${new Set(seen.map((x) => x.route)).size} screens in ${seen.length} checks`,
    seen.length > 0 && problems.length === 0, problems.slice(0, 12).join('\n       '));
  check(`every screen the inventory gives this journey was checked in ${LANGS.join(', ')} (${mine.length} screens)`, missing.length === 0, missing.join('; '));
  if (extra.length) process.stdout.write(`       also checked here, not promised in the inventory: ${extra.join(', ')}\n`);
}

module.exports = { audit, auditLanguages, auditOnce, finish, screenOf, origins, INVENTORY };
