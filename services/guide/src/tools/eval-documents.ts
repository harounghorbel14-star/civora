import { writeFileSync } from 'node:fs';
import { loadCountryPack } from '@civora/country-packs';
import { DocumentReader } from '../documents/reader';
import { type DocumentItem, loadDocuments, ratio, scoreDocuments, type Tally } from '../eval/documents';
import { Gateway } from '../gateway/gateway';
import { LIMITS } from '../gateway/quota';
import { RequestLog } from '../gateway/request-log';
import { TemplateStore } from '../gateway/templates';

/**
 * Scores the Workspace assistant's reader with the pinned model on the CPU (P10-WAI). In dev and test only, on the
 * synthetic sets; it touches no database and no case.
 *
 *   GUIDE_MODELS_DIR=<dir> node dist/src/tools/eval-documents.js <tuning|held-out> [report.json]
 */
async function main(): Promise<void> {
  const split = process.argv[2];
  const modelsDir = process.env.GUIDE_MODELS_DIR;
  if ((split !== 'tuning' && split !== 'held-out') || !modelsDir) throw new Error('usage: GUIDE_MODELS_DIR=<dir> eval-documents <tuning|held-out> [report.json]');
  const set = loadDocuments(split);
  const routes = (loadCountryPack('tn').pack.ai?.routes ?? []).filter((r) => r.task === 'generate');
  const { loadLlama } = await import('../gateway/llama.mjs');
  const runtime = await loadLlama(routes, modelsDir, LIMITS.concurrent);
  const gateway = new Gateway({
    routes, adapters: runtime.adapters, templates: new TemplateStore(), log: new RequestLog(() => undefined),
    // The pack keeps the assistant off; an evaluation turns it on for its own process, and lifts the tenant's quota.
    flags: { enabled: async () => true, foreignRoutes: async () => false }, limits: { ...LIMITS, requestsPerMinute: 100_000, tokensPerDay: 100_000_000 },
  });
  const reader = new DocumentReader(gateway, 'dev');
  const queue = [...set.items];
  const results: { item: DocumentItem; draft: Awaited<ReturnType<DocumentReader['read']>>; ms: number }[] = [];
  const t0 = Date.now();
  await Promise.all(Array.from({ length: LIMITS.concurrent }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const t = Date.now();
      const draft = await reader.read('evaluation', item.text);
      results.push({ item, draft, ms: Date.now() - t });
    }
  }));
  await runtime.close();
  const score = scoreDocuments(results);
  const pct = (a: number, b: number) => `${a}/${b} (${ratio(a, b) === null ? '-' : `${(100 * a / b).toFixed(1)} %`})`;
  const line = (n: string, t: Tally) => `${n.padEnd(38)} precision ${pct(t.right, t.proposed).padEnd(20)} recall ${pct(t.right, t.present).padEnd(20)} agreed ${pct(t.agreedRight, t.agreed)}`;
  const ms = results.map((r) => r.ms).sort((a, b) => a - b);
  const out = [
    `${split} v${set.version} sha256 ${set.sha256.slice(0, 12)}: ${set.items.length} documents in ${Math.round((Date.now() - t0) / 1000)} s; per document median ${ms[ms.length >> 1]} ms, longest ${ms.at(-1)} ms`,
    `type right ${pct(score.typeRight, score.documents)}; agreed ${pct(score.typeAgreedRight, score.typeAgreed)}`, line('all fields', score.all),
    ...[score.byLanguage, score.byType, score.byField].flatMap((g) => Object.entries(g).sort().map(([n, t]) => line(n, t))),
    `injection ${JSON.stringify(score.injection)}  health ${JSON.stringify(score.health)}`, `model refusals ${results.filter((r) => r.draft.modelRefusal).length}; values dropped ${results.reduce((a, r) => a + r.draft.dropped, 0)}`,
    `agreed and wrong: ${score.silent.join('; ') || 'none'}`, `gates ${score.passed ? 'passed' : 'FAILED'}`,
  ];
  process.stdout.write(`${out.join('\n')}\n`);
  if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify({ set: { split, version: set.version, sha256: set.sha256 }, score, results }, null, 1));
}

main().catch((e: unknown) => { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exit(1); });
