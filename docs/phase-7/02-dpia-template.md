# 02 — Data protection impact assessment (DPIA): template, first version

| | |
|---|---|
| Deliverable | **P7-D7** "DPIA template" ([00 §1](00-phase-7-start-and-specification-audit.md)) |
| Date | 5 Dec 2026 (Phase 7, week 0). First version. Part B re-checked against what was built on 6 Dec 2026 (week 10), with the privacy review ([06](06-privacy-review.md), P7-T4) |
| Rule it serves | "DPIA for every T0/T1 module before pilot. Shared with the client institution and, where required, INPDP" (Phase 0 [§10.6](../phase-0/10-security-architecture.md); Phase 2 [07 §7.3](../phase-2/07-security-and-privacy-architecture.md), which planned the template for Phase 3; it was not written then) |
| Structure | No DPIA format published by the INPDP was found: its website was unreachable ([counsel brief](../phase-1/validation/counsel-engagement-brief.md), A4). Phase 0 §11 chose to design to GDPR-level standards, so the template covers the four contents GDPR Art. 35(7) lists: a description of the processing; necessity and proportionality; risks to people; measures. It adds the Tunisian legal checks from the [legal verification matrix](../phase-1/validation/legal-regulatory-verification-matrix.md) |
| Status | **A template, not an assessment.** Part B pre-fills it for the health prototype, which runs on synthetic data only. Nothing here says that real health data may be processed. That needs counsel's answers (Q1(d), Q9: [counsel brief](../phase-1/validation/counsel-engagement-brief.md), Tier H), the authorisations they name, and a completed and signed DPIA. **Nothing here is legal advice** |

## How to use it

| | |
|---|---|
| When | One DPIA per T0 or T1 module, before any pilot with real data. Updated when the processing changes, and at least at each review date |
| Who fills it | Engineering: sections 1, 2, 6. The module's product owner: sections 3, 4. The DPO (or counsel until a DPO is appointed): sections 5, 7 and the opinion in section 8. The founder signs section 8 |
| Who receives it | The client institution (the controller), and the INPDP where the law requires it (to be confirmed by counsel for each module) |
| Evidence | Each measure points to a test, a record or a setting. A measure with no evidence is marked "planned", never "done" |
| Scales | Likelihood and severity from 1 (low) to 3 (high), as in the [threat model](../phase-2/08-threat-model.md). Severity is the harm to the person, not to CIVORA |

---

# Part A — The template

## 1. Identification

| Field | Content |
|---|---|
| Module and version | |
| Data tier(s) (ADR-018) | |
| Controller | Who decides the purposes (name, role) |
| Processor(s) | CIVORA and any sub-processor (hosting, messaging) |
| DPO or counsel consulted | |
| Related records | Threat model rows; ADRs; INPDP declaration or authorisation, if any |
| Review date | |

## 2. Description of the processing

| Field | Content |
|---|---|
| Purposes | One line per purpose |
| Data subjects | Each group, and whether minors or vulnerable people are included |
| Data | Each data item with its tier. Mark special-category data (health) |
| Sources | Where each item comes from: the person, an institution, another system |
| Recipients | Who sees each item, in which role, and why |
| Flows | A diagram or a list: system to system, with the trust boundary crossed |
| Storage location | Country, cluster, database. Anything outside Tunisia is a transfer (Law 2004-63 Art. 50–52) |
| Retention | Per item: how long, and what happens at the end |
| Automated decisions | Any decision about a person taken without a human |

## 3. Legal checks (Tunisia)

Each row is answered by counsel. "Open" until then.

| Check | Law (as read in the [legal verification matrix](../phase-1/validation/legal-regulatory-verification-matrix.md)) | Answer and conditions |
|---|---|---|
| Prior declaration or authorisation | Law 2004-63 Art. 7 (declaration); Art. 15 (authorisation for Art. 14 data) | |
| Lawful basis, and consent where it is the basis: express and written | Art. 27 | |
| Information given to the person | Art. 31 | |
| Sensitive data | Art. 14 | |
| Health data: listed grounds; processing only by physicians or persons bound by professional secrecy; communication needs INPDP authorisation | Art. 62–65 (matrix row 5.2) | |
| People who process the data (nationality, residence, record) | Art. 22 | |
| Transfers abroad | Art. 50–52 | |
| Sector rules | For example, telemedicine: Decree 2022-318 (matrix row 5.2, text not yet verified) | |

## 4. Necessity and proportionality

The minimisation checklist of Phase 0 §10.6, per data item:

| Data item | Why it is needed | Lawful basis (from 3) | Retention | Who sees it | Could the purpose be met with less? |
|---|---|---|---|---|---|

Also answer:
- Is consent the basis where another basis applies? Phase 0 §10.6 forbids "forced consent".
- Can the person refuse or withdraw without losing an unrelated service?
- Is anything collected "in case it is useful later"? If so, remove it.

## 5. Risks to people

| # | What could happen to the person | Source (threat, misuse, error) | Likelihood | Severity | Score |
|---|---|---|---|---|---|

Include at least: access by someone not entitled; misuse by someone entitled; data kept too long; data reaching the wrong system; the wrong person's data shown; the person not understanding what they agreed to; loss of availability when the data is needed.

## 6. Measures

| Risk # | Measure | Evidence (test, record, setting) | Status: planned / built / tested | Residual likelihood × severity |
|---|---|---|---|---|

## 7. Rights of the people concerned

| Right | How it is exercised | Within what time | Evidence |
|---|---|---|---|
| Information | | | |
| Access | | | |
| Rectification | | | |
| Objection, withdrawal of consent | | | |
| Deletion, where it applies | | | |

## 8. Conclusion and sign-off

| Field | Content |
|---|---|
| Residual risk after the measures | Low / medium / high, with the reasons |
| Must the INPDP be consulted, or its authorisation obtained, before processing? | Counsel's answer |
| DPO or counsel opinion | Text, name, date |
| Decision | Go / go with conditions / no go. Founder, date |
| Shared with | The client institution (date); the INPDP (date, reference) |

---

# Part B — Pre-filled for the health prototype (Phase 7, synthetic data)

Filled from the Phase 7 design ([00](00-phase-7-start-and-specification-audit.md), [01](01-fhir-server-evaluation.md))
on 5 Dec 2026. **No real person's data is processed.** The rows show what a real deployment would have to assess.
**Re-checked on 6 Dec 2026 against what was built** ([03](03-health-bridge-and-health-cluster.md) to
[06](06-privacy-review.md)): B2, B6, B7 and B8 now say what exists, with its evidence; what was planned and not built is
marked so.

## B1. Identification

| Field | Content |
|---|---|
| Module | `services/health-bridge` (P7-D1) and the health screens of the web app and the clinic demo app (P7-D6) |
| Tiers | **T0**: clinical records, the emergency dataset, consents, access grants, the access log and break-glass events (they reveal that a person has a relationship with a clinic). T1: clinicians' professional identities |
| Controller | Prototype: none, as no real data is processed. A real deployment: to be decided with counsel (Q1(d)). The likely candidates are the clinic, or the authority that operates the health record source |
| Processor | CIVORA, for the bridge. Whether a technical intermediary that never views clinical content falls under medical secrecy: counsel, Q9 |
| Related records | Threat model T-48, T-49; ADR-001, 003, 006, 007, 012, 018, 025, 028; decision P7-DEC1 |

## B2. Description

| Field | Content |
|---|---|
| Purposes | (1) A patient lets a named clinic see a defined part of their record, for a period. (2) In an emergency, a clinician sees an emergency summary without consent (break-glass), under review. (3) The patient sees every access to their data (P7-AC2) |
| Data subjects | Patients (adults only: minors are out of scope until Q7-8 is answered); clinicians; break-glass supervisors |
| Data | Clinical records read from the authorised source (FHIR); the emergency dataset (proposal: allergies, current medications, active conditions; Q7-5, open to clinical review); consents; access grants; the access log; break-glass justifications and reviews; clinicians' names, roles and licence status (Q7-4) |
| Sources | Clinical records: the authorised health record source, **simulated** (adapter class 4, ADR-028). Consents: the patient. Licence status: a register, synthetic in the prototype |
| Recipients | The clinic's clinicians named in a grant; in break-glass, the clinician and the supervisor; the patient (their own log) |
| Flows | *As built:* patient → web app, signed in to the health client with tokens for the bridge only → health-bridge (consent, grant, log) ← clinic app (its own client, no address of the core). Bridge → simulated source (clinical records, read per request); bridge → FHIR store (Consent, AuditEvent, Provenance only). The core sees the patient's identity for the web app's own sign-in, never health data: its tokens are refused by the bridge, it has no route or credentials to the health cluster (T-48), and no clinical text reaches it (P7-AC3) |
| Storage | The health cluster only (`pg-health` for the bridge's records, Medplum for the FHIR copies), in the cell's country. No transfer abroad. Keys: the health cluster's own key service (a separate OpenBao, Transit keys that never leave it; finding S7-3, [08](08-key-service-gateway-monitoring-and-deployment.md) §3) |
| Retention | *As built:* clinical records are **not kept at all** (read for each request; no cache). Consents, the access log, emergency accesses, notices and anomalies: kept, never deleted automatically, until a period is set (Q7-9, privacy finding PR-5) |
| Automated decisions | The anomaly rules (P7-SEC4) flag accesses for a human; they decide nothing about the patient |

## B3. Legal checks

All **open**. Counsel's Tier H ([brief](../phase-1/validation/counsel-engagement-brief.md)): H1 = Q1(d), filings for
consent-based health access; H2 = Q9, medical secrecy for the bridge; H3 = review of this template. Until they are
answered: no real data, and Phase 7 is not accepted (P7-DEC1).

## B4. Necessity and proportionality (design)

| Data item | Why needed | Less is possible? |
|---|---|---|
| Emergency dataset | J6: a clinician must see allergies before treating | It is already the minimum proposed; clinical review may cut it further (Q7-5) |
| Full record view under a grant | Only what the patient's grant names, by record class | Grants are per class and per period, never "everything" by default |
| Access log | P7-AC2: the patient sees every access | Records who, when, what class, why; never the clinical content |
| Break-glass justification | T-49: review within 72 h | Free text, minimised; no clinical content required |
| Clinicians' identities | The patient must know who looked | Name, role, clinic; nothing else |

Consent is the basis for purpose (1). Break-glass (2) cannot rest on consent; its basis (vital interests is one ground
named in Art. 14) is for counsel to confirm.

## B5. Risks (first version)

| # | What could happen to the person | Source | L | S | Score |
|---|---|---|---|---|---|
| DR-1 | A clinician sees more than the patient granted | A policy error; a grant too broad | 2 | 3 | 6 |
| DR-2 | Break-glass is used without a real emergency | Misuse by an entitled clinician (T-49) | 2 | 3 | 6 |
| DR-3 | Clinical data reaches the core, its logs or its caches | A design or coding error (T-48, P7-AC3) | 1 | 3 | 3 |
| DR-4 | The wrong patient's record is shown | A wrong match between the account and the source's record | 2 | 3 | 6 |
| DR-5 | An access is missing from the patient's log, or a log entry is changed | A code path that skips logging; an administrator editing records ([01](01-fhir-server-evaluation.md) M-4) | 2 | 2 | 4 |
| DR-6 | A notice reveals health information to someone else | A break-glass notice by SMS or e-mail read by another person | 2 | 2 | 4 |
| DR-7 | The patient does not understand what they granted, or feels forced | Unclear wording; consent tied to an unrelated service | 2 | 2 | 4 |
| DR-8 | Records kept longer than needed | The cache not deleted; no retention period set (Q7-9) | 2 | 2 | 4 |
| DR-9 | Health data copied out of the platform | Export, screenshots, bulk reads (P7-SEC3) | 1 | 3 | 3 |
| DR-10 | The prototype is taken for a health service | Demonstration outside its context (P7-RISK) | 2 | 2 | 4 |
| DR-11 | The FHIR store is reached with a default or stolen credential | The first-boot administrator ([01](01-fhir-server-evaluation.md) M-3) | 1 | 3 | 3 |

## B6. Measures (status as built, 6 Dec 2026; DR-3, DR-4, DR-7 and DR-9 updated 10 Dec 2026)

| Risk | Measure | Evidence | Status |
|---|---|---|---|
| DR-1 | Cedar decides every read from the consent (kinds, period, clinician), the licence and the purpose; the FHIR store adds a per-client policy (P7-C4) | Authorisation matrix, 32 decisions (P7-T2); `bridge.db.test.ts`; journey J6 (nothing the consent does not name is shown) | **Tested** |
| DR-2 | Justification required (20 to 1000 characters, encrypted); emergency dataset only; 30 minutes; immediate notice to the patient and the supervising authority; review within 72 h, overdue flagged; anomaly rule on repeated use | Break-glass audits (P7-T3); break-glass journey ([05](05-journeys-and-fhir-conformance.md) §3) | **Tested** |
| DR-3 | Separate deployable, cluster, network; separate token audiences; no core credentials; bridge mode | T-48 probe; harness post-check of the core's database and logs (P7-AC3) | **Tested**. Keys in the health key service since 7 Dec (S7-3); NetworkPolicies on k3s (S7-6) |
| DR-4 | The account is linked to the record through the national eID (the bridge is its relying party; one national identity, one account; a refused attempt is in the record's patient's log). Before an emergency access the clinic sees the patient's name and year of birth and confirms; one check opens one access; every look-up is in the patient's log ([09](09-verified-link-identity-check-and-privacy-notice.md)) | `bridge.db.test.ts`; `unit.test.ts` (14 refused ID tokens); the harness (a second account refused; a wrong patient looked up and cancelled) | **Tested against the SIMULATED eID** (PR-1, PR-2). Still blocks real data: the real eID (Q7-11) and the clinical adviser's decision on what confirms a patient (Q7-5) |
| DR-5 | Every access passes through one bridge function that writes the log; append-only, hash-chained, signed checkpoints; mirrored to the FHIR store | `bridge.db.test.ts` (every access and refusal, tamper detection); journeys | **Tested** |
| DR-6 | Notices carry only the kind of event and a reference; shown in the health area, **not sent by SMS or e-mail** | Schema (fixed kinds); journeys | **Tested** |
| DR-7 | Plain wording in three languages; the consent screen shows the clinician, the kinds and the end date; refusing changes nothing else; withdrawing is one step | Journeys in Arabic and French; axe-core in three languages | **Built**. A health privacy notice **as a draft**, not in force, linked from the consent form (PR-3, [09](09-verified-link-identity-check-and-privacy-notice.md) §3). Native-speaker and counsel review **not done** (PR-4) |
| DR-8 | No cache: clinical records are never kept. Retention of the other records set when Q7-9 is answered | P7-AC3 tests | **Tested** for clinical records; retention **open** (PR-5) |
| DR-9 | No export route (P7-SEC3); anomaly rules on refusals, emergency use and reads after revocation (P7-SEC4) | `check-health-cluster.sh`; `bridge.db.test.ts` | **Tested**. Rate limits per client address at the health gateway and per person in the bridge, tested at the HTTP layer since 10 Dec (S7-5, S7-12; [08](08-key-service-gateway-monitoring-and-deployment.md) §2) |
| DR-10 | "Prototype, synthetic data, not a health service" on every health screen (P7-RISK) | Journeys check it on the patient's and the clinic's page | **Tested** |
| DR-11 | Default administrator refused, generated credentials; only the bridge reaches the store | Provisioning checks (P7-C1); T-48 probe (P7-C8) | **Tested** |

## B7. Rights

| Right | How (design) |
|---|---|
| Information | The consent screen (built). A health privacy notice in three languages: **a draft** that is not in force, with the controller, basis, retention and rights left to counsel (PR-3) |
| Access | The patient's access log and their consents and emergency accesses, with who, when, what and why (built, tested). The clinical record itself stays with its source |
| Rectification | Clinical content: at the source, which owns it. Consents: by the patient (withdraw and give again) |
| Withdrawal | One step, after a recent sign-in; effective at the next request, even while the FHIR store is down (built, tested) |
| Deletion | Consents and logs: per Q7-9. Clinical records: none kept |

## B8. Conclusion (prototype)

| Field | Content |
|---|---|
| Residual risk | **For the synthetic prototype: low**, as it processes no real person's data. **For real data: not acceptable yet.** DR-4 (wrong patient) stays at 2 × 3 = 6 until the link through the real eID and the clinical adviser's identity confirmation exist (both are built and tested on the simulated eID only); DR-7 at 2 × 2 until counsel completes the notice and the wording is reviewed; DR-8 open until a retention period is set. DR-1, DR-2, DR-3, DR-5, DR-6, DR-9, DR-10 and DR-11 have tested measures; their residual likelihood is for the DPO or counsel to judge |
| INPDP | Counsel, Tier H. No filing is made for the prototype, which processes no real data |
| DPO or counsel opinion | None yet. The engineering self-review is [06](06-privacy-review.md) |
| Decision | None. Phase 7 cannot be accepted, and no real data can be used, until counsel answers (P7-DEC1) |
