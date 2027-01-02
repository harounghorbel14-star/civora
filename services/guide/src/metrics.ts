import { createServer, type Server } from 'node:http';
import type { Refusal as GatewayRefusal } from './gateway/types';
import type { Refusal as GuideRefusal } from './store/guide-store';
import { DRAFT_RESULTS, type DraftResult } from './workspace/worker';

/**
 * guide-ai's Prometheus metrics (P10-SEC4, finding S10-2): floods, suspected prompt injections, redactions and the model
 * gateway's refusals, for the alerts in infra/k8s/monitoring/civora-infrastructure-alerts.yaml (group civora-guide).
 * Served on a port of their own (GUIDE_METRICS_PORT, default 9464), never on the API port: the web app, which calls the
 * API, cannot read them, and Prometheus, which reads them, cannot call the API (the chart's network policy).
 * No personal data and bounded series: every label value comes from a fixed list in this file; nothing from a request
 * (no question, address, conversation, tenant or path) becomes a label. Counters start at 0 for every value, so the first
 * event after a start is seen by increase() (the lesson of Phase 8 finding S8-1). Plain text exposition 0.0.4.
 */
export const ROUTES = [
  'live', 'ready', 'corpus-list', 'corpus-register', 'corpus-reindex', 'corpus-withdraw', 'admin-me', 'feedback-queue', 'feedback-review',
  'retrieval-search', 'gateway', 'agent-stop', 'agent-resume', 'eval-runs', 'eval-start', 'eval-run', 'guide-conversation', 'guide-message',
  'guide-feedback', 'guide-notice', 'me', 'history-on', 'history-off', 'history-list', 'history-read', 'history-delete',
  'handoff-request', 'handoff-read', 'handoff-withdraw', 'handoff-queue', 'handoff-open', 'handoff-claim', 'handoff-release', 'handoff-answer', 'unknown',
] as const;
/** The public routes' limits (guard/rate-limit.ts). */
export const LIMITS = ['conversations', 'messages', 'per-conversation', 'feedback', 'history', 'notices', 'handoffs'] as const;
export type LimitName = (typeof LIMITS)[number];
/** The steps of a hand-off to a person (store/handoffs.ts), without 'viewed' (an agent reading one is logged in the store). */
export const HANDOFF_ACTIONS = ['requested', 'claimed', 'released', 'answered', 'withdrawn'] as const;
/** What became of a question: answered, or the Guide's refusal (store/guide-store.ts). */
export const RESULTS = ['answered', 'low-confidence', 'eligibility', 'legal-advice', 'medical', 'political', 'religious', 'no-content'] as const satisfies readonly ('answered' | GuideRefusal)[];
/** The redactors' kinds (guard/redact.ts, guard/notice-redact.ts); a kind not listed is counted as `other`. */
export const REDACTIONS = ['name', 'email', 'bank-account', 'card', 'tax-id', 'phone', 'passport', 'date-of-birth', 'national-id', 'number', 'address', 'reference', 'place-of-birth', 'other'] as const;
/** The model gateway's refusals (gateway/types.ts). */
export const GATEWAY_REFUSALS = ['disabled', 'forbidden-data', 'redaction-missing', 'no-route', 'runtime-unavailable', 'quota', 'busy', 'timeout', 'model-error'] as const satisfies readonly GatewayRefusal[];

type Labels = Record<string, string>;
interface Family { help: string; type: 'counter' | 'gauge'; labels: Record<string, readonly string[] | 'status'>; values: Map<string, number> }

const esc = (v: string): string => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');

export class Metrics {
  private readonly families = new Map<string, Family>();

  constructor(version = process.env.npm_package_version ?? '0.1.0') {
    const fam = (name: string, type: Family['type'], help: string, labels: Family['labels'] = {}): void => {
      this.families.set(name, { help, type, labels, values: new Map() });
    };
    fam('civora_guide_build_info', 'gauge', 'Always 1; the guide-ai version.', { version: [version] });
    fam('civora_guide_http_requests_total', 'counter', 'API requests by route name and status code.', { route: ROUTES, code: 'status' });
    fam('civora_guide_rate_limited_total', 'counter', 'Public requests refused by a limit (P10-SEC3), by limit.', { limit: LIMITS });
    fam('civora_guide_answers_total', 'counter', 'Questions to the public Guide: answered, or the refusal given.', { result: RESULTS });
    fam('civora_guide_injection_suspected_total', 'counter', 'Questions that looked like instructions to the model (P10-SEC1): counted, never obeyed.');
    fam('civora_guide_notices_total', 'counter', 'Notices explained by the public Guide (P10-D9): explained or the refusal given, and whether it was kept in a history.', { result: RESULTS, kept: ['yes', 'no'] });
    fam('civora_guide_handoffs_total', 'counter', 'Hand-offs from the Guide to a call-centre agent (P10-D11), by step: asked, taken, given back, answered, withdrawn.', { action: HANDOFF_ACTIONS });
    fam('civora_guide_redactions_total', 'counter', 'Personal data removed from questions and notices before any model or the store (P10-SEC2, P10-D9), by kind.', { kind: REDACTIONS });
    fam('civora_guide_gateway_refusals_total', 'counter', 'Model calls of the public Guide refused by the gateway, by reason (the Guide then quotes).', { reason: GATEWAY_REFUSALS });
    fam('civora_guide_workspace_drafts_total', 'counter', 'Documents an officer asked the Workspace assistant to read (P10-WAI), by what became of the request.', { result: DRAFT_RESULTS });
    this.set('civora_guide_build_info', { version }, 1);
    for (const result of DRAFT_RESULTS) this.set('civora_guide_workspace_drafts_total', { result }, 0);
    // The alert on internal errors (Phase 11, finding S11-14) reads these: each route's first one must be a rise.
    for (const route of ROUTES) this.set('civora_guide_http_requests_total', { code: '500', route }, 0);
    for (const limit of LIMITS) this.set('civora_guide_rate_limited_total', { limit }, 0);
    for (const result of RESULTS) this.set('civora_guide_answers_total', { result }, 0);
    for (const result of RESULTS) for (const kept of ['yes', 'no']) this.set('civora_guide_notices_total', { result, kept }, 0);
    this.set('civora_guide_injection_suspected_total', {}, 0);
    for (const action of HANDOFF_ACTIONS) this.set('civora_guide_handoffs_total', { action }, 0);
    for (const kind of REDACTIONS) this.set('civora_guide_redactions_total', { kind }, 0);
    for (const reason of GATEWAY_REFUSALS) this.set('civora_guide_gateway_refusals_total', { reason }, 0);
  }

  private family(name: string, labels: Labels): [Family, string] {
    const f = this.families.get(name);
    if (!f) throw new Error(`unknown metric ${name}`);
    const names = Object.keys(f.labels);
    if (names.length !== Object.keys(labels).length) throw new Error(`metric ${name}: labels ${names.join(',')}`);
    for (const n of names) {
      const allowed = f.labels[n]!;
      const v = labels[n];
      // Only values from the fixed lists: nothing from a request can become a label.
      if (v === undefined || (allowed === 'status' ? !/^[1-5][0-9]{2}$/.test(v) : !allowed.includes(v))) throw new Error(`metric ${name}: label ${n}`);
    }
    return [f, names.sort().map((n) => `${n}="${esc(labels[n]!)}"`).join(',')];
  }

  private inc(name: string, labels: Labels = {}, by = 1): void {
    const [f, k] = this.family(name, labels);
    f.values.set(k, (f.values.get(k) ?? 0) + by);
  }

  private set(name: string, labels: Labels, value: number): void {
    const [f, k] = this.family(name, labels);
    f.values.set(k, value);
  }

  /** One API request: its route name (a name not listed counts as `unknown`) and status. */
  request(route: string, status: number): void {
    const r = (ROUTES as readonly string[]).includes(route) ? route : 'unknown';
    this.inc('civora_guide_http_requests_total', { route: r, code: /^[1-5][0-9]{2}$/.test(String(status)) ? String(status) : '500' });
  }

  rateLimited(limit: LimitName): void {
    this.inc('civora_guide_rate_limited_total', { limit });
  }

  /** One question of the public Guide, after its answer: no text, only what the line `guide answer` logs. */
  answer(a: { refusal: string | null; redacted: Record<string, number>; injectionSuspected: boolean; gatewayRefusal: string | null }): void {
    this.inc('civora_guide_answers_total', { result: a.refusal && (RESULTS as readonly string[]).includes(a.refusal) ? a.refusal : 'answered' });
    this.common(a);
  }

  /** One notice explained (work package 10b): no text, only what the line `guide notice` logs. */
  notice(a: { refusal: string | null; redacted: Record<string, number>; injectionSuspected: boolean; gatewayRefusal: string | null; kept: boolean }): void {
    this.inc('civora_guide_notices_total', { result: a.refusal && (RESULTS as readonly string[]).includes(a.refusal) ? a.refusal : 'answered', kept: a.kept ? 'yes' : 'no' });
    this.common(a);
  }

  /** One step of a hand-off to a person (work package 11a): no text. */
  handoff(action: (typeof HANDOFF_ACTIONS)[number]): void {
    this.inc('civora_guide_handoffs_total', { action });
  }

  /** One request of an officer to the Workspace assistant (work package 12): no document, case or institution. */
  draft(result: DraftResult): void {
    this.inc('civora_guide_workspace_drafts_total', { result });
  }

  private common(a: { redacted: Record<string, number>; injectionSuspected: boolean; gatewayRefusal: string | null }): void {
    if (a.injectionSuspected) this.inc('civora_guide_injection_suspected_total');
    for (const [kind, n] of Object.entries(a.redacted)) {
      if (Number.isInteger(n) && n > 0) this.inc('civora_guide_redactions_total', { kind: (REDACTIONS as readonly string[]).includes(kind) ? kind : 'other' }, n);
    }
    if (a.gatewayRefusal && (GATEWAY_REFUSALS as readonly string[]).includes(a.gatewayRefusal)) this.inc('civora_guide_gateway_refusals_total', { reason: a.gatewayRefusal });
  }

  render(): string {
    const out: string[] = [];
    for (const [name, f] of this.families) {
      out.push(`# HELP ${name} ${f.help}`, `# TYPE ${name} ${f.type}`);
      for (const [k, v] of [...f.values].sort(([a], [b]) => a.localeCompare(b))) out.push(`${name}${k ? `{${k}}` : ''} ${v}`);
    }
    return `${out.join('\n')}\n`;
  }
}

/** The metrics listener: GET /metrics, nothing else. Plain HTTP, as guide-ai's API (TLS inside a cell is Q10-9). */
export function createMetricsServer(metrics: Metrics): Server {
  const server = createServer((req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'GET' && (req.url === '/metrics' || req.url?.startsWith('/metrics?'))) {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' }).end(metrics.render());
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found\n');
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 20_000;
  return server;
}
