# 11 — Phase 6 close-out: what is built, what is not accepted, what is carried over

| | |
|---|---|
| Date | 5 Dec 2026 |
| Decision | **P6-DEC1**: the founder's instruction "Look if you finished start phase 7", 5 Dec 2026. This record answers the first half: what is finished |
| Result | **Phase 6's build is finished and tested on synthetic data. Phase 6 is not accepted.** The three acceptance criteria are shown in tests ([10 §5](10-security-review-readiness-and-acceptance.md)); accepting them is the founder's decision. What remains needs an institution, providers, decisions or people, except the items in §3 marked "engineering" |
| Merged | Weeks 1–10 in **PR #35** (merged 5 Dec 2026 at `ad8cf0f`, with all 15 checks on that head passing). The seven review findings of PR #35 are fixed in **PR #36**, which is **not merged** at the time of writing. Until it is, `main` has those issues, two of them medium-severity security findings in account recovery ([10 §2](10-security-review-readiness-and-acceptance.md), CR-2 and CR-3) |
| Roadmap | Phases 0 → 15 are unchanged, in their canonical order. Phase 6 keeps its full scope and acceptance criteria. Its open items are carried over below |

## 1. What is built

All 40 buildable items of the specification ([00 §1](00-phase-6-start-and-specification-audit.md)) are traced in
[10 §4](10-security-review-readiness-and-acceptance.md). **38 are built; 2 are built in part:**

| Item | What is missing | Why |
|---|---|---|
| P6-F8 SMS, e-mail and push (simulated) | Push | There is no mobile app yet (Phase 3, A2) |
| P6-T2 E2E journeys J1, J4, J7 | J1, and J4's Guide part | J1 has no verified official source (Phase 5 register, procedure 36) and needs an authorised integration with the Ministry of the Interior. J4's Guide part waits for procedure 28. Nothing was invented in their place |

Built: the case engine with case types as data, three synthetic civil-status case types, offices, jurisdictions and
assignment in Cedar, queues, documents scanned before storage, deadlines and escalation, appointments with capacity,
notifications through an outbox, the Workspace web app, dashboards and the citizen request flow. Also: account
recovery at a counter (a Phase 3 carry-over), a load test and its nightly CI job, and a security self-review.

Counts above are of specification items, not of effort. They are not an acceptance decision.

## 2. Acceptance checklist

| Criterion | Shown in tests | Accepted |
|---|---|---|
| **P6-AC1** Three case types configurable without code | Yes, on synthetic case types ([08 §3](08-journeys-configuration-and-counter-recovery.md)) | No: the founder's decision; real case types wait for an institution (Q6-2) |
| **P6-AC2** SLA escalations fire correctly | Yes, with a controlled clock ([04 §5](04-deadlines-and-escalation.md)) | No: the founder's decision; real deadlines and calendar wait for an institution |
| **P6-AC3** Citizen sees status changes within 1 minute | Yes, on one machine and under the load test, with simulated providers ([06 §5](06-notifications.md), [09 §4](09-load-test.md)) | No: the founder's decision; real providers' delays are unknown (Q6-4) |

## 3. Carried over (Phase 6 stays open on these)

| # | Item | Owner | What unblocks it |
|---|---|---|---|
| C6-1 | Merge PR #36 (the review fixes), after its checks pass on its head and the code owner reviews it | Founder (code owner) | The review |
| C6-2 | An institution and a contract (Q6-1); its real case types, documents, deadlines and reason codes (Q6-2) | Founder | An agreement |
| C6-3 | Retention per case type (Q6-5; finding SR6-4) | Founder, counsel (INPDP) | Counsel's answer |
| C6-4 | Real SMS and e-mail providers (Q6-4; pilot gates PG-4, PG-6) | Founder | Provider contracts |
| C6-5 | Push notifications (P6-F8) | Engineering | The mobile app (P3-A2, open since Phase 3) |
| C6-6 | J1 and J4's Guide part (P6-T2) | Founder or content team | Official sources for procedures 36 and 28 (Phase 5 carry-over C5-3) |
| C6-7 | Security findings SR6-1, SR6-2, SR6-3 (medium) and SR6-6 (low) | Engineering | SR6-1 also needs a second database credential in the cell's secrets and charts |
| C6-8 | Capacity on the chosen hosting (Q6-6); the slow tail of load-test run 1, cause not established ([09 §5](09-load-test.md)) | Founder, engineering | A hosting decision; a run there with the same instrumentation |
| C6-9 | Native speakers' review of the new texts (Arabic first); the new pages used with a screen reader and with a keyboard alone | Founder, reviewers | Reviewers |
| C6-10 | An external security test of the whole application (pilot gate PG-8) | Founder | A tester |
| C6-11 | Founder decisions Q6-1 to Q6-7 ([00 §3](00-phase-6-start-and-specification-audit.md)) | Founder | Decisions |

## 4. What Phase 7 takes from Phase 6

Phase 7's dependencies are P3, the P11 controls and a legal opinion on health (Phase 0 §19). P6 is not one of them.
Phase 7 may reuse what Phase 6 built, through its public interfaces only:
- **appointments**, for telemedicine scheduling (P7-F4);
- **notifications**, for the break-glass notices to the patient and the supervisor;
- the **Workspace** sign-in pattern, for the clinic demo app.

None of the items in §3 blocks building Phase 7. Phase 7 has its own pull request,
[PR #37](https://github.com/harounghorbel14-star/civora/pull/37) (decision P7-DEC3): its start record, dependency
check and decisions are in `docs/phase-7/00` there.
