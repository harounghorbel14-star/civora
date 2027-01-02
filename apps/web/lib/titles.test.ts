import { strict as assert } from 'node:assert';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { describe, it } from 'node:test';
import { CATALOGUES, translator } from './messages';
import { pageTitle, titleKeyOf } from './titles';

/** Every page of the app, as its path after the language (`requests/[id]`, `` for the home page). */
function pages(dir: string, root = dir): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return pages(p, root);
    return f === 'page.tsx' ? [relative(root, dir).split(sep).join('/')] : [];
  });
}
const appDir = resolve(__dirname, '..', '..', 'app', '[lang]');

describe('page titles (WCAG 2.2 SC 2.4.2)', () => {
  it('every page of the app has a title, written in all three languages', () => {
    const all = pages(appDir).filter((p) => p !== '[...address]'); // every other address: "not found", tested below
    assert.ok(all.length >= 20, `only ${all.length} pages found`);
    for (const p of all) {
      const key = titleKeyOf(`/fr/${p.replace(/\[[a-z]+\]/g, '0d2b5f3e-1111-4222-8333-444455556666')}`);
      assert.ok(key, `no title for ${p || '(home)'}`);
      for (const lang of ['ar', 'fr', 'en'] as const) assert.ok(CATALOGUES[lang][key!], `${key} missing in ${lang}`);
    }
  });

  it('takes the longest known prefix, ignores the query, and names the app', () => {
    assert.equal(titleKeyOf('/en'), 'home.title');
    assert.equal(titleKeyOf('/en/'), 'home.title');
    assert.equal(titleKeyOf('/en/requests'), 'req.title');
    assert.equal(titleKeyOf('/en/requests/new?type=X'), 'req.new.title');
    assert.equal(titleKeyOf('/en/requests/0d2b5f3e-1111-4222-8333-444455556666'), 'req.title');
    assert.equal(titleKeyOf('/en/workspace/cases/x'), 'ws.queue.title');
    assert.equal(titleKeyOf('/en/workspace/dashboard'), 'ws.dash.title');
    assert.equal(titleKeyOf('/en/workspace/reconciliation/x'), 'recon.title');
    assert.equal(titleKeyOf('/en/workspace/payment-alerts'), 'payAlerts.title');
    assert.equal(titleKeyOf('/fr/workspace/alerts'), 'ws.alerts.title');
    assert.equal(titleKeyOf('/en/requestsx'), null);
    const t = translator('en');
    assert.equal(pageTitle(t, '/en/workspace/alerts'), `${t.t('ws.alerts.title')} — ${t.t('app.name')}`);
    assert.equal(pageTitle(t, '/en/unknown'), `${t.t('error.notFound')} — ${t.t('app.name')}`);
    assert.match(pageTitle(translator('ar'), '/ar/requests'), /[؀-ۿ]/);
  });
});
