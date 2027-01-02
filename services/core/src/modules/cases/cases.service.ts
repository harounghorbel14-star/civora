import type { ApplicantCase, StaffCase, StaffReference } from './case-references';
import {
  type Actor, availableTransitions, type CaseType, decide, intakeValidator, type LoadedPack, nextQueue, stateOf, WorkflowError,
} from '@civora/country-packs';
import { randomUUID } from 'node:crypto';
import type { DraftAction, PolicyEngine, ServiceCaseAction } from '@civora/policies';
import { EnvelopeError, type EnvelopeCipher } from '../../common/envelope';
import { type MalwareScanner, ScannerUnavailable } from '../../common/malware-scanner';
import type { ObjectStore } from '../../common/object-store';
import { documentMetrics } from './cases.metrics';
import { type Caller, type CaseRow, CasesError, type CasesRepository, type DocumentRow, type EventRow, type OfficeRow } from './cases.repository';
import type { AgentIdentity } from '../identity-access/public-api';
import { cleanFileName, EXTENSION, MAX_DOCUMENT_BYTES, sha256, sniffMediaType, type DocumentMediaType } from './documents';
import { agentFlag, AGENTS, readFailure, readProposal, readReview } from './drafts';
import { readViews } from './reads';
import { dueAt, extendedDue } from './sla';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The newest reads shown with a case; the rest stay in the database. */
const READS_SHOWN = 500;
const LABEL_KEYS = ['ar', 'fr', 'en'] as const;
const JURISDICTION = /^[A-Z]{2}-[A-Z0-9]{1,6}(-[A-Z0-9]{1,6}){0,2}$/;

/** Whether a colleague works in a unit (from iam through the identity-access public API); null when unknown. */
export interface OfficeMembership {
  isMember(caller: Caller, personId: string, unitId: string): Promise<boolean>;
  unitExists(caller: Caller, unitId: string): Promise<boolean>;
  /** The units a member of staff works in now, by their own memberships (for an agent that acts for them). */
  unitsOf(tenantId: string, personId: string): Promise<string[]>;
}

/** Whether an institution's switch is on (an AI agent's: off in the pack). */
export type Switch = (flag: string, tenantId: string) => Promise<boolean>;

function labels(v: unknown, field: string): Record<'ar' | 'fr' | 'en', string> {
  const o = v as Record<string, unknown> | undefined;
  if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some((k) => !LABEL_KEYS.includes(k as never))
    || LABEL_KEYS.some((k) => typeof o[k] !== 'string' || (o[k] as string).trim().length < 2 || (o[k] as string).length > 200)) {
    throw new CasesError('invalid', `${field}: the name in ar, fr and en, 2 to 200 characters each`);
  }
  return { ar: (o.ar as string).trim(), fr: (o.fr as string).trim(), en: (o.en as string).trim() };
}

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
/** Where documents go (ADR-020) and what clears them (P6-SEC4). Null when the cell has no object store or scanner. */
export interface DocumentServices { store: ObjectStore; cipher: EnvelopeCipher; scanner: MalwareScanner }

export class Cases {
  constructor(
    private readonly repo: CasesRepository,
    private readonly pack: LoadedPack,
    private readonly policy: PolicyEngine,
    private readonly membership: OfficeMembership,
    private readonly docs: DocumentServices | null = null,
    private readonly now: () => Date = () => new Date(),
    private readonly enabled: Switch = async () => false,
  ) {}

  /**
   * P6-SEC2, P6-SEC3: the office, jurisdiction and assignment rules, decided in Cedar (workspace.cedar) before every
   * staff read or change. The database checks the same facts again (migration 1765929600000).
   */
  private async rules(caller: Caller, row: CaseRow, cache?: Map<string, OfficeRow | null>): Promise<(action: ServiceCaseAction, assigneeIsMember?: boolean) => boolean> {
    if (!caller.tenantId || !row.officeId || !row.jurisdiction) return () => false;
    const office = cache?.has(row.officeId) ? cache.get(row.officeId)! : await this.repo.office(row.officeId);
    cache?.set(row.officeId, office);
    const staff = { id: caller.personId, tenant: caller.tenantId, memberOf: caller.units, supervises: caller.supervised, actors: caller.actors };
    const kase = { id: row.id, tenant: row.tenantId, office: row.officeId, jurisdiction: row.jurisdiction, assignee: row.assignee };
    const offices = office ? [{ id: office.unitId, tenant: office.tenantId, jurisdictions: office.jurisdictions }] : [];
    return (action, assigneeIsMember) => this.policy.serviceCaseDecision({ action, staff, case: kase, offices, assigneeIsMember }).allowed;
  }

  /** CaseReferences: the citizen's own case, its institution, office and whether it is open (for appointments). */
  async caseReference(personId: string, caseId: string): Promise<ApplicantCase | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(caseId)) return null;
    return this.repo.applicantCase({ personId, tenantId: null, tenantAdmin: false, actors: [], units: [], supervised: [] }, caseId);
  }

  /**
   * CaseReferences for staff (Phase 8 week 3): where a case they may read is held now. Null when it is not a case of an
   * office they work in (row-level security), or not a case at all.
   */
  async staffCaseReference(staff: StaffReference, caseId: string): Promise<StaffCase | null> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(caseId) || !staff.tenantId) return null;
    const row = await this.repo.staffCase(staff, caseId);
    if (!row) return null;
    const office = row.officeId ? await this.repo.office(row.officeId) : null;
    return { ...row, officeTenantId: office?.tenantId ?? null };
  }

  /** Case types of this cell's country pack (configuration, no personal data). */
  caseTypes(): CaseType[] {
    return Object.values(this.pack.caseTypes);
  }

  private caseType(code: string): CaseType {
    const ct = this.pack.caseTypes[code];
    if (!ct) throw new CasesError('not-found', `no case type ${code} in this cell's country pack`);
    return ct;
  }

  /** Offerings with the jurisdictions the institution's active offices serve (where an applicant can apply). */
  async offerings(): Promise<unknown[]> {
    const offices = await this.repo.offices();
    return (await this.repo.offerings())
      .filter((o) => o.caseType in this.pack.caseTypes)
      .map((o) => ({
        tenantId: o.tenantId, caseType: o.caseType, institution: o.institution,
        jurisdictions: [...new Set(offices.filter((f) => f.tenantId === o.tenantId).flatMap((f) => f.jurisdictions))].sort(),
      }));
  }

  /** Offices of an institution (public: names and jurisdictions only). */
  async offices(tenantId: string | undefined): Promise<unknown[]> {
    if (tenantId !== undefined && !UUID.test(tenantId)) throw new CasesError('invalid', 'tenantId: a uuid');
    return (await this.repo.offices(tenantId?.toLowerCase())).map((o) => ({ unitId: o.unitId, tenantId: o.tenantId, name: o.name, jurisdictions: o.jurisdictions }));
  }

  async setOffering(caller: Caller, caseType: string, body: { institution?: unknown; active?: unknown }): Promise<void> {
    this.caseType(caseType);
    const institution = labels(body.institution, 'institution');
    if (typeof body.active !== 'boolean') throw new CasesError('invalid', 'active: true or false');
    await this.repo.setOffering(caller, caseType, institution, body.active);
  }

  /** P6-F3. The tenant administrator declares an organisation unit as an office and the jurisdictions it serves. */
  async setOffice(caller: Caller, unitId: string, body: { name?: unknown; jurisdictions?: unknown; active?: unknown }): Promise<void> {
    if (!UUID.test(unitId)) throw new CasesError('not-found', 'no such organisation unit');
    const name = labels(body.name, 'name');
    const j = body.jurisdictions;
    if (!Array.isArray(j) || j.length < 1 || j.length > 200 || j.some((x) => typeof x !== 'string' || !JURISDICTION.test(x))) {
      throw new CasesError('invalid', 'jurisdictions: 1 to 200 codes such as TN-11 or TN-11-05');
    }
    if (typeof body.active !== 'boolean') throw new CasesError('invalid', 'active: true or false');
    if (!caller.tenantAdmin) throw new CasesError('forbidden', 'tenant administrator only');
    if (!(await this.membership.unitExists(caller, unitId.toLowerCase()))) throw new CasesError('not-found', 'no such organisation unit in this institution');
    await this.repo.setOffice(caller, unitId.toLowerCase(), name, j as string[], body.active);
  }

  async open(caller: Caller, body: { tenantId?: unknown; caseType?: unknown; intake?: unknown; jurisdiction?: unknown }): Promise<unknown> {
    if (typeof body.tenantId !== 'string' || !UUID.test(body.tenantId)) throw new CasesError('invalid', 'tenantId: the institution, a uuid');
    if (typeof body.caseType !== 'string') throw new CasesError('invalid', 'caseType is required');
    if (typeof body.jurisdiction !== 'string' || !JURISDICTION.test(body.jurisdiction)) {
      throw new CasesError('invalid', 'jurisdiction: where the applicant applies, a code such as TN-11 (GET /v1/case-offerings)');
    }
    const ct = this.caseType(body.caseType);
    const check = intakeValidator(ct)(body.intake);
    if (!check.ok) throw Object.assign(new CasesError('invalid', 'the intake form is not valid'), { errors: check.errors });
    const initial = stateOf(ct, ct.initial);
    const r = await this.repo.openCase(caller, {
      tenantId: body.tenantId.toLowerCase(), caseType: ct.code, caseTypeVersion: ct.version, packDigest: this.pack.digest,
      initialState: initial.code, publicStatus: initial.publicStatus, intake: body.intake as Record<string, unknown>, queue: nextQueue(ct, initial.code),
      jurisdiction: body.jurisdiction,
    }, (submittedAt) => dueAt(submittedAt, ct.sla, this.pack.pack.calendar, this.pack.pack.timeZone));
    return { id: r.id, reference: r.reference, caseType: ct.code, publicStatus: initial.publicStatus, version: r.version, submittedAt: r.submittedAt, officeId: r.officeId };
  }

  /** A case as the caller may see it; not found when it is not theirs (or not their tenant's). */
  async get(caller: Caller, id: string): Promise<unknown> {
    if (!UUID.test(id)) throw new CasesError('not-found', 'case not found');
    const found = await this.repo.getCase(caller, id);
    if (!found) throw new CasesError('not-found', 'case not found');
    const { row, events, documents } = found;
    const allowed = await this.rules(caller, row);
    if (caller.tenantId && !allowed('servicecase:view')) throw new CasesError('not-found', 'case not found');
    const ct = this.pack.caseTypes[row.caseType];
    const label = (code: string | null) => (code && ct ? ct.reasonCodes.find((r) => r.code === code)?.label ?? null : null);
    const current = ct?.version === row.caseTypeVersion;
    const actors: Actor[] = caller.tenantId ? caller.actors : ['applicant'];
    let transitions = current && !row.closedAt ? availableTransitions(ct!, row.state, actors) : [];
    if (!caller.tenantId) {
      return {
        ...this.applicantView(row, events, ct, label, transitions.map((t) => ({ code: t.code, label: t.label, reason: t.reason ?? null }))),
        documents: documents.map((d) => ({ id: d.id, documentCode: d.documentCode, mediaType: d.mediaType, sizeBytes: d.sizeBytes, uploadedAt: d.uploadedAt })),
        checklist: checklist(ct, documents),
        canAddDocuments: !!ct && current && this.mayAddDocuments(ct, row),
      };
    }
    await this.repo.recordRead(caller, row.id, 'request');
    // Only the steps this member of staff may take now: an officer on a case assigned to them, a supervisor on a case
    // of an office they supervise.
    const may = { officer: allowed('servicecase:act'), supervisor: allowed('servicecase:validate') };
    transitions = transitions.filter((t) => (t.actor === 'officer' ? may.officer : t.actor === 'supervisor' ? may.supervisor : false));
    const canClaim = !row.closedAt && !row.assignee && allowed('servicecase:claim');
    const canAssign = !row.closedAt && caller.actors.includes('supervisor') && caller.supervised.includes(row.officeId ?? '');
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
      officeId: row.officeId,
      jurisdiction: row.jurisdiction,
      assignee: row.assignee,
      assignedAt: row.assignedAt,
      queue: found.queue,
      chainIntact: found.chainIntact,
      transitions: transitions.map((t) => ({ code: t.code, label: t.label, reason: t.reason ?? null })),
      canClaim,
      canAssign,
      documents: documents.map((d) => ({ id: d.id, documentCode: d.documentCode, mediaType: d.mediaType, sizeBytes: d.sizeBytes, uploadedAt: d.uploadedAt,
        fileName: d.fileName, sha256: d.sha256.toString('hex'), scanner: d.scanner })),
      checklist: checklist(ct, documents),
      sla: this.slaView(row, ct),
      history: events.map((e) => ({ seq: e.seq, at: e.at, actorKind: e.actorKind, actorId: e.actorId, transition: e.transition, from: e.fromState,
        to: e.toState, reasonCode: e.reasonCode, reason: label(e.reasonCode), note: e.note, data: e.data })),
    };
  }

  /**
   * S11-3: who was given this request, when and why. The applicant sees their own, without names (as elsewhere, the
   * applicant never sees which officer); a supervisor of the office sees who. Looking at this record is not a read of it.
   */
  async reads(caller: Caller, id: string): Promise<unknown> {
    if (!UUID.test(id)) throw new CasesError('not-found', 'case not found');
    const found = await this.repo.getCase(caller, id);
    if (!found || (caller.tenantId && !(await this.rules(caller, found.row))('servicecase:view'))) throw new CasesError('not-found', 'case not found');
    if (caller.tenantId && !(caller.actors.includes('supervisor') && caller.supervised.includes(found.row.officeId ?? ''))) {
      throw new CasesError('forbidden', 'only a supervisor of the case\'s office sees who read it');
    }
    const { rows, intact } = await this.repo.reads(caller, found.row.id, READS_SHOWN + 1);
    return { intact, more: rows.length > READS_SHOWN, entries: readViews(rows.slice(0, READS_SHOWN)) };
  }

  private applicantView(row: CaseRow, events: EventRow[], ct: CaseType | undefined, label: (c: string | null) => unknown, transitions: unknown[]): Record<string, unknown> {
    const status = (state: string) => ct?.states.find((s) => s.code === state)?.publicStatus ?? null;
    return {
      ...summary(row, ct),
      // Where it was sent: the institution, its office (public configuration) and the area; needed to book an
      // appointment for it at that office (P6-F7). Which officer handles it is not shown.
      tenantId: row.tenantId, officeId: row.officeId, jurisdiction: row.jurisdiction,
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
    const allowed = await this.rules(caller, row);
    if (caller.tenantId && !allowed('servicecase:view')) throw new CasesError('not-found', 'case not found');
    const actors: Actor[] = caller.tenantId ? caller.actors : ['applicant'];
    let outcome;
    try {
      outcome = decide(ct, row.state, { transition: body.transition, actors, reasonCode: (body.reasonCode as string | undefined) ?? null });
    } catch (e) { return fromWorkflow(e); }
    if (caller.tenantId) {
      const action: ServiceCaseAction = outcome.transition.actor === 'supervisor' ? 'servicecase:validate' : 'servicecase:act';
      if (!allowed(action)) {
        throw new CasesError('forbidden', action === 'servicecase:act' ? 'only the officer the case is assigned to can act on it' : 'only a supervisor of the case\'s office can validate');
      }
    }
    const r = await this.repo.transition(caller, {
      caseId: row.id, expectedVersion: body.expectedVersion as number, actor: outcome.transition.actor, transition: outcome.transition.code,
      from: outcome.from.code, to: outcome.to.code, publicStatus: outcome.to.publicStatus, final: outcome.to.kind === 'final',
      reasonCode: outcome.reasonCode, note: typeof body.note === 'string' ? body.note.trim() : null, queue: nextQueue(ct, outcome.to.code),
    }, this.extension(ct, row, outcome.to.kind !== 'final' && nextQueue(ct, outcome.to.code) === 'applicant'));
    return { id: row.id, version: r.version, seq: r.seq, publicStatus: outcome.to.publicStatus, ...(caller.tenantId ? { state: outcome.to.code } : {}) };
  }

  /**
   * P6-F3. Claim (an officer takes an unassigned case of their office) or assign (a supervisor of the office gives it
   * to a member of the office). `assignee` defaults to the caller.
   */
  async assign(caller: Caller, id: string, body: { assignee?: unknown; expectedVersion?: unknown }): Promise<unknown> {
    if (!caller.tenantId) throw new CasesError('forbidden', 'this is for an institution\'s staff');
    if (!UUID.test(id)) throw new CasesError('not-found', 'case not found');
    if (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 1) throw new CasesError('invalid', 'expectedVersion: the version you read');
    if (body.assignee !== undefined && (typeof body.assignee !== 'string' || !UUID.test(body.assignee))) throw new CasesError('invalid', 'assignee: a person id');
    const assignee = ((body.assignee as string | undefined) ?? caller.personId).toLowerCase();
    const found = await this.repo.getCase(caller, id);
    if (!found) throw new CasesError('not-found', 'case not found');
    const { row } = found;
    const allowed = await this.rules(caller, row);
    if (!allowed('servicecase:view')) throw new CasesError('not-found', 'case not found');
    if (row.closedAt) throw new CasesError('conflict', 'the case is closed');
    const claim = assignee === caller.personId && !row.assignee && caller.actors.includes('officer');
    // An officer of the office asking for a case someone already holds: a conflict, not a refusal.
    const officerOfOffice = caller.actors.includes('officer') && caller.units.includes(row.officeId ?? '');
    if (assignee === caller.personId && row.assignee && officerOfOffice && !caller.supervised.includes(row.officeId ?? '')) {
      throw new CasesError('conflict', row.assignee === caller.personId ? 'the case is already assigned to you' : 'the case is already assigned');
    }
    const ok = claim ? allowed('servicecase:claim') : allowed('servicecase:assign', await this.membership.isMember(caller, assignee, row.officeId!));
    if (!ok) {
      throw new CasesError('forbidden', claim ? 'only an officer of the case\'s office can claim it'
        : 'only a supervisor of the case\'s office assigns it, and only to a member of that office');
    }
    const r = await this.repo.assign(caller, { caseId: row.id, expectedVersion: body.expectedVersion as number, assignee });
    return { id: row.id, version: r.version, seq: r.seq, kind: r.kind, assignee };
  }

  /** P6-F3. The work waiting in the caller's offices: a queue, filtered to the caller's own or the unassigned cases. */
  async queue(caller: Caller, q: { queue?: unknown; filter?: unknown; officeId?: unknown }): Promise<unknown[]> {
    if (!caller.tenantId) throw new CasesError('forbidden', 'this is for an institution\'s staff');
    const queue = q.queue ?? (caller.actors.includes('officer') ? 'officer' : 'supervisor');
    if (queue !== 'officer' && queue !== 'supervisor' && queue !== 'applicant') throw new CasesError('invalid', 'queue: officer, supervisor or applicant');
    const filter = q.filter ?? 'all';
    if (filter !== 'mine' && filter !== 'unassigned' && filter !== 'all' && filter !== 'overdue') throw new CasesError('invalid', 'filter: mine, unassigned, overdue or all');
    if (q.officeId !== undefined && (typeof q.officeId !== 'string' || !UUID.test(q.officeId))) throw new CasesError('invalid', 'officeId: a uuid');
    const now = this.now();
    const rows = await this.repo.queue(caller, { queue, filter, officeId: (q.officeId as string | undefined)?.toLowerCase() ?? null, limit: 200, now });
    const out: unknown[] = [];
    const offices = new Map<string, OfficeRow | null>();
    for (const r of rows) {
      if (!(await this.rules(caller, r, offices))('servicecase:view')) continue;
      const ct = this.pack.caseTypes[r.caseType];
      // J7: the documents the case type requires that the applicant has not provided, flagged before anyone opens the case.
      const missingDocuments = (ct?.documents ?? []).filter((d) => d.required && !r.providedDocuments.includes(d.code)).map((d) => d.code);
      out.push({ ...summary(r, ct), state: r.state, stateLabel: ct?.states.find((s) => s.code === r.state)?.label ?? null, queue: r.queue, waitingSince: r.taskSince,
        officeId: r.officeId, jurisdiction: r.jurisdiction, assignee: r.assignee, mine: r.assignee === caller.personId, sla: this.slaView(r, ct, now), missingDocuments });
    }
    return out;
  }

  /**
   * P6-F9, P6-D6. The figures of the offices the caller belongs to or supervises (Cedar WD1), over the last `days`
   * days: open cases by state, what came in, what the office closed and how long it took, deadlines met, the reason codes
   * given. The work per officer only for the offices the caller supervises (WD2). Processing time is calendar time from
   * submission to the office's final step, waits for the applicant included.
   */
  async dashboard(caller: Caller, q: { days?: unknown }): Promise<unknown> {
    if (!caller.tenantId) throw new CasesError('forbidden', 'this is for an institution\'s staff');
    const days = q.days === undefined ? 30 : Number(q.days);
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new CasesError('invalid', 'days: 1 to 365');
    const now = this.now();
    const from = new Date(now.getTime() - days * 86_400_000);
    const staff = { id: caller.personId, tenant: caller.tenantId, memberOf: caller.units, supervises: caller.supervised, actors: caller.actors };
    const offices: OfficeRow[] = [];
    const workloadOffices: string[] = [];
    for (const id of [...new Set([...caller.units, ...caller.supervised])].sort()) {
      const o = await this.repo.office(id);
      if (!o) continue; // a unit that is not an office has no cases
      const facts = { id: o.unitId, tenant: o.tenantId };
      if (!this.policy.figuresDecision({ action: 'figures:view', staff, office: facts }).allowed) continue;
      offices.push(o);
      if (this.policy.figuresDecision({ action: 'figures:workload', staff, office: facts }).allowed) workloadOffices.push(o.unitId);
    }
    const rows = await this.repo.dashboard(caller, { offices: offices.map((o) => o.unitId), workloadOffices, from, now });
    const type = (code: string) => this.pack.caseTypes[code];
    const state = (code: string, s: string) => type(code)?.states.find((x) => x.code === s);
    const round = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
    return {
      from, to: now, days,
      mine: rows.mine,
      offices: offices.map((o) => {
        const open = rows.open.filter((r) => r.officeId === o.unitId);
        const closed = rows.closed.filter((r) => r.officeId === o.unitId);
        const t = rows.timing.find((r) => r.officeId === o.unitId);
        const sum = (xs: { n: number }[]) => xs.reduce((a, x) => a + x.n, 0);
        return {
          officeId: o.unitId, name: o.name, active: o.active,
          open: {
            total: sum(open),
            unassigned: open.reduce((a, r) => a + r.unassigned, 0),
            overdue: open.reduce((a, r) => a + r.overdue, 0),
            escalated: open.reduce((a, r) => a + r.escalated, 0),
            waitingApplicant: sum(open.filter((r) => state(r.caseType, r.state)?.kind === 'waiting-applicant')),
            byState: open.map((r) => ({ caseType: r.caseType, title: type(r.caseType)?.title ?? null, state: r.state, label: state(r.caseType, r.state)?.label ?? null,
              kind: state(r.caseType, r.state)?.kind ?? null, count: r.n })),
          },
          received: rows.received.find((r) => r.officeId === o.unitId)?.n ?? 0,
          closed: {
            total: sum(closed),
            byOffice: sum(closed.filter((r) => !r.byApplicant)),
            withdrawn: sum(closed.filter((r) => r.byApplicant)),
            outcomes: closed.map((r) => ({ caseType: r.caseType, title: type(r.caseType)?.title ?? null, state: r.state, label: state(r.caseType, r.state)?.label ?? null,
              byApplicant: r.byApplicant, count: r.n })),
          },
          processing: { decided: t?.n ?? 0, medianDays: round(t?.medianDays ?? null), p90Days: round(t?.p90Days ?? null) },
          deadlines: { met: t?.met ?? 0, missed: t?.missed ?? 0, none: t?.noDeadline ?? 0,
            metShare: t && t.met + t.missed > 0 ? Math.round((t.met / (t.met + t.missed)) * 1000) / 1000 : null },
          reasons: rows.reasons.filter((r) => r.officeId === o.unitId).map((r) => {
            const rc = type(r.caseType)?.reasonCodes.find((x) => x.code === r.reasonCode);
            return { caseType: r.caseType, code: r.reasonCode, kind: rc?.kind ?? null, label: rc?.label ?? null, count: r.n };
          }),
          workload: workloadOffices.includes(o.unitId)
            ? rows.workload.filter((r) => r.officeId === o.unitId).map((r) => ({ assignee: r.assignee, open: r.open, overdue: r.overdue, closed: r.closed }))
            : null,
        };
      }),
    };
  }

  /**
   * P6-F4. The deadline as staff see it: when it is due, whether the clock is stopped (waiting for the applicant),
   * overdue, escalated for the current deadline. Not shown to the applicant: the deadlines are illustrative (Q6-2).
   */
  private slaView(row: CaseRow, ct: CaseType | undefined, now: Date = this.now()) {
    const running = !!row.dueAt && !row.clockPausedAt && !row.closedAt;
    return {
      deadline: ct?.sla.deadline ?? null, unit: ct?.sla.unit ?? null, basis: ct?.sla.basis ?? null,
      calendarVerified: this.pack.pack.calendar.holidays.every((h) => h.verified),
      dueAt: row.dueAt, pausedSince: row.clockPausedAt,
      overdue: running && row.dueAt!.getTime() <= now.getTime(),
      metAt: row.closedAt && row.dueAt ? row.closedAt.getTime() <= row.dueAt.getTime() : null,
      escalatedAt: row.escalatedDueAt && row.dueAt && row.escalatedDueAt.getTime() === row.dueAt.getTime() ? row.escalatedAt : null,
    };
  }

  /**
   * When a step ends a wait for the applicant, the deadline moves by the days of the wait (pack calendar, cell time zone).
   * A final step taken during the wait (a closing for no response, a withdrawal) ends it too, so "deadline met" does not
   * count the applicant's wait against the institution (found by the AC1 test, doc phase-6/08 §3).
   */
  private extension(ct: CaseType, row: CaseRow, stillWaiting: boolean): ((at: Date) => Date | null) | undefined {
    if (!row.dueAt || !row.clockPausedAt || stillWaiting) return undefined;
    const { dueAt: due, clockPausedAt: from } = row;
    return (at) => {
      const moved = extendedDue(due, from, at, ct.sla, this.pack.pack.calendar, this.pack.pack.timeZone);
      return moved.getTime() > due.getTime() ? moved : null;
    };
  }

  /**
   * P6-F4, P6-AC2. Escalates every open case whose clock runs and whose deadline has passed at `now`, once per deadline.
   * Run by the sweeper every minute; `now` is a parameter for tests with a controlled clock.
   */
  async escalateDue(now: Date = this.now()): Promise<number> {
    let total = 0;
    for (let round = 0; round < 50; round++) {
      const done = await this.repo.escalate(now, 200);
      total += done.length;
      if (done.length < 200) break;
    }
    return total;
  }

  /** The applicant adds documents while the case is as submitted or waiting for them (correction loop, P6-F5). */
  private mayAddDocuments(ct: CaseType, row: CaseRow): boolean {
    if (row.closedAt || ct.documents.length === 0) return false;
    return row.state === ct.initial || stateOf(ct, row.state).kind === 'waiting-applicant';
  }

  private documentServices(): DocumentServices {
    if (!this.docs) throw new CasesError('unavailable', 'documents are not available in this cell (no object store or malware scanner configured)');
    return this.docs;
  }

  /**
   * P6-F2, P6-SEC4. The applicant uploads a document of a kind the case type lists. Order: size, malware scan (fail
   * closed), type by content, then encrypt, store, record. A file the scanner refuses is never stored: the refusal is
   * recorded in the case history with its digest. The object is stored before the record, and removed if the record fails.
   */
  async addDocument(caller: Caller, id: string, body: { documentCode?: unknown }, file: { buffer: Buffer; originalname?: string } | undefined): Promise<unknown> {
    if (caller.tenantId) throw new CasesError('forbidden', 'documents are added by the applicant');
    if (!UUID.test(id)) throw new CasesError('not-found', 'case not found');
    if (typeof body.documentCode !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(body.documentCode)) throw new CasesError('invalid', 'documentCode: a document of the case type');
    if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) throw new CasesError('invalid', 'file: the document, as multipart field "file"');
    if (file.buffer.length > MAX_DOCUMENT_BYTES) throw new CasesError('invalid', 'file: at most 10 MB');
    const d = this.documentServices();
    const found = await this.repo.getCase(caller, id);
    if (!found) throw new CasesError('not-found', 'case not found');
    const { row } = found;
    const ct = this.pack.caseTypes[row.caseType];
    if (!ct || ct.version !== row.caseTypeVersion) throw new CasesError('conflict', `case type ${row.caseType} ${row.caseTypeVersion} is no longer in this cell's pack`);
    if (!ct.documents.some((x) => x.code === body.documentCode)) throw new CasesError('invalid', `documentCode: not a document of ${ct.code}`);
    if (!this.mayAddDocuments(ct, row)) throw new CasesError('conflict', 'documents can be added while the case is submitted or waiting for you');
    const digest = sha256(file.buffer);
    let scan;
    try {
      scan = await d.scanner.scan(file.buffer);
    } catch (e) {
      if (e instanceof ScannerUnavailable) {
        documentMetrics.failed('malware-scanner');
        throw new CasesError('unavailable', 'the malware scan could not run; nothing was stored; try again later');
      }
      throw e;
    }
    if (scan.verdict === 'infected') {
      await this.repo.refuseDocument(caller, { caseId: row.id, documentCode: body.documentCode, sha256: digest, signature: scan.signature ?? 'unknown', scanner: scan.engine });
      throw new CasesError('refused', 'the file was refused by the malware scan and was not stored');
    }
    const mediaType = sniffMediaType(file.buffer);
    if (!mediaType) throw new CasesError('unsupported', 'PDF, JPEG or PNG only (recognised by content, not by name)');
    const docId = randomUUID();
    const objectKey = `cases/${row.tenantId}/${row.id}/${docId}`;
    try {
      await d.store.put(objectKey, d.cipher.seal(objectKey, file.buffer), 'application/octet-stream');
    } catch (e) {
      // The store refused or could not be reached (full, down): nothing is recorded, the applicant may try again. The
      // cause goes to the operators' log only (it may name the store's host).
      this.storeFailed('put', e, row.id);
      await d.store.delete(objectKey).catch(() => undefined);
      throw new CasesError('unavailable', 'the document could not be stored; nothing was recorded; try again later');
    }
    try {
      const r = await this.repo.addDocument(caller, { caseId: row.id, id: docId, documentCode: body.documentCode, objectKey, mediaType, sizeBytes: file.buffer.length,
        sha256: digest, scanner: scan.engine, fileName: cleanFileName(file.originalname) });
      return { id: docId, documentCode: body.documentCode, mediaType, sizeBytes: file.buffer.length, sha256: digest.toString('hex'), seq: r.seq, uploadedAt: r.at };
    } catch (e) {
      await d.store.delete(objectKey).catch(() => undefined);
      throw e;
    }
  }

  /** One line for the operators: the object store did not do what was asked (it may name the store's host). */
  private storeFailed(operation: 'put' | 'get', e: unknown, caseId?: string): void {
    documentMetrics.failed('object-store');
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', service: 'civora-core', context: 'cases', event: 'cases.document-store-failed',
      operation, ...(caseId ? { caseId } : {}), error: e instanceof Error ? e.message.slice(0, 300) : 'unknown' }) + '\n');
  }

  /** The stored object, decrypted and checked against the digest recorded at upload. */
  private async openDocument(d: DocumentServices, doc: { objectKey: string; sha256: Buffer }): Promise<Buffer> {
    let sealed: Buffer | null;
    try {
      sealed = await d.store.get(doc.objectKey);
    } catch (e) {
      // The store refused or could not be reached (S11-21): "not available now", not an error of this service.
      this.storeFailed('get', e);
      throw new CasesError('unavailable', 'the document cannot be read now; try again later');
    }
    if (!sealed) throw new CasesError('unavailable', 'the stored document is missing');
    let content: Buffer;
    try {
      content = d.cipher.open(doc.objectKey, sealed);
    } catch (e) {
      if (e instanceof EnvelopeError) throw new CasesError('unavailable', 'the stored document does not authenticate');
      throw e;
    }
    if (!sha256(content).equals(doc.sha256)) throw new CasesError('unavailable', 'the stored document does not match its recorded digest');
    return content;
  }

  /**
   * A document, decrypted, for the applicant or for staff who may see the case (Cedar W1). Its digest is checked
   * against the one recorded at upload: a stored object that was altered or swapped is not served.
   */
  async document(caller: Caller, id: string, documentId: string): Promise<{ content: Buffer; mediaType: DocumentMediaType; fileName: string }> {
    if (!UUID.test(id) || !UUID.test(documentId)) throw new CasesError('not-found', 'document not found');
    const d = this.documentServices();
    const found = await this.repo.getCase(caller, id);
    if (!found) throw new CasesError('not-found', 'document not found');
    if (caller.tenantId && !(await this.rules(caller, found.row))('servicecase:view')) throw new CasesError('not-found', 'document not found');
    const doc: DocumentRow | undefined = found.documents.find((x) => x.id === documentId.toLowerCase());
    if (!doc) throw new CasesError('not-found', 'document not found');
    const content = await this.openDocument(d, doc);
    if (caller.tenantId) await this.repo.recordRead(caller, found.row.id, 'document', doc.id);
    const mediaType = doc.mediaType as DocumentMediaType;
    return { content, mediaType, fileName: `${doc.documentCode}.${EXTENSION[mediaType]}` };
  }

  // ---- Drafts by an AI agent (Phase 10 work package 12, P10-WAI, ADR-026). Cedar: agents.cedar. ----

  /** May this agent or this officer do this to this request now? The facts are read again for every act. */
  private async mayDraft(action: DraftAction, by: { agent: AgentIdentity } | { caller: Caller }, r: { id: string; caseId: string; tenantId: string; officeId: string; jurisdiction: string;
    assignee: string | null; requestedBy: string; open: boolean; agent: string }): Promise<boolean> {
    const office = await this.repo.office(r.officeId);
    const person = (c: Caller) => ({ id: c.personId, tenant: c.tenantId!, memberOf: c.units, supervises: c.supervised, actors: c.actors as string[] });
    const requester = 'caller' in by && by.caller.personId === r.requestedBy ? person(by.caller)
      : { id: r.requestedBy, tenant: r.tenantId, memberOf: await this.membership.unitsOf(r.tenantId, r.requestedBy), supervises: [], actors: [] };
    return this.policy.draftDecision({
      action, by: 'agent' in by ? { agent: { id: by.agent.id, name: by.agent.name, tenant: by.agent.tenantId } } : { staff: person(by.caller) },
      request: { id: r.id, caseId: r.caseId, tenant: r.tenantId, office: r.officeId, jurisdiction: r.jurisdiction, assignee: r.assignee, requestedBy: requester, open: r.open,
        agent: { id: `agent:${r.agent}@${r.tenantId}`, name: r.agent, tenant: r.tenantId }, enabled: await this.enabled(agentFlag(r.agent), r.tenantId) },
      offices: office ? [{ id: office.unitId, tenant: office.tenantId, jurisdictions: office.jurisdictions }] : [],
    }).allowed;
  }

  private async staffDraftCase(caller: Caller, id: string): Promise<CaseRow> {
    if (!UUID.test(id)) throw new CasesError('not-found', 'case not found');
    const found = await this.repo.getCase(caller, id);
    if (!found || !caller.tenantId || !found.row.officeId || !(await this.rules(caller, found.row))('servicecase:view')) throw new CasesError('not-found', 'case not found');
    return found.row;
  }

  /** The officer the case is assigned to asks the assistant for a draft on one of its documents. */
  async requestDraft(caller: Caller, id: string, documentId: string): Promise<unknown> {
    const row = await this.staffDraftCase(caller, id);
    if (!UUID.test(documentId)) throw new CasesError('not-found', 'document not found');
    const agent = AGENTS[0];
    if (!(await this.enabled(agentFlag(agent), row.tenantId))) throw new CasesError('unavailable', 'the assistant is not in service in this institution');
    const ok = await this.mayDraft('draft:request', { caller }, { id: '-', caseId: row.id, tenantId: row.tenantId, officeId: row.officeId!, jurisdiction: row.jurisdiction!,
      assignee: row.assignee, requestedBy: caller.personId, open: true, agent });
    if (!ok) throw new CasesError('forbidden', 'only the officer the case is assigned to can ask for a draft');
    const r = await this.repo.requestDraft(caller, row.id, documentId.toLowerCase(), agent);
    return { id: r.id, state: 'requested', agent, expiresAt: r.expiresAt };
  }

  /** The drafts of a case, for staff who may see it, and whether the caller may ask for one or review one. */
  async drafts(caller: Caller, id: string): Promise<unknown> {
    const row = await this.staffDraftCase(caller, id);
    const mine = !row.closedAt && row.assignee === caller.personId && caller.actors.includes('officer');
    const drafts = await this.repo.drafts(caller, row.id);
    // A draft waiting for review holds what was read from the document; the others hold no value.
    if (drafts.some((x) => x.proposal)) await this.repo.recordRead(caller, row.id, 'draft');
    return { available: await this.enabled(agentFlag(AGENTS[0]), row.tenantId), canRequest: mine, canReview: mine, drafts };
  }

  /** The officer's verdict on a draft, field by field. What was read from the document is deleted with it. */
  async reviewDraft(caller: Caller, id: string, draftId: string, body: unknown): Promise<unknown> {
    const row = await this.staffDraftCase(caller, id);
    const draft = (await this.repo.drafts(caller, row.id)).find((d) => d.id === draftId.toLowerCase());
    if (!draft) throw new CasesError('not-found', 'draft not found');
    const ok = await this.mayDraft('draft:review', { caller }, { id: draft.id, caseId: row.id, tenantId: row.tenantId, officeId: row.officeId!, jurisdiction: row.jurisdiction!,
      assignee: row.assignee, requestedBy: draft.requestedBy, open: false, agent: draft.agent });
    if (!ok) throw new CasesError('forbidden', 'only the officer the case is assigned to can review a draft');
    if (draft.state !== 'proposed' || !draft.proposal) throw new CasesError('conflict', 'there is no draft to review');
    const review = readReview(body, draft.proposal.fields.map((f) => f.name));
    await this.repo.reviewDraft(caller, row.id, draft.id, review.outcome, review.fields);
    return { id: draft.id, state: review.outcome };
  }

  /** What an agent was asked and has not answered. Nothing when its switch is off. */
  async agentDrafts(agent: AgentIdentity): Promise<unknown[]> {
    return (await this.enabled(agentFlag(agent.name), agent.tenantId)) ? this.repo.agentOpenDrafts(agent.tenantId, agent.name) : [];
  }

  /** The request, if this agent may act on it now. "Not found" in every other case: an agent learns nothing of why. */
  private async agentRequest(agent: AgentIdentity, id: string, action: 'draft:read-document' | 'draft:propose') {
    const r = UUID.test(id) ? await this.repo.agentDraft(agent.tenantId, agent.name, id.toLowerCase()) : null;
    if (!r || !(await this.mayDraft(action, { agent }, { ...r, agent: agent.name }))) throw new CasesError('not-found', 'draft request not found');
    return r;
  }

  /** The one document a request is about. Recorded in the case's history before a byte of it leaves. */
  async agentDocument(agent: AgentIdentity, id: string): Promise<{ content: Buffer; mediaType: DocumentMediaType; documentCode: string }> {
    const d = this.documentServices();
    const r = await this.agentRequest(agent, id, 'draft:read-document');
    await this.repo.agentAct(agent.tenantId, agent.name, r.id, 'read');
    return { content: await this.openDocument(d, r), mediaType: r.mediaType as DocumentMediaType, documentCode: r.documentCode };
  }

  async agentPropose(agent: AgentIdentity, id: string, body: unknown): Promise<void> {
    const proposal = readProposal(body);
    const r = await this.agentRequest(agent, id, 'draft:propose');
    await this.repo.agentAct(agent.tenantId, agent.name, r.id, 'proposed', { proposal });
  }

  async agentFail(agent: AgentIdentity, id: string, body: unknown): Promise<void> {
    const failure = readFailure(body);
    const r = await this.agentRequest(agent, id, 'draft:propose');
    await this.repo.agentAct(agent.tenantId, agent.name, r.id, 'failed', { failure });
  }

  lapseDrafts(): Promise<number> {
    return this.repo.lapseDrafts();
  }

  close(): Promise<void> {
    return this.repo.close();
  }
}

/**
 * P6-F2. The case type's document list with what was provided. `complete` flags whether every required document is
 * there; it is a flag for the officer, not a gate (no case type makes it one yet).
 */
function checklist(ct: CaseType | undefined, documents: DocumentRow[]) {
  const items = (ct?.documents ?? []).map((x) => {
    const provided = documents.filter((d) => d.documentCode === x.code);
    return { code: x.code, label: x.label, required: x.required, provided: provided.length, lastProvidedAt: provided.at(-1)?.uploadedAt ?? null };
  });
  return { items, missingRequired: items.filter((i) => i.required && i.provided === 0).map((i) => i.code), complete: items.every((i) => !i.required || i.provided > 0) };
}

function summary(row: CaseRow, ct: CaseType | undefined) {
  return {
    id: row.id, reference: row.reference, caseType: row.caseType, title: ct?.title ?? null, publicStatus: row.publicStatus, version: row.version,
    submittedAt: row.submittedAt, updatedAt: row.updatedAt, closedAt: row.closedAt,
  };
}
