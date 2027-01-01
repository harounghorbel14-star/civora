import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { type AppointmentAction, type EntityJson, type FiguresAction, HealthPolicyEngine, type HealthReadAction, MANDATE_ACTIONS, type MandateFacts, type OfficeFacts, type PaymentAction, PolicyEngine, type ReconciliationAction, type DraftAction, type ServiceCaseAction } from './index';

const dir = join(__dirname, '..');
const read = (p: string) => readFileSync(join(dir, p), 'utf8');
const json = (p: string) => JSON.parse(read(p));
const engine = PolicyEngine.load();

/** The spike's decision table (spikes/policy-engine/cases.json), evaluated as the core will evaluate it. */
function platformCases(e: PolicyEngine) {
  const t = json('cases/platform.json');
  const ref = (type: string, id: string) => ({ __entity: { type, id } });
  const ents = new Map<string, EntityJson>();
  const add = (x: EntityJson) => ents.set(`${x.uid.type}::${x.uid.id}`, x);
  for (const p of Object.values<Record<string, unknown>>(t.principals)) {
    add({ uid: { type: 'Tenant', id: String(p.tenant) }, attrs: {}, parents: [] });
    if (p.type === 'User') add({ uid: { type: 'User', id: String(p.id) }, attrs: { tenant: ref('Tenant', String(p.tenant)), roles: p.roles, unit: p.unit }, parents: [] });
    else add({ uid: { type: 'Customer', id: String(p.id) }, attrs: { tenant: ref('Tenant', String(p.tenant)) }, parents: [] });
  }
  for (const r of Object.values<Record<string, unknown>>(t.resources)) {
    add({ uid: { type: 'Tenant', id: String(r.tenant) }, attrs: {}, parents: [] });
    if (r.type === 'Case') add({ uid: { type: 'Case', id: String(r.id) }, attrs: { tenant: ref('Tenant', String(r.tenant)), unit: r.unit, customer: ref('Customer', String(r.customer)), dataTier: r.dataTier }, parents: [] });
    else add({ uid: { type: 'RulePackActivation', id: String(r.id) }, attrs: { tenant: ref('Tenant', String(r.tenant)) }, parents: [] });
  }
  return (t.cases as Record<string, unknown>[]).map((c) => {
    const p = t.principals[String(c.p)];
    const r = t.resources[String(c.r)];
    const d = e.decide({ principal: { type: p.type, id: p.id }, action: String(c.a), resource: { type: r.type, id: r.id }, context: { ...t.defaultContext, ...(c.ctx as object) }, entities: [...ents.values()] });
    return { id: String(c.id), expect: c.expect, got: d.allowed ? 'allow' : 'deny', d };
  });
}

function mandateCases(e: PolicyEngine) {
  const t = json('cases/mandates.json');
  return (t.cases as { id: string; p: string; a: string; r: string; under?: string; expect: string }[]).map((c) => {
    const rec = t.records[c.r];
    const m = c.under ? ({ id: c.under, ...t.mandates[c.under] } as MandateFacts) : undefined;
    const d = e.mandateDecision({ actor: c.p, action: c.a, owner: rec.owner, recordDomain: rec.domain, mandate: m });
    return { id: c.id, expect: c.expect, got: d.allowed ? 'allow' : 'deny', d };
  });
}

function workspaceCases(e: PolicyEngine) {
  const t = json('cases/workspace.json');
  const offices = Object.values(t.offices) as OfficeFacts[];
  return (t.decisions as { id: string; s: string; a: string; c: string; assigneeIsMember?: boolean; expect: string }[]).map((x) => {
    const d = e.serviceCaseDecision({ action: x.a as ServiceCaseAction, staff: t.staff[x.s], case: t.cases[x.c], offices, assigneeIsMember: x.assigneeIsMember });
    return { id: x.id, expect: x.expect, got: d.allowed ? 'allow' : 'deny', d };
  });
}

/** Phase 10 work package 12 (ADR-026): agents, and the officers who ask for and review their drafts. */
function agentCases(e: PolicyEngine) {
  const t = json('cases/agents.json');
  const offices = Object.values(t.offices) as OfficeFacts[];
  return (t.decisions as { id: string; by: string; action: DraftAction; request: string; expect: string; why: string }[]).map((x) => {
    const d = e.draftDecision({ action: x.action, by: x.by.startsWith('agent:') ? { agent: t.agents[x.by] } : { staff: t.staff[x.by] }, request: t.requests[x.request], offices });
    return { id: x.id, action: x.action, by: x.by, expect: x.expect, got: d.allowed ? 'allow' : 'deny', why: x.why, d };
  });
}

describe('Cedar policies (ADR-006)', () => {
  it('AI agents (ADR-026, P10-WAI): every decision as expected, without evaluation errors; an agent never decides, asks or reviews', () => {
    const rows = agentCases(engine);
    assert.equal(rows.length, 36);
    for (const r of rows) {
      assert.equal(r.got, r.expect, `${r.id} (${r.why}): ${JSON.stringify(r.d)}`);
      assert.deepEqual(r.d.errors, [], r.id);
    }
  });

  it('AI agents, negative controls: each rule weakened flips a case; the forbids hold against a mistaken broad permit', () => {
    const files = ['platform.cedar', 'mandates.cedar', 'workspace.cedar', 'education.cedar', 'agents.cedar'].map((f) => read(`policies/${f}`)).join('\n');
    const without = (id: string) => (s: string) => { const out = s.replace(new RegExp(`@id\\("${id}"\\)[\\s\\S]*?;\\n`), ''); assert.notEqual(out, s, id); return out; };
    const drop = (text: string) => (s: string) => { assert.ok(s.includes(text), text); return s.replace(text, ''); };
    const mistake = '\npermit (principal is Agent, action, resource);';
    const flipped = (s: string) => agentCases(PolicyEngine.load(undefined, { policies: s })).filter((r) => r.got !== r.expect).map((r) => `${r.by} ${r.action} ${r.why}`);
    for (const [change, expected] of [
      [drop(' && context.open'), /request is closed/], [drop('resource.agent == principal &&'), /another agent/], [drop('resource has assignee && resource.assignee == resource.requestedBy &&'), /colleague's/],
      [drop('&&\n  resource.requestedBy.memberOf.contains(resource.office)'), /left the office/], [without('FAG3-agent-tenant-and-switch'), /kill switch/],
    ] as const) assert.match(flipped(change(files)).join('\n'), expected);
    // With a mistaken permit for everything, an agent still cannot touch a case, ask, review, cross an institution or
    // work with the switch off; without the forbid, it can.
    const held = flipped(files + mistake).join('\n');
    assert.doesNotMatch(held, /servicecase:|draft:request|draft:review|kill switch|another institution/);
    assert.match(flipped(without('FAG1-agents-never-decide')(files) + mistake).join('\n'), /servicecase:act/);
    assert.match(flipped(without('FAG2-agents-never-review')(files) + mistake).join('\n'), /draft:review/);
  });

  it('Workspace rules (P6-SEC2, P6-SEC3): 24 decisions on offices, jurisdictions and assignment, without evaluation errors', () => {
    const rows = workspaceCases(engine);
    assert.equal(rows.length, 24);
    for (const r of rows) {
      assert.equal(r.got, r.expect, `${r.id}: ${JSON.stringify(r.d)}`);
      assert.deepEqual(r.d.errors, [], r.id);
    }
    assert.equal(engine.serviceCaseDecision({ action: 'servicecase:delete' as ServiceCaseAction, staff: json('cases/workspace.json').staff.supNord,
      case: json('cases/workspace.json').cases.unassigned, offices: [] }).allowed, false);
  });

  it('all policies pass strict schema validation (load throws otherwise)', () => {
    assert.match(engine.cedarVersion, /^4\./);
  });

  it('platform rules: the spike\'s 24 decision cases (Workspace RF, break-glass, tenant isolation, Tier T0)', () => {
    const rows = platformCases(engine);
    assert.equal(rows.length, 24);
    for (const r of rows) assert.equal(r.got, r.expect, `${r.id}: ${JSON.stringify(r.d)}`);
  });

  it('mandate rules (P3-T4): 20 decision cases, every one as expected and without evaluation errors', () => {
    const rows = mandateCases(engine);
    assert.equal(rows.length, 20);
    for (const r of rows) {
      assert.equal(r.got, r.expect, `${r.id}: ${JSON.stringify(r.d)}`);
      assert.deepEqual(r.d.errors, [], r.id);
    }
  });

  it('every mandate action exists in the schema and is denied without any relation', () => {
    for (const a of MANDATE_ACTIONS) {
      const d = engine.mandateDecision({ actor: 'x', action: a, owner: 'y' });
      assert.equal(d.allowed, false, a);
      assert.deepEqual(d.errors, [], a);
    }
    assert.equal(engine.mandateDecision({ actor: 'x', action: 'cases:delete', owner: 'x' }).allowed, false, 'unknown action');
  });

  // Negative controls: each weakened policy set must flip at least one case, or the cases do not test that rule.
  const base = read('policies/platform.cedar') + '\n' + read('policies/mandates.cedar');
  // For a forbid rule, a mistaken future permit is added: with the forbid in place the case must still be denied
  // (checked separately below); without it, the case flips.
  const mistakenIdentityPermit = '\npermit (principal is Person, action == Action::"identity:manage", resource is PersonalRecord) when { context has actingUnder };';
  const mistakenSupervisorPermit = '\npermit (principal is User, action == Action::"case:read", resource is Case) when { principal.roles.contains("supervisor") };';
  const weakened: [string, (s: string) => string, string][] = [
    ['identity delegated (F3 removed, a mistaken permit added)', (s) => s.replace(/@id\("F3-never-delegated"\)[\s\S]*?\};/, '') + mistakenIdentityPermit, 'M15'],
    ['inactive mandates accepted', (s) => s.replaceAll('context.actingUnder.active &&', ''), 'M12'],
    ['any agent accepted', (s) => s.replaceAll('context.actingUnder.agent == principal &&', ''), 'M13'],
    ['owner not checked', (s) => s.replaceAll('context.actingUnder.principal == resource.owner &&', ''), 'M11'],
    ['domain not checked', (s) => s.replace(/(@id\("M2-mandate-cases-read"\)[\s\S]*?)resource\.domain == "cases" &&/, '$1'), 'M10'],
    ['read covers submit', (s) => s.replace(/(@id\("M2-mandate-cases-submit"\)[\s\S]*?containsAny\(\[)/, '$1"cases:read", '), 'M05'],
    ['own rules apply while acting', (s) => s.replace(/(@id\("M1-own-cases"\)[\s\S]*?) && !\(context has actingUnder\)/, '$1'), 'M14'],
    ['tenant isolation removed (F1, a mistaken cross-tenant permit added)', (s) => s.replace(/@id\("F1-tenant-isolation"\)[\s\S]*?\};/, '') + mistakenSupervisorPermit, 'C05'],
  ];
  it('forbid rules hold against mistaken permits: F1 keeps tenants apart, F3 keeps identity undelegated', () => {
    const weak = PolicyEngine.load(undefined, { policies: base + mistakenIdentityPermit + mistakenSupervisorPermit });
    const rows = [...platformCases(weak), ...mandateCases(weak)];
    for (const id of ['C05', 'M15', 'M16']) assert.equal(rows.find((r) => r.id === id)!.got, 'deny', id);
  });
  for (const [name, mutate, flips] of weakened) {
    it(`negative control rejected: ${name} (case ${flips} flips)`, () => {
      const policies = mutate(base);
      assert.notEqual(policies, base, 'the mutation changed nothing');
      const weak = PolicyEngine.load(undefined, { policies });
      const rows = [...platformCases(weak), ...mandateCases(weak)];
      const row = rows.find((r) => r.id === flips)!;
      assert.notEqual(row.got, row.expect, `${flips} should flip under "${name}"`);
    });
  }

  it('appointment rules (Phase 6 week 5): who sees and manages an office\'s appointments and sets its calendar; nothing crosses institutions', () => {
    const T = 'tenant-a';
    const north = 'office-north';
    const south = 'office-south';
    const staff = {
      officer: { id: 'p-officer', tenant: T, memberOf: [north], supervises: [], actors: ['officer'] },
      viewer: { id: 'p-viewer', tenant: T, memberOf: [north], supervises: [], actors: [] },
      supervisor: { id: 'p-sup', tenant: T, memberOf: [north], supervises: [north], actors: ['supervisor'] },
      southOfficer: { id: 'p-south', tenant: T, memberOf: [south], supervises: [], actors: ['officer'] },
      otherTenant: { id: 'p-b', tenant: 'tenant-b', memberOf: [north], supervises: [north], actors: ['officer', 'supervisor'] },
    };
    const appt = { id: 'a1', tenant: T, office: north, officeTenant: T };
    const rows: [keyof typeof staff, AppointmentAction, typeof appt, boolean][] = [
      ['officer', 'appointment:view', appt, true],
      ['officer', 'appointment:manage', appt, true],
      ['officer', 'calendar:configure', appt, false],
      ['viewer', 'appointment:view', appt, true],
      ['viewer', 'appointment:manage', appt, false],
      ['supervisor', 'appointment:manage', appt, true],
      ['supervisor', 'calendar:configure', appt, true],
      ['southOfficer', 'appointment:view', appt, false],
      ['southOfficer', 'appointment:manage', appt, false],
      ['otherTenant', 'appointment:view', appt, false],
      ['otherTenant', 'calendar:configure', appt, false],
      ['officer', 'appointment:view', { ...appt, officeTenant: 'tenant-b' }, false],
      ['supervisor', 'calendar:configure', { ...appt, tenant: 'tenant-b' }, false],
    ];
    for (const [who, action, resource, expected] of rows) {
      const d = engine.appointmentDecision({ action, staff: staff[who], resource });
      assert.equal(d.allowed, expected, `${who} ${action} ${JSON.stringify(resource)}`);
      assert.deepEqual(d.errors, []);
    }
    assert.equal(engine.appointmentDecision({ action: 'appointment:delete' as AppointmentAction, staff: staff.supervisor, resource: appt }).allowed, false, 'unknown action');
    // Negative control: without FWA1, a mistaken permit lets another institution's staff in.
    const all = ['platform.cedar', 'mandates.cedar', 'workspace.cedar'].map((f) => read(`policies/${f}`)).join('\n');
    const mistaken = '\npermit (principal is Officer, action == Action::"appointment:view", resource is Appointment);';
    const guarded = PolicyEngine.load(undefined, { policies: all + mistaken });
    assert.equal(guarded.appointmentDecision({ action: 'appointment:view', staff: staff.otherTenant, resource: appt }).allowed, false, 'FWA1 holds');
    const weak = PolicyEngine.load(undefined, { policies: all.replace(/@id\("FWA1-appointment-tenant-isolation"\)[\s\S]*?\};/, '') + mistaken });
    assert.equal(weak.appointmentDecision({ action: 'appointment:view', staff: staff.otherTenant, resource: appt }).allowed, true, 'the control flips without FWA1');
  });

  it('office figures (Phase 6 weeks 7-8, P6-F9): the offices whose cases one sees; the work per officer for supervisors only', () => {
    const T = 'tenant-a';
    const north = 'office-north';
    const south = 'office-south';
    const staff = {
      officer: { id: 'p-officer', tenant: T, memberOf: [north], supervises: [], actors: ['officer'] },
      viewer: { id: 'p-viewer', tenant: T, memberOf: [north], supervises: [], actors: [] },
      supervisor: { id: 'p-sup', tenant: T, memberOf: [north], supervises: [north], actors: ['supervisor'] },
      // Supervises the office as a unit role but has no supervisor realm role: sees the figures, not the work per officer.
      unitOnly: { id: 'p-unit', tenant: T, memberOf: [north], supervises: [north], actors: ['officer'] },
      southOfficer: { id: 'p-south', tenant: T, memberOf: [south], supervises: [], actors: ['officer'] },
      otherTenant: { id: 'p-b', tenant: 'tenant-b', memberOf: [north], supervises: [north], actors: ['officer', 'supervisor'] },
    };
    const office = { id: north, tenant: T };
    const rows: [keyof typeof staff, FiguresAction, typeof office, boolean][] = [
      ['officer', 'figures:view', office, true],
      ['officer', 'figures:workload', office, false],
      ['viewer', 'figures:view', office, true],
      ['supervisor', 'figures:view', office, true],
      ['supervisor', 'figures:workload', office, true],
      ['unitOnly', 'figures:workload', office, false],
      ['southOfficer', 'figures:view', office, false],
      ['otherTenant', 'figures:view', office, false],
      ['otherTenant', 'figures:workload', office, false],
      ['supervisor', 'figures:view', { id: north, tenant: 'tenant-b' }, false],
    ];
    for (const [who, action, o, expected] of rows) {
      const d = engine.figuresDecision({ action, staff: staff[who], office: o });
      assert.equal(d.allowed, expected, `${who} ${action} ${JSON.stringify(o)}`);
      assert.deepEqual(d.errors, []);
    }
    assert.equal(engine.figuresDecision({ action: 'figures:export' as FiguresAction, staff: staff.supervisor, office }).allowed, false, 'unknown action');
    // Negative control: without FWD1, a mistaken permit lets another institution's staff in.
    const all = ['platform.cedar', 'mandates.cedar', 'workspace.cedar'].map((f) => read(`policies/${f}`)).join('\n');
    const mistaken = '\npermit (principal is Officer, action == Action::"figures:view", resource is OfficeFigures);';
    const guarded = PolicyEngine.load(undefined, { policies: all + mistaken });
    assert.equal(guarded.figuresDecision({ action: 'figures:view', staff: staff.otherTenant, office }).allowed, false, 'FWD1 holds');
    const weak = PolicyEngine.load(undefined, { policies: all.replace(/@id\("FWD1-figures-tenant-isolation"\)[\s\S]*?\};/, '') + mistaken });
    assert.equal(weak.figuresDecision({ action: 'figures:view', staff: staff.otherTenant, office }).allowed, true, 'the control flips without FWD1');
  });

  it('payments of a case (Phase 8 week 3, P8-F1): the staff who see the case\'s office; nothing across institutions', () => {
    const T = 'tenant-a';
    const north = 'office-north';
    const south = 'office-south';
    const staff = {
      officer: { id: 'p-officer', tenant: T, memberOf: [north], supervises: [], actors: ['officer'] },
      // A member of the office without a case role sees its cases (W1), so their payments too.
      viewer: { id: 'p-viewer', tenant: T, memberOf: [north], supervises: [], actors: [] },
      supervisor: { id: 'p-sup', tenant: T, memberOf: [], supervises: [north], actors: ['supervisor'] },
      southOfficer: { id: 'p-south', tenant: T, memberOf: [south], supervises: [], actors: ['officer'] },
      otherTenant: { id: 'p-b', tenant: 'tenant-b', memberOf: [north], supervises: [north], actors: ['officer', 'supervisor'] },
    };
    const kase = { id: 'c1', tenant: T, office: north, officeTenant: T };
    const rows: [keyof typeof staff, typeof kase, boolean][] = [
      ['officer', kase, true],
      ['viewer', kase, true],
      ['supervisor', kase, true],
      ['southOfficer', kase, false],
      ['otherTenant', kase, false],
      // The office belongs to another institution than the case: refused even for its own staff.
      ['officer', { ...kase, officeTenant: 'tenant-b' }, false],
      ['supervisor', { ...kase, tenant: 'tenant-b' }, false],
    ];
    for (const [who, c, expected] of rows) {
      const d = engine.paymentDecision({ action: 'payment:view', staff: staff[who], case: c });
      assert.equal(d.allowed, expected, `${who} ${JSON.stringify(c)}`);
      assert.deepEqual(d.errors, []);
    }
    assert.equal(engine.paymentDecision({ action: 'payment:pay' as PaymentAction, staff: staff.supervisor, case: kase }).allowed, false, 'unknown action');
    // The other Workspace actions do not reach a case's payments.
    assert.equal(engine.appointmentDecision({ action: 'appointment:view', staff: staff.southOfficer, resource: kase }).allowed, false);
    // Negative control: without FWP1, a mistaken permit lets another institution's staff in.
    const all = ['platform.cedar', 'mandates.cedar', 'workspace.cedar'].map((f) => read(`policies/${f}`)).join('\n');
    const mistaken = '\npermit (principal is Officer, action == Action::"payment:view", resource is CasePayment);';
    const guarded = PolicyEngine.load(undefined, { policies: all + mistaken });
    assert.equal(guarded.paymentDecision({ action: 'payment:view', staff: staff.otherTenant, case: kase }).allowed, false, 'FWP1 holds');
    const weak = PolicyEngine.load(undefined, { policies: all.replace(/@id\("FWP1-payment-tenant-isolation"\)[\s\S]*?\};/, '') + mistaken });
    assert.equal(weak.paymentDecision({ action: 'payment:view', staff: staff.otherTenant, case: kase }).allowed, true, 'the control flips without FWP1');
  });

  it('refunds (Phase 8 week 4, P8-F3; proposed defaults pending Q8-5): supervisors of the office ask; another one approves', () => {
    const T = 'tenant-a';
    const north = 'office-north';
    const staff = {
      officer: { id: 'p-officer', tenant: T, memberOf: [north], supervises: [], actors: ['officer'] },
      supervisor: { id: 'p-sup', tenant: T, memberOf: [], supervises: [north], actors: ['supervisor'] },
      second: { id: 'p-sup-2', tenant: T, memberOf: [north], supervises: [north], actors: ['supervisor'] },
      // Supervisor by role but of no office of this case; and a supervisor of another institution.
      elsewhere: { id: 'p-sup-south', tenant: T, memberOf: [], supervises: ['office-south'], actors: ['supervisor'] },
      otherTenant: { id: 'p-b', tenant: 'tenant-b', memberOf: [north], supervises: [north], actors: ['officer', 'supervisor'] },
      // Supervises the office in the unit tree, without the supervisor role.
      noRole: { id: 'p-norole', tenant: T, memberOf: [north], supervises: [north], actors: ['officer'] },
    };
    const kase = { id: 'c1', tenant: T, office: north, officeTenant: T };
    const ask = (who: keyof typeof staff) => engine.paymentDecision({ action: 'payment:refund', staff: staff[who], case: kase });
    assert.equal(ask('supervisor').allowed, true);
    assert.equal(ask('second').allowed, true);
    for (const who of ['officer', 'elsewhere', 'otherTenant', 'noRole'] as const) assert.equal(ask(who).allowed, false, who);
    const approve = (who: keyof typeof staff, requestedBy: string, c = kase) =>
      engine.paymentDecision({ action: 'payment:refund-approve', staff: staff[who], case: c, requestedBy });
    assert.equal(approve('second', 'p-sup').allowed, true, 'another supervisor of the office');
    assert.deepEqual(approve('second', 'p-sup').errors, []);
    assert.equal(approve('supervisor', 'p-sup').allowed, false, 'FWP2: not one\'s own refund');
    assert.equal(approve('supervisor', 'p-sup-2').allowed, true, 'the same supervisor approves another\'s refund');
    assert.equal(approve('officer', 'p-sup').allowed, false);
    assert.equal(approve('elsewhere', 'p-sup').allowed, false);
    assert.equal(approve('otherTenant', 'p-sup').allowed, false);
    assert.equal(approve('second', 'p-sup', { ...kase, officeTenant: 'tenant-b' }).allowed, false, 'FWP1 holds for refunds');
    // The requester is given for an approval, and only for it.
    assert.equal(engine.paymentDecision({ action: 'payment:refund-approve', staff: staff.second, case: kase }).allowed, false);
    assert.equal(engine.paymentDecision({ action: 'payment:refund', staff: staff.supervisor, case: kase, requestedBy: 'p-sup' }).allowed, false);
    assert.equal(engine.paymentDecision({ action: 'payment:view', staff: staff.supervisor, case: kase, requestedBy: 'p-x' }).allowed, false);
    // Negative control: without FWP2, the same supervisor approves their own refund.
    const all = ['platform.cedar', 'mandates.cedar', 'workspace.cedar'].map((f) => read(`policies/${f}`)).join('\n');
    const weak = PolicyEngine.load(undefined, { policies: all.replace(/@id\("FWP2-refund-four-eyes"\)[\s\S]*?\};/, '') });
    assert.equal(weak.paymentDecision({ action: 'payment:refund-approve', staff: staff.supervisor, case: kase, requestedBy: 'p-sup' }).allowed, true,
      'the control flips without FWP2');
  });

  it('reconciliation (Phase 8 week 5, P8-D4): the institution\'s finance staff only; nothing across institutions', () => {
    const T = 'tenant-a';
    const staff = {
      finance: { id: 'p-fin', tenant: T, memberOf: [], supervises: [], actors: ['finance'] },
      financeOfficer: { id: 'p-fin-2', tenant: T, memberOf: ['office-north'], supervises: [], actors: ['officer', 'finance'] },
      supervisor: { id: 'p-sup', tenant: T, memberOf: ['office-north'], supervises: ['office-north'], actors: ['officer', 'supervisor'] },
      officer: { id: 'p-off', tenant: T, memberOf: ['office-north'], supervises: [], actors: ['officer'] },
      none: { id: 'p-none', tenant: T, memberOf: [], supervises: [], actors: [] },
      otherTenant: { id: 'p-fin-b', tenant: 'tenant-b', memberOf: [], supervises: [], actors: ['finance'] },
    };
    // Week 6 (P8-SEC4): the institution's payment alerts follow the same rule (WP5, FWP3).
    for (const action of ['reconciliation:view', 'reconciliation:run', 'payment-alerts:view'] as const) {
      const ask = (who: keyof typeof staff, tenant = T) => engine.reconciliationDecision({ action, staff: staff[who], tenant });
      assert.equal(ask('finance').allowed, true, `${action}: finance`);
      assert.deepEqual(ask('finance').errors, []);
      assert.equal(ask('financeOfficer').allowed, true, `${action}: finance, whatever their office`);
      for (const who of ['supervisor', 'officer', 'none', 'otherTenant'] as const) assert.equal(ask(who).allowed, false, `${action}: ${who}`);
      assert.equal(ask('finance', 'tenant-b').allowed, false, `${action}: another institution's ledger`);
    }
    assert.equal(engine.reconciliationDecision({ action: 'reconciliation:delete' as ReconciliationAction, staff: staff.finance, tenant: T }).allowed, false,
      'unknown action');
    // Negative control: a mistaken broad permit is held back by FWP3; without FWP3 the control flips.
    const all = ['platform.cedar', 'mandates.cedar', 'workspace.cedar'].map((f) => read(`policies/${f}`)).join('\n');
    const mistaken = '\npermit (principal is Officer, action == Action::"reconciliation:view", resource is PaymentLedger);';
    const guarded = PolicyEngine.load(undefined, { policies: all + mistaken });
    assert.equal(guarded.reconciliationDecision({ action: 'reconciliation:view', staff: staff.otherTenant, tenant: T }).allowed, false, 'FWP3 holds');
    const weak = PolicyEngine.load(undefined, { policies: all.replace(/@id\("FWP3-reconciliation-tenant-isolation"\)[\s\S]*?\};/, '') + mistaken });
    assert.equal(weak.reconciliationDecision({ action: 'reconciliation:view', staff: staff.otherTenant, tenant: T }).allowed, true,
      'the control flips without FWP3');
    // The same for payment alerts: a mistaken broad permit is held back by FWP3, and WP5 alone grants them.
    const mistakenAlerts = '\npermit (principal is Officer, action == Action::"payment-alerts:view", resource is PaymentLedger);';
    assert.equal(PolicyEngine.load(undefined, { policies: all + mistakenAlerts })
      .reconciliationDecision({ action: 'payment-alerts:view', staff: staff.otherTenant, tenant: T }).allowed, false, 'FWP3 holds for alerts');
    const noWp5 = PolicyEngine.load(undefined, { policies: all.replace(/@id\("WP5-finance-payment-alerts"\)[\s\S]*?\};/, '') });
    assert.equal(noWp5.reconciliationDecision({ action: 'payment-alerts:view', staff: staff.finance, tenant: T }).allowed, false, 'without WP5, no alerts');
    assert.equal(noWp5.reconciliationDecision({ action: 'reconciliation:view', staff: staff.finance, tenant: T }).allowed, true,
      'WP5 grants alerts only: reconciliation is WP4');
    // The case-level payment rules do not reach the ledger, nor the ledger rule a case's payments.
    const kase = { id: 'c1', tenant: T, office: 'office-north', officeTenant: T };
    assert.equal(engine.paymentDecision({ action: 'payment:view', staff: staff.finance, case: kase }).allowed, false, 'finance alone sees no case');
  });

  it('education issuers (Phase 9 week 5, P9-SEC2; PROPOSED pending Q9-3): officers prepare, another approver approves; nothing crosses institutions', () => {
    const U = 'tenant-university';
    const issuer = { id: 'issuer-sim-university', tenant: U };
    const staff = {
      officer: { id: 'p-officer', tenant: U, actors: ['diploma-officer'] },
      approver: { id: 'p-approver', tenant: U, actors: ['diploma-approver'] },
      both: { id: 'p-both', tenant: U, actors: ['diploma-officer', 'diploma-approver'] },
      noRole: { id: 'p-norole', tenant: U, actors: ['officer', 'supervisor'] },
      // The same roles in another institution (another university, or the cell operator).
      otherTenant: { id: 'p-other', tenant: 'tenant-b', actors: ['diploma-officer', 'diploma-approver'] },
    };
    const on = (who: keyof typeof staff, action: 'diploma:prepare' | 'diploma:view') => engine.educationDecision({ action, staff: staff[who], issuer });
    assert.equal(on('officer', 'diploma:prepare').allowed, true);
    assert.deepEqual(on('officer', 'diploma:prepare').errors, []);
    assert.equal(on('both', 'diploma:prepare').allowed, true);
    for (const who of ['approver', 'noRole', 'otherTenant'] as const) assert.equal(on(who, 'diploma:prepare').allowed, false, `prepare: ${who}`);
    for (const who of ['officer', 'approver', 'both'] as const) assert.equal(on(who, 'diploma:view').allowed, true, `view: ${who}`);
    for (const who of ['noRole', 'otherTenant'] as const) assert.equal(on(who, 'diploma:view').allowed, false, `view: ${who}`);

    const batch = (preparedBy: string, tenant = U) => ({ id: 'batch-1', tenant, preparedBy });
    const approve = (who: keyof typeof staff, preparedBy: string, b = batch(preparedBy)) => engine.educationDecision({ action: 'diploma:approve', staff: staff[who], issuer, batch: b });
    assert.equal(approve('approver', 'p-officer').allowed, true, 'another member of staff approves');
    assert.deepEqual(approve('approver', 'p-officer').errors, []);
    assert.equal(approve('both', 'p-officer').allowed, true);
    assert.equal(approve('both', 'p-both').allowed, false, 'FED1: never the person who prepared it, whatever their roles');
    assert.equal(approve('officer', 'p-both').allowed, false, 'an officer does not approve');
    assert.equal(approve('noRole', 'p-officer').allowed, false);
    assert.equal(approve('otherTenant', 'p-officer').allowed, false, 'another institution\'s approver');
    assert.equal(approve('approver', 'p-officer', batch('p-officer', 'tenant-b')).allowed, false, 'FED2: a batch of another institution');
    assert.equal(engine.educationDecision({ action: 'diploma:approve', staff: staff.approver, issuer: { ...issuer, tenant: 'tenant-b' }, batch: batch('p-officer') }).allowed, false,
      'FED2: a batch whose issuer is another institution\'s');
    assert.equal(engine.educationDecision({ action: 'diploma:approve', staff: staff.approver, issuer }).allowed, false, 'an approval names its batch');

    const revoke = (who: keyof typeof staff, tenant = U) => engine.educationDecision({ action: 'diploma:revoke', staff: staff[who], issuer, diploma: { id: 'd-1', tenant } });
    assert.equal(revoke('approver').allowed, true);
    assert.equal(revoke('both').allowed, true);
    for (const who of ['officer', 'noRole', 'otherTenant'] as const) assert.equal(revoke(who).allowed, false, `revoke: ${who}`);
    assert.equal(revoke('approver', 'tenant-b').allowed, false, 'FED2: another institution\'s diploma');

    // Negative controls: a mistaken permit for everyone is still held back by the forbids.
    const all = ['platform.cedar', 'mandates.cedar', 'workspace.cedar', 'education.cedar'].map((f) => read(`policies/${f}`)).join('\n');
    const mistaken = PolicyEngine.load(undefined, { policies: all + '\npermit (principal is Officer, action == Action::"diploma:approve", resource is DiplomaBatch);' +
      '\npermit (principal is Officer, action == Action::"diploma:prepare", resource is Issuer);' });
    assert.equal(mistaken.educationDecision({ action: 'diploma:approve', staff: staff.both, issuer, batch: batch('p-both') }).allowed, false, 'FED1 holds');
    assert.equal(mistaken.educationDecision({ action: 'diploma:approve', staff: staff.otherTenant, issuer, batch: batch('p-officer') }).allowed, false, 'FED2 holds for batches');
    assert.equal(mistaken.educationDecision({ action: 'diploma:prepare', staff: staff.otherTenant, issuer }).allowed, false, 'FED2 holds for the issuer');
    // ...and without FED1, the same person approves their own batch: the control flips.
    const weak = PolicyEngine.load(undefined, { policies: all.replace(/@id\("FED1-second-person"\)[\s\S]*?\};/, '') });
    assert.equal(weak.educationDecision({ action: 'diploma:approve', staff: staff.both, issuer, batch: batch('p-both') }).allowed, true, 'the control flips without FED1');
  });

  it('health rules (Phase 7, P7-T2, P7-C4): 32 decisions on consent, resource type, emergency dataset, licence, role, write, export and mandate', () => {
    const h = HealthPolicyEngine.load();
    const t = json('cases/health.json');
    const rows: { id: string; expect: string; got: string; errors: string[] }[] = [];
    for (const c of t.reads) {
      const d = h.readDecision({ action: c.a as HealthReadAction, practitioner: t.practitioners[c.pr], patient: c.patient, resourceType: c.type, purpose: c.purpose,
        grant: c.grant ? t.grants[c.grant] : undefined, breakGlass: c.breakGlass ? t.breakGlass[c.breakGlass] : undefined });
      rows.push({ id: c.id, expect: c.expect, got: d.allowed ? 'allow' : 'deny', errors: d.errors });
    }
    for (const c of t.breakGlassOpen) {
      const d = h.breakGlassDecision({ practitioner: t.practitioners[c.pr], patient: c.patient, justificationGiven: c.justified });
      rows.push({ id: c.id, expect: c.expect, got: d.allowed ? 'allow' : 'deny', errors: d.errors });
    }
    for (const c of t.citizens) {
      const d = h.citizenDecision({ action: c.a, citizen: c.citizen, linkedPatient: c.linked, patient: c.patient, actingUnderMandate: c.mandate });
      rows.push({ id: c.id, expect: c.expect, got: d.allowed ? 'allow' : 'deny', errors: d.errors });
    }
    for (const c of t.reviews) {
      const d = h.reviewDecision({ supervisor: c.supervisor, roles: c.roles });
      rows.push({ id: c.id, expect: c.expect, got: d.allowed ? 'allow' : 'deny', errors: d.errors });
    }
    assert.equal(rows.length, 32);
    for (const r of rows) {
      assert.equal(r.got, r.expect, r.id);
      assert.deepEqual(r.errors, [], `${r.id}: evaluation errors`);
    }
  });

  it('health rules are not part of the core\'s policy set (the core never evaluates or holds them)', () => {
    const d = engine.decide({ principal: { type: 'Practitioner', id: 'x' }, action: 'health:read', resource: { type: 'HealthRecord', id: 'r' }, context: {}, entities: [] });
    assert.equal(d.allowed, false);
    assert.ok(d.errors.length > 0, 'the core\'s schema does not know the health types');
  });
});
