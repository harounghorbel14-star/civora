import type { ModelRoute } from '@civora/country-packs';

/** The agents that may call a model (ADR-026): each has its switch `ai.<agent>.enabled` in the country pack. */
export const AGENTS = ['guide', 'workspace-assistant'] as const;
export type Agent = (typeof AGENTS)[number];

/**
 * What the prompt carries, which decides where a model may run (Phase 2 doc 12 §12.3; D10):
 * - corpus: public content only (the T3 corpus), no one's words;
 * - query: a person's question, after redaction (P10-SEC2);
 * - personal: personal data, such as a document in the Workspace: in the country only;
 * - health: T0 health data: no AI flow until the Phase 7 legal gates are met.
 */
export type DataClass = 'corpus' | 'query' | 'personal' | 'health';

/** What the redactor did (work package 5): whether it ran, and how many of each kind of personal data it replaced. */
export interface RedactionReport {
  applied: boolean;
  found: Record<string, number>;
}

/** A route from the pack, or, in tests only, the scripted test model. */
export type GatewayRoute = Omit<ModelRoute, 'runtime'> & { runtime: ModelRoute['runtime'] | 'scripted' };

export interface GenerateInput {
  system: string;
  user: string;
  maxTokens: number;
  temperature: number;
  seed: number;
  signal: AbortSignal;
}

export interface GenerateOutput {
  text: string;
  tokensIn: number;
  tokensOut: number;
}

export interface EmbedOutput {
  vectors: number[][];
  tokensIn: number;
}

/** One model behind one route. A runtime that is not installed has no adapter, and its routes are unavailable. */
export interface ModelAdapter {
  generate?(input: GenerateInput): Promise<GenerateOutput>;
  embed?(texts: string[], signal: AbortSignal): Promise<EmbedOutput>;
}

export type Refusal =
  | 'disabled' // the agent's switch is off for this tenant
  | 'forbidden-data' // health data, or a data class no route may take
  | 'redaction-missing' // a person's words that were not redacted
  | 'no-route' // no route the policy allows for this task and data
  | 'runtime-unavailable' // the allowed routes have no model loaded
  | 'quota' // the tenant's requests or tokens for the period are used up
  | 'busy' // too many calls waiting for the model
  | 'timeout'
  | 'model-error'; // the model failed or answered out of shape

export class GatewayRefused extends Error {
  constructor(readonly reason: Refusal, message: string) {
    super(message);
    this.name = 'GatewayRefused';
  }
}
