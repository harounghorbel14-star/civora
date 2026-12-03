# 01 — Week 1: case types in the country pack, the workflow engine, the `cases` schema and the case API

| | |
|---|---|
| Date | 3 Dec 2026 |
| Scope | Week 1 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)) |
| Result | **Built and tested on synthetic data.** Not an acceptance of any Phase 6 criterion: AC1 is shown in part (§7), AC2 and AC3 need weeks 4 and 6 |
| Data | Synthetic only (ADR-025). The three case types are examples written for development, not taken from an institution or an official text (Q6-2) |

## 1. What week 1 covers

| Spec item | What exists now | Evidence |
|---|---|---|
| P6-D3 configurable case types | Case types are JSON files in the country pack, checked when the pack loads; three synthetic civil-status and consular types | `packages/country-packs/tn/case-types/`, `schema/case-type.schema.json` |
| P6-A2 workflow engine | A state machine per case type: `decide`, `availableTransitions`, `nextQueue`, `intakeValidator` | `packages/country-packs/src/case-types.ts` |
| P6-A1 `cases` module | Schema `cases`, repository, service, API. `appointments` and `notifications` are still empty (weeks 5, 6) | `services/core/src/modules/cases/` |
| P6-A3 outbox events | Every opening and every transition writes an outbox row in the same transaction. **The relay is not built** (week 6) | migration `1765843200000_cases.sql` |
| P6-F1 intake forms | The intake is validated against the case type's JSON Schema (closed objects, 16 KB at most) | engine and e2e tests |
| P6-F5 correction loop | The engine and the states exist (`correction-requested`, the applicant's `resubmit`). **The citizen is not notified yet** (week 6), and the SLA clock does not stop yet (week 4) | e2e test |
| P6-F6 reason codes | Correction and rejection transitions require a reason code of their kind; the applicant sees the reason in three languages | engine and e2e tests |
| P6-DB1–DB4 | `cases.case`, `cases.case_event`, `cases.case_document` (no upload path until week 3), `cases.task` | migration |
| P6-API1 | `POST /v1/cases`, `GET /v1/cases/{id}`, `POST /v1/cases/{id}/transitions`. **`POST /v1/cases/{id}/documents` is week 3** | OpenAPI contract |
| P6-API4 | `GET /v1/me/cases` | e2e test |
| P6-SEC1 tenant RLS | Row-level security on every table; tenant from the token only | database and e2e tests |
| P6-SEC3 object-level authorisation | Tests across tenants and applicants. **Office, jurisdiction and assignment come in week 2** | database and e2e tests |
| P6-SEC5 audit on every transition | Append-only events, hash-chained, checked on every staff read | database tests |
| P6-T1 workflow unit tests | 11 engine and pack tests | `case-types.test.ts` |

## 2. The three synthetic case types

Each file says `"status": "synthetic-development-only"`. Its provenance starts with "SYNTHETIC EXAMPLE". Its deadline has
`"basis": "illustrative-synthetic"`. Its `retention` is `null` until Q6-5 is answered. None names a catalogue service:
no civil-status procedure is in the catalogue yet. The Ministry of the Interior's site could not be read from here
(Phase 5, B-02). A case type may only name a service code that exists in the catalogue
([phase-5/13 §4](../phase-5/13-phase-5-close-out.md)).

| Code | States | Who decides | Illustrative deadline |
|---|---|---|---|
| `CT-TN-CIV-BIRTH-EXTRACT` | submitted, in review, correction requested, ready, delivered, rejected, withdrawn | officer | 3 working days |
| `CT-TN-CIV-RESIDENCE` | submitted, in review, correction requested, issued, rejected, withdrawn | officer | 5 working days |
| `CT-TN-CON-BIRTH-TRANSCRIPTION` | as above, with "awaiting supervisor validation" and "rejection awaiting validation" | officer proposes, a **different** supervisor validates | 30 calendar days |

Labels are in Arabic, French and English. The intake forms, documents and reason codes differ per type. The French and
Arabic wording has not been reviewed by a native legal-language editor (as for Phase 5, B-05).

## 3. Rules the pack loader enforces (fail closed)

A pack that breaks any rule does not load, and the core does not start (ADR-017).

- Every listed case type has its file, and every file in `case-types/` is listed. A hidden workflow is refused.
- The file validates against the case-type schema, and its code belongs to the pack's country.
- The workflow is consistent:
  - the initial state exists and is not final;
  - transitions lead between existing states, and none leaves a final state;
  - every open state has a way out;
  - a state waiting for the applicant lets the applicant act;
  - every state is reachable;
  - correction and rejection transitions have reason codes of their kind;
  - codes are unique.
- The deadline, its unit and its basis are set together or all `null`.
- An illustrative deadline is allowed only in a synthetic case type.
- A deadline under a rule pack must use the rule pack's unit and stay within its ceiling. Tenants may be stricter, never looser.
- A synthetic case type cannot be part of a pilot or production pack.
- The intake schema compiles in strict mode, so a misspelt keyword is refused.

The manifest digests cover the case-type files: changing one byte without rebuilding the manifest is detected.

## 4. The `cases` schema

Migration `1765843200000_cases.sql`. The application role `civora_core_app` owns nothing and is NOBYPASSRLS. It can
read through row-level security and write only through three SECURITY DEFINER functions.

| Function | Checks |
|---|---|
| `set_offering` | Tenant administrator only, for their own tenant |
| `open_case` | A citizen (no tenant in the request), for themself, with an institution that offers the case type. At most 20 open cases per applicant and institution, as an abuse bound and not a business rule |
| `apply_transition` | See the checks below |

`apply_transition` checks, in order:
1. The case is visible to the caller as this actor. Otherwise it answers "not found", so case ids of another tenant cannot be probed.
2. The token grants the actor kind.
3. The version and the state are still the ones the caller read.
4. Four-eyes: a supervisor cannot confirm a step they took themself.

It then appends the event, moves the case, closes the open task, opens the next one and writes the outbox row, all in one transaction.

| Table | Who sees it |
|---|---|
| `offering` | Everyone (no personal data) |
| `case`, `case_event`, `case_document` | The tenant's staff, or the applicant as a citizen |
| `task` | The tenant's staff |
| `outbox` | Nobody through the application role; the relay gets its own grant in week 6 |

**Events are append-only.**
- A trigger refuses UPDATE, DELETE and TRUNCATE, even from the schema owner.
- Each event's hash covers the previous hash and the event's canonical content, with times in UTC.
- `verify_chain` recomputes the chain. A test switches the trigger off as the owner, rewrites a note, and the chain no longer verifies.

**Frozen versions.**
- A case records the case-type version and the pack digest it was opened under.
- If the pack later carries another version of that case type, transitions answer 409.
- Moving open cases to a new version is not built.

## 5. The case API

| Endpoint | Who | Notes |
|---|---|---|
| `GET /v1/case-types` | Anyone | The pack's case types (configuration) |
| `GET /v1/case-offerings` | Anyone | Which institution accepts which case type |
| `PUT /v1/workspace/offerings/{caseType}` | Tenant administrator | The institution's name in ar/fr/en. There is no tenant registry yet, so the name is kept per offering |
| `POST /v1/cases` | Citizen | 400 with the schema errors when the intake is invalid; 404 when the institution does not offer the case type |
| `GET /v1/cases/{id}` | The applicant, or the tenant's staff with a case role | See the two views below |
| `POST /v1/cases/{id}/transitions` | Applicant or case staff | `expectedVersion` is required: 409 when the case moved on. 403 for a transition of another actor. 400 for a missing or wrong reason code |
| `GET /v1/me/cases` | Citizen | Newest first |

What `GET /v1/cases/{id}` returns:
- **The applicant** sees:
  - public statuses and reasons;
  - their own intake;
  - the transitions open to them.

  They never see an internal state, a note or which officer acted.
- **Staff** see the state, the intake, the open task, the full history with notes, and whether the chain verifies.

**Actor roles** come from the realm roles that already exist in the staff realm:
- `case-handler` and `officer` act as the officer;
- `supervisor` acts as the supervisor;
- `tenant-admin` is not a case role, so an administrator alone cannot read case contents.

Notes are internal and staff only (1 to 2000 characters).

## 6. Tests

| Suite | Tests | What it proves |
|---|---|---|
| `packages/country-packs/src/case-types.test.ts` | 11 | The pack's case types; each step of the three workflows; reason codes; actors; whose turn it is; intake validation; 15 inconsistent definitions refused; tampered, unlisted and misplaced case types refused; a fourth case type added as data only |
| `services/core/src/modules/cases/cases.db.test.ts` | 14 | Offerings by the administrator only; opening writes event, task and outbox together; tenant and applicant isolation; no direct writes; append-only for the owner too; transitions, chain, tasks, outbox; stale versions; two concurrent officers (exactly one wins); actor checks; four-eyes; tampering detected; chain independent of the session time zone; the open-case bound |
| `services/core/src/modules/cases/cases.e2e.test.ts` | 6 | The API on the real application and database with signed tokens: offerings, intake validation, who sees what, the correction loop with reasons and internal notes, four-eyes validation |

Also changed:
- `second-country.test.ts`: the synthetic second country has no case types.
- The architecture fitness function (`scripts/check-module-boundaries.mjs`) now lets `app.module.ts` import any `*.module` file of a bounded context. `cases` has two Nest modules: the status directory, which identity-access imports, and the case API, which imports identity-access. Putting them in one module would create an import cycle. Other modules still reach `cases` only through its public API.

## 7. What is not done, and limits

- **Office, jurisdiction and assignment (SEC2) are week 2.** Until then, any staff member of the tenant with a case role can act on any of its cases. This is acceptable on synthetic data only.
- **Not built yet:**
  - documents, upload and malware scanning (week 3);
  - SLA timers and escalation (week 4): the deadline is data only;
  - notifications and the outbox relay (week 6);
  - appointments (week 5);
  - the Workspace and the citizen screens (weeks 7–8).
- **AC1 is shown in part.**
  - A fourth case type loads and runs as data only, in a test.
  - The three case types run without code specific to any of them.
  - The acceptance itself waits for week 9, with the full flow, documents and deadlines.
- **Not supported yet:**
  - a case opened for someone else under a mandate (Phase 3 F6);
  - a message from the applicant when resubmitting.
- **The reference** is 48 random bits. A collision answers 409, and the citizen retries.
- **No real institution's procedure is represented.** Values come from no official source, and nothing here may be shown as a real municipality's or consulate's service (Q6-1, Q6-2).
