import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { loadSnapshot } from './content';
import { fakeCore, ORIGIN } from './fixture.test.helper';
import { buildSite, HEADERS } from './site';

/**
 * Automated accessibility audit of the public directory (P5-T3; doc phase-5/05): every generated page, in Arabic,
 * French and English, served with the production headers (strict CSP, no script), opened in Chromium and checked with
 * axe-core against WCAG 2.2 A and AA (and the WCAG 2.1 and 2.0 rules it builds on). Zero violations is the bar.
 * Needs Playwright with Chromium; CI sets CIVORA_A11Y_TESTS=required so a missing browser fails instead of skipping.
 * What an audit cannot judge (reading order with a screen reader, plain language) is the review of doc 05 §3.
 */
// Playwright is not a dependency of this package: CI installs it for this audit (pinned there), as for the realm tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Browser = any;
let playwright: { chromium: { launch(): Promise<Browser> } } | null = null;
try { playwright = require('playwright'); } catch { playwright = null; }
const required = process.env.CIVORA_A11Y_TESTS === 'required';
const skip = !playwright && !required ? 'Playwright is not installed (CI requires it)' : false;
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

describe('accessibility audit of the directory pages with axe-core (P5-T3)', { skip }, () => {
  let server: Server;
  let base = '';
  let files: Map<string, string>;
  before(async () => {
    assert.ok(playwright, 'Playwright must be installed when CIVORA_A11Y_TESTS=required');
    files = buildSite(await loadSnapshot((await fakeCore()).get), { origin: ORIGIN }).files;
    server = createServer((req, res) => {
      const path = decodeURIComponent((req.url ?? '/').split('?')[0]!).replace(/^\//, '');
      const file = files.get(path) ?? files.get(`${path.replace(/\/?$/, '/')}index.html`);
      if (!file) { res.writeHead(404).end(); return; }
      res.writeHead(200, { ...HEADERS, 'content-type': path.endsWith('.css') ? 'text/css; charset=utf-8' : path.endsWith('.xml') ? 'application/xml' : path.endsWith('.txt') ? 'text/plain' : 'text/html; charset=utf-8' }).end(file);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => { await new Promise((r) => server?.close(r)); });

  it('every page, every language: no WCAG 2.2 A/AA violation; the pages run no script of their own', async () => {
    const axe = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
    const browser = await playwright!.chromium.launch();
    const report: string[] = [];
    try {
      const pages = [...files.keys()].filter((p) => p.endsWith('.html')).sort();
      assert.ok(pages.length >= 15, `pages to audit: ${pages.length}`);
      for (const lang of ['ar', 'fr', 'en']) assert.ok(pages.some((p) => p.startsWith(`${lang}/`)), `pages in ${lang}`);
      const context = await browser.newContext();
      const page = await context.newPage();
      const csp: string[] = [];
      page.on('console', (m: { text(): string }) => { if (/Content Security Policy/i.test(m.text())) csp.push(m.text()); });
      for (const p of pages) {
        await page.goto(`${base}/${p}`);
        assert.deepEqual(csp, [], `${p}: the strict Content Security Policy is respected by the page (checked before axe is added)`);
        assert.ok(await page.evaluate(() => document.styleSheets.length > 0 && Array.from(document.styleSheets).every((x) => x.cssRules.length > 0)), `${p}: the stylesheet is applied (an unstyled page would hide real problems)`);
        // The only script element allowed is the schema.org data block (application/ld+json), which is never run.
        assert.equal(await page.evaluate(() => Array.from(document.scripts).filter((x) => x.type !== 'application/ld+json').length), 0, `${p}: no executable script`);
        // axe is evaluated by the test runner through the DevTools protocol, not loaded by the page (its CSP allows no script).
        await page.evaluate(axe);
        const r = await page.evaluate(async (tags: string[]) => (globalThis as unknown as { axe: { run(ctx: unknown, opts: unknown): Promise<{ violations: { id: string; impact: string; nodes: { target: string[] }[] }[]; passes: unknown[] }> } })
          // preload: false — axe would otherwise fetch the stylesheet again from the page, which the page's CSP forbids.
          .axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations', 'passes'], preload: false }), TAGS);
        for (const v of r.violations) report.push(`${p}: ${v.id} (${v.impact}) ${v.nodes.slice(0, 3).map((n: { target: string[] }) => n.target.join(' ')).join(', ')}`);
        assert.ok(r.passes.length > 10, `${p}: axe ran its checks (${r.passes.length} passed)`);
      }
      await context.close();
    } finally {
      await browser.close();
    }
    assert.deepEqual(report, [], `WCAG violations:\n${report.join('\n')}`);
  });

  it('right to left in Arabic, the language of each page declared, and the text readable at 200 % zoom without horizontal scrolling', async () => {
    const browser = await playwright!.chromium.launch();
    try {
      const context = await browser.newContext({ viewport: { width: 640, height: 900 } });
      const page = await context.newPage();
      for (const p of [...files.keys()].filter((x) => x.endsWith('/index.html') && x.split('/').length <= 4)) {
        await page.goto(`${base}/${p}`);
        const lang = p.split('/')[0];
        const h = await page.evaluate(() => ({ lang: document.documentElement.lang, dir: document.documentElement.dir }));
        assert.ok(h.lang.startsWith(lang!) && h.dir === (lang === 'ar' ? 'rtl' : 'ltr'), `${p}: ${JSON.stringify(h)}`);
        // WCAG 1.4.10 reflow / 1.4.4 resize text: a 320 CSS px wide viewport (1280 px at 400 %) without horizontal scrolling.
        await page.setViewportSize({ width: 320, height: 900 });
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.ok(overflow <= 1, `${p}: ${overflow} px of horizontal scrolling at 320 px`);
        await page.setViewportSize({ width: 640, height: 900 });
      }
      await context.close();
    } finally {
      await browser.close();
    }
  });
});
