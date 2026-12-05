# 10 — Security review, traceability, readiness and acceptance checklist (Phase 6, week 10)

| | |
|---|---|
| Specification items | Week 10 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)): "security review; records, traceability, readiness — acceptance checklist". P6-SEC1 to SEC5, P6-AC1 to AC3, P6-T1 to T3 |
| Who reviewed | The engineering team: a **self-review**, not an independent one. An external test of the whole application before real users is pilot gate PG-8 ([phase-3/08](../phase-3/08-pilot-gate.md)) |
| Inputs | Docs [01](01-case-types-and-workflow-engine.md)–[09](09-load-test.md); the Phase 6 migrations, modules and Cedar policies; the web app's request, appointment and Workspace pages; the core suite, the Chromium journey and the load test |
| Status | Review done on 4 Dec 2026. **No open high finding.** Four medium and two low findings are open, each with a plan (§2). **Nothing here is a formal acceptance**: acceptance is the founder's decision (§5) |

## 1. Method

1. **Trust boundaries added by Phase 6**, STRIDE per boundary:
   - citizen browser ↔ web app (request, document upload, appointment and inbox pages);
   - staff browser ↔ web app in Workspace mode;
   - web app ↔ core (case, document, appointment, notification and Workspace APIs);
   - core ↔ PostgreSQL (`cases`, `appointments`, `notifications` schemas);
   - core ↔ object store (sealed documents) and ↔ malware scanner;
   - core ↔ messaging (simulated e-mail and SMS);
   - the edge gateway ↔ the new public routes.
2. **Code read line by line:**
   - every `SECURITY DEFINER` function of the three schemas, with its `search_path`, its checks and its grants;
   - every row-level security policy;
   - the Workspace Cedar policies (W1–W5, FW1–FW2, WA1–WA3, FWA1–FWA2, WD1–WD2, FWD1);
   - the case, document, appointment and notification services;
   - template rendering;
   - the web app's server actions for requests, documents, appointments and Workspace steps.
3. **Configuration:** the staff realm's clients, the gateway routes and their limits, the pack's case types.
4. **Tests as evidence:** each finding is fixed with a test that would catch it again, or open with a plan.
5. **Severity:** as in Phase 3 ([phase-3/13 §1](../phase-3/13-security-review-and-readiness.md)).
   - *High*: an attacker, without the victim's help, can act as someone else or read another person's or institution's data.
   - *Medium*: needs particular conditions, weakens a defence in depth, or harms availability.
   - *Low*: hardening.

## 2. Findings

| # | Severity | Finding | Status | Plan |
|---|---|---|---|---|
| SR6-1 | Medium | The relay, the dispatcher and the deadline sweep run with the same database role as requests (`civora_core_app`). That role may therefore run `cases.claim_outbox`, `appointments.claim_outbox` and `notifications.record_messages`. These read every tenant's outbox entries (identifiers and states, no names) and write an inbox message for any person. A flaw that let a request run its own SQL would reach them | Open | A second role for background work (`civora_core_worker`) with its own pool; the request role loses these grants. Needs the cell's secrets and charts to carry a second database credential |
| SR6-2 | Medium | The staff realm still has the public client `civora-workspace`, with the authorization-code flow enabled. Its tokens are bearer tokens: not bound to a key, unlike those of `civora-staff-web` (the Workspace web app), and the core accepts them. Staff still need their password and their security key to get one. Invitation e-mails name this client for their action link | Open (the remaining part of Phase 3's SR-4) | Invitations name `civora-staff-web`; the public client is switched off; the core accepts staff tokens only from listed clients (`azp`). The realm tests that sign in through `civora-workspace` move to the web app's client |
| SR6-3 | Medium (availability) | Appointment places can be held. Each account may hold up to the office's per-person limit at every office, and may book and cancel without limit. A few accounts could keep a small office's week full | Open | In place: account creation is limited per address and needs a verified e-mail; the edge allows 20 API calls a minute per address. To add: a daily quota of bookings and changes per person (as the `iam` quotas), and absences counted against the person |
| SR6-4 | Medium (privacy) | Retention of cases and documents is `null` in every case type until Q6-5 is answered. Nothing is ever deleted, as decided, so records accumulate | Open, **blocked on the founder and counsel (INPDP)** | A pilot gate: retention periods set per case type, then a deletion job tested on synthetic data |
| SR6-5 | Low | `appointments.book` does not itself check the linked request: that it is the caller's, still open, and handled at the same office. The service checks all three through the cases module's public interface, and tests cover them: another person's request answers 404, another office's 409 | Accepted for now | The appointments schema does not read the cases tables (module boundary). A cases function the appointments schema may call would move the check into the database |
| SR6-6 | Low | Each case's event chain is hash-linked but not anchored outside the database. Someone with the database owner's rights could rewrite a history and recompute the chain. The application role cannot write events at all | Open | Anchor chain heads periodically in the consent-audit store, or in a signed checkpoint |

**Found and fixed during weeks 9–10** (not security findings, recorded for completeness):
- The Workspace day page lost its date when sign-in was needed.
- The load test tool read the wrong table and the wrong field of a reason code; its first run would have exercised nothing.
- The AC1 test caught the load test tool naming a case type in the core's source. The workload now comes from a
  profile file outside the source (`services/core/load/`), and the rest is read from the pack.
- The load test tool started the core with the database owner's connection, not the request role. The owner bypasses
  row-level security, so every staff member's `/v1/me` answered with the same person and the setup failed. The tool
  now runs the core as `civora_core_app`, as a cell does. The core itself was not at fault: it relies on the role, and
  the cells, the tests and the deployment manifests all use it.

**Found by the review of PR #35 (5 Dec 2026), fixed in a follow-up pull request.** PR #35 was merged before these
fixes were pushed, so `main` lacked them until the follow-up was merged. The review was the author's own, like the rest
of this section: it is not independent. Each fix has a test that fails without it and passes with it.

| # | Kind | Finding | Fix and test |
|---|---|---|---|
| CR-1 | Correctness | The office dashboard took the actor of a case's last event as the one who closed it. A withdrawal while the office waited for the applicant ends the wait, and the system's deadline move (`sla-extended`) follows it. The withdrawal was then counted as an office decision, in the processing time and in the deadlines met | The last event that is not the system's. An end-to-end test withdraws a request after a week's wait |
| CR-2 | Security, Medium | The limits of recovery at a counter (an agent: 10 attempts an hour; a person: 3 recoveries in 24 hours) were counted before the attempt was recorded, with no lock. Attempts made at the same time all got past them | Each attempt takes a transaction lock on the agent, then on the person, before counting (migration `1766534400000_iam-recovery-limits`). Database tests make 15 and 6 attempts at once: exactly 10 and 3 go through |
| CR-3 | Security, Medium | The person limit is for both paths together ([08 §4](08-journeys-configuration-and-counter-recovery.md)). The eID path (Phase 3) counted only its own recoveries, so 3 at a counter left 3 more by eID | Both paths take the same lock on the person and count both kinds of recovery. A test recovers twice at a counter and once by eID; then neither path recovers |
| CR-4 | Audit, Low | A recovery whose Keycloak reset found no account stayed "recovered" in the audit table and counted towards the person's limit | Recorded as `account-unavailable`, by the same agent and within 10 minutes only. Unit and database tests |
| CR-5 | Reliability | When recording a sent e-mail or SMS failed, the message was put back to be retried, and so sent again | A message the provider accepted is never rescheduled. The record is tried twice, then the failure is logged ([06 §2](06-notifications.md)). Unit tests |
| CR-6 | Data | An e-mail skipped for want of an address was recorded as "no verified phone number" | The reason follows the channel. Unit test |
| CR-7 | Reliability | On shutdown, the deadline sweeper did not wait for a sweep under way, which could then run on a closing database pool | Shutdown waits for it. Unit tests |

With these fixes the core suite passes 334 of 334 locally (PostgreSQL, SoftHSM, SeaweedFS and ClamAV required).

## 3. What was checked and holds

**Tenant and office isolation (SEC1, SEC2, SEC3).**
- The tenant comes from the staff token only.
- Every table of the three schemas has row-level security. The application role writes only through functions with a fixed `search_path`.
- Those functions check again, in the database, what Cedar decided in the core:
  - the tenant;
  - the office's membership;
  - the assignee, for an officer's step;
  - supervision, for a supervisor's step;
  - four-eyes.
- An unknown case and another tenant's case give the same answer.
- Negative tests: across tenants, offices, assignees and roles (docs [02](02-offices-assignment-queues-and-status-page.md), [05](05-appointments-with-capacity.md), [07](07-workspace-dashboards-and-citizen-requests.md)). In the journey, an officer of another office sees neither the case nor its appointments.

**Uploads (SEC4).**
- The type is read from the file's first bytes. At most 10 MB.
- Scanned by ClamAV before anything is stored. When the scanner cannot answer, the upload is refused.
- Sealed with an envelope key; the SHA-256 is checked on every read.
- Downloads are attachments, with `nosniff`, a sandboxing CSP and a name the server makes.
- The journey checks, with a full database dump and the logs, that no document content is stored outside the object store.

**Audit (SEC5).** Every transition, assignment, deadline event and appointment change is an append-only event. Triggers refuse updates and deletes. Each case's chain verifies on every read (SR6-6 for its limit).

**Inputs.**
- Intake is checked against the case type's JSON schema, with `additionalProperties: false` and maximum lengths.
- Templates substitute four named values as plain text.
- The web app's server actions check every field before calling the core and redirect only within the site. Their notices come from an allow-list.

**Sessions.** The Workspace web app signs in through `civora-staff-web`: a confidential client with `private_key_jwt`, pushed authorization requests and DPoP-bound tokens, checked by the core (SR6-2 for the client that remains).

**Edge.** Every Phase 6 route is under the `/v1/*` limit. Document uploads have their own, lower limit.

## 4. Traceability

Every item of the original specification ([00 §1](00-phase-6-start-and-specification-audit.md)), where it is built and what shows it.

| Item | Built in | Evidence | State |
|---|---|---|---|
| P6-OBJ | Weeks 1–9 | J1 (partly), J4, J7 end to end on synthetic civil-status and consular services ([08 §2](08-journeys-configuration-and-counter-recovery.md)) | Built on synthetic data |
| P6-D1 Workspace web app | [07](07-workspace-dashboards-and-citizen-requests.md), [08 §5](08-journeys-configuration-and-counter-recovery.md) | Chromium journey, axe-core, CSP | Built |
| P6-D2 Citizen request flow | [07](07-workspace-dashboards-and-citizen-requests.md) | Chromium journey in ar, fr, en | Built |
| P6-D3 Configurable case types | [01](01-case-types-and-workflow-engine.md), [08 §3](08-journeys-configuration-and-counter-recovery.md) | AC1 test | Built; real case types wait for Q6-2 |
| P6-D4 Appointments with capacity | [05](05-appointments-with-capacity.md), [08 §5](08-journeys-configuration-and-counter-recovery.md) | Database and API tests (concurrency); J4 | Built |
| P6-D5 Notifications | [06](06-notifications.md) | AC3 tests; load probe ([09](09-load-test.md)) | Built; simulated providers (Q6-4) |
| P6-D6 Dashboards | [07](07-workspace-dashboards-and-citizen-requests.md) | API and journey tests | Built |
| P6-A1 Modules | `cases`, `appointments`, `notifications` | `arch:check` (module boundaries) | Built |
| P6-A2 Workflow engine | [01](01-case-types-and-workflow-engine.md) | Engine unit tests; AC1 | Built |
| P6-A3 Outbox events | [01](01-case-types-and-workflow-engine.md), [06](06-notifications.md) | Relay database tests (two relays, leases) | Built |
| P6-F1 Intake forms | [01](01-case-types-and-workflow-engine.md), [07](07-workspace-dashboards-and-citizen-requests.md) | Schema tests; journey | Built |
| P6-F2 Documents and checklist | [03](03-documents-checklist-and-malware-scanning.md) | EICAR refused; checklist; journey | Built |
| P6-F3 Assignment and queues | [02](02-offices-assignment-queues-and-status-page.md) | Negative tests; journey | Built |
| P6-F4 SLA timers and escalation | [04](04-deadlines-and-escalation.md) | Controlled-clock tests | Built |
| P6-F5 Correction loop | [04](04-deadlines-and-escalation.md), [07](07-workspace-dashboards-and-citizen-requests.md) | Tests; journey | Built |
| P6-F6 Reason codes | [01](01-case-types-and-workflow-engine.md) | Tests; journey | Built |
| P6-F7 Booking and rescheduling | [05](05-appointments-with-capacity.md), [08 §5](08-journeys-configuration-and-counter-recovery.md) | Tests; J4 | Built |
| P6-F8 SMS, e-mail, push (simulated) | [06](06-notifications.md) | Tests; journey inbox | E-mail and SMS simulated; **push not built** (no mobile app, Phase 3 A2) |
| P6-F9 Dashboards | [07](07-workspace-dashboards-and-citizen-requests.md) | Tests | Built |
| P6-SEC1–SEC5 | §3 | §3 | Built; findings in §2 |
| P6-T1 Workflow unit tests | [01](01-case-types-and-workflow-engine.md) | Core suite | Done |
| P6-T2 E2E J1, J4, J7 | [08 §2](08-journeys-configuration-and-counter-recovery.md) | Chromium journey | J7 runs; J4 runs without its Guide part (procedure 28 has no source yet); **J1 blocked** (procedure 36) |
| P6-T3 Load test | [09](09-load-test.md) | Three 10-minute runs at 200 officers and 5,000 submissions an hour, one of them on a CI runner (the nightly job): no error, nothing lost, chains intact | Run; **indicative**, not production capacity (Q6-6). A slow tail in run 1 (about 1 % of officers' writes near 2 s) was not reproduced and is not explained ([09 §5](09-load-test.md)) |
| P6-DB1–DB9 | Migrations of weeks 1–6 | Database tests | Built |
| P6-API1–API4 | [01](01-case-types-and-workflow-engine.md)–[05](05-appointments-with-capacity.md) | OpenAPI contract check; API tests | Built |
| P6-DEP | P3, P5 | [00](00-phase-6-start-and-specification-audit.md) | P3 about 97 %; P5 built, procedures not published |

## 5. Acceptance checklist

The three acceptance criteria of the specification. "Shown in tests" means the evidence exists; **acceptance itself is the founder's decision** and is not recorded here.

| Criterion | Evidence | Shown in tests | What acceptance still needs |
|---|---|---|---|
| **P6-AC1** Three case types configurable without code | [08 §3](08-journeys-configuration-and-counter-recovery.md): four case types (three in the pack, one added in the test) | Yes, on synthetic case types | Real case types from an institution (Q6-2); the founder's decision |
| **P6-AC2** SLA escalations fire correctly | [04 §5](04-deadlines-and-escalation.md), controlled clock: at the deadline and not one second before, once; the clock stops while waiting for the applicant; escalated again after a new deadline; never on a closed case | Yes | The institution's real deadlines and holiday calendar; the founder's decision |
| **P6-AC3** Citizen sees status changes within 1 minute | [06 §5](06-notifications.md): about 2 s on one machine, no load. [09 §4](09-load-test.md), under the load of T3: 54 probes in three runs, none missed; on the request within 26 ms, in the inbox within 2,042 ms (e-mail and SMS not sent under load) | Yes, on one machine with simulated providers | A real provider's delay for e-mail and SMS (Q6-4); a retried send is not within a minute (doc 06); the founder's decision |

## 6. Readiness

**Ready for a demonstration on synthetic data:**
- an institution with offices;
- three case types;
- requests in Arabic, French and English, documents scanned;
- officers and supervisors in the Workspace;
- deadlines, appointments and notifications.

**Not ready for real users.** These must be closed first:

| Before a pilot | Owner |
|---|---|
| An institution and a contract (Q6-1); its real case types, documents, deadlines and reason codes (Q6-2) | Founder |
| Retention per case type (Q6-5, SR6-4) | Founder, counsel |
| Real SMS and e-mail providers (Q6-4; pilot gates PG-4 and PG-6) | Founder |
| SR6-1, SR6-2, SR6-3 closed | Engineering |
| The texts read by native speakers (Arabic first) and by the institution; the new pages used with a screen reader and with a keyboard alone | Founder, reviewers |
| An external security test of the whole application (PG-8); the Phase 3 pilot gates | Founder |
| Capacity measured on the chosen hosting, not on a developer machine (Q6-6) | Founder, engineering |

## 7. Not accepted

Phase 6's build is finished as planned, except where §4 says otherwise:
- push notifications;
- J1;
- what waits for an institution.

**No acceptance criterion is recorded as accepted.** The founder decides on the evidence above.
