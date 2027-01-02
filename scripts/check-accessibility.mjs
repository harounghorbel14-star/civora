#!/usr/bin/env node
/**
 * The inventory of screens (Phase 11 work package 6, P11-D2; docs/phase-11/07). infra/tests/accessibility/screens.json
 * says which screens exist and which journey checks each one. This check holds it to the source:
 *   - every page of the web app is in it, and every route in it is a page that exists;
 *   - every screen is given to at least one journey, which calls the shared check, ends with finish('<journey>'), and is
 *     run by CI;
 *   - no journey carries a copy of the check of its own;
 *   - the table in the document is the inventory.
 *   node scripts/check-accessibility.mjs            exit 1 on any of these
 *   node scripts/check-accessibility.mjs --write    write the document's table again
 * That a journey really saw its screens, in each language, is checked by the journey itself when it runs (finish()).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DOC = 'docs/phase-11/07-accessibility-inventory.md';
const START = '<!-- inventory: written by scripts/check-accessibility.mjs --write -->';
const END = '<!-- end of the inventory -->';

/**
 * Who checks: the file, and the text that shows CI runs it (in which workflow). `run.sh` runs its journeys by part; two
 * journeys belong to the part `guide`.
 */
const realm = (part) => ({ workflow: '.github/workflows/nightly.yml', runs: new RegExp(`parts: "(?:[a-z0-9]+,)*${part}(?:,[a-z0-9]+)*"`) });
export const CHECKERS = {
  login: { file: 'infra/tests/keycloak-realms/login.cjs', ...realm('login') },
  sms: { file: 'infra/tests/keycloak-realms/sms.cjs', ...realm('sms') },
  web: { file: 'infra/tests/keycloak-realms/web.cjs', ...realm('web') },
  wallet: { file: 'infra/tests/keycloak-realms/wallet.cjs', ...realm('wallet') },
  editor: { file: 'infra/tests/keycloak-realms/editor.cjs', ...realm('editor') },
  workspace: { file: 'infra/tests/keycloak-realms/workspace.cjs', ...realm('workspace') },
  j3: { file: 'infra/tests/keycloak-realms/j3.cjs', ...realm('j3') },
  diplomas: { file: 'infra/tests/keycloak-realms/diplomas.cjs', ...realm('diplomas') },
  health: { file: 'infra/tests/keycloak-realms/health.cjs', ...realm('health') },
  assistant: { file: 'infra/tests/keycloak-realms/assistant.cjs', ...realm('assistant') },
  'guide-console': { file: 'infra/tests/keycloak-realms/guide-console.cjs', ...realm('guide') },
  'guide-history': { file: 'infra/tests/keycloak-realms/guide-history.cjs', ...realm('guide') },
  'guide-web': { file: 'infra/tests/guide-web/guide-web.cjs', workflow: '.github/workflows/ci.yml', runs: /guide-web\.cjs/ },
  // The public directory: its own test opens every page it generates, so no page can be left out.
  directory: { file: 'apps/directory/src/a11y.test.ts', workflow: '.github/workflows/ci.yml', runs: /CIVORA_A11Y_TESTS: required/, own: true },
};

/** '/[lang]/requests/[id]' for every page.tsx below the app's folder; route groups '(x)' are not in the address. */
export function pagesBelow(root, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return pagesBelow(root, join(dir, e.name));
    if (e.name !== 'page.tsx') return [];
    // '[...address]' answers every address that no other page does: the inventory calls it "(not found)".
    return [`/${relative(root, dir).split(sep).filter((x) => x && !/^\(.*\)$/.test(x)).map((x) => (x.startsWith('[...') ? '(not found)' : x)).join('/')}`];
  }).sort();
}

const cell = (s) => String(s).replace(/[\\|]/g, '\\$&');
export function table(inventory) {
  return ['| Screen | Address | Where | Checked by |', '|---|---|---|---|',
    ...inventory.screens.map((s) => `| ${cell(s.what)} | \`${cell(s.route)}\` | ${s.apps.join(', ')} | ${s.checkedBy.map((j) => `\`${j}\``).join(', ')} |`)].join('\n');
}

/** Every reason the inventory cannot be trusted. `read(path)` gives a file's text, or null. */
export function problems(inventory, pages, read) {
  const out = [];
  const routes = inventory.screens.map((s) => s.route);
  for (const r of new Set(routes.filter((x, i) => routes.indexOf(x) !== i))) out.push(`${r}: listed twice`);
  for (const p of pages) if (!routes.includes(p)) out.push(`${p}: this page is not in the inventory (infra/tests/accessibility/screens.json)`);
  for (const s of inventory.screens) {
    const real = s.route.startsWith('/[lang]') && s.route !== '/[lang]/(error)';
    if (real && !pages.includes(s.route)) out.push(`${s.route}: in the inventory, but the app has no such page`);
    if (!s.what || !s.apps?.length) out.push(`${s.route}: needs a name and an app`);
    if (!s.checkedBy?.length) out.push(`${s.route}: no journey checks it`);
    for (const j of s.checkedBy ?? []) if (!CHECKERS[j]) out.push(`${s.route}: "${j}" is not a journey`);
  }
  for (const [name, c] of Object.entries(CHECKERS)) {
    if (!inventory.screens.some((s) => s.checkedBy?.includes(name))) out.push(`${name}: has no screen in the inventory`);
    const text = read(c.file);
    if (text === null) { out.push(`${name}: ${c.file} does not exist`); continue; }
    if (!c.own) {
      if (!/require\('\.\.\/accessibility\/audit\.cjs'\)/.test(text)) out.push(`${name}: does not use the shared check`);
      if (!text.includes(`finish('${name}'`)) out.push(`${name}: does not end with finish('${name}', …), so a screen it leaves out is not noticed`);
      if (/axe\.run|axe\.min\.js/.test(text)) out.push(`${name}: has a copy of the accessibility check; use infra/tests/accessibility/audit.cjs`);
    }
    if (!c.runs.test(read(c.workflow) ?? '')) out.push(`${name}: ${c.workflow} does not run it`);
  }
  const doc = read(DOC);
  const written = doc?.split(START)[1]?.split(END)[0]?.trim();
  if (written === undefined) out.push(`${DOC}: has no table of the inventory`);
  else if (written !== table(inventory)) out.push(`${DOC}: its table is not the inventory (run: node scripts/check-accessibility.mjs --write)`);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const repo = join(fileURLToPath(import.meta.url), '..', '..');
  const read = (p) => (existsSync(join(repo, p)) ? readFileSync(join(repo, p), 'utf8') : null);
  const inventory = JSON.parse(read('infra/tests/accessibility/screens.json'));
  if (process.argv.includes('--write')) {
    const [before, rest] = (read(DOC) ?? '').split(START);
    if (!rest?.includes(END)) { console.error(`${DOC}: the two marks around the table are missing`); process.exit(1); }
    writeFileSync(join(repo, DOC), `${before}${START}\n${table(inventory)}\n${END}${rest.split(END)[1]}`);
  }
  const found = problems(inventory, pagesBelow(join(repo, 'apps', 'web', 'app')), read);
  for (const p of found) console.error(`  FAIL ${p}`);
  if (found.length) process.exit(1);
  console.log(`  ok   ${inventory.screens.length} screens, each given to a journey that CI runs; the web app has no page outside the inventory`);
}
