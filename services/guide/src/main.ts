import { loadCountryPack } from '@civora/country-packs';
import { Pool } from 'pg';
import { Guide } from './answer/guide';
import { NoticeExplainer } from './answer/notice';
import { EvalRunner } from './eval/runs';
import { loadSets } from './eval/sets';
import { StaffVerifier } from './auth/staff';
import { HttpCatalogue } from './corpus/catalogue-client';
import { CorpusPipeline } from './corpus/pipeline';
import { CorpusStore } from './corpus/store';
import { loadConfig } from './config';
import { AgentFlags } from './gateway/flags';
import { Gateway } from './gateway/gateway';
import { LIMITS } from './gateway/quota';
import { RequestLog } from './gateway/request-log';
import { TemplateStore } from './gateway/templates';
import type { ModelAdapter } from './gateway/types';
import { createGuideServer } from './http';
import { Retriever } from './retrieval/retriever';
import { AgentStops } from './store/agent-stops';
import { GuideStore } from './store/guide-store';
import { Handoffs } from './store/handoffs';
import { createMetricsServer, Metrics } from './metrics';
import { CitizenVerifier } from './auth/citizen';
import { documentText } from './documents/pdf-text';
import { DocumentReader } from './documents/reader';
import { CoreClient, readAgents, type WorkspaceAgent } from './workspace/core-client';
import { WorkspaceWorker } from './workspace/worker';

/** guide-ai (Phase 10). Fails closed: a configuration error stops the start with one line on stderr and exit 1. */
async function main(): Promise<void> {
  let cfg;
  let gateway;
  let storePool;
  let stops;
  let workspaceAgents: WorkspaceAgent[] = [];
  try {
    cfg = loadConfig(process.env);
    if (cfg.workspace) workspaceAgents = readAgents(cfg.workspace.agentsFile);
    // The operator's stops are read from the guide store by every replica (work package 9b): a stop holds across replicas
    // and restarts; while they cannot be read, every agent counts as stopped.
    storePool = new Pool({ connectionString: cfg.storeDatabaseUrl, max: 5, statement_timeout: 10_000 });
    storePool.on('error', () => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'guide store connection dropped' })}\n`));
    stops = new AgentStops(storePool);
    const loaded = cfg.countryPacksDir ? loadCountryPack(cfg.countryPack, cfg.countryPacksDir) : loadCountryPack(cfg.countryPack);
    const routes = loaded.pack.ai?.routes ?? [];
    // The pack's models, each checked against its SHA-256 before it loads (work package 7). Without a models directory
    // every model call is refused as runtime-unavailable: retrieval runs on BM25 alone and answers are quoted.
    let adapters = new Map<string, ModelAdapter>();
    if (cfg.modelsDir) {
      const { loadLlama } = await import('./gateway/llama.mjs');
      const runtime = await loadLlama(routes, cfg.modelsDir, LIMITS.concurrent);
      adapters = runtime.adapters;
      for (const l of runtime.loaded) process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'model loaded', ...l })}\n`);
    }
    gateway = new Gateway({
      routes, adapters, templates: new TemplateStore(), log: new RequestLog(),
      flags: await AgentFlags.create(loaded.pack, AgentFlags.readOverrides(cfg.flagOverridesFile)), stops,
    });
  } catch (e) {
    process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: 'configuration', error: e instanceof Error ? e.message : String(e) })}\n`);
    process.exit(1);
  }
  const pool = new Pool({ connectionString: cfg.publicDatabaseUrl, max: 5, statement_timeout: 10_000 });
  pool.on('error', () => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'database connection dropped' })}\n`));
  const store = new CorpusStore(pool);
  // Corpus passages are public content (data class corpus): embedded, when a model is loaded, under the operator.
  const embedCorpus = gateway.available('embed')
    ? gateway.embedder({ tenantId: cfg.operatorTenant, agent: 'guide', dataClass: 'corpus', redaction: { applied: false, found: {} } })
    : undefined;
  const pipeline = new CorpusPipeline(store, cfg.environment, cfg.catalogueUrl ? new HttpCatalogue(cfg.catalogueUrl) : null, cfg.draftsDir, embedCorpus);
  const retriever = new Retriever(pool, cfg.environment);
  const guideStore = new GuideStore(storePool);
  const guideOptions = { retriever, gateway, tenantId: cfg.operatorTenant, directorySite: cfg.directorySite };
  const guide = new Guide(guideOptions);
  // 10b (P10-D9): pasted notices, redacted in the cell; nothing of them is stored unless a signed-in person keeps one.
  const notices = new NoticeExplainer(guideOptions, guide);
  // 11a (P10-D11): hand-offs to a person of the operator's call centre (Keycloak role guide-agent).
  const handoffs = new Handoffs(storePool);
  // The sets are read when a run starts, so a run always records the files it used.
  const evals = new EvalRunner({ pool, guide, gateway, environment: cfg.environment, sets: () => loadSets() });
  // Abuse monitoring (P10-SEC4): counters on a port of their own, read by Prometheus only (the chart's network policy).
  const metrics = new Metrics();
  const metricsServer = createMetricsServer(metrics);
  const server = createGuideServer({ metrics, notices, handoffs,
    store, pipeline, operatorTenant: cfg.operatorTenant, retriever, gateway, guideStore, stops, trustProxy: cfg.trustProxy, guide, evals,
    verifier: new StaffVerifier(cfg.staffIssuer, cfg.staffJwksUrl, cfg.localJwksFile),
    publicUrls: cfg.publicUrls, dpopRequiredClients: cfg.dpopRequiredClients,
    // 10b (P10-D8): the opt-in history, only where the citizens realm is configured.
    citizens: cfg.citizens ? new CitizenVerifier(cfg.citizens.issuer, cfg.citizens.jwksUrl, cfg.citizens.clients) : undefined,
    // Ready when both databases answer and both schemas are migrated (a query on a missing table throws).
    ready: async () => {
      const corpus = (await pool.query('SELECT 1 FROM guide.corpus_state')).rowCount === 1;
      await storePool.query('SELECT 1 FROM guide_store.conversation WHERE false');
      return corpus;
    },
  });
  // Retention (P10-PV3): expired conversations, answers and feedback go, leaving daily counts. Hourly; safe on replicas.
  const purge = () => void Promise.all([guideStore.purge(), stops.purge(), handoffs.purgeEvents()])
    .then(([n, stopEvents, handoffEvents]) => {
      if (n.messages || n.conversations || n.feedback || stopEvents || handoffEvents) {
        process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'guide store purged', ...n, stop_events: stopEvents, handoff_events: handoffEvents })}\n`);
      }
    })
    .catch(() => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'guide store purge failed' })}\n`));
  // 12 (P10-WAI): the Workspace assistant answers officers' requests in the core, signed in as itself, for each institution.
  let worker: WorkspaceWorker | null = null;
  if (cfg.workspace) {
    const { coreUrl, tokenUrl } = cfg.workspace;
    const issuer = cfg.staffIssuer;
    worker = new WorkspaceWorker({
      agents: workspaceAgents.map((a) => ({ tenantId: a.tenantId, core: new CoreClient(a, { coreUrl, tokenUrl, issuer }) })),
      reader: new DocumentReader(gateway, cfg.environment), gateway, text: documentText,
      report: (l) => { metrics.draft(l.outcome); process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'workspace draft', ...l })}\n`); },
      warn: (error) => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'workspace assistant', error })}\n`),
    });
    worker.start();
  }
  stops.watch();
  purge();
  const purgeTimer = setInterval(purge, 3_600_000);
  purgeTimer.unref();
  server.listen(cfg.port, () => process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'guide-ai listening', port: cfg.port, environment: cfg.environment })}\n`));
  metricsServer.listen(cfg.metricsPort, () => process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'guide-ai metrics listening', port: cfg.metricsPort })}\n`));
  const stop = () => {
    clearInterval(purgeTimer);
    stops.close();
    metricsServer.close();
    const idle = worker?.stop();
    server.close(() => void Promise.resolve(idle).then(() => Promise.all([pool.end(), storePool.end()])).then(() => process.exit(0)));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

void main();
