import { Pool } from 'pg';
import { StaffVerifier } from './auth/staff';
import { HttpCatalogue } from './corpus/catalogue-client';
import { CorpusPipeline } from './corpus/pipeline';
import { CorpusStore } from './corpus/store';
import { loadConfig } from './config';
import { createGuideServer } from './http';
import { Retriever } from './retrieval/retriever';

/** guide-ai (Phase 10). Fails closed: a configuration error stops the start with one line on stderr and exit 1. */
async function main(): Promise<void> {
  let cfg;
  try {
    cfg = loadConfig(process.env);
  } catch (e) {
    process.stderr.write(`${JSON.stringify({ level: 'fatal', msg: 'configuration', error: e instanceof Error ? e.message : String(e) })}\n`);
    process.exit(1);
  }
  const pool = new Pool({ connectionString: cfg.publicDatabaseUrl, max: 5, statement_timeout: 10_000 });
  pool.on('error', () => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: 'database connection dropped' })}\n`));
  const store = new CorpusStore(pool);
  const pipeline = new CorpusPipeline(store, cfg.environment, cfg.catalogueUrl ? new HttpCatalogue(cfg.catalogueUrl) : null, cfg.draftsDir);
  const server = createGuideServer({
    store, pipeline, operatorTenant: cfg.operatorTenant, retriever: new Retriever(pool, cfg.environment),
    verifier: new StaffVerifier(cfg.staffIssuer, cfg.staffJwksUrl, cfg.localJwksFile),
    ready: async () => (await pool.query('SELECT 1 FROM guide.corpus_state')).rowCount === 1,
  });
  server.listen(cfg.port, () => process.stdout.write(`${JSON.stringify({ level: 'info', msg: 'guide-ai listening', port: cfg.port, environment: cfg.environment })}\n`));
  const stop = () => server.close(() => void pool.end().then(() => process.exit(0)));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

void main();
