# 04 — Who read a citizen's request

| | |
|---|---|
| Item | Finding S11-3 ([03](03-threat-model-refresh.md) §2), threats T-56 and T-18; Phase 0 [security architecture](../phase-0/10-security-architecture.md), "Purpose binding" |
| Code | Migration `1768521600000_cases-read-log.sql`; `cases.service.ts`, `reads.ts`; route `GET /v1/cases/{id}/reads`; web: `components/RequestReads.tsx` on the citizen's request page and on the officers' page |
| State | Built and tested on synthetic data. Not deployed. Two choices wait for the founder (§5) |

## 1. What it does

Each time the core gives a member of staff a citizen's request, one of its documents, or what the assistant read in a document, it first writes a line: when, who, what, and why. **If the line cannot be written, nothing is given.**

The citizen sees the lines on the page of their request, in the three languages. A supervisor of the office sees them too. Nobody else does: other staff get a refusal, other citizens and other offices get "not found".

## 2. Why: worked out, not declared

Phase 0 says that each read "declares a purpose". A reason that the reader picks from a list is worth little, because a curious reader picks a good one. So the database works it out from the reader's place in the request at that moment:

| Purpose | When | What the citizen reads |
|---|---|---|
| `handling` | It is assigned to the reader | It is assigned to them |
| `supervision` | The reader supervises the office | They supervise the office |
| `queue` | Nobody has it yet | Nobody had taken it yet |
| `colleague` | It is assigned to somebody else | It is assigned to a colleague of theirs |

`colleague` is the line to look at: the rules allow it, because offices help each other, but it is where curiosity would show.

A document read by the assistant was in the request's history already, which the citizen does not see. It now appears in this list as "the assistant (a computer program), at the request of the officer in charge". This changes a Phase 10 choice ([16](../phase-10/16-workspace-assistant-design.md): "the applicant's view says nothing about drafts"). What it copied or proposed is still never shown. The founder can reverse it (Q11-8).

## 3. What is kept

- One entry per read, with no content of the request: `cases.case_read`.
- Append-only, for the owner of the database too, unless somebody switches the trigger off. A hash chain per request then shows a changed entry, or one removed from the middle.
- **Names:** the citizen sees "Staff member 1, 2…", never who. That is the rule of the whole request page. The supervisor sees the colleague.
- On the page, the same person opening the same thing again within 30 minutes is one line with the number of times (PROPOSED, P11-PV2). The database keeps every entry.
- The request role can neither read nor write the table: three functions only.

## 4. Tests

| What | Where |
|---|---|
| The four purposes; who may record and who may see; append-only; a changed or removed entry is noticed | `cases.db.test.ts` |
| 30 reads at once are all there, in one intact chain, while a step holds the request | `cases.db.test.ts` |
| Through the API: no names for the citizen, names for the supervisor, refusals for everybody else; documents; **nothing given when the entry cannot be written** | `cases.e2e.test.ts` |
| The assistant's read and a colleague opening the draft | `agent-drafts.e2e.test.ts` |
| Lines grouped; unknown kinds said as unknown | `reads.test.ts`, `apps/web/lib/cases.test.ts` |
| Citizen, officer and supervisor in the browser, in three languages, with the accessibility check | `infra/tests/keycloak-realms/workspace.cjs` |
| The assistant named in that list only, and nothing it copied on the citizen's page | `infra/tests/keycloak-realms/assistant.cjs` |

The second test found a fault in the first version: the foreign key to the request made each read wait while somebody was taking a step on it. The key was removed; the function that writes the entry checks the request itself.

## 5. What is left

- **Nobody is warned** when a member of staff opens many requests, or many of their colleagues' (T-18): S11-12.
- **The end of the list can be cut** by somebody with the owner's password: the chain is not anchored outside the database (SR6-6).
- **Lists and figures are not reads.** The work queue shows reference, type, stage and dates, no name and no answer. Payments, appointments and mandates seen by staff have their own screens and are not covered here.
- **How long entries are kept** is open, like the requests themselves (SR6-4, Q6-5).
- For the founder, with counsel: **Q11-8**, may or must the citizen see *who* read their request, not only that somebody did, and that the assistant read a document (as built)? On the health side the patient sees the clinician's name. **Q11-9**, must a member of staff type a reason before opening a colleague's request?
