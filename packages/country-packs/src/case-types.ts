import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';

/**
 * Case types (P6-D3) and the workflow engine (P6-A2): a state machine per case type, configured in the country pack
 * (ADR-017). The engine is pure: it decides whether a transition is allowed and where it leads; the cases module
 * records it. Nothing here knows about a particular institution — configuration over customisation (P6-RISK).
 */

export type Actor = 'applicant' | 'officer' | 'supervisor';
export type PublicStatus = 'received' | 'in-analysis' | 'information-requested' | 'decided';
export type ReasonKind = 'correction' | 'rejection';
export interface Label { ar: string; fr: string; en: string }

export interface CaseState { code: string; label: Label; kind: 'open' | 'waiting-applicant' | 'final'; publicStatus: PublicStatus }
export interface CaseTransition { code: string; label: Label; from: string[]; to: string; actor: Actor; reason?: ReasonKind }
export interface ReasonCode { code: string; kind: ReasonKind; label: Label }

export interface CaseType {
  code: string;
  version: string;
  status: 'synthetic-development-only' | 'pilot-approved' | 'production-approved';
  provenance: string;
  title: Label;
  catalogueService: string | null;
  intake: Record<string, unknown>;
  documents: { code: string; label: Label; required: boolean }[];
  states: CaseState[];
  initial: string;
  transitions: CaseTransition[];
  reasonCodes: ReasonCode[];
  sla: { deadline: number | null; unit: 'working-days' | 'calendar-days' | null; basis: 'illustrative-synthetic' | 'institution-confirmed' | 'legal-text' | null; rulePack: string | null };
  retention: Record<string, unknown> | null;
  /** Fees the applicant pays (Phase 8, P8-F1); none when absent. */
  fees?: CaseFee[];
  /** How the intake form is shown to the applicant: labels, hints and option names (presentation only). */
  form?: { fields: Record<string, FormField> };
}

/**
 * A fee of a case type. The amount is an integer in the smallest unit of the pack's currency (millimes for TND). Its
 * basis says where it comes from: an illustrative amount only in a synthetic case type; any other needs a cited source
 * (ADR-017, Q8-2).
 */
export interface CaseFee {
  code: string;
  label: Label;
  amount: number;
  basis: 'illustrative-synthetic' | 'institution-confirmed' | 'legal-text';
  source: string | null;
}

/** The fee of this case type with this code, or null. */
export function feeOf(ct: CaseType, code: string): CaseFee | null {
  return ct.fees?.find((f) => f.code === code) ?? null;
}

export interface FormField { label: Label; hint?: Label; options?: Record<string, Label> }

/** A case type that is internally inconsistent. The pack loader turns it into a PackIntegrityError (fail closed). */
export class CaseTypeDefinitionError extends Error {}

/** A transition the workflow does not allow. `kind` tells the API which answer to give. */
export class WorkflowError extends Error {
  constructor(readonly kind: 'unknown-transition' | 'wrong-state' | 'wrong-actor' | 'reason-required' | 'reason-invalid', message: string) {
    super(message);
  }
}

function dupes(xs: string[]): string[] {
  return xs.filter((x, i) => xs.indexOf(x) !== i);
}

/**
 * The checks a JSON Schema cannot express. Every state is reachable, every open state can move, a final state
 * cannot, a waiting state can be left by the applicant, reasons exist for the transitions that need them, and the
 * deadline stays under the rule pack's ceiling.
 */
export function checkCaseType(ct: CaseType, ceilings: Record<string, { ceiling: number | null; unit: string | null }>): void {
  const fail = (m: string): never => { throw new CaseTypeDefinitionError(`${ct.code}: ${m}`); };
  for (const [what, codes] of [['state', ct.states.map((s) => s.code)], ['transition', ct.transitions.map((t) => t.code)],
    ['reason code', ct.reasonCodes.map((r) => r.code)], ['document', ct.documents.map((d) => d.code)]] as const) {
    const d = dupes([...codes]);
    if (d.length) fail(`duplicate ${what} ${d[0]}`);
  }
  const states = new Map(ct.states.map((s) => [s.code, s]));
  const initial = states.get(ct.initial);
  if (!initial) fail(`initial state ${ct.initial} is not defined`);
  if (initial!.kind === 'final') fail('the initial state cannot be final');
  for (const t of ct.transitions) {
    for (const f of t.from) {
      if (!states.has(f)) fail(`transition ${t.code} starts from unknown state ${f}`);
      if (states.get(f)!.kind === 'final') fail(`transition ${t.code} leaves final state ${f}`);
    }
    if (!states.has(t.to)) fail(`transition ${t.code} leads to unknown state ${t.to}`);
    if (t.reason && !ct.reasonCodes.some((r) => r.kind === t.reason)) fail(`transition ${t.code} needs a ${t.reason} reason, and none is defined`);
  }
  for (const s of ct.states) {
    const out = ct.transitions.filter((t) => t.from.includes(s.code));
    if (s.kind !== 'final' && out.length === 0) fail(`state ${s.code} is not final and has no way out`);
    if (s.kind === 'waiting-applicant' && !out.some((t) => t.actor === 'applicant')) fail(`state ${s.code} waits for the applicant, who has no transition out of it`);
  }
  const reached = new Set([ct.initial]);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of ct.transitions) {
      if (t.from.some((f) => reached.has(f)) && !reached.has(t.to)) { reached.add(t.to); grew = true; }
    }
  }
  const unreachable = ct.states.find((s) => !reached.has(s.code));
  if (unreachable) fail(`state ${unreachable.code} cannot be reached from ${ct.initial}`);
  if (!ct.states.some((s) => s.kind === 'final')) fail('no final state');
  if ((ct.sla.deadline === null) !== (ct.sla.unit === null) || (ct.sla.deadline === null) !== (ct.sla.basis === null)) {
    fail('the deadline, its unit and its basis are set together, or all null');
  }
  if (ct.sla.basis === 'illustrative-synthetic' && ct.status !== 'synthetic-development-only') {
    fail('an illustrative deadline is allowed only in a synthetic-development-only case type (ADR-017)');
  }
  if (ct.sla.rulePack) {
    const rp = ceilings[ct.sla.rulePack];
    if (!rp) fail(`rule pack ${ct.sla.rulePack} is not in the country pack`);
    if (rp!.ceiling !== null && ct.sla.deadline !== null) {
      if (rp!.unit !== ct.sla.unit) fail(`the deadline is in ${ct.sla.unit}, the ceiling of ${ct.sla.rulePack} in ${rp!.unit}`);
      if (ct.sla.deadline > rp!.ceiling) fail(`deadline ${ct.sla.deadline} exceeds the ceiling ${rp!.ceiling} of ${ct.sla.rulePack}`);
    }
  }
  intakeValidator(ct); // the intake schema must compile
  if (ct.form) checkForm(ct, fail);
  const feeCodes = new Set<string>();
  for (const f of ct.fees ?? []) {
    if (feeCodes.has(f.code)) fail(`fee ${f.code} is declared twice`);
    feeCodes.add(f.code);
    if (!Number.isSafeInteger(f.amount) || f.amount < 1) fail(`fee ${f.code}: the amount is a positive integer in the currency's smallest unit`);
    if (f.basis === 'illustrative-synthetic' && ct.status !== 'synthetic-development-only') {
      fail(`fee ${f.code}: an illustrative amount is allowed only in a synthetic-development-only case type (ADR-017, Q8-2)`);
    }
    if (f.basis !== 'illustrative-synthetic' && !f.source?.trim()) fail(`fee ${f.code}: an amount that is not illustrative needs its cited source (Q8-2)`);
  }
}

/** The form names every intake field, and every option of an enumerated field, and nothing else. */
function checkForm(ct: CaseType, fail: (m: string) => never): void {
  const props = (ct.intake.properties ?? {}) as Record<string, { enum?: unknown[] }>;
  const fields = ct.form!.fields;
  for (const name of Object.keys(props)) if (!fields[name]) fail(`form: no label for intake field ${name}`);
  for (const [name, f] of Object.entries(fields)) {
    const p = props[name];
    if (!p) fail(`form: ${name} is not an intake field`);
    const values = Array.isArray(p!.enum) ? p!.enum.map(String) : null;
    if (!values) {
      if (f.options) fail(`form: ${name} has option names but is not an enumerated field`);
      continue;
    }
    const named = Object.keys(f.options ?? {});
    const missing = values.find((v) => !named.includes(v));
    if (missing !== undefined) fail(`form: option ${missing} of ${name} has no name`);
    const extra = named.find((v) => !values.includes(v));
    if (extra !== undefined) fail(`form: ${extra} is not an option of ${name}`);
  }
}

export function stateOf(ct: CaseType, code: string): CaseState {
  const s = ct.states.find((x) => x.code === code);
  if (!s) throw new WorkflowError('wrong-state', `state ${code} is not defined in ${ct.code}`);
  return s;
}

/** The transitions these actors may take from this state, in the order the case type lists them. */
export function availableTransitions(ct: CaseType, state: string, actors: readonly Actor[]): CaseTransition[] {
  return ct.transitions.filter((t) => t.from.includes(state) && actors.includes(t.actor));
}

export interface TransitionOutcome { transition: CaseTransition; from: CaseState; to: CaseState; reasonCode: string | null }

/**
 * Decides one step of the workflow (P6-T1): the transition exists, starts from the current state, belongs to one of
 * the caller's actor roles, and carries a reason code of the right kind when it needs one (F5, F6).
 */
export function decide(ct: CaseType, state: string, input: { transition: string; actors: readonly Actor[]; reasonCode?: string | null }): TransitionOutcome {
  const t = ct.transitions.find((x) => x.code === input.transition);
  if (!t) throw new WorkflowError('unknown-transition', `${ct.code} has no transition ${input.transition}`);
  if (!t.from.includes(state)) throw new WorkflowError('wrong-state', `${input.transition} is not possible from ${state}`);
  if (!input.actors.includes(t.actor)) throw new WorkflowError('wrong-actor', `${input.transition} is for the ${t.actor}`);
  let reasonCode: string | null = null;
  if (t.reason) {
    if (!input.reasonCode) throw new WorkflowError('reason-required', `${input.transition} needs a ${t.reason} reason code`);
    const r = ct.reasonCodes.find((x) => x.code === input.reasonCode);
    if (!r || r.kind !== t.reason) throw new WorkflowError('reason-invalid', `${input.reasonCode} is not a ${t.reason} reason of ${ct.code}`);
    reasonCode = r.code;
  } else if (input.reasonCode) {
    throw new WorkflowError('reason-invalid', `${input.transition} takes no reason code`);
  }
  return { transition: t, from: stateOf(ct, state), to: stateOf(ct, t.to), reasonCode };
}

const validators = new WeakMap<CaseType, ValidateFunction>();
const MAX_INTAKE_BYTES = 16 * 1024;

/** The intake form's validator (F1), compiled once per case type. */
export function intakeValidator(ct: CaseType): (data: unknown) => { ok: true } | { ok: false; errors: string[] } {
  let v = validators.get(ct);
  if (!v) {
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
    try {
      v = ajv.compile(ct.intake);
    } catch (e) {
      throw new CaseTypeDefinitionError(`${ct.code}: the intake schema does not compile: ${(e as Error).message}`);
    }
    validators.set(ct, v);
  }
  const validate = v;
  return (data: unknown) => {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return { ok: false, errors: ['the intake is an object'] };
    if (Buffer.byteLength(JSON.stringify(data)) > MAX_INTAKE_BYTES) return { ok: false, errors: [`the intake is larger than ${MAX_INTAKE_BYTES} bytes`] };
    if (validate(data)) return { ok: true };
    return { ok: false, errors: (validate.errors ?? []).slice(0, 20).map((e) => `${e.instancePath || '/'} ${e.message ?? 'is invalid'}`) };
  };
}

/**
 * Whose turn it is in this state (the case's open task, P6-DB4): nobody in a final state, the applicant while the
 * institution waits for them, otherwise the officers, or a supervisor when only a supervisor can move the case.
 */
export function nextQueue(ct: CaseType, state: string): Actor | null {
  const s = stateOf(ct, state);
  if (s.kind === 'final') return null;
  if (s.kind === 'waiting-applicant') return 'applicant';
  const actors = new Set(ct.transitions.filter((t) => t.from.includes(state) && t.actor !== 'applicant').map((t) => t.actor));
  if (actors.has('officer')) return 'officer';
  if (actors.has('supervisor')) return 'supervisor';
  return 'applicant';
}
