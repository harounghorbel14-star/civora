# Phase 6 — Civil Registry Workflows (Workspace v1): start record and specification audit

| | |
|---|---|
| Started | **3 December 2026**, decision **P6-D0**: the founder's instruction "Kamel phase 5 lkol w taada li phase 6" (finish all of Phase 5, move on to Phase 6). Phase 5's build is finished but **not accepted**; its open items are carried over ([phase-5/13](../phase-5/13-phase-5-close-out.md)) |
| Dependencies | "Dependencies: P3, P5" (Phase 0 §19). **P3** (identity): about 97 %. What remains does not block the case engine: the mobile app, and the counter-assisted flows that need this phase's Workspace. **P5** (catalogue): built; procedures not yet published. A case type names a catalogue service code, and the Workspace shows only published versions ([phase-5/13 §4](../phase-5/13-phase-5-close-out.md)) |
| Roadmap | The 15 phases are unchanged (canonical order 0 → 15). Phase 6 keeps its full original scope, deliverables and acceptance criteria (P1-D4) |
| Data | **Synthetic only** (ADR-025): a demo institution, synthetic citizens, synthetic case types. No real civil-status register, no real request and no real document is used. J7 needs "a contract: a real deployment" (Phase 0 §7), and there is none |
| Status | **Built, not accepted** (4 Dec 2026). Weeks 1–10 are recorded in [01](01-case-types-and-workflow-engine.md)–[10](10-security-review-readiness-and-acceptance.md). Not built: push notifications and journey J1 (blocked on a source). The acceptance criteria are shown in tests on synthetic data; acceptance is the founder's decision ([10 §5](10-security-review-readiness-and-acceptance.md)). Close-out and carry-over: [11](11-phase-6-close-out.md) (5 Dec 2026) |

## 1. Original Phase 6 specification (Phase 0 §19, word for word)

| ID | Original text |
|---|---|
| P6-OBJ | Objectives: request intake, case management and appointments, demonstrated on civil-status and consular-type services. |
| P6-D1 | Deliverable: Workspace web app (officers) |
| P6-D2 | Deliverable: citizen request flow |
| P6-D3 | Deliverable: configurable case types |
| P6-D4 | Deliverable: appointments with capacity |
| P6-D5 | Deliverable: notifications |
| P6-D6 | Deliverable: dashboards |
| P6-A1 | Architecture: `cases`, `appointments`, `notifications` modules |
| P6-A2 | Architecture: workflow engine (state machine per case type, configured in country pack) |
| P6-A3 | Architecture: outbox events |
| P6-F1 | Features: intake forms (JSON-schema driven) |
| P6-F2 | Features: document upload and checklist |
| P6-F3 | Features: assignment and queues |
| P6-F4 | Features: SLA timers and escalation |
| P6-F5 | Features: request-for-correction loop |
| P6-F6 | Features: approval/rejection with reason codes |
| P6-F7 | Features: appointment booking/rescheduling |
| P6-F8 | Features: SMS/email/push notifications (simulated providers) |
| P6-F9 | Features: officer and supervisor dashboards |
| P6-DB1 | Database: `cases.case` |
| P6-DB2 | Database: `cases.case_event` |
| P6-DB3 | Database: `cases.case_document` |
| P6-DB4 | Database: `cases.task` |
| P6-DB5 | Database: `appointments.office_calendar` |
| P6-DB6 | Database: `appointments.slot` |
| P6-DB7 | Database: `appointments.appointment` |
| P6-DB8 | Database: `notifications.message` |
| P6-DB9 | Database: `notifications.template` |
| P6-API1 | `POST /v1/cases`, `GET /v1/cases/{id}`, `POST /v1/cases/{id}/documents`, `POST /v1/cases/{id}/transitions` |
| P6-API2 | `GET /v1/workspace/queues`, `POST /v1/workspace/cases/{id}:assign` |
| P6-API3 | `GET /v1/offices/{id}/slots`, `POST /v1/appointments`, `PATCH /v1/appointments/{id}`, `DELETE /v1/appointments/{id}` |
| P6-API4 | `GET /v1/me/cases` |
| P6-DEP | Dependencies: P3, P5 |
| P6-SEC1 | Security: tenant RLS |
| P6-SEC2 | Security: ABAC (office/jurisdiction/assignment) |
| P6-SEC3 | Security: object-level authorisation tests |
| P6-SEC4 | Security: malware scanning of uploads |
| P6-SEC5 | Security: audit on every transition |
| P6-T1 | Testing: workflow unit tests |
| P6-T2 | Testing: E2E journeys J1/J4/J7 (Section 7) |
| P6-T3 | Testing: load test (e.g. 200 concurrent officers, 5,000 submissions/hour per cell [A]) |
| **P6-AC1** | **Acceptance: three case types configurable without code** |
| **P6-AC2** | **Acceptance: SLA escalations fire correctly** |
| **P6-AC3** | **Acceptance: citizen sees status changes within 1 minute** |
| P6-TIME | Time: 10 weeks |
| P6-RISK | Risks: institution-specific variation (mitigate: configuration over customisation) |
| P6-BUD | Budget: 200–300k TND |

**Journeys (Phase 0 §7).**
- **J7** (an officer processes civil-status requests) is the core of the phase. Its queue view has:
  - missing-document flags, pre-checked against the checklist;
  - SLA timers;
  - a correction loop with the citizen notified;
  - approval with pick-up or e-delivery;
  - a dashboard of backlog, processing time and rejection reasons.
- **J1** (passport) and **J4** (birth extract and consular appointment): in Phase 0, booking and status depend on the
  institution adopting the Workspace, or on an authorised integration. Here they run against the synthetic institution.
  They are deep-links to official services wherever CIVORA is not authorised to take the request.

## 2. Inherited decisions and constraints

| Source | What it requires of Phase 6 |
|---|---|
| ADR-001 | Three bounded contexts: `cases`, `appointments`, `notifications` (placeholders since Phase 2). Each has its own schema. They talk through their public APIs or events, never through each other's tables |
| ADR-003, ADR-016 | Case data is T1/T2 personal data on the core cluster. **Tenant = institution**, taken from the staff token only. Isolation is layered: Cedar forbids cross-tenant access, `SET LOCAL` and row-level security filter rows, and every action is audited |
| ADR-006 | Cedar for the office, jurisdiction and assignment rules (SEC2), evaluated in-process. Row-level security stays the data-layer guard |
| ADR-008 | **An outbox table in each module's own schema**, written in the same transaction. A relay publishes to BullMQ (at least once); consumers are idempotent. Events carry references, not personal data |
| ADR-017 | **Case types live in the country pack** as reviewed, integrity-checked data. Unverified values are `null`, never guessed. A case freezes the pack version it was opened under. Tenant deadlines may be shorter than a rule pack's ceiling, never longer. A `synthetic-development-only` pack is refused in pilot and production |
| ADR-020 | Uploads go to S3-compatible storage (SeaweedFS in the dev cell), per-tenant prefixes, envelope encryption, object lock for evidence |
| ADR-022 | Identifiers, time and money conventions; deadlines in the cell's time zone, working days from the pack's calendar |
| ADR-014 | Accessibility and right-to-left release gates for the Workspace and the citizen flow |
| Phase 3 | Officers sign in through the staff realm. The tenant comes from the token, and offices are org units (branches and teams) with `member` / `supervisor` roles. The Workspace client must be a confidential backend-for-frontend with PAR, DPoP and `private_key_jwt`, like the web app (doc phase-3/14 §5). It needs the adaptive device cookie (doc phase-3/15). Counter-assisted recovery and counter-issued mandates were left for the Workspace (doc phase-3/12). The public status page (P3-R2) runs on a synthetic directory until this case engine replaces it |
| Phase 5 | Case types name catalogue service codes. The Workspace and the citizen flow show only the **published** version of a service |
| Phase 1 (Workspace RF) | The commercial Workspace (bank complaints, FR-60–FR-66) must run on the same engine. Its deadline ceilings, exclusions and statements come from rule packs, so the engine reads deadlines from data and counts working days from the pack's calendar |

## 3. Open questions that Phase 6 must not assume away

| # | Question | Owner | Until answered |
|---|---|---|---|
| Q6-1 | Which institution pilots the civil-status Workspace, under which contract | Founder | A synthetic demo institution only. Nothing is presented as a real municipality's service |
| Q6-2 | The real requirements of each civil-status case type (documents, deadlines, reason codes), from the institution | Founder / institution | The pack's case types are **synthetic examples**, marked `synthetic-development-only`. Each names the catalogue service it would serve. Values not taken from an official source are `null` or marked illustrative |
| Q6-3 | Malware scanning engine for uploads (SEC4) | Engineering, then founder | Proposed in week 3: a scanner in its own process behind a port, tested with the EICAR test file. Nothing is accepted unscanned |
| Q6-4 | Real SMS, e-mail and push providers | Founder | Simulated providers, as the specification says (F8). The messaging port from Phase 3 is reused |
| Q6-5 | Retention of case documents and case records | Founder / counsel (INPDP) | Retention is a field of the case type, `null` until set. Nothing is deleted automatically while it is `null` |
| Q6-6 | Where the load test runs (T3: 200 officers, 5,000 submissions per hour) | Founder (hosting) | On CI runners against the dev cell. The result is labelled indicative, not a measurement of production capacity |
| Q6-7 | "Within 1 minute" (AC3): through which channel (page refresh, server-sent events, push) | Engineering | Measured from the transition to the citizen's status view and the notification; designed in week 6 |

## 4. Plan (10 weeks)

| Week | Work | Proves |
|---|---|---|
| 1 | Case types in the country pack (D3, A2, F1): schema, three synthetic civil-status types. The workflow engine (T1). The `cases` schema (DB1–DB4) with tenant isolation (SEC1), append-only hash-chained events (SEC5) and an outbox (A3). `POST /v1/cases`, `GET /v1/cases/{id}`, transitions, `GET /v1/me/cases` | unit tests of the engine; database tests (isolation, append-only); API tests |
| 2 | Office, jurisdiction and assignment rules in Cedar (SEC2) with object-level authorisation tests (SEC3); assignment and queues (F3, API2); the public status page on the real engine | negative tests across tenants, offices and assignees |
| 3 | Documents: upload to object storage, checklist, malware scanning (F2, DB3, SEC4, API1 documents) | EICAR refused; checklist flags |
| 4 | SLA timers and escalation on the pack's calendar (F4, AC2); correction loop (F5); reason codes (F6) | escalation tests with a controlled clock |
| 5 | Appointments: calendars, slots with capacity, booking, rescheduling, cancelling (D4, F7, DB5–DB7, API3) | capacity under concurrent bookings |
| 6 | Notifications: templates, simulated SMS, e-mail and push, the outbox relay (D5, F8, DB8–DB9, A3); status within a minute (AC3) | timed status-change test |
| 7–8 | The Workspace web app for officers (D1), as a confidential client with PAR and DPoP; dashboards (D6, F9); the citizen request flow in the web app (D2) | Chromium journeys; accessibility audit |
| 9 | J1, J4, J7 end to end (T2); three case types configured without code (AC1); counter-assisted recovery (Phase 3 carry-over) | the acceptance suite |
| 10 | Load test (T3); security review; records, traceability, readiness | acceptance checklist |
