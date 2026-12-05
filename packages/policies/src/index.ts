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

const POLICY_DIR = join(__dirname, '..', 'policies');
const ref = (type: string, id: string) => ({ __entity: { type, id } });

export class PolicyEngine {
  private constructor(private readonly id: string, readonly cedarVersion: string) {}

  /** Loads, validates (strict) and pre-parses the policies; throws if anything does not validate. */
  static load(dir: string = POLICY_DIR, overrides: { policies?: string; schema?: string } = {}): PolicyEngine {
    const policies = overrides.policies ?? ['platform.cedar', 'mandates.cedar', 'workspace.cedar'].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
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

  /** A resource that belongs to one office of one institution: its facts, the staff member's, and the decision. */
  private officeScoped(action: string, s: StaffFacts, type: 'Appointment' | 'OfficeCalendar' | 'OfficeFigures', r: { id: string; tenant: string; office: string; officeTenant: string }): Decision {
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
    return this.decide({ principal: { type: 'Officer', id: s.id }, action, resource: { type, id: r.id }, context: { assigneeIsMember: false }, entities });
  }
}

export const SERVICE_CASE_ACTIONS = ['servicecase:view', 'servicecase:act', 'servicecase:validate', 'servicecase:claim', 'servicecase:assign'] as const;
export type ServiceCaseAction = typeof SERVICE_CASE_ACTIONS[number];
export interface StaffFacts { id: string; tenant: string; memberOf: string[]; supervises: string[]; actors: string[] }
export interface ServiceCaseFacts { id: string; tenant: string; office: string; jurisdiction: string; assignee: string | null }
export interface OfficeFacts { id: string; tenant: string; jurisdictions: string[] }
export const APPOINTMENT_ACTIONS = ['appointment:view', 'appointment:manage', 'calendar:configure'] as const;
export type AppointmentAction = typeof APPOINTMENT_ACTIONS[number];
export const FIGURES_ACTIONS = ['figures:view', 'figures:workload'] as const;
export type FiguresAction = typeof FIGURES_ACTIONS[number];
