# Phase 7 — Healthcare Prototype (synthetic data only): start record and specification audit

| | |
|---|---|
| Started | **5 December 2026**, decision **P7-DEC0**: the founder's instruction "Look if you finished start phase 7". Phase 6's build is finished but **not accepted**; its open items are carried over in the Phase 6 close-out record `docs/phase-6/11`, which is in [PR #36](https://github.com/harounghorbel14-star/civora/pull/36) and not yet on `main` |
| What "started" covers | This record: the specification word for word, the dependency check, inherited constraints, open questions and the plan. One dependency, a legal opinion on health, is not met. **Decision P7-DEC1 (5 Dec 2026): build on synthetic data now; the legal opinion gates acceptance and any real data** (§2.2) |
| Roadmap | Phases 0 → 15 are unchanged, in their canonical order. Phase 7 keeps its full original scope, deliverables and acceptance criteria (P1-D4). It is a synthetic-data prototype **by its original definition** ([roadmap protection matrix](../phase-1/roadmap-protection-matrix.md) §1, rule 3) |
| Data | **Synthetic only** (ADR-025). No real patient, doctor, clinic, prescription or health record is used. No real health system is connected. Phase 0 §7 says it plainly for J6: "Prototype now: synthetic FHIR data only. Requires authorisation: MoH, INPDP and the clinic agreement" |
| Labelling | Everything Phase 7 shows says it is a prototype on synthetic data and not a health service (P7-RISK) |
| Records | [01](01-fhir-server-evaluation.md) FHIR server evaluation (ADR-007): **Medplum, approved by the founder (decision P7-DEC2, 5 Dec 2026) under conditions P7-C1 to P7-C8** (§7). [02](02-dpia-template.md) DPIA template (P7-D7), Part B re-checked against the build. [03](03-health-bridge-and-health-cluster.md) the health bridge and the health cluster (weeks 1–6). [04](04-patient-screens-clinic-app-and-telemedicine.md) patient screens, clinic demo app, telemedicine (weeks 7–8). [05](05-journeys-and-fhir-conformance.md) J6 and break-glass end to end, FHIR conformance (week 9). [06](06-privacy-review.md) privacy review (P7-T4). [07](07-security-review-readiness-and-acceptance.md) security self-review, traceability, readiness and acceptance checklist (week 10). After week 10, on the self-review's findings: [08](08-key-service-gateway-monitoring-and-deployment.md) key service, gateway, monitoring, deployment, Medplum supply chain; [09](09-verified-link-identity-check-and-privacy-notice.md) verified account link, identity check at the clinic, draft privacy notice; [10](10-asvs-l3-health-apis.md) ASVS 5.0 Level 3 self-check of the health APIs; [11](11-health-security-runbooks.md) security runbooks (drafts); [12](12-runbook-gaps-and-asvs-close-out.md) the gaps the runbooks named, built, and five ASVS partials closed; [13](13-tls-gateway-to-bridge.md) TLS 1.3 and a client certificate from the gateway to the bridge |
| Build status | **Weeks 0 to 10 built and tested on synthetic data (6 Dec 2026). Phase 7 is NOT accepted** ([07 §5](07-security-review-readiness-and-acceptance.md)): acceptance is the founder's decision and waits for counsel's answers to Q1(d) and Q9 (P7-DEC1); real data also waits for the independent review (P7-C7) |

## 1. Original Phase 7 specification (Phase 0 §19, word for word)

| ID | Original text |
|---|---|
| P7-OBJ | Objectives: demonstrate consent-based, auditable health-data access and emergency access without holding a national record. |
| P7-D1 | Deliverable: health-bridge service |
| P7-D2 | Deliverable: FHIR server (selected via ADR-007) |
| P7-D3 | Deliverable: consent and access-grant flows |
| P7-D4 | Deliverable: break-glass flow |
| P7-D5 | Deliverable: patient access log |
| P7-D6 | Deliverable: clinic demo app |
| P7-D7 | Deliverable: DPIA template |
| P7-A1 | Architecture: separate deployable, separate DB cluster, keys and network segment |
| P7-A2 | Architecture: FHIR R4 |
| P7-A3 | Architecture: SMART-on-FHIR style authorisation for clinic apps |
| P7-F1 | Features: patient consent management |
| P7-F2 | Features: provider access requests |
| P7-F3 | Features: emergency dataset |
| P7-F4 | Features: telemedicine appointment scheduling (no video platform built; integrate a vendor later) |
| P7-DB1 | Database: FHIR store (Consent, AuditEvent, Provenance, minimal clinical resources with synthetic data) |
| P7-DB2 | Database: `health.access_grant` |
| P7-DB3 | Database: `health.break_glass_event` |
| P7-API1 | `POST /v1/health/consents`, `GET /v1/health/consents`, `POST /v1/health/consents/{id}:revoke` |
| P7-API2 | `POST /v1/health/access-requests`, `POST /v1/health/emergency-access` |
| P7-API3 | `GET /v1/health/access-log` |
| P7-API4 | FHIR proxy `/fhir/R4/{resource}` (scoped tokens) |
| P7-DEP | Dependencies: P3, P11 controls; legal opinion on health (counsel Q1d, Q9) |
| P7-SEC1 | Security: T0 controls (Section 10.1) |
| P7-SEC2 | Security: break-glass review |
| P7-SEC3 | Security: no export |
| P7-SEC4 | Security: anomaly detection |
| P7-SEC5 | Security: strict logging |
| P7-T1 | Testing: FHIR conformance (validator) |
| P7-T2 | Testing: authorisation matrix tests |
| P7-T3 | Testing: break-glass audits |
| P7-T4 | Testing: privacy review |
| **P7-AC1** | **Acceptance: journey J6 works end-to-end on synthetic data** |
| **P7-AC2** | **Acceptance: 100% of accesses visible to patient** |
| **P7-AC3** | **Acceptance: no clinical data persisted in core** |
| P7-TIME | Time: 10 weeks |
| P7-RISK | Risks: misinterpretation as a health product in production (clear labelling); scope creep |
| P7-BUD | Budget: 200–300k TND |

**Journey J6** (Phase 0 §7), "Dr Karim sees a new patient's allergies with consent":
1. The patient grants Dr Karim access to allergies and medications for 24 hours. The consent records purpose, scope and duration, with a signed receipt.
2. The clinic requests access (doctor ID, patient reference, purpose).
3. The health bridge checks the consent, the doctor's licence and the policy (ABAC).
4. It fetches the FHIR `AllergyIntolerance` and `MedicationRequest` from an authorised health record source. **No copy is retained by CIVORA.**
5. The clinic gets the data and the token's expiry. The patient sees an access-log entry.
6. **Break-glass variant:** an unconscious patient in the ER. The doctor invokes emergency access with a justification and sees the emergency dataset only. The patient and the supervising authority are notified, and the access is reviewed afterwards.

**Security rules already set for T0 data** (Phase 0 §10.1 and §10.2):
- separate deployable, cluster and keys;
- MoH and INPDP authorisation before any real data;
- break-glass with review, field-level encryption, no export, the strongest monitoring;
- break-glass needs an explicit justification, shows a restricted dataset (emergency summary), is time-boxed, notifies the patient and a supervisor at once, and is reviewed within 72 hours [A];
- every read declares a purpose code, which is logged and shown to the citizen;
- OWASP ASVS Level 3 for the consent and health APIs.

## 2. Dependency check

### 2.1 Each dependency

| Dependency (P7-DEP) | State on 5 Dec 2026 | Met? |
|---|---|---|
| **P3** (authentication and citizen profiles) | Built and tested; not formally accepted by the founder. About 97 % by the Phase 3 count ([phase-3/01](../phase-3/01-progress.md)). Not built: the mobile app (P3-A2). J6 names a "patient app": the citizen web app can carry the patient's screens until the mobile app exists | **Enough to build on**, as for Phase 6 |
| **P11 controls** | Phase 11 has not started. Its gates (penetration test, WCAG audit, ANCS-compliant audit, DPIA, DR test) come later. The platform controls built in Phases 2–3 exist: envelope encryption with an HSM-backed key service (ADR-012), signed images enforced at admission, monitoring and alert rules, ASVS checklists. **The T0-specific controls** (a separate cluster, keys and network segment; field-level encryption; break-glass; no export) **do not exist yet**: they are Phase 7 work | **In part**. The T0 controls are built in Phase 7; Phase 11's independent checks come later and are needed before any real data |
| **Legal opinion on health** (counsel Q1(d), Q9) | **No counsel is engaged.** The counsel brief says "No firm has been contacted" ([counsel-engagement-brief](../phase-1/validation/counsel-engagement-brief.md)). Q9 (medical secrecy for an encrypted health bridge) is in its Tier C, "before Phase 13 pilots", with the note "Phase 7 remains synthetic". Q1(d) (INPDP filings for consent-based health access) is not in any tier. *Since 5 Dec 2026 both are in the brief's new Tier H, with H3–H6 (break-glass basis, retention, minors, the DPIA template); still no firm is engaged* | **Not met** |

### 2.2 What the founder's rules say, and the decision needed

Two founder rules apply (P1-D4, [roadmap protection matrix](../phase-1/roadmap-protection-matrix.md) §3):
- "Dependencies must always be respected."
- A later phase may run in parallel with an earlier one only when all of its own Phase 0 §19 dependencies are met. Phase 6 is not accepted, so Phase 7 would run in parallel with it.

The legal opinion is not met. Building Phase 7 now therefore needed the founder's decision. **Decision P7-DEC1, taken by the founder on 5 Dec 2026: option (a).**

| Option | What it means |
|---|---|
| **(a) Build on synthetic data now; the legal opinion gates acceptance and any real data** | Phase 7 is synthetic by definition. The founder's own counsel plan already places Q9 before pilots for that reason. Until the opinion arrives: no real data, no real clinic, no MoH or INPDP filing, nothing presented as a health service, and **Phase 7 cannot be accepted** |
| (b) Wait for counsel's answers to Q1(d) and Q9 before building | Strictly as the rule is written. Phase 7 stops at this record and the desk work of §5, week 0, until a firm is engaged and answers |

Option (a) was recommended: it keeps the dependency where it protects something, real patients' data and the claim to
be a health service, and neither exists in a synthetic prototype. **The founder chose (a).** So, until counsel answers
Q1(d) and Q9:
- no real data, no real clinic, no contact with the Ministry of Health presented as an agreement, no INPDP filing;
- nothing is presented as a health service;
- **Phase 7 cannot be accepted**, whatever its tests show.

The dependency is not waived. It moves from the start of the build to the acceptance of the phase.

Under either option, this documentation work was possible from the start, because it does not touch health data:
- this record;
- the FHIR server evaluation of ADR-007 (desk work on public documentation);
- the DPIA template (P7-D7);
- adding Q1(d) and Q9 to the counsel brief's request, so that an engagement covers them.

## 3. Inherited decisions and constraints

| Source | What it requires of Phase 7 |
|---|---|
| ADR-001 | `services/health-bridge` is a **separate deployable** (placeholder since Phase 2). The core talks to it only through its API |
| ADR-003, ADR-018 | Health data is **T0**. It lives in its own cluster (`fhir-store`), with its own credentials and keys. **The core has no credentials for it** (threat T-48) |
| ADR-007 | Phase 7 chooses the FHIR server: **Medplum** (TypeScript) or **HAPI FHIR** (Java). Criteria: FHIR R4 conformance; consent and access-grant support; bridge mode (short-lived cache); operation on Tunisian hosting; licence; and the language exception HAPI would need (ADR-002) |
| ADR-002 | TypeScript end to end, unless an ADR grants an exception |
| ADR-005 | Keycloak issues the tokens. The clinic demo app is a client with scoped tokens (SMART-on-FHIR style, P7-A3) |
| ADR-006 | Cedar for consent and access policies, evaluated in-process, with unit tests for every policy bundle |
| ADR-012 | Keys from the key service (OpenBao with an HSM). Health gets **its own keys**, separate from the core's |
| ADR-016 | Tenancy: the clinic is a tenant; the patient's consent decides, not the tenant alone |
| ADR-025 | Synthetic data only; refused in pilot and production as for every synthetic pack |
| ADR-028 | The "authorised health record source" of J6 is an **adapter**, SIMULATED (class 4) until an agreement exists. Nothing is presented as connected to a real system |
| ADR-029 | Backups and residency per data class; T0 has its own recovery objectives |
| ADR-014 | Accessibility and right-to-left gates for the patient screens and the clinic demo app |
| Threat model | T-48 (the core reads T0 data directly: no core credentials); T-49 (break-glass: emergency summary only, patient and supervisor notified, review within 72 h) |
| Phase 3 | Patients sign in through the citizens realm. Step-up before granting or revoking consent. Mandates (acting for another person) need their own rules for health: see Q7-8 |
| Phase 6 | Telemedicine scheduling (P7-F4) can reuse the appointments module through its public interface. Break-glass notices can reuse the notifications module. Phase 6 is not a dependency of Phase 7 |

## 4. Open questions that Phase 7 must not assume away

| # | Question | Owner | Until answered |
|---|---|---|---|
| Q7-1 | The legal opinion on health: INPDP filings for consent-based health access (Q1(d)); medical secrecy for a technical intermediary that never views clinical content (Q9) | Founder, counsel | Decision P7-DEC1 (§2.2): build on synthetic data; until the opinion, no real data and Phase 7 is not accepted |
| Q7-2 | The FHIR server (ADR-007): Medplum or HAPI FHIR | Engineering proposes, founder approves | Evaluated in week 0, both servers run on synthetic records ([01](01-fhir-server-evaluation.md)). **Answered 5 Dec 2026: Medplum, decision P7-DEC2** (§7), recorded as an amendment to ADR-007 |
| Q7-3 | Which authorised health record source(s), and which clinic | Founder (Ministry of Health, clinic agreements) | A simulated source and a synthetic demo clinic. No real system is named as connected |
| Q7-4 | How a doctor's licence is checked (J6 step 3), and against which official register | Founder | A synthetic register inside the simulated adapter, marked as such |
| Q7-5 | What the emergency dataset contains (P7-F3) | Founder, a clinician adviser, later the Ministry | A minimal proposal (for example allergies, current medications and active conditions), marked illustrative and open to clinical review. Not presented as a clinical standard |
| Q7-6 | Who the "supervising authority" is for break-glass, who reviews, and within what time (72 h is an assumption [A]) | Founder, institution | A synthetic supervisor role; 72 hours as stated in Phase 0, configurable |
| Q7-7 | Telemedicine scheduling (P7-F4): which appointment rules, and which video vendor later | Founder | Scheduling only, on the Phase 6 appointments engine. No video vendor chosen, as the specification says |
| Q7-8 | Minors and representatives: who may consent for a child, and may a mandate cover health | Founder, counsel | No access by mandate to health data. A minor's record is out of scope until answered |
| Q7-9 | Retention of consents, access logs and break-glass events | Founder, counsel (INPDP) | Kept, never deleted automatically, until a period is set |
| Q7-10 | Where the separate cluster and network segment run in the dev cell and in CI | Engineering | A second PostgreSQL instance and its own network in the dev cell; the same in CI. Shown by a test that the core cannot reach it. *Answered in week 1: `pg-health` and the health networks ([03](03-health-bridge-and-health-cluster.md) §1.1)* |
| Q7-11 | How a real patient's account is matched to the record source's patient (raised when the bridge's schema was written) | Founder, counsel; Phase 3 eID | Linking by a synthetic national id, in dev and test only. A verified identity link is needed before real data (privacy finding PR-1 in [06](06-privacy-review.md)). **10 Dec 2026:** built against the SIMULATED national eID, the bridge as its relying party ([09](09-verified-link-identity-check-and-privacy-notice.md) §1); still open for the real eID (its protocol, attributes and client authentication) |

## 5. Plan (10 weeks)

Weeks 1 to 10 go ahead under decision P7-DEC1, option (a) (§2.2). Week 0 never depended on it.

| Week | Work | Proves |
|---|---|---|
| 0 | This record. The ADR-007 evaluation: done hands-on on synthetic records rather than as desk work ([01](01-fhir-server-evaluation.md)). The DPIA template (P7-D7), a first version ([02](02-dpia-template.md)). Q1(d) and Q9 added to the counsel brief's request (Tier H) | The evaluation's script re-measures its results. **Week 0 done** (5 Dec 2026) |
| 1 | The FHIR server choice (an amendment to ADR-007). The health-bridge deployable on its own cluster, keys and network segment (P7-A1, A2, DB1), in the dev cell and in CI | A test that the core has no route or credentials to the health cluster (T-48) |
| 2 | Consent: FHIR `Consent` and `health.access_grant` (P7-F1, D3, DB2); create, list and revoke (P7-API1); Cedar policies | The authorisation matrix, first part (P7-T2) |
| 3 | Provider access requests (P7-F2, P7-API2 first route); the clinic client with scoped tokens, SMART-on-FHIR style (P7-A3); the FHIR proxy (P7-API4) | Scoped-token tests; the matrix, second part |
| 4 | The simulated authorised record source (an adapter, class 4, synthetic FHIR data); bridge mode with nothing kept outside the health cluster; `Provenance` | A test that no clinical data reaches the core's databases, logs or caches (P7-AC3) |
| 5 | The patient access log (P7-D5, P7-API3), from `AuditEvent` for every access; strict logging (SEC5); anomaly rules (SEC4) | Every access in the log, none missing (P7-AC2) |
| 6 | Break-glass (P7-D4, F3, API2 second route, DB3): justification, the emergency dataset only, a time limit, immediate notices to patient and supervisor, review within 72 h (SEC2); no export (SEC3) | Break-glass audits (P7-T3) |
| 7 | The patient's screens in the web app (consents, access log, notices) in Arabic, French and English; the clinic demo app (P7-D6) | Chromium journeys; accessibility audit |
| 8 | Telemedicine appointment scheduling (P7-F4) on the Phase 6 appointments engine; no video | Tests |
| 9 | J6 end to end, with its break-glass variant (P7-AC1); FHIR conformance with the official validator (P7-T1) | The acceptance suite |
| 10 | Privacy review (P7-T4); the DPIA template completed for the prototype; security self-review; traceability; readiness; acceptance checklist | The acceptance checklist |

**Weeks 1 to 10 built and tested on synthetic data** (records [03](03-health-bridge-and-health-cluster.md) to
[07](07-security-review-readiness-and-acceptance.md)), in the order above. Not accepted.

## 6. Constraints kept

- Synthetic data only. No real patient, doctor, clinic or record.
- No real health system, Ministry service or clinic is presented as connected or as having agreed to anything.
- No medical advice, diagnosis or clinical decision is made or shown as such.
- No export of health data (P7-SEC3).
- No authorisation, legal opinion or approval is claimed that has not been received.
- Acceptance of Phase 7 is the founder's decision, and it also waits for the legal opinion (Q7-1).

## 7. Founder decisions for Phase 7 (register)

| ID | Date | Decision | Effect |
|---|---|---|---|
| **P7-DEC0** | 5 Dec 2026 | Start Phase 7 ("Look if you finished start phase 7") | This record |
| **P7-DEC1** | 5 Dec 2026 | Build on synthetic data now; the legal opinion on health gates acceptance and any real data (§2.2, option (a)) | Weeks 1–10 go ahead; Phase 7 cannot be accepted until counsel answers Q1(d) and Q9 |
| **P7-DEC2** | 5 Dec 2026 | "Approve Medplum as CIVORA's Phase 7 FHIR server, subject to all eight conditions listed in the evaluation" | [ADR-007](../phase-2/adr/ADR-007-fhir-server-choice-deferred.md), amendment approved. Conditions P7-C1 to P7-C8 below are implementation and acceptance requirements |
| **P7-DEC3** | 5 Dec 2026 | "Create a new branch and a dedicated Phase 7 PR. Keep PR #36 focused on Phase 6." | Phase 7 moved from PR #36 to its own branch and pull request, commits copied with their origin recorded; PR #36 keeps Phase 6 only |

**Conditions of P7-DEC2, in the founder's words.** Each must have its evidence in the acceptance checklist.

| # | Condition | Where it is built and tested |
|---|---|---|
| P7-C1 | Secure administrator setup; no default credentials. | Week 1: the store's administrator from the cell's secrets; a test that the default password is refused |
| P7-C2 | Mandatory terminology validation. | Week 1: the project feature on at provisioning; a test that a wrong code is refused |
| P7-C3 | Do not rely on $summary alone for medication completeness. | Week 6: the emergency dataset built from explicit searches; a test with a `MedicationStatement` |
| P7-C4 | Fine-grained authorization by patient and resource type. | Weeks 2–3: Cedar on every request; the store's per-client policy; the authorisation matrix (P7-T2) |
| P7-C5 | Independent, tamper-resistant audit logging. | Week 5: the bridge's hash-chained access log, outside the FHIR store; tamper detection tested |
| P7-C6 | Patient-isolation tests. | Weeks 2–4: at the bridge and at the store |
| P7-C7 | Independent security review before any real health data. | A gate before real data, not before acceptance of the prototype. External reviewer. Recorded in the close-out |
| P7-C8 | Strict Health Cluster isolation from the CIVORA Core. | Week 1: separate database cluster and network; a test that the core has no route or credentials (T-48); week 4: no clinical data in the core (P7-AC3) |

The evaluation's conditions E7 (image pinned by digest, provenance checked) and E8 (plain FHIR REST) are kept as
engineering conditions ([ADR-007](../phase-2/adr/ADR-007-fhir-server-choice-deferred.md), amendment).

