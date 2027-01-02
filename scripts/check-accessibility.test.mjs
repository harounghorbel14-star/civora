import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHECKERS, DOC, pagesBelow, problems, table } from './check-accessibility.mjs';

const repo = join(fileURLToPath(import.meta.url), '..', '..');
const read = (p) => (existsSync(join(repo, p)) ? readFileSync(join(repo, p), 'utf8') : null);
const real = () => JSON.parse(read('infra/tests/accessibility/screens.json'));
const pages = pagesBelow(join(repo, 'apps', 'web', 'app'));
/** The repository as it is, with some files changed; the document follows the inventory given. */
const withFiles = (inventory, changed = {}) => (p) => {
  if (p in changed) return changed[p];
  return p === DOC ? read(DOC).replace(/(--write -->\n)[\s\S]*?(\n<!-- end)/, (_, a, b) => a + table(inventory) + b) : read(p);
};

describe('the inventory of screens (P11-D2)', () => {
  it('is complete as it stands', () => assert.deepEqual(problems(real(), pages, read), []));

  it('notices a page nobody wrote down', () => {
    assert.deepEqual(problems(real(), [...pages, '/[lang]/new-page'], read), ['/[lang]/new-page: this page is not in the inventory (infra/tests/accessibility/screens.json)']);
  });

  it('notices a screen that is gone, one no journey checks, one listed twice and one given to nobody known', () => {
    const inv = real();
    inv.screens.push({ route: '/[lang]/gone', what: 'Gone', apps: ['citizen'], checkedBy: ['web'] });
    inv.screens.find((s) => s.route === '/[lang]/profile').checkedBy = [];
    inv.screens.push({ ...inv.screens.find((s) => s.route === '/[lang]/status'), checkedBy: ['nobody'] });
    const found = problems(inv, pages, withFiles(inv));
    for (const want of ['/[lang]/gone: in the inventory, but the app has no such page', '/[lang]/profile: no journey checks it', '/[lang]/status: listed twice', '/[lang]/status: "nobody" is not a journey'])
      assert.ok(found.includes(want), `${want}\n${found.join('\n')}`);
  });

  it('notices a journey CI does not run, one that does not finish, and a copy of the check', () => {
    const inv = real();
    const nightly = '.github/workflows/nightly.yml';
    const { file } = CHECKERS.editor;
    const found = problems(inv, pages, withFiles(inv, {
      [nightly]: read(nightly).replace('wallet,editor', 'wallet'),
      [file]: `${read(file).replace("finish('editor'", "done('editor'")}\naxe.run(document)`,
    }));
    assert.equal(found.length, 3, found.join('\n'));
    assert.ok(found.every((f) => f.startsWith('editor: ')));
  });

  it('notices a table that is not the inventory', () => {
    const inv = real();
    inv.screens[0].what = 'Another name';
    assert.ok(problems(inv, pages, read).some((f) => f.includes('its table is not the inventory')));
  });

  it('writes a name with a bar or a backslash as one cell', () => {
    const last = table({ screens: [{ what: 'a | b \\| c', route: '/x', apps: ['citizen'], checkedBy: ['web'] }] }).split('\n').at(-1);
    assert.equal(last, '| a \\| b \\\\\\| c | `/x` | citizen | `web` |');
  });
});
