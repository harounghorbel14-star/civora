# 02 — Data protection impact assessment (DPIA): template, first version

| | |
|---|---|
| Deliverable | **P7-D7** "DPIA template" ([00 §1](00-phase-7-start-and-specification-audit.md)) |
| Date | 5 Dec 2026 (Phase 7, week 0). First version; completed for the prototype in week 10 (P7-T4) |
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
on 5 Dec 2026. **No real person's data is processed.** The rows show what a real deployment would have to assess. They
are re-checked in week 10 against what was built.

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
| Flows | Patient → web app → core (identity only) → health-bridge (consent, grant) ← clinic app. Bridge ↔ FHIR store (health cluster only) ↔ simulated source. **The core never receives clinical data** (P7-AC3) and has no credentials to the health cluster (T-48) |
| Storage | The health cluster only (`fhir-store`, its own keys, ADR-003, 012), in the cell's country. No transfer abroad |
| Retention | Clinical records: a short-lived cache in bridge mode, deleted on a schedule ([01](01-fhir-server-evaluation.md): `$expunge` works; no automatic expiry). Consents, access log, break-glass events: kept until a period is set (Q7-9) |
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

## B6. Measures (planned; status updated as the weeks are built)

| Risk | Measure | Evidence planned | Status |
|---|---|---|---|
| DR-1 | Cedar decides every request from the grant (class, period, clinic); the FHIR store adds a per-client policy (ADR-007 amendment, condition 4) | Authorisation matrix tests (P7-T2), weeks 2–3 | Planned |
| DR-2 | Justification required; emergency dataset only; time limit; immediate notice to patient and supervisor; review within 72 h | Break-glass audits (P7-T3), week 6 | Planned |
| DR-3 | Separate deployable, cluster, keys, network; no core credentials | Test that the core cannot reach the health cluster (week 1); test that no clinical data is in the core's databases, logs or caches (week 4) | Planned |
| DR-4 | The patient's identity is linked to the source record only through a verified identity link (Phase 3); the clinic sees the patient's name and date of birth to confirm | Tests with near-identical synthetic patients, week 4 | Planned |
| DR-5 | Every access passes through one bridge function that writes the log first; the log is append-only and hash-chained | P7-AC2 tests, week 5 | Planned |
| DR-6 | Notices say only that an emergency access happened and where to see it; no clinical content in any SMS or e-mail | Notice text tests, week 6 | Planned |
| DR-7 | Plain wording in Arabic, French and English; the grant screen shows class, clinic and end date; refusing changes nothing else; revoking is one step | Native-speaker review; Chromium journeys, week 7 | Planned |
| DR-8 | Scheduled deletion of the cache; retention of logs set when Q7-9 is answered | Deletion test, week 4 | Planned |
| DR-9 | No export route (P7-SEC3); rate limits and anomaly rules on reads (P7-SEC4) | Tests, weeks 5–6 | Planned |
| DR-10 | "Prototype, synthetic data, not a health service" on every screen (P7-RISK) | Chromium journeys check the banner, week 7 | Planned |
| DR-11 | Default administrator replaced before the store is reachable; only the bridge can reach it | Tests, week 1 (ADR-007 amendment, conditions 2 and 3) | Planned |

## B7. Rights

| Right | How (design) |
|---|---|
| Information | The grant screen and a health privacy notice, in three languages (text for counsel's review) |
| Access | The patient's access log (P7-API3) and their grants. The clinical record itself stays with its source |
| Rectification | Clinical content: at the source, which owns it. Grants and consents: by the patient |
| Withdrawal | Revoking a grant takes effect on the next request (P7-API1) |
| Deletion | Consents and logs: per Q7-9. Cached records: deleted on schedule |

## B8. Conclusion (prototype)

| Field | Content |
|---|---|
| Residual risk | Not assessed: the measures are planned, not built. Assessed in week 10 |
| INPDP | Counsel, Tier H. No filing is made for the prototype, which processes no real data |
| DPO or counsel opinion | None yet |
| Decision | None. Phase 7 cannot be accepted, and no real data can be used, until counsel answers (P7-DEC1) |
