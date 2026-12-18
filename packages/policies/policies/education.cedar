// Education issuers (Phase 9 week 5, P9-SEC2 (1); docs/phase-9/08). PROPOSED DEFAULTS until Q9-3 is answered (who at a
// university may issue and revoke, and whether a batch needs a second approver): realm roles diploma-officer and
// diploma-approver, a second person to approve every batch (PV-21). Evaluated by the core before every issuer action;
// the database functions check the institution again (week 6).

// ED1: a diploma officer of the issuer's institution prepares batches.
@id("ED1-prepare")
permit (principal is Officer, action == Action::"diploma:prepare", resource is Issuer)
when { principal.actors.contains("diploma-officer") && principal.tenant == resource.tenant };

// ED2: the issuer's staff, in either role, see its batches and diplomas.
@id("ED2-view")
permit (principal is Officer, action == Action::"diploma:view", resource is Issuer)
when { (principal.actors.contains("diploma-officer") || principal.actors.contains("diploma-approver")) && principal.tenant == resource.tenant };

// ED3: a diploma approver of the institution approves a batch; only then is anything signed.
@id("ED3-approve")
permit (principal is Officer, action == Action::"diploma:approve", resource is DiplomaBatch)
when { principal.actors.contains("diploma-approver") && principal.tenant == resource.tenant };

// ED4: a diploma approver of the institution suspends, reinstates or revokes one of the issuer's diplomas.
@id("ED4-revoke")
permit (principal is Officer, action == Action::"diploma:revoke", resource is IssuedDiploma)
when { principal.actors.contains("diploma-approver") && principal.tenant == resource.tenant };

// FED1: never the person who prepared the batch (PROPOSED, PV-21: a second person approves).
@id("FED1-second-person")
forbid (principal is Officer, action == Action::"diploma:approve", resource is DiplomaBatch)
when { resource.preparedBy == principal };

// FED2: nothing crosses institutions, and a batch or a diploma belongs to its issuer's institution.
@id("FED2-batch-institution")
forbid (principal is Officer, action, resource is DiplomaBatch)
when { principal.tenant != resource.tenant || resource.issuer.tenant != resource.tenant };

@id("FED2-diploma-institution")
forbid (principal is Officer, action, resource is IssuedDiploma)
when { principal.tenant != resource.tenant || resource.issuer.tenant != resource.tenant };

@id("FED2-issuer-institution")
forbid (principal is Officer, action, resource is Issuer)
when { principal.tenant != resource.tenant };
