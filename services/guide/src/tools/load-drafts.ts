import { isAbsolute } from 'node:path';
import { Pool } from 'pg';
import { loadCountryPack } from '@civora/country-packs';
import { CorpusPipeline, type Embedder } from '../corpus/pipeline';
import { CorpusStore } from '../corpus/store';
import { civoraEnvironment, isDevOrTest } from '../environment';
import { AgentFlags } from '../gateway/flags';
import { Gateway } from '../gateway/gateway';
import { RequestLog } from '../gateway/request-log';
import { TemplateStore } from '../gateway/templates';

/**
 * Dev and test: index every Phase 5 draft (P10-DEC2). Refused in any other environment before anything is read.
 *   CIVORA_ENV=dev GUIDE_PUBLIC_DATABASE_URL=... GUIDE_DRAFTS_DIR=content/tn/curation node dist/src/tools/load-drafts.js
 * With GUIDE_MODELS_DIR (work package 7), the pack's embedding model embeds the passages too, under GUIDE_OPERATOR_TENANT,
 * as the service would; passages already embedded by that model are left as they are.
 */
async function run(): Promise<void> {
  const environment = civoraEnvironment(process.env);
  const url = process.env.GUIDE_PUBLIC_DATABASE_URL;
  const dir = process.env.GUIDE_DRAFTS_DIR;
  if (!url || !dir) throw new Error('GUIDE_PUBLIC_DATABASE_URL and GUIDE_DRAFTS_DIR are required');
  if (!isDevOrTest(environment)) throw new Error(`the Phase 5 drafts are unreviewed: refused in ${environment} (P10-DEC2)`);
  const models = process.env.GUIDE_MODELS_DIR;
  let embed: Embedder | undefined;
  let close = async () => undefined as void;
  if (models) {
    if (!isAbsolute(models)) throw new Error('GUIDE_MODELS_DIR must be an absolute path');
    const tenantId = process.env.GUIDE_OPERATOR_TENANT;
    if (!tenantId) throw new Error('GUIDE_OPERATOR_TENANT is required with GUIDE_MODELS_DIR');
    const pack = loadCountryPack(process.env.COUNTRY_PACK ?? 'tn').pack;
    const routes = (pack.ai?.routes ?? []).filter((r) => r.task === 'embed');
    const { loadLlama } = await import('../gateway/llama.mjs');
    const runtime = await loadLlama(routes, models, 1);
    close = runtime.close;
    const gateway = new Gateway({
      routes, adapters: runtime.adapters, templates: new TemplateStore(), log: new RequestLog(() => undefined),
      flags: await AgentFlags.create(pack, {}),
    });
    embed = gateway.embedder({ tenantId, agent: 'guide', dataClass: 'corpus', redaction: { applied: false, found: {} } });
  }
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    const r = await new CorpusPipeline(new CorpusStore(pool), environment, null, dir, embed).registerAllDrafts('tool:load-drafts');
    process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'drafts indexed', embedded: Boolean(embed), ...r })}\n`);
  } finally {
    await pool.end();
    await close();
  }
}

run().catch((e: unknown) => {
  process.stderr.write(`${JSON.stringify({ level: 'fatal', error: e instanceof Error ? e.message : String(e) })}\n`);
  process.exit(1);
});
