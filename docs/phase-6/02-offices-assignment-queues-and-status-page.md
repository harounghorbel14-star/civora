# 02 — Week 2: offices, jurisdiction routing, assignment and queues in Cedar; the status page on the case engine

| | |
|---|---|
| Date | 3 Dec 2026 |
| Scope | Week 2 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)) |
| Result | **Built and tested on synthetic data.** No Phase 6 acceptance criterion is claimed. Office, jurisdiction and assignment rules (P6-SEC2) are now enforced; AC1–AC3 still need weeks 3–9 |
| Data | Synthetic only (ADR-025). Offices, jurisdictions and staff are test fixtures. The jurisdiction codes follow the ISO 3166-2:TN shape (for example `TN-11`), but no real office is represented and no real territorial competence rule is encoded (Q6-1, Q6-2) |

## 1. What week 2 covers

| Spec item | What exists now | Evidence |
|---|---|---|
| P6-F3 queues and assignment | Offices are organisation units of the institution, each serving declared jurisdictions. A new case goes to the institution's one active office for the applicant's jurisdiction. Officers claim unassigned cases; a supervisor of the office assigns or reassigns them, to a member of the office only. Queues per office: officer, supervisor, applicant; filters mine, unassigned, all | migration `1765929600000`, DB and e2e tests |
| P6-SEC2 office, jurisdiction, assignment | Five Cedar rules and two forbids (`workspace.cedar`), decided before every staff read or change; the database checks the same facts again | 24-decision table, DB and e2e tests |
| P6-SEC3 object-level authorisation | Staff see only the cases of their units; another office of the same institution gets "not found", like another tenant | DB and e2e tests |
| P6-SEC5 audit | Assignments are hash-chained events, with the assignee in the event's data. The hash covers that data | DB tests |
| P3-R2 status page | Reads the case engine by exact reference. The one-time code goes to the applicant's e-mail from their citizen account, looked up after the answer is sent. The synthetic directory remains in dev and test when `SYNTHETIC_CASES=on` | unit and e2e tests |

## 2. Offices and routing

**What an office is.** An organisation unit (a branch or a team in iam) declared as an office by the tenant administrator, with its name in ar/fr/en and the jurisdictions it serves.

- `PUT /v1/workspace/offices/{unitId}` (tenant administrator). The API checks that the unit exists in the caller's institution through the identity-access public API. There is no foreign key into iam (ADR-001).
- `GET /v1/case-offices` and `GET /v1/case-offerings` (public) list the jurisdictions where each institution takes applications.
- `POST /v1/cases` now requires `jurisdiction`.

**Rules the database enforces** (`cases.set_office`, `cases.open_case`):
- Within an institution, a jurisdiction belongs to one active office at most. An overlap answers 409. Changes are serialised per tenant (advisory lock), so two concurrent changes cannot both take a jurisdiction.
- An office cannot drop a jurisdiction, or close, while it has open cases of that jurisdiction. Otherwise those cases would sit where nobody may act on them, because rule FW2 refuses any action other than viewing on a case outside its office's jurisdictions. **Moving open cases between offices is not built.**
- A case opened before week 2 has no office. No member of staff sees it; the applicant still does. This affects development databases only.

## 3. Who may do what

Staff units come from iam at every request, through the new `STAFF_DIRECTORY` port of identity-access: `memberships`, `roleIn`, `unitExists`.
- A role in a branch holds in the teams under it, as `iam.unit_role` already defines.
- "Supervisor" outranks "member".
- A membership removed in iam takes effect on the next request.

| Action | Cedar rule | Also checked in the database |
|---|---|---|
| See a case | W1: the case's office is one of the caller's units | Row-level security on `case`, `case_event`, `case_document`, `task` |
| Take an officer step | W2: officer role, member of the office, **the case is assigned to the caller** | `apply_transition` refuses an officer who is not the assignee |
| Take a supervisor step | W3: supervisor role, supervises the office | `apply_transition` refuses a supervisor of another office |
| Claim | W4: officer role, member of the office, nobody assigned | `assign_case`, versioned: two concurrent claims, exactly one wins |
| Assign or reassign | W5: supervisor of the office, and the assignee is a member of the office (checked in iam) | `assign_case` checks who may assign. Membership of the assignee is checked by the API only (iam is another module's schema) |
| Anything | FW1: never across institutions. FW2: an office acts only on cases of its jurisdictions | Tenant checks in every function |

**Four-eyes is tighter now.** It looks at the step that led to the current state, not at the last event. An assignment in between no longer hides who proposed the decision, and no longer blocks a different supervisor.

**The applicant never sees assignments.** Their history shows public status changes only.

## 4. The status page on the engine

- `cases.status_by_reference` answers one exact reference with:
  - the public status and its date (a new `public_status_at` column, which moves only when the public status changes, so internal activity such as an assignment does not show);
  - the institution's names;
  - the applicant's person id.
- `EngineCaseStatusDirectory` uses it.
- `StatusAccess` resolves the applicant's e-mail through `PERSON_CONTACTS` **after** the answer is sent, so the response time does not reveal whether the reference exists. If there is no contact, no code is sent and the answer is the same.
- **No SMS** for engine cases: the citizen account holds no verified phone that identity-access exposes to other modules yet.

## 5. Tests

| Suite | Tests | What it adds in week 2 |
|---|---|---|
| `packages/policies` `index.test.ts` | 14 (1 new) | 24 workspace decisions (`cases/workspace.json`): view, act, validate, claim, assign; tenant and jurisdiction forbids; no evaluation errors |
| `cases.db.test.ts` | 19 (5 new) | Offices (admin only, overlap, foreign unit, format); routing; office isolation; claim races; assignment rules and its event data; tampering with the assignee; four-eyes across an assignment; the hash unchanged for events without data; an office keeps jurisdictions with open cases; exact-reference lookup |
| `cases.e2e.test.ts` | 9 (3 new) | With real iam units and memberships: offices through the API; routing; office isolation; queues; claim, conflict, assignment within the office only, a branch supervisor assigning in its team; the whole correction loop with assignment; the status lookup |
| `status-access.test.ts` | +1 | Engine cases: contact looked up after the answer; no contact gives the same answer and no code; no SMS |
| `staff-directory.test.ts` | 2 (new) | Branch roles reach teams; supervisor outranks member |

Full core suite: **245 of 245 pass** locally. Also run locally:
- OpenAPI regenerated and checked (84 paths, 95 operations);
- typecheck, module boundaries and pack verification.

The migration's down path is exercised by the existing migrations test. It refuses to go below week 2 if assignment events exist, rather than drop them.

## 6. What is not done, and limits

- **Not built:**
  - moving open cases between offices;
  - assignment by rules (round robin, workload);
  - delegation while someone is absent.

  Assignment is manual (claim or supervisor).
- **Whether the assignee may act is not checked when assigning.** W5 checks membership of the office, not the officer role. A member without an officer role can be assigned but cannot act; a supervisor reassigns.
- **No real institution.** The offices, jurisdictions, territorial competence and who supervises whom are synthetic. Real competence rules need the institution and a legal source (Q6-1, Q6-2).
- **No acceptance.** AC1 (a new case type by configuration only, with documents and deadlines) waits for weeks 3, 4 and 9. AC2 (deadlines) waits for week 4. AC3 (status within a minute) waits for week 6.
