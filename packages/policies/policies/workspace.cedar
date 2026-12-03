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
