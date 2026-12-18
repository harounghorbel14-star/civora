import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { COUNTER_SCOPES, counterScopesOf } from './counter-mandate';
import { CATALOGUES } from './messages';

test('counter scopes: only the offered list passes; identity and mandates are never delegated', () => {
  assert.deepEqual(counterScopesOf(['benefits:read', 'identity:manage', 'mandates:manage', 7, 'cases:submit']), ['benefits:read', 'cases:submit']);
  assert.ok(COUNTER_SCOPES.every((s) => !s.startsWith('identity:') && !s.startsWith('mandates:')));
});

test('counter mandate: every text exists in Arabic, French and English', () => {
  const keys = Object.keys(CATALOGUES.en).filter((k) => k.includes('counterMandate') || k === 'mandates.event.created-at-counter');
  assert.ok(keys.length >= 20);
  for (const lang of ['ar', 'fr'] as const) for (const k of keys) assert.ok((CATALOGUES[lang] as Record<string, string>)[k], `${lang} ${k}`);
});

test('minors and revocation at a counter (week 4): every text exists in Arabic, French and English, placeholders kept', () => {
  const keys = Object.keys(CATALOGUES.en).filter((k) => /minorMandate|counterRevocation|^mandates\.basis\.|^mandates\.event\.(granted|revoked)-at-counter$/.test(k));
  assert.ok(keys.length >= 39, String(keys.length));
  for (const lang of ['ar', 'fr'] as const) for (const k of keys) {
    const v = (CATALOGUES[lang] as Record<string, string>)[k];
    assert.ok(v, `${lang} ${k}`);
    assert.deepEqual(v.match(/\{\w+\}/g) ?? [], (CATALOGUES.en as Record<string, string>)[k]!.match(/\{\w+\}/g) ?? [], `${lang} ${k}: placeholders`);
  }
});
