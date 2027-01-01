import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cedar from '@cedar-policy/cedar-wasm/nodejs';

/**
 * CIVORA's authorisation policies (ADR-006: Cedar, evaluated in process). Policies and schema live in ../policies,
 * versioned and reviewed in Git; they are validated in strict mode before any decision. A decision is deny unless a
 * permit applies and no forbid does (Cedar semantics); evaluation errors count as deny.
 */
export const MANDATE_DOMAINS = ['cases', 'documents', 'appointments', 'payments', 'benefits'] as const;
export const MANDATE_LEVELS = ['read', 'submit', 'manage'] as const;
export const NEVER_DELEGATED = ['identity:manage', 'mandates:manage'] as const;
export const MANDATE_ACTIONS: string[] = [...MANDATE_DOMAINS.flatMap((d) => MANDATE_LEVELS.map((l) => `${d}:${l}`)), ...NEVER_DELEGATED];

export interface Uid { type: string; id: string }
export interface EntityJson { uid: Uid; attrs: Record<string, unknown>; parents: Uid[] }
export interface Decision { allowed: boolean; policies: string[]; errors: string[] }
export interface MandateFacts { id: string; principal: string; agent: string; scopes: string[]; active: boolean }

/** AI agents (Phase 10 work package 12, ADR-026): one draft an officer asked for, on one document of a case. */
export const DRAFT_ACTIONS = ['draft:request', 'draft:read-document', 'draft:propose', 'draft:review'] as const;
export type DraftAction = (typeof DRAFT_ACTIONS)[number];
/** An agent of an institution; its id is `agent:<name>@<tenant>`. */
export interface AgentFacts { id: string; name: string; tenant: string }
export interface DraftRequestFacts {
  id: string; caseId: string; tenant: string; office: string; jurisdiction: string; assignee: string | null;
  agent: AgentFacts; requestedBy: StaffFacts; open: boolean; enabled: boolean;
}

const POLICY_DIR = join(__dirname, '..', 'policies');
const ref = (type: string, id: string) => ({ __entity: { type, id } });

export class PolicyEngine {
  private constructor(private readonly id: string, readonly cedarVersion: string) {}

  /** Loads, validates (strict) and pre-parses the policies; throws if anything does not validate. */
  static load(dir: string = POLICY_DIR, overrides: { policies?: string; schema?: string } = {}): PolicyEngine {
    const policies = overrides.policies ?? ['platform.cedar', 'mandates.cedar', 'workspace.cedar', 'education.cedar', 'agents.cedar'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    const schema = overrides.schema ?? readFileSync(join(dir, 'civora.cedarschema'), 'utf8');
    const v = cedar.validate({ schema, policies: { staticPolicies: policies }, validationSettings: { mode: 'strict' } });
    if (v.type !== 'success') throw new Error(`policies do not parse: ${JSON.stringify(v.errors).slice(0, 500)}`);
    if (v.validationErrors.length) throw new Error(`policies fail strict validation: ${JSON.stringify(v.validationErrors).slice(0, 500)}`);
    const id = `civora-${Math.random().toString(36).slice(2)}`;
    const p1 = cedar.preparsePolicySet(id, { staticPolicies: policies });
    const p2 = cedar.preparseSchema(id, schema);
    if (p1.type !== 'success' || p2.type !== 'success') throw new Error('policies or schema do not pre-parse');
    return new PolicyEngine(id, cedar.getCedarVersion());
  }

  decide(req: { principal: Uid; action: string; resource: Uid; context: Record<string, unknown>; entities: EntityJson[] }): Decision {
    const a = cedar.statefulIsAuthorized({
      principal: req.principal, action: { type: 'Action', id: req.action }, resource: req.resource,
      context: req.context, entities: req.entities, preparsedPolicySetId: this.id, preparsedSchemaName: this.id, validateRequest: true,
    } as unknown as cedar.StatefulAuthorizationCall);
    if (a.type !== 'success') return { allowed: false, policies: [], errors: a.errors.map((e) => e.message) };
    return {
      allowed: a.response.decision === 'allow',
      policies: a.response.diagnostics.reason,
      errors: a.response.diagnostics.errors.map((e) => JSON.stringify(e.error)),
    };
  }

  /**
   * May `actor` perform `action` on a record of `owner` (in the action's domain), possibly acting under `mandate`?
   * The caller supplies the mandate's facts as the database holds them now (status and validity give `active`).
   */
  mandateDecision(input: { actor: string; action: string; owner: string; recordDomain?: string; mandate?: MandateFacts }): Decision {
    if (!MANDATE_ACTIONS.includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const domain = input.recordDomain ?? input.action.split(':')[0]!;
    const people = new Set([input.actor, input.owner, ...(input.mandate ? [input.mandate.principal, input.mandate.agent] : [])]);
    const entities: EntityJson[] = [...people].map((p) => ({ uid: { type: 'Person', id: p }, attrs: {}, parents: [] }));
    entities.push({ uid: { type: 'PersonalRecord', id: 'record' }, attrs: { owner: ref('Person', input.owner), domain }, parents: [] });
    if (input.mandate) {
      const m = input.mandate;
      entities.push({ uid: { type: 'Mandate', id: m.id }, attrs: { principal: ref('Person', m.principal), agent: ref('Person', m.agent), scopes: m.scopes, active: m.active }, parents: [] });
    }
    return this.decide({
      principal: { type: 'Person', id: input.actor }, action: input.action, resource: { type: 'PersonalRecord', id: 'record' },
      context: input.mandate ? { actingUnder: ref('Mandate', input.mandate.id) } : {}, entities,
    });
  }

  /**
   * May this staff member take `action` on this case (P6-SEC2)? The caller gives the facts as the database holds them
   * now: the staff member's offices (memberships) and actor kinds, the case's office, jurisdiction and assignee.
   */
  serviceCaseDecision(input: { action: ServiceCaseAction; staff: StaffFacts; case: ServiceCaseFacts; offices: OfficeFacts[]; assigneeIsMember?: boolean }): Decision {
    if (!SERVICE_CASE_ACTIONS.includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const s = input.staff;
    const c = input.case;
    // '-' is the tenant of an office the caller did not describe: it belongs to no institution, so FW1 denies.
    const tenants = new Set([s.tenant, c.tenant, '-', ...input.offices.map((o) => o.tenant)]);
    const entities: EntityJson[] = [...tenants].map((t) => ({ uid: { type: 'Tenant', id: t }, attrs: {}, parents: [] }));
    const officeIds = new Set([c.office, ...s.memberOf, ...s.supervises]);
    for (const id of officeIds) {
      const o = input.offices.find((x) => x.id === id);
      entities.push({ uid: { type: 'Office', id }, attrs: { tenant: ref('Tenant', o?.tenant ?? '-'), jurisdictions: o?.jurisdictions ?? [] }, parents: [] });
    }
    entities.push({ uid: { type: 'Officer', id: s.id }, attrs: {
      tenant: ref('Tenant', s.tenant), memberOf: s.memberOf.map((u) => ref('Office', u)), supervises: s.supervises.map((u) => ref('Office', u)), actors: s.actors,
    }, parents: [] });
    if (c.assignee && c.assignee !== s.id) {
      entities.push({ uid: { type: 'Officer', id: c.assignee }, attrs: { tenant: ref('Tenant', c.tenant), memberOf: [], supervises: [], actors: [] }, parents: [] });
    }
    entities.push({ uid: { type: 'ServiceCase', id: c.id }, attrs: {
      tenant: ref('Tenant', c.tenant), office: ref('Office', c.office), jurisdiction: c.jurisdiction, ...(c.assignee ? { assignee: ref('Officer', c.assignee) } : {}),
    }, parents: [] });
    return this.decide({
      principal: { type: 'Officer', id: s.id }, action: input.action, resource: { type: 'ServiceCase', id: c.id },
      context: { assigneeIsMember: input.assigneeIsMember ?? false }, entities,
    });
  }

  /**
   * May this agent, or this officer, take `action` on a draft an officer asked for (Phase 10 work package 12, ADR-026)?
   * The caller gives the facts as the database holds them now: who asked and whether they still belong to the case's
   * office, who has the case, whether the request is open, and whether the agent's switch is on. An agent is also
   * asked about a case's own actions here, and always refused.
   */
  draftDecision(input: { action: DraftAction | ServiceCaseAction; by: { agent: AgentFacts } | { staff: StaffFacts }; request: DraftRequestFacts; offices: OfficeFacts[] }): Decision {
    const onCase = (SERVICE_CASE_ACTIONS as readonly string[]).includes(input.action) || input.action === 'draft:request';
    if (!onCase && !(DRAFT_ACTIONS as readonly string[]).includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const r = input.request;
    const agents = new Map<string, AgentFacts>([[r.agent.id, r.agent]]);
    const officers = new Map<string, StaffFacts>();
    const nobody = (id: string): StaffFacts => ({ id, tenant: r.tenant, memberOf: [], supervises: [], actors: [] });
    if (r.assignee) officers.set(r.assignee, nobody(r.assignee));
    officers.set(r.requestedBy.id, r.requestedBy);
    if ('agent' in input.by) agents.set(input.by.agent.id, input.by.agent);
    else officers.set(input.by.staff.id, input.by.staff);
    const tenants = new Set([r.tenant, '-', ...input.offices.map((o) => o.tenant), ...[...agents.values(), ...officers.values()].map((x) => x.tenant)]);
    const offices = new Set([r.office, ...[...officers.values()].flatMap((o) => [...o.memberOf, ...o.supervises])]);
    const entities: EntityJson[] = [...tenants].map((t) => ({ uid: { type: 'Tenant', id: t }, attrs: {}, parents: [] }));
    for (const id of offices) {
      const o = input.offices.find((x) => x.id === id);
      entities.push({ uid: { type: 'Office', id }, attrs: { tenant: ref('Tenant', o?.tenant ?? '-'), jurisdictions: o?.jurisdictions ?? [] }, parents: [] });
    }
    for (const s of officers.values()) {
      entities.push({ uid: { type: 'Officer', id: s.id }, attrs: {
        tenant: ref('Tenant', s.tenant), memberOf: s.memberOf.map((u) => ref('Office', u)), supervises: s.supervises.map((u) => ref('Office', u)), actors: s.actors,
      }, parents: [] });
    }
    for (const a of agents.values()) entities.push({ uid: { type: 'Agent', id: a.id }, attrs: { tenant: ref('Tenant', a.tenant), name: a.name }, parents: [] });
    const assignee = r.assignee ? { assignee: ref('Officer', r.assignee) } : {};
    const shared = { tenant: ref('Tenant', r.tenant), office: ref('Office', r.office), ...assignee };
    entities.push(onCase
      ? { uid: { type: 'ServiceCase', id: r.caseId }, attrs: { ...shared, jurisdiction: r.jurisdiction }, parents: [] }
      : { uid: { type: 'DraftRequest', id: r.id }, attrs: { ...shared, agent: ref('Agent', r.agent.id), requestedBy: ref('Officer', r.requestedBy.id) }, parents: [] });
    return this.decide({
      principal: 'agent' in input.by ? { type: 'Agent', id: input.by.agent.id } : { type: 'Officer', id: input.by.staff.id },
      action: input.action, resource: onCase ? { type: 'ServiceCase', id: r.caseId } : { type: 'DraftRequest', id: r.id },
      context: onCase ? { assigneeIsMember: false } : { open: r.open, enabled: r.enabled }, entities,
    });
  }

  /**
   * May this staff member take `action` on an appointment or an office's calendar (Phase 6 week 5)? The caller gives
   * the facts as the database holds them now: the staff member's offices and actor kinds; the resource's institution and
   * office, and the institution the office belongs to.
   */
  appointmentDecision(input: { action: AppointmentAction; staff: StaffFacts; resource: { id: string; tenant: string; office: string; officeTenant: string } }): Decision {
    if (!APPOINTMENT_ACTIONS.includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    return this.officeScoped(input.action, input.staff, input.action === 'calendar:configure' ? 'OfficeCalendar' : 'Appointment', input.resource);
  }

  /**
   * May this staff member see an office's figures, or its work per officer (Phase 6 weeks 7-8, P6-F9)? The facts as
   * the database holds them now: the staff member's offices and actor kinds; the office and its institution.
   */
  figuresDecision(input: { action: FiguresAction; staff: StaffFacts; office: { id: string; tenant: string } }): Decision {
    if (!FIGURES_ACTIONS.includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const o = input.office;
    return this.officeScoped(input.action, input.staff, 'OfficeFigures', { id: `figures-${o.id}`, tenant: o.tenant, office: o.id, officeTenant: o.tenant });
  }

  /**
   * May this staff member see the payments of a case (Phase 8 week 3, P8-F1)? The facts as the database holds them now:
   * the staff member's offices and actor kinds; the case's institution, the office that holds it, and the institution
   * that office belongs to.
   */
  paymentDecision(input: { action: PaymentAction; staff: StaffFacts; case: { id: string; tenant: string; office: string; officeTenant: string };
    requestedBy?: string }): Decision {
    if (!PAYMENT_ACTIONS.includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const c = input.case;
    // Week 4: an approval names who asked for the refund (FWP2, four eyes); nothing else does.
    if ((input.action === 'payment:refund-approve') !== (typeof input.requestedBy === 'string')) {
      return { allowed: false, policies: [], errors: ['requestedBy is given for payment:refund-approve, and only for it'] };
    }
    return this.officeScoped(input.action, input.staff, 'CasePayment', { id: `payments-${c.id}`, tenant: c.tenant, office: c.office, officeTenant: c.officeTenant },
      input.requestedBy);
  }

  /**
   * May this staff member read their institution's reconciliation with the provider, or run it again for a day (Phase 8
   * week 5, P8-D4), or read its payment alerts (week 6, P8-SEC4)? The facts as the token and iam hold them now: the staff
   * member's institution and actor kinds (finance is a realm role); the institution whose ledger it is.
   */
  reconciliationDecision(input: { action: LedgerAction; staff: StaffFacts; tenant: string }): Decision {
    if (!(LEDGER_ACTIONS as readonly string[]).includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const s = input.staff;
    const entities: EntityJson[] = [...new Set([s.tenant, input.tenant])].map((t) => ({ uid: { type: 'Tenant', id: t }, attrs: {}, parents: [] }));
    entities.push({ uid: { type: 'Officer', id: s.id }, attrs: {
      tenant: ref('Tenant', s.tenant), memberOf: s.memberOf.map((u) => ref('Office', u)), supervises: s.supervises.map((u) => ref('Office', u)), actors: s.actors,
    }, parents: [] });
    const id = `ledger-${input.tenant}`;
    entities.push({ uid: { type: 'PaymentLedger', id }, attrs: { tenant: ref('Tenant', input.tenant) }, parents: [] });
    return this.decide({ principal: { type: 'Officer', id: s.id }, action: input.action, resource: { type: 'PaymentLedger', id }, context: { assigneeIsMember: false }, entities });
  }

  /**
   * Phase 9 week 5 (P9-SEC2 (1)): may this member of staff take `action` for this education issuer? The caller gives
   * the facts as the database holds them: the staff member's institution and roles, the issuer's institution, and for
   * an approval the batch (who prepared it), for a revocation the diploma (its issuer's institution).
   */
  educationDecision(input: { action: EducationAction; staff: { id: string; tenant: string; actors: string[] }; issuer: { id: string; tenant: string };
    batch?: { id: string; tenant: string; preparedBy: string }; diploma?: { id: string; tenant: string } }): Decision {
    if (!EDUCATION_ACTIONS.includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const s = input.staff;
    const tenants = new Set([s.tenant, input.issuer.tenant, input.batch?.tenant ?? '-', input.diploma?.tenant ?? '-']);
    const entities: EntityJson[] = [...tenants].map((t) => ({ uid: { type: 'Tenant', id: t }, attrs: {}, parents: [] }));
    const officer = (id: string, tenant: string, actors: string[]) => ({ uid: { type: 'Officer', id }, attrs: { tenant: ref('Tenant', tenant), memberOf: [], supervises: [], actors }, parents: [] });
    entities.push(officer(s.id, s.tenant, s.actors));
    entities.push({ uid: { type: 'Issuer', id: input.issuer.id }, attrs: { tenant: ref('Tenant', input.issuer.tenant) }, parents: [] });
    let resource: Uid;
    if (input.action === 'diploma:approve') {
      const b = input.batch;
      if (!b) return { allowed: false, policies: [], errors: ['an approval names the batch'] };
      // Who prepared it is known by identity only (no institution, no role).
      if (b.preparedBy !== s.id) entities.push(officer(b.preparedBy, '-', []));
      entities.push({ uid: { type: 'DiplomaBatch', id: b.id }, attrs: { tenant: ref('Tenant', b.tenant), issuer: ref('Issuer', input.issuer.id), preparedBy: ref('Officer', b.preparedBy) }, parents: [] });
      resource = { type: 'DiplomaBatch', id: b.id };
    } else if (input.action === 'diploma:revoke') {
      const d = input.diploma;
      if (!d) return { allowed: false, policies: [], errors: ['a revocation names the diploma'] };
      entities.push({ uid: { type: 'IssuedDiploma', id: d.id }, attrs: { tenant: ref('Tenant', d.tenant), issuer: ref('Issuer', input.issuer.id) }, parents: [] });
      resource = { type: 'IssuedDiploma', id: d.id };
    } else {
      resource = { type: 'Issuer', id: input.issuer.id };
    }
    return this.decide({ principal: { type: 'Officer', id: s.id }, action: input.action, resource, context: { assigneeIsMember: false }, entities });
  }

  /** A resource that belongs to one office of one institution: its facts, the staff member's, and the decision. */
  private officeScoped(action: string, s: StaffFacts, type: 'Appointment' | 'OfficeCalendar' | 'OfficeFigures' | 'CasePayment', r: { id: string; tenant: string; office: string; officeTenant: string },
    requestedBy?: string): Decision {
    const tenants = new Set([s.tenant, r.tenant, r.officeTenant, '-']);
    const entities: EntityJson[] = [...tenants].map((t) => ({ uid: { type: 'Tenant', id: t }, attrs: {}, parents: [] }));
    // Only the resource's office needs its facts; the caller's other offices matter by identity alone.
    for (const id of new Set([r.office, ...s.memberOf, ...s.supervises])) {
      entities.push({ uid: { type: 'Office', id }, attrs: { tenant: ref('Tenant', id === r.office ? r.officeTenant : '-'), jurisdictions: [] }, parents: [] });
    }
    entities.push({ uid: { type: 'Officer', id: s.id }, attrs: {
      tenant: ref('Tenant', s.tenant), memberOf: s.memberOf.map((u) => ref('Office', u)), supervises: s.supervises.map((u) => ref('Office', u)), actors: s.actors,
    }, parents: [] });
    entities.push({ uid: { type, id: r.id }, attrs: { tenant: ref('Tenant', r.tenant), office: ref('Office', r.office) }, parents: [] });
    // Someone else named in the context is known by identity only (no office, no role).
    if (requestedBy !== undefined && requestedBy !== s.id) {
      entities.push({ uid: { type: 'Officer', id: requestedBy }, attrs: { tenant: ref('Tenant', '-'), memberOf: [], supervises: [], actors: [] }, parents: [] });
    }
    const context = requestedBy === undefined ? { assigneeIsMember: false } : { assigneeIsMember: false, requestedBy: ref('Officer', requestedBy) };
    return this.decide({ principal: { type: 'Officer', id: s.id }, action, resource: { type, id: r.id }, context, entities });
  }
}

export const EDUCATION_ACTIONS = ['diploma:prepare', 'diploma:view', 'diploma:approve', 'diploma:revoke'] as const;
export type EducationAction = typeof EDUCATION_ACTIONS[number];
/** The realm roles that make a member of staff an actor of an education issuer (PROPOSED, Q9-3). */
export const EDUCATION_ROLES = ['diploma-officer', 'diploma-approver'] as const;
export const SERVICE_CASE_ACTIONS = ['servicecase:view', 'servicecase:act', 'servicecase:validate', 'servicecase:claim', 'servicecase:assign'] as const;
export type ServiceCaseAction = typeof SERVICE_CASE_ACTIONS[number];
export interface StaffFacts { id: string; tenant: string; memberOf: string[]; supervises: string[]; actors: string[] }
export interface ServiceCaseFacts { id: string; tenant: string; office: string; jurisdiction: string; assignee: string | null }
export interface OfficeFacts { id: string; tenant: string; jurisdictions: string[] }
export const APPOINTMENT_ACTIONS = ['appointment:view', 'appointment:manage', 'calendar:configure'] as const;
export type AppointmentAction = typeof APPOINTMENT_ACTIONS[number];
export const FIGURES_ACTIONS = ['figures:view', 'figures:workload'] as const;
export type FiguresAction = typeof FIGURES_ACTIONS[number];
export const PAYMENT_ACTIONS = ['payment:view', 'payment:refund', 'payment:refund-approve'] as const;
export type PaymentAction = typeof PAYMENT_ACTIONS[number];
/** Week 5 (P8-D4): the institution's reconciliation with the provider. */
export const RECONCILIATION_ACTIONS = ['reconciliation:view', 'reconciliation:run'] as const;
export type ReconciliationAction = typeof RECONCILIATION_ACTIONS[number];
/** Week 6 (P8-SEC4): the institution's payment alerts. */
export const PAYMENT_ALERT_ACTIONS = ['payment-alerts:view'] as const;
export type PaymentAlertAction = typeof PAYMENT_ALERT_ACTIONS[number];
/** Everything done with an institution's payments as a whole (a PaymentLedger). */
export const LEDGER_ACTIONS = [...RECONCILIATION_ACTIONS, ...PAYMENT_ALERT_ACTIONS] as const;
export type LedgerAction = typeof LEDGER_ACTIONS[number];

// ---- Health (Phase 7, Tier T0). Loaded only by the health-bridge: PolicyEngine.loadHealth(). ----

/** The FHIR resource types a consent can grant (P7-F1). The emergency dataset (P7-F3, Q7-5) is the same list for now. */
export const HEALTH_RESOURCE_TYPES = ['AllergyIntolerance', 'MedicationRequest', 'MedicationStatement', 'Condition'] as const;
export type HealthResourceType = typeof HEALTH_RESOURCE_TYPES[number];
export const HEALTH_READ_ACTIONS = ['health:read', 'health:write', 'health:export'] as const;
export type HealthReadAction = typeof HEALTH_READ_ACTIONS[number];
export interface PractitionerFacts { id: string; clinic: string; licenceActive: boolean; roles: string[] }
export interface GrantFacts { id: string; patient: string; practitioner: string; resourceTypes: string[]; purpose: string; active: boolean }
export interface BreakGlassFacts { id: string; patient: string; practitioner: string; resourceTypes: string[]; active: boolean }

export class HealthPolicyEngine {
  private constructor(private readonly engine: PolicyEngine) {}

  /** The health policies and schema only (health.cedar, health.cedarschema), validated in strict mode. */
  static load(dir: string = POLICY_DIR): HealthPolicyEngine {
    return new HealthPolicyEngine(PolicyEngine.load(dir, {
      policies: readFileSync(join(dir, 'health.cedar'), 'utf8'),
      schema: readFileSync(join(dir, 'health.cedarschema'), 'utf8'),
    }));
  }

  get cedarVersion(): string { return this.engine.cedarVersion; }

  private practitioner(p: PractitionerFacts): EntityJson[] {
    return [
      { uid: { type: 'Clinic', id: p.clinic }, attrs: {}, parents: [] },
      { uid: { type: 'Practitioner', id: p.id }, attrs: { clinic: ref('Clinic', p.clinic), licenceActive: p.licenceActive, roles: p.roles }, parents: [] },
    ];
  }

  /** Someone the facts name who is not the caller: known by identity only (no licence, no role). */
  private other(id: string, known: Set<string>): EntityJson[] {
    if (known.has(id)) return [];
    known.add(id);
    return [{ uid: { type: 'Practitioner', id }, attrs: { clinic: ref('Clinic', '-'), licenceActive: false, roles: [] }, parents: [] }];
  }

  /**
   * May this clinician read (write, export) this resource type of this patient, for this purpose, under this consent or
   * this emergency access (P7-C4)? The caller gives the facts as the database holds them now.
   */
  readDecision(input: { action: HealthReadAction; practitioner: PractitionerFacts; patient: string; resourceType: string; purpose: string; grant?: GrantFacts; breakGlass?: BreakGlassFacts }): Decision {
    if (!HEALTH_READ_ACTIONS.includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const known = new Set([input.practitioner.id]);
    const entities: EntityJson[] = [...this.practitioner(input.practitioner), { uid: { type: 'Clinic', id: '-' }, attrs: {}, parents: [] }];
    const patients = new Set([input.patient, ...(input.grant ? [input.grant.patient] : []), ...(input.breakGlass ? [input.breakGlass.patient] : [])]);
    for (const p of patients) entities.push({ uid: { type: 'Patient', id: p }, attrs: {}, parents: [] });
    const context: Record<string, unknown> = { purpose: input.purpose };
    if (input.grant) {
      const g = input.grant;
      entities.push(...this.other(g.practitioner, known));
      entities.push({ uid: { type: 'Grant', id: g.id }, attrs: { patient: ref('Patient', g.patient), practitioner: ref('Practitioner', g.practitioner), resourceTypes: g.resourceTypes, purpose: g.purpose, active: g.active }, parents: [] });
      context.grant = ref('Grant', g.id);
    }
    if (input.breakGlass) {
      const b = input.breakGlass;
      entities.push(...this.other(b.practitioner, known));
      entities.push({ uid: { type: 'BreakGlass', id: b.id }, attrs: { patient: ref('Patient', b.patient), practitioner: ref('Practitioner', b.practitioner), resourceTypes: b.resourceTypes, active: b.active }, parents: [] });
      context.breakGlass = ref('BreakGlass', b.id);
    }
    entities.push({ uid: { type: 'HealthRecord', id: 'record' }, attrs: { patient: ref('Patient', input.patient), resourceType: input.resourceType }, parents: [] });
    return this.engine.decide({ principal: { type: 'Practitioner', id: input.practitioner.id }, action: input.action, resource: { type: 'HealthRecord', id: 'record' }, context, entities });
  }

  /** May this clinician open an emergency access to this patient (P7-D4)? */
  breakGlassDecision(input: { practitioner: PractitionerFacts; patient: string; justificationGiven: boolean }): Decision {
    const entities: EntityJson[] = [...this.practitioner(input.practitioner), { uid: { type: 'Patient', id: input.patient }, attrs: {}, parents: [] }];
    return this.engine.decide({ principal: { type: 'Practitioner', id: input.practitioner.id }, action: 'health:break-glass', resource: { type: 'Patient', id: input.patient },
      context: { justificationGiven: input.justificationGiven }, entities });
  }

  /** May this citizen manage the consents of, or read the access log of, this patient? */
  citizenDecision(input: { action: 'consent:manage' | 'accesslog:read'; citizen: string; linkedPatient: string | null; patient: string; actingUnderMandate: boolean }): Decision {
    if (!['consent:manage', 'accesslog:read'].includes(input.action)) return { allowed: false, policies: [], errors: [`unknown action ${input.action}`] };
    const patients = new Set([input.patient, ...(input.linkedPatient ? [input.linkedPatient] : [])]);
    const entities: EntityJson[] = [...patients].map((p) => ({ uid: { type: 'Patient', id: p }, attrs: {}, parents: [] }));
    entities.push({ uid: { type: 'Citizen', id: input.citizen }, attrs: input.linkedPatient ? { patient: ref('Patient', input.linkedPatient) } : {}, parents: [] });
    return this.engine.decide({ principal: { type: 'Citizen', id: input.citizen }, action: input.action, resource: { type: 'Patient', id: input.patient },
      context: { actingUnderMandate: input.actingUnderMandate }, entities });
  }

  /** May this member of staff review emergency accesses (P7-SEC2)? */
  reviewDecision(input: { supervisor: string; roles: string[] }): Decision {
    return this.engine.decide({ principal: { type: 'Supervisor', id: input.supervisor }, action: 'breakglass:review', resource: { type: 'BreakGlassEvent', id: 'event' },
      context: { actingUnderMandate: false }, entities: [
        { uid: { type: 'Supervisor', id: input.supervisor }, attrs: { roles: input.roles }, parents: [] },
        { uid: { type: 'BreakGlassEvent', id: 'event' }, attrs: {}, parents: [] },
      ] });
  }
}
