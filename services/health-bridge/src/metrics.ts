import type { Server } from 'node:http';
import { createServerFor, type TlsSettings } from './tls';

/**
 * Prometheus metrics of the bridge (finding S7-8), served on their own port (METRICS_PORT, default 9464), never on the
 * API port: the health gateway forwards to the API port only, so /metrics is not reachable from outside the health
 * cluster; in Kubernetes only the health cluster's Prometheus may connect to it (NetworkPolicy, record 08 §5).
 * No personal data: every label value comes from a fixed list in this file or in the code (route names, status codes,
 * limit classes, dependencies, background jobs, anomaly rules). No patient, practitioner, token, path or query.
 * Plain text exposition 0.0.4, written here to avoid a dependency in the Tier T0 zone.
 */
export const ROUTES = [
  'live', 'ready', 'jwks', 'me', 'link', 'link-eid-start', 'link-eid-complete', 'practitioner', 'consents', 'consent-grant', 'consent-revoke', 'access-log', 'notices', 'notice-read',
  'my-emergencies', 'access-request', 'emergency-identity-check', 'emergency-access', 'supervision-list', 'supervision-review', 'supervision-notices', 'supervision-integrity',
  'supervision-link-removals', 'supervision-link-removal',
  'fhir-metadata', 'fhir-emergency-dataset', 'fhir-read', 'fhir-search', 'fhir-write', 'fhir-export', 'not-from-gateway', 'no-client-certificate', 'unmatched',
] as const;
export const DEPENDENCIES = ['database', 'key-service', 'record-source', 'fhir-store'] as const;
export const JOBS = ['audit-mirror', 'revocation-sync', 'log-checkpoint', 'overdue-reviews', 'log-verify', 'dependencies', 'gauges'] as const;
export const LIMIT_CLASSES = ['fhir', 'access-request', 'emergency-access', 'emergency-identity', 'consent-change', 'link', 'supervision-review', 'default'] as const;
/** The anomaly rules of bridge.ts (SEC4, P7-SEC2); a rule not listed is counted as `other`. */
export const ANOMALY_RULES = ['refusal-burst', 'emergency-burst', 'identity-lookup-burst', 'read-after-revocation', 'review-overdue', 'other'] as const;

type Labels = Record<string, string>;
const BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

interface Family { help: string; type: 'counter' | 'gauge'; labels: Record<string, readonly string[] | 'status'>; values: Map<string, number> }
interface Hist { counts: number[]; sum: number; count: number }

const esc = (v: string): string => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const fmt = (n: number): string => (Number.isFinite(n) ? String(n) : n > 0 ? '+Inf' : n < 0 ? '-Inf' : 'NaN');

export class Metrics {
  private readonly families = new Map<string, Family>();
  private readonly durations = new Map<string, Hist>();

  constructor(version = process.env.npm_package_version ?? '0.1.0') {
    const fam = (name: string, type: Family['type'], help: string, labels: Family['labels'] = {}): void => {
      this.families.set(name, { help, type, labels, values: new Map() });
    };
    fam('civora_health_build_info', 'gauge', 'Always 1; the bridge version.', { version: [version] });
    fam('civora_health_http_requests_total', 'counter', 'API requests by route name and status code.', { route: ROUTES, code: 'status' });
    fam('civora_health_tls_refused_total', 'counter', 'Connections to the API port refused in the TLS handshake: no valid client certificate, or not TLS 1.3 (ASVS V12.3).');
    this.set('civora_health_tls_refused_total', {}, 0);
    fam('civora_health_rate_limited_total', 'counter', 'Requests refused by the per-caller limits (S7-5), by limit class.', { limit_class: LIMIT_CLASSES });
    fam('civora_health_dependency_errors_total', 'counter', 'Requests that failed because a dependency did not answer.', { dependency: DEPENDENCIES });
    fam('civora_health_dependency_up', 'gauge', '1 when the last check of the dependency succeeded.', { dependency: ['database', 'key-service'] });
    fam('civora_health_job_runs_total', 'counter', 'Background job runs by outcome.', { job: JOBS, outcome: ['ok', 'error'] });
    fam('civora_health_job_last_success_timestamp_seconds', 'gauge', 'When the background job last completed without error.', { job: JOBS });
    fam('civora_health_access_log_integrity_ok', 'gauge', '1 when the access-log chain and every signed checkpoint verified at the last check (P7-C5).');
    fam('civora_health_access_log_entries', 'gauge', 'Entries in the access log at the last check.');
    fam('civora_health_access_log_unsigned_entries', 'gauge', 'Entries after the last signed checkpoint.');
    fam('civora_health_emergency_reviews_overdue', 'gauge', 'Emergency accesses not reviewed by their due time (P7-SEC2).');
    fam('civora_health_anomalies_unacknowledged', 'gauge', 'Anomalies not yet acknowledged by the supervising authority, by rule.', { rule: ANOMALY_RULES });
    this.set('civora_health_build_info', { version }, 1);
  }

  private family(name: string, labels: Labels): [Family, string] {
    const f = this.families.get(name);
    if (!f) throw new Error(`unknown metric ${name}`);
    const names = Object.keys(f.labels);
    if (names.length !== Object.keys(labels).length) throw new Error(`metric ${name}: labels ${names.join(',')}`);
    for (const n of names) {
      const allowed = f.labels[n]!;
      const v = labels[n];
      // Only values from the fixed lists: nothing from a request can become a label (no personal data, bounded series).
      if (v === undefined || (allowed === 'status' ? !/^[1-5][0-9]{2}$/.test(v) : !allowed.includes(v))) throw new Error(`metric ${name}: label ${n}`);
    }
    return [f, names.sort().map((n) => `${n}="${esc(labels[n]!)}"`).join(',')];
  }

  inc(name: string, labels: Labels = {}, by = 1): void {
    const [f, k] = this.family(name, labels);
    f.values.set(k, (f.values.get(k) ?? 0) + by);
  }

  set(name: string, labels: Labels, value: number): void {
    const [f, k] = this.family(name, labels);
    f.values.set(k, value);
  }

  /** One API request: its route (unknown names count as `unmatched`), status and duration. */
  request(route: string, status: number, seconds: number): void {
    const r = (ROUTES as readonly string[]).includes(route) ? route : 'unmatched';
    this.inc('civora_health_http_requests_total', { route: r, code: String(status) });
    const h = this.durations.get(r) ?? { counts: BUCKETS.map(() => 0), sum: 0, count: 0 };
    BUCKETS.forEach((b, i) => { if (seconds <= b) h.counts[i]!++; });
    h.sum += seconds;
    h.count++;
    this.durations.set(r, h);
  }

  /** A connection to the API port refused in the TLS handshake (tls.ts). */
  tlsRefused(): void {
    this.inc('civora_health_tls_refused_total');
  }

  /** A background job's run (main.ts). */
  job(name: (typeof JOBS)[number], ok: boolean, nowMs = Date.now()): void {
    this.inc('civora_health_job_runs_total', { job: name, outcome: ok ? 'ok' : 'error' });
    if (ok) this.set('civora_health_job_last_success_timestamp_seconds', { job: name }, nowMs / 1000);
  }

  /** Replaces the anomaly gauge (rules with none go back to 0). */
  anomalies(counts: { rule: string; count: number }[]): void {
    const by = new Map<string, number>(ANOMALY_RULES.map((r) => [r, 0]));
    for (const c of counts) {
      const r = (ANOMALY_RULES as readonly string[]).includes(c.rule) ? c.rule : 'other';
      by.set(r, by.get(r)! + c.count);
    }
    for (const [rule, n] of by) this.set('civora_health_anomalies_unacknowledged', { rule }, n);
  }

  render(): string {
    const out: string[] = [];
    for (const [name, f] of this.families) {
      out.push(`# HELP ${name} ${f.help}`, `# TYPE ${name} ${f.type}`);
      for (const [k, v] of [...f.values].sort(([a], [b]) => a.localeCompare(b))) out.push(`${name}${k ? `{${k}}` : ''} ${fmt(v)}`);
    }
    const h = 'civora_health_http_request_duration_seconds';
    out.push(`# HELP ${h} API request duration by route name.`, `# TYPE ${h} histogram`);
    for (const [route, d] of [...this.durations].sort(([a], [b]) => a.localeCompare(b))) {
      BUCKETS.forEach((b, i) => out.push(`${h}_bucket{route="${route}",le="${b}"} ${d.counts[i]}`));
      out.push(`${h}_bucket{route="${route}",le="+Inf"} ${d.count}`, `${h}_sum{route="${route}"} ${d.sum}`, `${h}_count{route="${route}"} ${d.count}`);
    }
    return out.join('\n') + '\n';
  }
}

/**
 * The metrics listener: GET /metrics, and the probes GET /health/live and /health/ready (`ready` rejects when a
 * dependency is down: 503). Over TLS 1.3 when the bridge has TLS settings, with no client certificate asked: the API port
 * requires one, which the kubelet cannot present.
 */
export function createMetricsServer(
  metrics: Metrics,
  tls: TlsSettings | null = null,
  log: (l: Record<string, unknown>) => void = () => undefined,
  ready: () => Promise<void> = async () => undefined,
): Server {
  return createServerFor((req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'GET' && (req.url === '/metrics' || req.url?.startsWith('/metrics?'))) {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' }).end(metrics.render());
      return;
    }
    const json = (status: number, body: Record<string, string>): void => {
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/health/live') {
      json(200, { status: 'ok' });
      return;
    }
    if (req.method === 'GET' && req.url === '/health/ready') {
      ready().then(() => json(200, { status: 'ok' }), () => json(503, { status: 'unavailable' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found\n');
  }, tls, false, log);
}
