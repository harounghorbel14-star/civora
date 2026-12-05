# ADR-007: FHIR server choice — deferred to Phase 7

| | |
|---|---|
| Status | **Accepted** — approved by the founder on 21 Nov 2026 (decision P2-D1; [decision record](../founder-review/P2-founder-decision-record.md)) |
| Date | 19 November 2026 |
| Origin | Phase 0 §8.12 backlog item 007 (topic unchanged) |
| Covers | R-3 (health domain boundary only) |
| Deciders | Founder (approval); engineering (author) |
| Amendment | **Approved by the founder on 5 Dec 2026 (decision P7-DEC2)**: Phase 7's FHIR server is **Medplum**, subject to the founder's eight conditions P7-C1 to P7-C8 (below), which are implementation and acceptance requirements |

## Context

- Phase 0 states the FHIR server (Medplum or HAPI FHIR) is decided in Phase 7.
- Health is a deferred division (Phase 1 §4.1); no real health data before MoH/INPDP authorisation.

## Decision

- **No FHIR server is chosen in Phase 2.** The boundary is fixed now: `services/health-bridge` is a separate deployable with its own cluster (`fhir-store`, T0), keys and network segment; core has no credentials for it.
- Phase 7 evaluates Medplum (TypeScript) and HAPI FHIR (Java) on: FHIR R4 conformance, consent and access-grant support, bridge mode (short-TTL cache), operations on Tunisian hosting, licence, and the language exception it would create (HAPI = Java, needs an ADR-002 exception).

## Consequences

**Positive**

- No premature commitment.
- Boundary and data tier are already respected by the rest of the platform.

**Negative / costs**

- Health-specific integration risk stays open until Phase 7.

## Alternatives considered

| Option | Outcome |
|---|---|
| Decide now | Rejected: Phase 0 placed it in Phase 7; no health product before then |

## Validation

- Placeholder workspace exists; threat model T-48/T-49 covers the boundary.

## Revisit when

Phase 7.

## Amendment (Phase 7): the FHIR server — approved 5 Dec 2026

| | |
|---|---|
| Status | **Approved by the founder on 5 Dec 2026, decision P7-DEC2.** Proposed the same day by engineering |
| Evidence | [phase-7/01](../../phase-7/01-fhir-server-evaluation.md): both servers run side by side on synthetic records, measured against the six criteria above; re-runnable with `infra/tests/fhir-server-evaluation/run.sh` |
| Founder's words | "Approve Medplum as CIVORA's Phase 7 FHIR server, subject to all eight conditions listed in the evaluation" — followed by the eight conditions below, word for word. "Record this as an approved founder decision, update ADR-007 and its decision register, and preserve the eight conditions as implementation and acceptance requirements." |
| Scope | Phase 7, the healthcare prototype on synthetic data. It allows no real health data: that stays gated by counsel (decision P7-DEC1) and by P7-C7 |

**Decision.** The health data store is **Medplum** (5.2.18 at the time of the evaluation), reached only by
`services/health-bridge`, on the health cluster only.

**Conditions (the founder's, word for word). Each is an implementation requirement and an acceptance requirement of
Phase 7:**

| # | Condition | Evaluation's condition it covers ([01 §4](../../phase-7/01-fhir-server-evaluation.md)) | Evidence required for acceptance |
|---|---|---|---|
| P7-C1 | Secure administrator setup; no default credentials. | 2 | A test that the first-boot default password is refused; the administrator's credentials come from the cell's secrets |
| P7-C2 | Mandatory terminology validation. | 1 | A test that a code outside a required value set is refused |
| P7-C3 | Do not rely on $summary alone for medication completeness. | 5 (the emergency dataset) | The emergency dataset is built by the bridge from explicit searches, with a test that a current medication recorded as `MedicationStatement` appears |
| P7-C4 | Fine-grained authorization by patient and resource type. | 4, 5 | Cedar decides every request by patient, clinic, record class and period; the store adds a per-client access policy; the authorisation matrix tests (P7-T2) |
| P7-C5 | Independent, tamper-resistant audit logging. | 6 | The bridge's own access log, append-only and hash-chained, outside the FHIR store; a test that a changed or removed entry is detected |
| P7-C6 | Patient-isolation tests. | (new) | Tests that a grant for one patient never returns another patient's records, at the bridge and at the store |
| P7-C7 | Independent security review before any real health data. | (new) | Not an acceptance condition of the prototype: a gate before any real health data, with counsel's opinion (P7-DEC1). An external reviewer, not CIVORA |
| P7-C8 | Strict Health Cluster isolation from the CIVORA Core. | 3 | The core has no route and no credentials to the health cluster (T-48), shown by a test; no clinical data in the core (P7-AC3) |

**Kept from the evaluation** (the founder approved "subject to all eight conditions listed in the evaluation"; these
two have no counterpart in the list above and are not dropped): **E7**, the image pinned by digest, its provenance
checked before it enters the cell (ADR-027), upgrades by pull request re-running the evaluation; **E8**, the bridge
uses plain FHIR REST, not the vendor's client library.

**Why.** Against the criteria: both servers are FHIR R4 4.0.1 and Apache-2.0; neither applies a stored `Consent` by
itself. Medplum enforces a per-client access policy at the store (tested 9 of 9), so the store is a second barrier
behind the bridge. HAPI FHIR has no sign-in or access control of its own (it served requests without a token); adding
them means Java code, so an ADR-002 exception. Medplum runs on PostgreSQL and Valkey, which the platform already
operates, restarts in 6 s (HAPI 30 s) and used less memory, untuned.

**Costs.** Terminology checks and the default administrator need care at deployment (P7-C1, P7-C2). Its `$summary`
leaves out `MedicationStatement` (P7-C3). It releases often (12 patch releases in a month), so upgrades are frequent
(E7). It has many features the prototype does not use, which stay off and cut off from the network (P7-C8).

**Alternative.** HAPI FHIR 9.0.0: the stricter reference implementation, but in this platform either protected by the
network alone or extended in Java. Not chosen.

**Revisit when.** A requirement from counsel, the Ministry of Health or a clinic names a server; or a condition cannot
be met.
