// AI agents (Phase 10 work package 12, P10-WAI, ADR-026). An agent has its own identity (agent:<name>@<tenant>) and is
// never an Officer. It reads one document, for one draft an officer asked for, and proposes that draft. It decides
// nothing: whatever another rule may permit by mistake one day, FAG1 to FAG3 refuse it.

// AG1: an officer asks for a draft on a document of a case assigned to them, in an office they belong to (as W2).
@id("AG1-request-when-assigned")
permit (principal is Officer, action == Action::"draft:request", resource is ServiceCase)
when {
  principal.actors.contains("officer") &&
  principal.memberOf.contains(resource.office) &&
  resource has assignee && resource.assignee == principal
};

// AG2: the agent a draft was asked of reads that document and proposes the draft, while the request is open and the
// officer who asked still has the case, in an office they still belong to. It acts for them, never beyond them.
@id("AG2-agent-works-on-open-request")
permit (principal is Agent, action in [Action::"draft:read-document", Action::"draft:propose"], resource is DraftRequest)
when {
  resource.agent == principal && context.open &&
  resource has assignee && resource.assignee == resource.requestedBy &&
  resource.requestedBy.memberOf.contains(resource.office)
};

// AG3: the officer the case is assigned to, in an office they belong to, accepts, corrects or rejects a draft.
@id("AG3-review-when-assigned")
permit (principal is Officer, action == Action::"draft:review", resource is DraftRequest)
when {
  principal.actors.contains("officer") &&
  principal.memberOf.contains(resource.office) &&
  resource has assignee && resource.assignee == principal
};

// FAG1: an agent never touches a case itself: no step, validation, claim or assignment, and no reading of its file.
@id("FAG1-agents-never-decide")
forbid (principal is Agent, action, resource is ServiceCase);

// FAG2: an agent never reviews a draft, its own or another's.
@id("FAG2-agents-never-review")
forbid (principal is Agent, action == Action::"draft:review", resource);

// FAG3: nothing crosses institutions, and the kill switch stops reading and proposing at once.
@id("FAG3-agent-tenant-and-switch")
forbid (principal is Agent, action, resource is DraftRequest)
when { principal.tenant != resource.tenant || resource.office.tenant != resource.tenant || resource.requestedBy.tenant != resource.tenant || !context.enabled };

// FAG4: an officer's side of a draft stays in their institution.
@id("FAG4-draft-tenant-isolation")
forbid (principal is Officer, action, resource is DraftRequest)
when { principal.tenant != resource.tenant || resource.office.tenant != resource.tenant };
