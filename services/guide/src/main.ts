import { loadCountryPack } from '@civora/country-packs';
import { Pool } from 'pg';
import { Guide } from './answer/guide';
import { EvalRunner } from './eval/runs';
import { loadSets } from './eval/sets';
import { StaffVerifier } from './auth/staff';
import { HttpCatalogue } from './corpus/catalogue-client';
import { CorpusPipeline } from './corpus/pipeline';
import { CorpusStore } from './corpus/store';
import { loadConfig } from './config';
import { AgentFlags } from './gateway/flags';
import { Gateway } from './gateway/gateway';
import { RequestLog } from './gateway/request-log';
import { TemplateStore } from './gateway/templates';
import { createGuideServer } from './http';
import { Retriever } from './retrieval/retriever';
import { GuideStore } from './store/guide-store';

/** guide-ai (Phase 10). Fails closed: a configuration error stops the start with one line on stderr and exit 1. */
async function main(): Promise<void> {
  let cfg;
  let gateway;
  try {
    cfg = loadConfig(process.env);
    const loaded = cfg.countryPacksDir ? loadCountryPack(cfg.countryPack, cfg.countryPacksDir) : loadCountryPack(cfg.countryPack);
    // No runtime is installed yet: the llama.cpp adapter comes with the pinned model files (work package 7). Until then
    // every model call is refused as runtime-unavailable, and retrieval runs on BM25 alone.
    gateway = new Gateway({
      routes: loaded.pack.ai?.routes ?? [], adapters: new Map(), templates: new TemplateStore(), log: new RequestLog(),
      flags: await AgentFlags.create(loaded.pack, AgentFlags.readOverrides(cfg.flagOverridesFile)),
    });
  } catch (e) {
    process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: 'configuration', error: e instanceof Error ? e.message : String(e) })}\n`);
    process.exit(1);
  }
  const pool = new Pool({ connectionString: cfg.publicDatabaseUrl, max: 5, statement_timeout: 10_000 });
  pool.on('error', () => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'database connection dropped' })}\n`));
  const storePool = new Pool({ connectionString: cfg.storeDatabaseUrl, max: 5, statement_timeout: 10_000 });
  storePool.on('error', () => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'guide store connection dropped' })}\n`));
  const store = new CorpusStore(pool);
  // Corpus passages are public content (data class corpus): embedded, when a model is loaded, under the operator.
  const embedCorpus = gateway.available('embed')
    ? gateway.embedder({ tenantId: cfg.operatorTenant, agent: 'guide', dataClass: 'corpus', redaction: { applied: false, found: {} } })
    : undefined;
  const pipeline = new CorpusPipeline(store, cfg.environment, cfg.catalogueUrl ? new HttpCatalogue(cfg.catalogueUrl) : null, cfg.draftsDir, embedCorpus);
  const retriever = new Retriever(pool, cfg.environment);
  const guideStore = new GuideStore(storePool);
  const guide = new Guide({ retriever, gateway, tenantId: cfg.operatorTenant, directorySite: cfg.directorySite });
  // The sets are read when a run starts, so a run always records the files it used.
  const evals = new EvalRunner({ pool, guide, gateway, environment: cfg.environment, sets: () => loadSets() });
  const server = createGuideServer({
    store, pipeline, operatorTenant: cfg.operatorTenant, retriever, gateway, guideStore, trustProxy: cfg.trustProxy, guide, evals,
    verifier: new StaffVerifier(cfg.staffIssuer, cfg.staffJwksUrl, cfg.localJwksFile),
    // Ready when both databases answer and both schemas are migrated (a query on a missing table throws).
    ready: async () => {
      const corpus = (await pool.query('SELECT 1 FROM guide.corpus_state')).rowCount === 1;
      await storePool.query('SELECT 1 FROM guide_store.conversation WHERE false');
      return corpus;
    },
  });
  // Retention (P10-PV3): expired conversations, answers and feedback go, leaving daily counts. Hourly; safe on replicas.
  const purge = () => void guideStore.purge()
    .then((n) => { if (n.messages || n.conversations || n.feedback) process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'guide store purged', ...n })}\n`); })
    .catch(() => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'guide store purge failed' })}\n`));
  purge();
  const purgeTimer = setInterval(purge, 3_600_000);
  purgeTimer.unref();
  server.listen(cfg.port, () => process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'guide-ai listening', port: cfg.port, environment: cfg.environment })}\n`));
  const stop = () => { clearInterval(purgeTimer); server.close(() => void Promise.all([pool.end(), storePool.end()]).then(() => process.exit(0))); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

void main();
