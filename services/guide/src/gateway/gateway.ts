import { randomUUID } from 'node:crypto';
import type { Embedder } from '../corpus/pipeline';
import { allowedRoutes } from './policy';
import { Concurrency, type Limits, LIMITS, TenantQuota } from './quota';
import type { RequestLog } from './request-log';
import { type PromptTemplate, render, type TemplateStore } from './templates';
import { type Agent, AGENTS, type DataClass, GatewayRefused, type GatewayRoute, type ModelAdapter, type RedactionReport } from './types';
import { Usage, type UsageRow } from './usage';

export interface GatewayOptions {
  routes: GatewayRoute[];
  /** The loaded model of each route, by route id. A route without one is unavailable. */
  adapters: Map<string, ModelAdapter>;
  flags: { enabled(agent: Agent, tenant: string): Promise<boolean>; foreignRoutes(agent: Agent, tenant: string): Promise<boolean> };
  /**
   * The cell operator's stops (work package 9b): a stopped agent's calls for the tenant are refused, and those in
   * progress aborted, whatever its switch says. A stop's tenant '*' is the whole cell. Without it nothing is stopped
   * (the tests of the gateway alone).
   */
  stops?: { stopped(agent: Agent, tenant: string): Promise<boolean>; onStop(fn: (agent: Agent, tenant: string) => void): void };
  templates: TemplateStore;
  log: RequestLog;
  limits?: Limits;
  now?: () => Date;
}

export interface Call {
  requestId?: string;
  tenantId: string;
  agent: Agent;
  dataClass: DataClass;
  redaction: RedactionReport;
  signal?: AbortSignal;
}

export interface RouteUsed {
  id: string;
  location: GatewayRoute['location'];
  model: string;
  sha256: string;
}

export interface GenerateResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
  ms: number;
  route: RouteUsed;
  template: { id: string; version: number; digest: string };
}

export interface EmbedResult {
  model: string;
  checksum: string;
  vectors: number[][];
  route: RouteUsed;
}

/**
 * The model gateway (P10-D3, P10-A3; ADR-010; Phase 2 doc 12 §12.3). Every model call of every agent goes through it:
 * the agent's switch for the tenant, the location policy, a loaded model, the tenant's quota, a place in the queue, a
 * deadline; then the answer's shape. It logs hashes and metadata, never text, and counts usage for cost accounting.
 * What the model may say is not its business: the guardrails check the output (work package 5).
 */
export class Gateway {
  private readonly limits: Limits;
  private readonly quota: TenantQuota;
  private readonly concurrency: Concurrency;
  private readonly used = new Usage();
  private readonly now: () => Date;
  /** The calls in progress, aborted when the operator stops their agent for their tenant or the whole cell. */
  private readonly inProgress = new Set<{ agent: Agent; tenant: string; abort: AbortController }>();

  constructor(private readonly o: GatewayOptions) {
    this.limits = o.limits ?? { ...LIMITS };
    this.quota = new TenantQuota(this.limits);
    this.concurrency = new Concurrency(this.limits);
    this.now = o.now ?? (() => new Date());
    o.stops?.onStop((agent, tenant) => {
      for (const c of this.inProgress) if (c.agent === agent && (tenant === '*' || c.tenant === tenant)) c.abort.abort(new Error('stopped'));
    });
  }

  /** Whether the operator has stopped the agent for the tenant; true when that cannot be known (fail closed). */
  private async stopped(agent: Agent, tenant: string): Promise<boolean> {
    return this.o.stops ? this.o.stops.stopped(agent, tenant).catch(() => true) : false;
  }

  async generate(req: Call & { template: { id: string; version: number }; variables: Record<string, string>; schema?: Record<string, unknown> }): Promise<GenerateResult> {
    const t = this.o.templates.get(req.template.id, req.template.version);
    const prompt = render(t, req.variables);
    const { out, route, ms } = await this.run('generate', req, `${prompt.system}\n${prompt.user}`, t, async (r, adapter, signal) => {
      const o = await adapter.generate!({
        ...prompt, signal, maxTokens: r.settings.maxTokens ?? 512, temperature: r.settings.temperature ?? 0, seed: r.settings.seed ?? 0,
        ...(req.schema ? { schema: req.schema } : {}),
      });
      if (typeof o?.text !== 'string' || !o.text.trim() || !count(o.tokensIn) || !count(o.tokensOut)) throw new Error('the model answered out of shape');
      return { value: o, tokensIn: o.tokensIn, tokensOut: o.tokensOut, outputHash: this.o.log.hash(o.text) };
    });
    return { text: out.text, tokensIn: out.tokensIn, tokensOut: out.tokensOut, ms, route: used(route), template: { id: t.id, version: t.version, digest: t.digest } };
  }

  async embed(req: Call & { texts: string[] }): Promise<EmbedResult> {
    const { out, route } = await this.run('embed', req, req.texts.join('\n'), null, async (r, adapter, signal) => {
      const o = await adapter.embed!(req.texts, signal, req.dataClass === 'query' ? 'query' : 'document');
      const dims = r.settings.dimensions;
      if (!Array.isArray(o?.vectors) || o.vectors.length !== req.texts.length || !count(o.tokensIn)
        || !o.vectors.every((v) => Array.isArray(v) && v.length === dims && v.every((x) => Number.isFinite(x)))) {
        throw new Error('the model answered out of shape');
      }
      return { value: o, tokensIn: o.tokensIn, tokensOut: 0 };
    });
    return { model: route.model.name, checksum: route.model.sha256, vectors: out.vectors, route: used(route) };
  }

  /** An embedder for the corpus pipeline or the retriever, bound to one tenant, agent and kind of data. */
  embedder(call: Omit<Call, 'signal'>): Embedder {
    const e: Embedder = async (texts) => {
      const r = await this.embed({ ...call, texts });
      return { model: r.model, checksum: r.checksum, vectors: r.vectors };
    };
    // The model this embedder would use in the cell, without calling it: the store compares it with a source's vectors.
    e.current = () => {
      const p = allowedRoutes(this.o.routes, { task: 'embed', dataClass: call.dataClass, redaction: call.redaction, foreignAllowed: false });
      const r = 'routes' in p ? p.routes.find((x) => this.o.adapters.get(x.id)?.embed) : undefined;
      return r ? { model: r.model.name, checksum: r.model.sha256 } : null;
    };
    return e;
  }

  describe(): Record<string, unknown> {
    return {
      routes: this.o.routes.map((r) => ({
        id: r.id, task: r.task, location: r.location, runtime: r.runtime, model: r.model, settings: r.settings,
        approval: r.approval ?? null, available: this.o.adapters.has(r.id),
      })),
      templates: this.o.templates.list().map((t) => ({ id: t.id, version: t.version, status: t.status, register: t.register, digest: t.digest })),
      limits: this.limits,
    };
  }

  usage(): UsageRow[] {
    return this.used.snapshot();
  }

  /** Whether some route for the task has its model loaded (the policy may still refuse a given call). */
  available(task: GatewayRoute['task']): boolean {
    return this.o.routes.some((r) => r.task === task && this.o.adapters.get(r.id)?.[task]);
  }

  /**
   * The agents' switches for one tenant, for the admin console: the flag (the pack and the overrides file), whether the
   * operator has stopped the agent for it, and whether its calls run (on and not stopped).
   */
  async switches(tenant: string): Promise<Record<string, { enabled: boolean; foreign_routes: boolean; stopped: boolean; runs: boolean }>> {
    const out: Record<string, { enabled: boolean; foreign_routes: boolean; stopped: boolean; runs: boolean }> = {};
    for (const a of AGENTS) {
      const enabled = await this.o.flags.enabled(a, tenant).catch(() => false);
      const stopped = await this.stopped(a, tenant);
      out[a] = { enabled, foreign_routes: await this.o.flags.foreignRoutes(a, tenant).catch(() => false), stopped, runs: enabled && !stopped };
    }
    return out;
  }

  private async run<T>(
    task: GatewayRoute['task'], req: Call, input: string, template: PromptTemplate | null,
    invoke: (route: GatewayRoute, adapter: ModelAdapter, signal: AbortSignal) => Promise<{ value: T; tokensIn: number; tokensOut: number; outputHash?: string }>,
  ): Promise<{ out: T; route: GatewayRoute; ms: number }> {
    const start = Date.now();
    const now = this.now();
    const entry = {
      requestId: req.requestId ?? randomUUID(), tenant: req.tenantId, agent: req.agent, task, dataClass: req.dataClass,
      redacted: { ...req.redaction.found }, template: template ? `${template.id}@${template.version}` : undefined, inputHash: this.o.log.hash(input),
    };
    let route: GatewayRoute | undefined;
    try {
      if (!(AGENTS as readonly string[]).includes(req.agent)) throw new GatewayRefused('disabled', 'not a known agent');
      if (!(await this.o.flags.enabled(req.agent, req.tenantId).catch(() => false))) throw new GatewayRefused('disabled', `ai.${req.agent}.enabled is off for this tenant`);
      if (await this.stopped(req.agent, req.tenantId)) throw new GatewayRefused('disabled', `${req.agent} is stopped by the cell operator`);
      const foreignAllowed = await this.o.flags.foreignRoutes(req.agent, req.tenantId).catch(() => false);
      const policy = allowedRoutes(this.o.routes, { task, dataClass: req.dataClass, redaction: req.redaction, foreignAllowed });
      if ('refusal' in policy) throw new GatewayRefused(policy.refusal, policy.why);
      route = policy.routes.find((r) => this.o.adapters.get(r.id)?.[task]);
      if (!route) throw new GatewayRefused('runtime-unavailable', 'no allowed route has its model loaded');
      const adapter = this.o.adapters.get(route.id)!;
      this.quota.take(req.tenantId, now);
      const release = await this.concurrency.acquire();
      let result: Awaited<ReturnType<typeof invoke>>;
      // A deadline of our own (AbortSignal.timeout's timer would not keep a waiting process alive).
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(new Error('deadline')), this.limits.timeoutMs);
      // The operator's stop aborts the call; a stop made while it waited for its place refuses it before it starts.
      const stop = new AbortController();
      const mine = { agent: req.agent, tenant: req.tenantId, abort: stop };
      this.inProgress.add(mine);
      try {
        if (await this.stopped(req.agent, req.tenantId)) throw new GatewayRefused('disabled', `${req.agent} is stopped by the cell operator`);
        const signal = AbortSignal.any([...(req.signal ? [req.signal] : []), deadline.signal, stop.signal]);
        try {
          result = await race(invoke(route, adapter, signal), signal);
        } catch {
          if (stop.signal.aborted) throw new GatewayRefused('disabled', `${req.agent} is stopped by the cell operator`);
          if (deadline.signal.aborted) throw new GatewayRefused('timeout', 'the model did not answer in time');
          throw new GatewayRefused('model-error', 'the model call failed');
        }
      } finally {
        this.inProgress.delete(mine);
        clearTimeout(timer);
        release();
      }
      const ms = Date.now() - start;
      this.quota.charge(req.tenantId, result.tokensIn + result.tokensOut, now);
      this.used.add(now, req.tenantId, route.id, task, { tokensIn: result.tokensIn, tokensOut: result.tokensOut, ms });
      this.o.log.record({ ...entry, outcome: 'answered', route: route.id, location: route.location, modelSha256: route.model.sha256,
        outputHash: result.outputHash, tokensIn: result.tokensIn, tokensOut: result.tokensOut, ms });
      return { out: result.value, route, ms };
    } catch (e) {
      const refusal = e instanceof GatewayRefused ? e : new GatewayRefused('model-error', 'the model call failed');
      const ms = Date.now() - start;
      this.used.add(now, req.tenantId, route?.id ?? '-', task, { refused: true, ms });
      this.o.log.record({ ...entry, outcome: 'refused', refusal: refusal.reason, route: route?.id, location: route?.location, ms });
      throw refusal;
    }
  }
}

const count = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;

const used = (r: GatewayRoute): RouteUsed => ({ id: r.id, location: r.location, model: r.model.name, sha256: r.model.sha256 });

/** Stops waiting when the signal fires, even if the model does not honour it. */
function race<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}
