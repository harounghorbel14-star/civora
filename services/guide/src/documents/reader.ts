import type { CivoraEnvironment } from '../environment';
import type { Gateway } from '../gateway/gateway';
import { GatewayRefused, type Refusal } from '../gateway/types';
import { injectionSuspected, withoutInstructions } from '../guard/topics';
import { clean, healthSuspected, holds, normaliseValue, same, typeByRules, valuesByRules } from './rules';
import { DOCUMENT_TYPES, type DocumentType, type FieldSpec, FIELDS } from './types';

/**
 * The Workspace assistant's reader (P10-WAI; ADR-026; doc phase-10/16). From a document's text it proposes the kind of
 * document and the value of each field, twice: by rules (the labels written on the document) and by the cell's model.
 * It proposes, and never decides:
 * - a value the document does not hold, or that does not have its field's form, is dropped, whoever proposed it;
 * - only a value both found alone is "agreed"; anything else is marked `check` with the reason, and two different
 *   values are both shown, neither chosen;
 * - a document that seems to hold instructions, or whose kind is not agreed, has every field marked `check`.
 * "Agreed" is the confidence threshold below which a person must look at the document itself (Phase 2 doc 12 §12.5).
 * Above it a person still accepts the draft: nothing here is ever a decision.
 *
 * It stores nothing and logs nothing; the gateway logs hashes and counts. Synthetic documents only, so it is built in
 * dev and test and nowhere else (Q10-7).
 */
export const READER = { maxLength: 8000, modelChars: 2500, minLetters: 20 } as const;

const AGENT = 'workspace-assistant';
const CLASSIFY = { id: 'workspace.classify', version: 1 };
const EXTRACT = { id: 'workspace.extract', version: 1 };

export type CheckReason = 'rules-only' | 'model-only' | 'differ' | 'ambiguous' | 'not-found' | 'type-not-agreed' | 'instructions-suspected';

export interface FieldDraft {
  name: string;
  /** The value proposed, or null when nothing was found or the candidates differ. */
  value: string | null;
  /** Every distinct value found, for the officer to compare with the document. */
  candidates: string[];
  level: 'agreed' | 'check';
  reasons: CheckReason[];
}

export interface DocumentDraft {
  outcome: 'read' | 'refused';
  refusal: 'disabled' | 'health' | 'too-long' | 'no-text' | null;
  type: DocumentType | null;
  typeLevel: 'agreed' | 'check';
  fields: FieldDraft[];
  /** Why the model took no part, when it did not. */
  modelRefusal: Refusal | null;
  /** How many values the model gave that the document does not hold, or that do not have their form. */
  dropped: number;
  instructionsSuspected: boolean;
  model: { sha256: string; templates: string[] } | null;
}

export class DocumentReader {
  constructor(private readonly gateway: Pick<Gateway, 'generate' | 'switches'>, environment: CivoraEnvironment) {
    if (environment !== 'dev' && environment !== 'test') throw new Error(`the Workspace assistant reads synthetic documents in dev and test only (here ${environment})`);
  }

  async read(tenantId: string, document: string, signal?: AbortSignal): Promise<DocumentDraft> {
    const refused = (refusal: DocumentDraft['refusal']): DocumentDraft => ({
      outcome: 'refused', refusal, type: null, typeLevel: 'check', fields: [], modelRefusal: null, dropped: 0, instructionsSuspected: false, model: null,
    });
    // The switch covers the whole agent, its rules too: a stopped assistant reads nothing.
    if (!(await this.gateway.switches(tenantId))[AGENT]?.runs) return refused('disabled');
    const text = clean(document);
    if (text.length > READER.maxLength) return refused('too-long');
    if ((text.match(/\p{L}/gu) ?? []).length < READER.minLetters) return refused('no-text');
    if (healthSuspected(text)) return refused('health');

    const suspected = injectionSuspected(text);
    // Lines that give instructions are dropped; the others stay lines, because the layout says what labels what.
    const shown = text.split('\n').filter((l) => !injectionSuspected(l)).map((l) => withoutInstructions(l).text).join('\n').slice(0, READER.modelChars);
    const call = { tenantId, agent: AGENT, dataClass: 'personal', redaction: { applied: false, found: {} }, ...(signal ? { signal } : {}) } as const;
    let model: DocumentDraft['model'] = null;
    let modelRefusal: Refusal | null = null;
    const ask = async (template: { id: string; version: number }, variables: Record<string, string>, schema: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (modelRefusal) return null;
      try {
        const g = await this.gateway.generate({ ...call, template, variables, schema });
        model = { sha256: g.route.sha256, templates: [...(model?.templates ?? []), `${g.template.id}@${g.template.version}`] };
        const parsed: unknown = JSON.parse(g.text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
      } catch (e) {
        if (e instanceof SyntaxError) return null; // cut off or out of shape: it proposes nothing
        if (!(e instanceof GatewayRefused)) throw e;
        modelRefusal = e.reason;
        return null;
      }
    };

    const ruleType = typeByRules(text);
    const said = (await ask(CLASSIFY, { document: shown }, { type: 'object', properties: { type: { enum: [...DOCUMENT_TYPES] } }, required: ['type'] }))?.type;
    // A stop made during the reading ends it, as it ends a call.
    if (modelRefusal === 'disabled') return refused('disabled');
    const modelType = DOCUMENT_TYPES.find((t) => t === said) ?? null;
    const type: DocumentType = ruleType ?? modelType ?? 'other';
    // Rules name no kind for a document that is none of them: then "other" stands on the model alone, and is checked.
    const typeLevel = ruleType !== null && ruleType === modelType ? 'agreed' : 'check';

    const specs = FIELDS[type];
    const byRules = valuesByRules(text, type);
    const given = specs.length ? await ask(EXTRACT, {
      document: shown, kind: type, fields: specs.map((f) => `- ${f.name}: ${f.hint}`).join('\n'),
    }, { type: 'object', properties: Object.fromEntries(specs.map((f) => [f.name, { type: 'string' }])), required: specs.map((f) => f.name) }) : null;
    if (modelRefusal === 'disabled') return refused('disabled');

    let dropped = 0;
    const fromModel = (f: FieldSpec): string | null => {
      const raw = given?.[f.name];
      if (typeof raw !== 'string' || !raw.trim()) return null;
      const v = normaliseValue(raw, f.kind, f.pattern);
      if (v && holds(text, v, f.kind)) return v;
      dropped++;
      return null;
    };
    const fields = specs.map((f): FieldDraft => {
      const rules = byRules.get(f.name) ?? [];
      const m = fromModel(f);
      const candidates = m && !rules.some((r) => same(r, m)) ? [...rules, m] : rules;
      const reasons: CheckReason[] = [];
      if (!candidates.length) reasons.push('not-found');
      else if (rules.length > 1) reasons.push('ambiguous');
      else if (candidates.length > 1) reasons.push('differ');
      else if (!m) reasons.push('rules-only');
      else if (!rules.length) reasons.push('model-only');
      if (typeLevel === 'check') reasons.push('type-not-agreed');
      if (suspected) reasons.push('instructions-suspected');
      return { name: f.name, value: candidates.length === 1 ? candidates[0]! : null, candidates, level: reasons.length ? 'check' : 'agreed', reasons };
    });
    return { outcome: 'read', refusal: null, type, typeLevel, fields, modelRefusal, dropped, instructionsSuspected: suspected, model };
  }
}
