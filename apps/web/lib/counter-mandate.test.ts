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
