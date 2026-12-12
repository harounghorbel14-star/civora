import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { SimulatedCardPageController } from './simulated-card-page.controller';
import { formatAmount, PAGE_STYLE_HASH, pageCsp, pageLang, renderPage } from './simulated-card-page';

/** Phase 8 week 3: the SIMULATED provider's page (docs/phase-8/01 §4.2). No database, no network. */
describe('simulated card page (Phase 8 week 3)', () => {
  const page = { amount: 2500, currency: 'TND', merchant: 'SIMULATED-MERCHANT-<b>&"', state: 'awaiting' as const,
    returnUrl: 'https://app.civora.example.invalid/payments/0b0c', payableUntil: new Date() };

  it('is off unless the simulated gateway runs: every address is not found', () => {
    const c = new SimulatedCardPageController(null);
    assert.throws(() => c.show('pay_aaaaaaaaaaaa', 'en', undefined, {} as never), NotFoundException);
  });

  it('says it is a simulation in the page\'s language and direction; escapes what it shows; has no script and no card field', () => {
    for (const [lang, dir, words] of [['ar', 'rtl', 'محاكاة'], ['fr', 'ltr', 'SIMULATION'], ['en', 'ltr', 'SIMULATION']] as const) {
      const html = renderPage({ lang, ref: 'pay_abcdefgh', page, token: 'tok' });
      assert.match(html, new RegExp(`<html lang="${lang}" dir="${dir}">`));
      assert.ok(html.includes(words), lang);
      assert.ok(html.includes('SIMULATED-MERCHANT-&lt;b&gt;&amp;&quot;'), lang);
      assert.equal(html.includes('<b>&"'), false);
      assert.doesNotMatch(html, /<script|type="text"|type="number"|autocomplete="cc-/);
      assert.match(html, /<form method="post" action="\.\/pay_abcdefgh">/);
    }
    // Closed or charged: a way back, no form.
    const closed = renderPage({ lang: 'en', ref: 'pay_abcdefgh', page: { ...page, state: 'closed' }, token: 'tok' });
    assert.doesNotMatch(closed, /<form/);
    assert.match(closed, /href="https:\/\/app\.civora\.example\.invalid\/payments\/0b0c"/);
  });

  it('writes the amount in the major unit (TND: three decimals); allows only its own style and a post back to CIVORA', () => {
    assert.match(formatAmount(2500, 'TND', 'en'), /2\.500/);
    assert.match(formatAmount(2500, 'TND', 'fr'), /2,500/);
    const csp = pageCsp(page.returnUrl);
    assert.equal(csp, `default-src 'none'; style-src '${PAGE_STYLE_HASH}'; form-action 'self' https://app.civora.example.invalid; frame-ancestors 'none'; base-uri 'none'`);
  });

  it('takes the language asked for, else the browser\'s, else French', () => {
    assert.equal(pageLang('ar', 'en'), 'ar');
    assert.equal(pageLang('de', 'en-GB,en;q=0.8'), 'en');
    assert.equal(pageLang(undefined, 'de-DE'), 'fr');
    assert.equal(pageLang(['en'], undefined), 'fr');
  });
});
