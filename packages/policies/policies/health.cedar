// Health access rules (Phase 7: P7-F1, F2, F3, A3, SEC2, SEC3; founder condition P7-C4, fine-grained authorisation by
// patient and resource type). Evaluated in process by the health-bridge before every read; the bridge checks the same
// facts again in its database (the grant's status and validity, the token's patient and types). Deny by default.

// HC1: a citizen manages the consents of, and reads the access log of, the patient their account is linked to.
@id("HC1-own-patient")
permit (principal is Citizen, action in [Action::"consent:manage", Action::"accesslog:read"], resource is Patient)
when { principal has patient && principal.patient == resource };

// FHC1: no one manages health consents for another person under a mandate (Q7-8, until counsel answers).
@id("FHC1-no-mandate")
forbid (principal is Citizen, action == Action::"consent:manage", resource is Patient)
when { context.actingUnderMandate };

// H1: a clinician reads a resource type of a patient that the patient's active consent grants to them, for treatment.
@id("H1-read-under-consent")
permit (principal is Practitioner, action == Action::"health:read", resource is HealthRecord)
when {
  context has grant &&
  context.grant.active &&
  context.grant.practitioner == principal &&
  context.grant.patient == resource.patient &&
  context.grant.resourceTypes.contains(resource.resourceType) &&
  context.grant.purpose == "TREAT" &&
  context.purpose == "TREAT"
};

// H2: during an emergency access, a clinician reads only the emergency dataset of that patient (P7-F3, T-49).
@id("H2-read-emergency-dataset")
permit (principal is Practitioner, action == Action::"health:read", resource is HealthRecord)
when {
  context has breakGlass &&
  context.breakGlass.active &&
  context.breakGlass.practitioner == principal &&
  context.breakGlass.patient == resource.patient &&
  context.breakGlass.resourceTypes.contains(resource.resourceType) &&
  context.purpose == "ETREAT"
};

// H3: a clinician may open an emergency access, with a justification (P7-D4).
@id("H3-break-glass")
permit (principal is Practitioner, action == Action::"health:break-glass", resource is Patient)
when { context.justificationGiven };

// FH1: nothing without an active licence in the register (J6 step 3).
@id("FH1-licence")
forbid (principal is Practitioner, action, resource)
unless { principal.licenceActive };

// FH2: only clinicians read health data or open an emergency access.
@id("FH2-clinicians-only")
forbid (principal is Practitioner, action in [Action::"health:read", Action::"health:break-glass"], resource)
unless { principal.roles.contains("clinician") };

// FH3: the bridge never writes clinical data and never exports it (P7-SEC3). No rule permits either; this says so.
@id("FH3-no-write-no-export")
forbid (principal is Practitioner, action in [Action::"health:write", Action::"health:export"], resource);

// HS1: members of the supervising authority review emergency accesses (P7-SEC2).
@id("HS1-review")
permit (principal is Supervisor, action == Action::"breakglass:review", resource is BreakGlassEvent)
when { principal.roles.contains("health-supervisor") };
