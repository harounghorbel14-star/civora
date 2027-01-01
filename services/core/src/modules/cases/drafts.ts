import { CasesError } from './cases.repository';

/**
 * What an AI agent may say about a document (Phase 10 work package 12, ADR-026), and nothing else: the kind of
 * document and values copied from it, each with what a person must check. The form is closed: there is no field for an
 * opinion, a recommendation, a decision or a deadline.
 */
export const AGENTS = ['workspace-assistant'] as const;
export type AgentName = (typeof AGENTS)[number];
export const agentFlag = (name: string): string => `ai.${name}.enabled`;

export interface DraftField { name: string; value: string | null; level: 'agreed' | 'check'; candidates: string[]; reasons: string[] }
export interface DraftProposal {
  type: string; typeLevel: 'agreed' | 'check'; fields: DraftField[]; instructionsSuspected: boolean; dropped: number;
  model: { sha256: string; templates: string[] } | null;
}
export type FieldVerdict = 'accepted' | 'corrected' | 'rejected';

const CODE = /^[a-z][a-z0-9-]{1,39}$/;
const NAME = /^[a-z][a-z0-9_]{1,39}$/;
const bad = (what: string): never => { throw new CasesError('invalid', `draft: ${what}`); };
const closed = (v: unknown, keys: string[], what: string): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return bad(`${what}: an object`);
  const o = v as Record<string, unknown>;
  if (Object.keys(o).length !== keys.length || keys.some((k) => !(k in o))) return bad(`${what}: exactly ${keys.join(', ')}`);
  return o;
};
// A value as a document holds it: one line, no control or formatting character that could disguise it on the screen.
const isValue = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 200 && v.trim() === v && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
const isLevel = (v: unknown): v is 'agreed' | 'check' => v === 'agreed' || v === 'check';
const codes = (v: unknown, max: number): v is string[] => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && CODE.test(x));

/** Checks an agent's proposal and returns it rebuilt from the checked values only. */
export function readProposal(body: unknown): DraftProposal {
  const o = closed(body, ['type', 'typeLevel', 'fields', 'instructionsSuspected', 'dropped', 'model'], 'proposal');
  if (typeof o.type !== 'string' || !CODE.test(o.type) || !isLevel(o.typeLevel)) bad('type and typeLevel');
  if (typeof o.instructionsSuspected !== 'boolean') bad('instructionsSuspected: true or false');
  if (!Number.isInteger(o.dropped) || (o.dropped as number) < 0 || (o.dropped as number) > 100) bad('dropped: 0 to 100');
  if (!Array.isArray(o.fields) || o.fields.length > 8) bad('fields: at most 8');
  const fields = (o.fields as unknown[]).map((x): DraftField => {
    const f = closed(x, ['name', 'value', 'level', 'candidates', 'reasons'], 'field');
    if (typeof f.name !== 'string' || !NAME.test(f.name)) bad('field name');
    if (f.value !== null && !isValue(f.value)) bad(`${String(f.name)}: the value`);
    if (!isLevel(f.level) || !codes(f.reasons, 8)) bad(`${String(f.name)}: level and reasons`);
    if (!Array.isArray(f.candidates) || f.candidates.length > 5 || !f.candidates.every(isValue)) bad(`${String(f.name)}: candidates`);
    // "Agreed" is a promise to the officer: it needs a value and no reason to doubt it, in an agreed kind of document.
    if (f.level === 'agreed' && (f.value === null || (f.reasons as string[]).length > 0 || o.typeLevel !== 'agreed' || o.instructionsSuspected)) bad(`${String(f.name)}: not agreed`);
    return { name: f.name as string, value: f.value as string | null, level: f.level as 'agreed' | 'check', candidates: f.candidates as string[], reasons: f.reasons as string[] };
  });
  if (new Set(fields.map((f) => f.name)).size !== fields.length) bad('a field twice');
  let model: DraftProposal['model'] = null;
  if (o.model !== null) {
    const m = closed(o.model, ['sha256', 'templates'], 'model');
    if (typeof m.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(m.sha256)) bad('model.sha256');
    if (!Array.isArray(m.templates) || m.templates.length > 5 || !m.templates.every((t) => typeof t === 'string' && /^[a-z][a-z.]{1,39}@\d{1,4}$/.test(t))) bad('model.templates');
    model = { sha256: m.sha256 as string, templates: m.templates as string[] };
  }
  return { type: o.type as string, typeLevel: o.typeLevel as 'agreed' | 'check', fields, instructionsSuspected: o.instructionsSuspected as boolean, dropped: o.dropped as number, model };
}

export function readFailure(body: unknown): string {
  const o = closed(body, ['code'], 'failure');
  if (typeof o.code !== 'string' || !CODE.test(o.code)) bad('code');
  return o.code as string;
}

/**
 * The officer's verdict: one per field of the proposal, all of them, and never a value. Accepting a draft says each
 * field was looked at; a rejected draft rejects every field.
 */
export function readReview(body: unknown, fields: string[]): { outcome: 'accepted' | 'rejected'; fields: Record<string, FieldVerdict> } {
  const o = closed(body, ['outcome', 'fields'], 'review');
  if (o.outcome !== 'accepted' && o.outcome !== 'rejected') bad('outcome: accepted or rejected');
  const given = closed(o.fields, fields, 'fields');
  const out: Record<string, FieldVerdict> = {};
  for (const name of fields) {
    const v = given[name];
    if (v !== 'accepted' && v !== 'corrected' && v !== 'rejected') bad(`${name}: accepted, corrected or rejected`);
    if (o.outcome === 'rejected' && v !== 'rejected') bad(`${name}: a rejected draft has no accepted field`);
    out[name] = v as FieldVerdict;
  }
  return { outcome: o.outcome as 'accepted' | 'rejected', fields: out };
}
