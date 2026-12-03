import {
  type Actor, availableTransitions, type CaseType, decide, intakeValidator, type LoadedPack, nextQueue, stateOf, WorkflowError,
} from '@civora/country-packs';
import { type Caller, type CaseRow, CasesError, type CasesRepository, type EventRow } from './cases.repository';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABEL_KEYS = ['ar', 'fr', 'en'] as const;

/** Staff actor kinds from realm roles (Keycloak staff realm): case-handler and officer process, supervisor validates. */
export function staffActors(roles: readonly string[]): ('officer' | 'supervisor')[] {
  const out: ('officer' | 'supervisor')[] = [];
  if (roles.includes('case-handler') || roles.includes('officer')) out.push('officer');
  if (roles.includes('supervisor')) out.push('supervisor');
  return out;
}

const fromWorkflow = (e: unknown): never => {
  if (e instanceof WorkflowError) {
    if (e.kind === 'wrong-state') throw new CasesError('conflict', e.message);
    if (e.kind === 'wrong-actor') throw new CasesError('forbidden', e.message);
    throw new CasesError('invalid', e.message);
  }
  throw e;
};

/**
 * The case engine (Phase 6 week 1): case types come from the verified country pack, the workflow engine decides each
 * step, the repository records it. Applicants see their own cases with public statuses and reasons, never internal
 * notes or which officer acted; staff see their tenant's cases in full.
 */
export class Cases {
  constructor(private readonly repo: CasesRepository, private readonly pack: LoadedPack) {}

  /** Case types of this cell's country pack (configuration, no personal data). */
  caseTypes(): CaseType[] {
    return Object.values(this.pack.caseTypes);
  }

  private caseType(code: string): CaseType {
    const ct = this.pack.caseTypes[code];
    if (!ct) throw new CasesError('not-found', `no case type ${code} in this cell's country pack`);
    return ct;
  }

  async offerings(): Promise<unknown[]> {
    return (await this.repo.offerings())
      .filter((o) => o.caseType in this.pack.caseTypes)
      .map((o) => ({ tenantId: o.tenantId, caseType: o.caseType, institution: o.institution }));
  }

  async setOffering(caller: Caller, caseType: string, body: { institution?: unknown; active?: unknown }): Promise<void> {
    this.caseType(caseType);
    const inst = body.institution as Record<string, unknown> | undefined;
    if (!inst || typeof inst !== 'object' || Array.isArray(inst) || Object.keys(inst).some((k) => !LABEL_KEYS.includes(k as never))
      || LABEL_KEYS.some((k) => typeof inst[k] !== 'string' || (inst[k] as string).trim().length < 2 || (inst[k] as string).length > 200)) {
      throw new CasesError('invalid', 'institution: the name in ar, fr and en, 2 to 200 characters each');
    }
    if (typeof body.active !== 'boolean') throw new CasesError('invalid', 'active: true or false');
    await this.repo.setOffering(caller, caseType, { ar: (inst.ar as string).trim(), fr: (inst.fr as string).trim(), en: (inst.en as string).trim() }, body.active);
  }

  async open(caller: Caller, body: { tenantId?: unknown; caseType?: unknown; intake?: unknown }): Promise<unknown> {
    if (typeof body.tenantId !== 'string' || !UUID.test(body.tenantId)) throw new CasesError('invalid', 'tenantId: the institution, a uuid');
    if (typeof body.caseType !== 'string') throw new CasesError('invalid', 'caseType is required');
    const ct = this.caseType(body.caseType);
    const check = intakeValidator(ct)(body.intake);
    if (!check.ok) throw Object.assign(new CasesError('invalid', 'the intake form is not valid'), { errors: check.errors });
    const initial = stateOf(ct, ct.initial);
    const r = await this.repo.openCase(caller, {
      tenantId: body.tenantId.toLowerCase(), caseType: ct.code, caseTypeVersion: ct.version, packDigest: this.pack.digest,
      initialState: initial.code, publicStatus: initial.publicStatus, intake: body.intake as Record<string, unknown>, queue: nextQueue(ct, initial.code),
    });
    return { id: r.id, reference: r.reference, caseType: ct.code, publicStatus: initial.publicStatus, version: r.version, submittedAt: r.submittedAt };
  }

  /** A case as the caller may see it; not found when it is not theirs (or not their tenant's). */
  async get(caller: Caller, id: string): Promise<unknown> {
    if (!UUID.test(id)) throw new CasesError('not-found', 'case not found');
    const found = await this.repo.getCase(caller, id);
    if (!found) throw new CasesError('not-found', 'case not found');
    const { row, events } = found;
    const ct = this.pack.caseTypes[row.caseType];
    const label = (code: string | null) => (code && ct ? ct.reasonCodes.find((r) => r.code === code)?.label ?? null : null);
    const current = ct?.version === row.caseTypeVersion;
    const actors: Actor[] = caller.tenantId ? caller.actors : ['applicant'];
    const transitions = current && !row.closedAt ? availableTransitions(ct!, row.state, actors).map((t) => ({ code: t.code, label: t.label, reason: t.reason ?? null })) : [];
    if (!caller.tenantId) return this.applicantView(row, events, ct, label, transitions);
    return {
      ...summary(row, ct),
      tenantId: row.tenantId,
      applicantId: row.applicantId,
      state: row.state,
      stateLabel: ct?.states.find((s) => s.code === row.state)?.label ?? null,
      caseTypeVersion: row.caseTypeVersion,
      caseTypeCurrent: current,
      packDigest: row.packDigest,
      intake: row.intake,
      queue: found.queue,
      chainIntact: found.chainIntact,
      transitions,
      history: events.map((e) => ({ seq: e.seq, at: e.at, actorKind: e.actorKind, actorId: e.actorId, transition: e.transition, from: e.fromState,
        to: e.toState, reasonCode: e.reasonCode, reason: label(e.reasonCode), note: e.note })),
    };
  }

  private applicantView(row: CaseRow, events: EventRow[], ct: CaseType | undefined, label: (c: string | null) => unknown, transitions: unknown[]): unknown {
    const status = (state: string) => ct?.states.find((s) => s.code === state)?.publicStatus ?? null;
    return {
      ...summary(row, ct),
      intake: row.intake,
      transitions,
      // Public status changes only, with the reason the institution gave. No internal state, note or officer.
      history: events.filter((e, i) => i === 0 || status(e.toState) !== status(events[i - 1]!.toState) || e.reasonCode)
        .map((e) => ({ at: e.at, publicStatus: status(e.toState), byApplicant: e.actorKind === 'applicant', reasonCode: e.reasonCode, reason: label(e.reasonCode) })),
    };
  }

  async mine(caller: Caller): Promise<unknown[]> {
    return (await this.repo.myCases(caller, 100)).map((r) => summary(r, this.pack.caseTypes[r.caseType]));
  }

  async transition(caller: Caller, id: string, body: { transition?: unknown; expectedVersion?: unknown; reasonCode?: unknown; note?: unknown }): Promise<unknown> {
    if (!UUID.test(id)) throw new CasesError('not-found', 'case not found');
    if (typeof body.transition !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(body.transition)) throw new CasesError('invalid', 'transition: a transition code');
    if (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 1) throw new CasesError('invalid', 'expectedVersion: the version you read');
    if (body.reasonCode !== undefined && body.reasonCode !== null && typeof body.reasonCode !== 'string') throw new CasesError('invalid', 'reasonCode: a reason code');
    if (body.note !== undefined && body.note !== null && (typeof body.note !== 'string' || body.note.trim().length < 1 || body.note.length > 2000)) {
      throw new CasesError('invalid', 'note: 1 to 2000 characters');
    }
    if (!caller.tenantId && body.note) throw new CasesError('invalid', 'notes are internal to the institution');
    const found = await this.repo.getCase(caller, id);
    if (!found) throw new CasesError('not-found', 'case not found');
    const { row } = found;
    const ct = this.pack.caseTypes[row.caseType];
    if (!ct || ct.version !== row.caseTypeVersion) {
      throw new CasesError('conflict', `case type ${row.caseType} ${row.caseTypeVersion} is no longer in this cell's pack; moving open cases to a new version is not built`);
    }
    const actors: Actor[] = caller.tenantId ? caller.actors : ['applicant'];
    let outcome;
    try {
      outcome = decide(ct, row.state, { transition: body.transition, actors, reasonCode: (body.reasonCode as string | undefined) ?? null });
    } catch (e) { return fromWorkflow(e); }
    const r = await this.repo.transition(caller, {
      caseId: row.id, expectedVersion: body.expectedVersion as number, actor: outcome.transition.actor, transition: outcome.transition.code,
      from: outcome.from.code, to: outcome.to.code, publicStatus: outcome.to.publicStatus, final: outcome.to.kind === 'final',
      reasonCode: outcome.reasonCode, note: typeof body.note === 'string' ? body.note.trim() : null, queue: nextQueue(ct, outcome.to.code),
    });
    return { id: row.id, version: r.version, seq: r.seq, publicStatus: outcome.to.publicStatus, ...(caller.tenantId ? { state: outcome.to.code } : {}) };
  }

  close(): Promise<void> {
    return this.repo.close();
  }
}

function summary(row: CaseRow, ct: CaseType | undefined) {
  return {
    id: row.id, reference: row.reference, caseType: row.caseType, title: ct?.title ?? null, publicStatus: row.publicStatus, version: row.version,
    submittedAt: row.submittedAt, updatedAt: row.updatedAt, closedAt: row.closedAt,
  };
}
