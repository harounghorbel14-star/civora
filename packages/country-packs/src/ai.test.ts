import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildManifest, type CountryPack, DEFAULT_PACKS_DIR, loadCountryPack, type ModelRoute, PackIntegrityError } from './index';

/*
 * Model routes and AI switches (ADR-010, ADR-026; Phase 2 doc 12 §12.3–12.4; Phase 10 P10-D3, P10-SEC5). The checks are
 * the pack's: a pack that breaks one does not load, so no service can start on it.
 */
const ROUTE: ModelRoute = {
  id: 'cell-generate',
  task: 'generate',
  location: 'cell',
  runtime: 'llama-cpp',
  model: { name: 'Synthetic test model', file: 'synthetic-test.gguf', sha256: 'a'.repeat(64), licence: 'Apache-2.0', status: 'proposed' },
  settings: { contextSize: 4096, maxTokens: 512, temperature: 0, seed: 7 },
};

function withPack(edit: (p: CountryPack, dir: string) => void): () => unknown {
  const base = mkdtempSync(join(tmpdir(), 'pack-ai-'));
  cpSync(join(DEFAULT_PACKS_DIR, 'tn'), join(base, 'tn'), { recursive: true });
  const file = join(base, 'tn', 'country-pack.json');
  const pack = JSON.parse(readFileSync(file, 'utf8')) as CountryPack;
  edit(pack, join(base, 'tn'));
  writeFileSync(file, JSON.stringify(pack, null, 2));
  buildManifest(join(base, 'tn'));
  return () => {
    try {
      return loadCountryPack('tn', base);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  };
}

const refused = (load: () => unknown, message: RegExp) => assert.throws(load, (e: unknown) => e instanceof PackIntegrityError && message.test(e.message));

test('the Tunisian pack: two cell routes, their models PROPOSED; no foreign route at all (P10-SEC5); the Guide on, Workspace AI off', () => {
  const { pack } = loadCountryPack('tn');
  const routes: ModelRoute[] = pack.ai?.routes ?? [];
  assert.equal(routes.some((r) => r.location === 'foreign'), false);
  // Phase 10 work package 7 (P10-PV2): pinned by checksum, not chosen; a pilot pack refuses them until accepted (Q10-8).
  assert.deepEqual(routes.map((r) => [r.id, r.task, r.location, r.model.status]), [
    ['cell-generate', 'generate', 'cell', 'proposed'],
    ['cell-embed', 'embed', 'cell', 'proposed'],
  ]);
  assert.ok(routes.every((r) => /^[0-9a-f]{64}$/.test(r.model.sha256)));
  assert.equal(pack.featureFlags['ai.guide.enabled'], true);
  assert.equal(pack.featureFlags['ai.guide.foreign-routes'], false);
  assert.equal(pack.featureFlags['ai.workspace-assistant.enabled'], false);
});

test('a cell route in a development pack loads', () => {
  const { pack } = withPack((p) => { p.ai = { routes: [ROUTE] }; })() as { pack: CountryPack };
  assert.equal(pack.ai?.routes[0]?.id, 'cell-generate');
});

test('a foreign route needs a recorded approval, in any pack (D10)', () => {
  refused(withPack((p) => { p.ai = { routes: [{ ...ROUTE, location: 'foreign' }] }; }), /foreign and has no recorded approval/);
  const approved = withPack((p) => { p.ai = { routes: [{ ...ROUTE, location: 'foreign', approval: { by: 'Synthetic institution', on: '2026-12-30', reference: 'SYN-1' } }] }; });
  assert.doesNotThrow(approved);
});

test('only a pinned model: a file name, a SHA-256 and a licence; no other runtime; no unknown field', () => {
  refused(withPack((p) => { p.ai = { routes: [{ ...ROUTE, model: { ...ROUTE.model, sha256: 'not-a-checksum' } }] }; }), /sha256/);
  refused(withPack((p) => { p.ai = { routes: [{ ...ROUTE, model: { ...ROUTE.model, file: '../outside.gguf' } }] }; }), /file/);
  refused(withPack((p) => { p.ai = { routes: [{ ...ROUTE, runtime: 'scripted' as 'llama-cpp' }] }; }), /runtime/);
  refused(withPack((p) => { p.ai = { routes: [{ ...ROUTE, endpoint: 'https://example.invalid' } as ModelRoute] }; }), /additional properties/);
  refused(withPack((p) => { p.ai = { routes: [ROUTE, ROUTE] }; }), /listed twice/);
  refused(withPack((p) => { p.ai = { routes: [{ ...ROUTE, id: 'embed', task: 'embed' }] }; }), /does not state its dimensions/);
});

test('a pilot pack: every agent switch off by default, and only models whose licence was accepted (ADR-026, Q10-8)', () => {
  // The development pack's case types are synthetic, so a pilot copy leaves them out.
  const pilot = (p: CountryPack, dir: string) => { p.status = 'pilot-approved'; p.caseTypes = []; rmSync(join(dir, 'case-types'), { recursive: true }); };
  // The pinned models of work package 7 are PROPOSED: a pilot copy of the pack, routes as they are, is refused for them.
  refused(withPack((p, d) => { pilot(p, d); p.featureFlags['ai.guide.enabled'] = false; }), /licence of Qwen2\.5-1\.5B-Instruct Q4_K_M is not accepted/);
  refused(withPack((p, d) => { pilot(p, d); p.ai = { routes: [] }; }), /ai\.guide\.enabled must be off by default in a pilot-approved pack/);
  const off = (p: CountryPack, dir: string) => { pilot(p, dir); p.featureFlags['ai.guide.enabled'] = false; };
  refused(withPack((p, d) => { off(p, d); p.ai = { routes: [ROUTE] }; }), /licence of Synthetic test model is not accepted/);
  assert.doesNotThrow(withPack((p, d) => { off(p, d); p.ai = { routes: [{ ...ROUTE, model: { ...ROUTE.model, status: 'accepted' } }] }; }));
});
