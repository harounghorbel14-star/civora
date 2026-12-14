// Government Workspace (Phase 6, P6-SEC2). Evaluated in process before every staff read or change of a case;
// row-level security and the cases functions check the same facts again in the database (defence in depth).

// W1: staff see the cases of the offices they belong to or supervise.
@id("W1-view-own-offices")
permit (principal is Officer, action == Action::"servicecase:view", resource is ServiceCase)
when { principal.memberOf.contains(resource.office) || principal.supervises.contains(resource.office) };

// W2: an officer takes a step only on a case assigned to them, in an office they belong to.
@id("W2-act-when-assigned")
permit (principal is Officer, action == Action::"servicecase:act", resource is ServiceCase)
when {
  principal.actors.contains("officer") &&
  principal.memberOf.contains(resource.office) &&
  resource has assignee && resource.assignee == principal
};

// W3: a supervisor validates (supervisor transitions) the cases of the offices they supervise.
@id("W3-validate-supervised-offices")
permit (principal is Officer, action == Action::"servicecase:validate", resource is ServiceCase)
when { principal.actors.contains("supervisor") && principal.supervises.contains(resource.office) };

// W4: an officer claims an unassigned case of their office.
@id("W4-claim-unassigned")
permit (principal is Officer, action == Action::"servicecase:claim", resource is ServiceCase)
when {
  principal.actors.contains("officer") &&
  principal.memberOf.contains(resource.office) &&
  !(resource has assignee)
};

// W5: a supervisor assigns a case of an office they supervise to a member of that office.
@id("W5-assign-within-office")
permit (principal is Officer, action == Action::"servicecase:assign", resource is ServiceCase)
when { principal.actors.contains("supervisor") && principal.supervises.contains(resource.office) && context.assigneeIsMember };

// FW1: nothing crosses institutions.
@id("FW1-tenant-isolation")
forbid (principal is Officer, action, resource is ServiceCase)
when { principal.tenant != resource.tenant || resource.office.tenant != resource.tenant };

// FW2: an office handles only the jurisdictions it serves: a misrouted case is not processed there.
@id("FW2-jurisdiction")
forbid (principal is Officer, action, resource is ServiceCase)
when { !resource.office.jurisdictions.contains(resource.jurisdiction) }
unless { action == Action::"servicecase:view" };

// ---- Appointments (Phase 6 week 5). The database checks the same office again (appointments.staff_of). ----

// WA1: staff see the appointments of the offices they belong to or supervise.
@id("WA1-view-office-appointments")
permit (principal is Officer, action == Action::"appointment:view", resource is Appointment)
when { principal.memberOf.contains(resource.office) || principal.supervises.contains(resource.office) };

// WA2: an officer of the office, or a supervisor of it, moves or cancels an appointment and records attendance.
@id("WA2-manage-office-appointments")
permit (principal is Officer, action == Action::"appointment:manage", resource is Appointment)
when {
  (principal.actors.contains("officer") && principal.memberOf.contains(resource.office)) ||
  (principal.actors.contains("supervisor") && principal.supervises.contains(resource.office))
};

// WA3: a supervisor of the office sets its calendar. The institution's administrator also may; that is checked
// outside Cedar, as for offices and offerings.
@id("WA3-configure-supervised-calendar")
permit (principal is Officer, action == Action::"calendar:configure", resource is OfficeCalendar)
when { principal.actors.contains("supervisor") && principal.supervises.contains(resource.office) };

// FWA1, FWA2: nothing crosses institutions.
@id("FWA1-appointment-tenant-isolation")
forbid (principal is Officer, action, resource is Appointment)
when { principal.tenant != resource.tenant || resource.office.tenant != resource.tenant };

@id("FWA2-calendar-tenant-isolation")
forbid (principal is Officer, action, resource is OfficeCalendar)
when { principal.tenant != resource.tenant || resource.office.tenant != resource.tenant };

// ---- Office figures (Phase 6 weeks 7-8). The database shows the same offices' cases only (row-level security). ----

// WD1: staff see the figures of the offices they belong to or supervise: the offices whose cases they see (W1).
@id("WD1-view-office-figures")
permit (principal is Officer, action == Action::"figures:view", resource is OfficeFigures)
when { principal.memberOf.contains(resource.office) || principal.supervises.contains(resource.office) };

// WD2: the work of each officer of an office is for the office's supervisors.
@id("WD2-workload-for-supervisors")
permit (principal is Officer, action == Action::"figures:workload", resource is OfficeFigures)
when { principal.actors.contains("supervisor") && principal.supervises.contains(resource.office) };

// FWD1: nothing crosses institutions.
@id("FWD1-figures-tenant-isolation")
forbid (principal is Officer, action, resource is OfficeFigures)
when { principal.tenant != resource.tenant || resource.office.tenant != resource.tenant };

// ---- Payments (Phase 8 week 3, P8-F1). The office is the case's office now (a case can move after it was paid). The
// database checks the institution again, and only for the case decided here (policy intent_visible_to_staff,
// migration 1766966400000). ----

// WP1: staff see the payments of the cases of the offices they belong to or supervise: the cases they see (W1).
@id("WP1-view-office-case-payments")
permit (principal is Officer, action == Action::"payment:view", resource is CasePayment)
when { principal.memberOf.contains(resource.office) || principal.supervises.contains(resource.office) };

// FWP1: nothing crosses institutions.
@id("FWP1-payment-tenant-isolation")
forbid (principal is Officer, action, resource is CasePayment)
when { principal.tenant != resource.tenant || resource.office.tenant != resource.tenant };

// ---- Refunds (Phase 8 week 4, P8-F3): started by the institution only. PROPOSED DEFAULTS pending Q8-5 (who may refund,
// up to what amount, with a second approver above a threshold): a supervisor of the office that holds the case asks;
// another supervisor of that office approves when the amount is above PAYMENTS_REFUND_APPROVAL_ABOVE (default 0: every
// refund). The database refuses a self-approval again (payments.decide_refund). ----

// WP2: a supervisor of the office that holds the case asks for a refund of one of its payments.
@id("WP2-refund-supervised-office")
permit (principal is Officer, action == Action::"payment:refund", resource is CasePayment)
when { principal.actors.contains("supervisor") && principal.supervises.contains(resource.office) };

// WP3: a supervisor of that office approves or rejects a refund that needs a second person.
@id("WP3-approve-refund-supervised-office")
permit (principal is Officer, action == Action::"payment:refund-approve", resource is CasePayment)
when { principal.actors.contains("supervisor") && principal.supervises.contains(resource.office) };

// FWP2: four eyes: nobody approves or rejects a refund they asked for.
@id("FWP2-refund-four-eyes")
forbid (principal is Officer, action == Action::"payment:refund-approve", resource is CasePayment)
when { context.requestedBy == principal };

// ---- Reconciliation (Phase 8 week 5, P8-D4, P8-API4; docs/phase-8/01 §6): the institution's payments as a whole,
// matched with the provider's settlement. For the institution's finance staff (realm role `finance`), whatever office
// they belong to: the ledger is the institution's, not an office's. The database checks the institution again (policy
// batch_visible_to_finance, migration 1767398400000). ----

// WP4: finance staff read their institution's reconciliation, and run it again for a day.
@id("WP4-finance-reconciliation")
permit (principal is Officer, action in [Action::"reconciliation:view", Action::"reconciliation:run"], resource is PaymentLedger)
when { principal.actors.contains("finance") };

// WP5 (week 6, P8-SEC4; docs/phase-8/01 §7): finance staff read their institution's payment alerts. The database checks
// the institution again (policy fraud_signal_visible_to_finance, migration 1767571200000).
@id("WP5-finance-payment-alerts")
permit (principal is Officer, action == Action::"payment-alerts:view", resource is PaymentLedger)
when { principal.actors.contains("finance") };

// FWP3: nothing crosses institutions (every action on an institution's ledger: reconciliation and payment alerts).
@id("FWP3-reconciliation-tenant-isolation")
forbid (principal is Officer, action, resource is PaymentLedger)
when { principal.tenant != resource.tenant };
