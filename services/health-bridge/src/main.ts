import { HealthPolicyEngine } from '@civora/policies';
import { Pool } from 'pg';
import { KeycloakVerifier } from './auth/keycloak';
import { OwnTokens } from './auth/own-tokens';
import { HealthBridge } from './bridge';
import { loadConfig } from './config';
import { keyService } from './keys';
import { Repository } from './db/repository';
import { MedplumStore } from './fhir/store';
import { createBridgeServer } from './http';
import { createMetricsServer, type JOBS, Metrics } from './metrics';
import { HttpRecordSource } from './source/record-source';
import { checkTlsFiles } from './tls';

/**
 * civora-health-bridge (Phase 7, ADR-028): its own deployable in the health cluster. It shares no code module,
 * database, key or network segment with the core (founder condition P7-C8, threat T-48).
 */
const log = (l: Record<string, unknown>): void => {
  process.stdout.write(JSON.stringify({ service: 'civora-health-bridge', at: new Date().toISOString(), ...l }) + '\n');
};

async function main(): Promise<void> {
  const cfg = loadConfig();
  if (cfg.tls) checkTlsFiles(cfg.tls);
  const pool = new Pool({ connectionString: cfg.databaseUrl, max: 10, statement_timeout: 10_000, application_name: 'civora-health-bridge' });
  pool.on('error', (e) => log({ level: 'warn', msg: `an idle database connection was lost (${e.message}); the next query reconnects` }));
  const repo = new Repository(pool);
  const source = new HttpRecordSource(cfg.sourceUrl, cfg.sourceSecret);
  const store = cfg.medplum ? new MedplumStore(cfg.medplum.url, cfg.medplum.clientId, cfg.medplum.clientSecret) : null;
  if (!store && !['dev', 'test'].includes(cfg.env)) throw new Error('MEDPLUM_URL is required outside dev and test');
  const policy = HealthPolicyEngine.load();
  const keys = keyService(cfg.keys);
  const tokens = new OwnTokens(keys, cfg.selfIssuer);
  const verifier = new KeycloakVerifier(cfg.issuers, cfg.jwksUrls, cfg.audience, cfg.localJwksFile);
  const bridge = new HealthBridge(cfg, repo, source, store, policy, tokens, keys);
  const metrics = new Metrics();
  const server = createBridgeServer({ cfg, bridge, repo, verifier, tokens, keys, log, metrics });
  const metricsServer = createMetricsServer(metrics, cfg.tls, log, async () => {
    await repo.ping();
    await keys.check();
  });

  // Background work: the AuditEvent mirror (P7-DB1), signed checkpoints of the log (P7-C5), overdue reviews (P7-SEC2),
  // and the monitoring gauges (S7-8). Each run is counted; the alert rules watch the time of the last success.
  const every = (name: (typeof JOBS)[number], ms: number, job: () => Promise<unknown>, first = false): NodeJS.Timeout => {
    let running = false;
    const tick = (): void => {
      if (running) return;
      running = true;
      job()
        .then((n) => {
          metrics.job(name, true);
          if (typeof n === 'number' && n > 0) log({ level: 'info', job: name, count: n });
        })
        .catch((e: unknown) => {
          metrics.job(name, false);
          log({ level: 'warn', job: name, msg: e instanceof Error ? e.message : 'failed' });
        })
        .finally(() => { running = false; });
    };
    if (first) setImmediate(tick);
    return setInterval(tick, ms);
  };
  const up = (dependency: 'database' | 'key-service', check: Promise<void>): Promise<boolean> =>
    check.then(() => true, () => false).then((ok) => { metrics.set('civora_health_dependency_up', { dependency }, ok ? 1 : 0); return ok; });
  const timers = [
    every('audit-mirror', 5_000, () => bridge.mirrorAudit()),
    every('revocation-sync', 15_000, () => bridge.syncRevocations()),
    every('log-checkpoint', 60_000, () => bridge.checkpoint().then((made) => (made ? 1 : 0))),
    every('overdue-reviews', 60_000, () => bridge.sweepOverdue()),
    every('dependencies', 30_000, async () => {
      const [db, ks] = await Promise.all([up('database', repo.ping()), up('key-service', keys.check())]);
      if (!db || !ks) throw new Error(`dependency down:${db ? '' : ' database'}${ks ? '' : ' key-service'}`);
    }, true),
    every('gauges', 60_000, async () => {
      const c = await repo.monitoringCounts(new Date());
      metrics.set('civora_health_emergency_reviews_overdue', {}, c.overdueReviews);
      metrics.set('civora_health_access_log_unsigned_entries', {}, c.unsignedEntries);
      metrics.anomalies(c.anomalies);
    }, true),
    // The whole chain and every checkpoint signature: a rewritten or truncated log is found within this interval.
    every('log-verify', 300_000, async () => {
      const v = await bridge.verifyLog();
      metrics.set('civora_health_access_log_entries', {}, v.entries);
      metrics.set('civora_health_access_log_integrity_ok', {}, v.chain && v.checkpointsValid ? 1 : 0);
      if (!v.chain || !v.checkpointsValid) log({ level: 'error', job: 'log-verify', msg: 'access log integrity check failed', chain: v.chain, checkpoints: v.checkpointsValid });
    }, true),
  ];

  server.listen(cfg.port, '0.0.0.0', () => log({ level: 'info', msg: `listening on ${cfg.port}`, env: cfg.env, fhirStore: store ? 'medplum' : 'none (dev/test)', source: source.label, keys: keys.kind, tls: cfg.tls ? 'TLS 1.3, client certificates' : 'none (dev/test)' }));
  metricsServer.listen(cfg.metricsPort, '0.0.0.0', () => log({ level: 'info', msg: `metrics on ${cfg.metricsPort}` }));
  const stop = (): void => {
    for (const t of timers) clearInterval(t);
    metricsServer.close();
    server.close(() => void pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((err: unknown) => {
  process.stderr.write(JSON.stringify({ level: 'fatal', service: 'civora-health-bridge', msg: err instanceof Error ? err.message : String(err) }) + '\n');
  process.exit(1);
});
