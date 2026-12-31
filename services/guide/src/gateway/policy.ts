import type { DataClass, GatewayRoute, RedactionReport, Refusal } from './types';

const PREFERENCE: Record<GatewayRoute['location'], number> = { cell: 0, 'in-country': 1, foreign: 2 };

export interface PolicyInput {
  task: GatewayRoute['task'];
  dataClass: DataClass;
  redaction: RedactionReport;
  /** The tenant's `ai.<agent>.foreign-routes` flag. */
  foreignAllowed: boolean;
}

export type PolicyResult = { routes: GatewayRoute[] } | { refusal: Refusal; why: string };

/**
 * The location policy (ADR-010; Phase 2 doc 12 §12.3; D10). The routes it allows, nearest first:
 * - health data: none, whatever the pack says;
 * - a person's words must have been redacted before any model sees them, even an embedding model (P10-SEC2);
 * - personal data: the cell or the country, never abroad;
 * - abroad only with a recorded approval, the tenant's flag on, and, for a question, nothing found by the redactor.
 */
export function allowedRoutes(routes: GatewayRoute[], p: PolicyInput): PolicyResult {
  if (p.dataClass === 'health') return { refusal: 'forbidden-data', why: 'health data is in no AI flow (Phase 7 legal gates)' };
  if (p.dataClass === 'query' && !p.redaction.applied) return { refusal: 'redaction-missing', why: 'a question reaches a model only after redaction' };
  const found = Object.values(p.redaction.found).reduce((a, b) => a + b, 0);
  const abroad = p.foreignAllowed && (p.dataClass === 'corpus' || (p.dataClass === 'query' && found === 0));
  const allowed = routes
    .filter((r) => r.task === p.task)
    .filter((r) => r.location !== 'foreign' || (abroad && r.approval !== undefined))
    .map((r, i) => ({ r, i }))
    .sort((a, b) => PREFERENCE[a.r.location] - PREFERENCE[b.r.location] || a.i - b.i)
    .map(({ r }) => r);
  if (!allowed.length) return { refusal: 'no-route', why: `no ${p.task} route is allowed for ${p.dataClass} data` };
  return { routes: allowed };
}
