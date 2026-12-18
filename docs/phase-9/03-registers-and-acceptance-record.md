# 03 — Phase 9 registers: evidence, dependencies, decisions, reviews, acceptance

| | |
|---|---|
| Kept since | 17 December 2026. Updated by each Phase 9 pull request; the latest row wins |
| Status | **Phase 9 is NOT accepted.** No pull request merge, CI result or test count is acceptance. Acceptance is the founder's decision, against the acceptance criteria of the original specification ([00](00-phase-9-start-and-specification-audit.md) §1), after the human reviews of §4 |
| Decision P9-DEC1 | **OPEN** ([00](00-phase-9-start-and-specification-audit.md) §2.2). Weeks 1 to 4 (social funds, J3, the parental mandate) are the same under options (a), (b) and (c), so they go on. **Weeks 5 to 7 (education: issuer profile, bulk issuance, verification) are not started and will not be until the founder chooses an option** |
| Data | Synthetic only (ADR-025). The fund is SIMULATED (register S-01, class 3); no fund, university, claimant, student or minor is real or contacted |
| PROPOSED values | Every value marked PROPOSED is a default to build with, not a decision. None becomes policy without the founder's (and, where named, counsel's) answer. §3.2 lists them |

## 1. Evidence register

One row per specification item ([00](00-phase-9-start-and-specification-audit.md) §1.1). "Built" means code and tests exist; it never means accepted.

| Id | State | Evidence | Gaps |
|---|---|---|---|
| P9-O1 status-tracking patterns for social funds | **Built (week 1)**, in review | [02](02-claim-status-design.md) §2; [PR #60](https://github.com/harounghorbel14-star/civora/pull/60) | No real fund (S-01 to S-03 NOT STARTED) |
| P9-O2 verifiable diplomas | Not started | — | Waits for P9-DEC1 (weeks 5–7) |
| P9-D1 status adapter pattern (simulated) | **Built (weeks 1–2)**, in review | `ports/status-feed.ts`; `status-feed.contract.ts` (7 contract tests); `simulated-fund.adapter.ts`; mode refused in pilot and production (`statusFeedMode`, test in every environment). Week 2: signed callbacks (`verifyCallback`, `POST /v1/webhooks/status-feed/{provider}`, replay refused by event id) and a scheduled read with a lease; [05](05-claim-changes-and-notifications.md) §3 | A real fund's callback scheme and addresses (Q9-5) |
| P9-D2 reimbursement tracking UX (J3) | **In part (week 2)**: citizen pages to follow a claim, list claims, see one with its steps and changes, stop following; in Arabic, French and English | `apps/web/app/[lang]/benefits/`; `lib/benefits.ts` (10 unit tests); [05](05-claim-changes-and-notifications.md) §6 | Not yet driven by a browser: J3 with an accessibility audit is week 3; texts not reviewed by native speakers |
| P9-D3 diploma issuer portal | Not started | — | Waits for P9-DEC1 |
| P9-D4 employer verification portal | Not started | — | Waits for P9-DEC1 |
| P9-A1 `StatusFeed` adapters (inbound) | **Built (week 1)**, in review | [02](02-claim-status-design.md) §2; naming note in Phase 2 doc 11 §11.2 | — |
| P9-A2 wallet issuer profiles for education | Not started | — | Waits for P9-DEC1 |
| P9-F1 claim status timeline | **Built (weeks 1–2)**, in review: the fund's steps (`history`) and the changes CIVORA saw (`changes`: status, when, how learned), append-only with row security, shown on the claim page | `integrations.status_change`; `GET /v1/benefits/claims/{id}`; DB tests (9); e2e tests 9–13; [05](05-claim-changes-and-notifications.md) §2 | Retention of changes (Q9-6) |
| P9-F2 notifications | **Built (week 2)**, in review: the holder (inbox, e-mail; SMS for action-needed, paid, rejected) and the agent while their mandate covers `benefits:read` (inbox, e-mail) hear of each change; through the integrations outbox (ADR-008) | Migration `1767830460000` (69 templates); `planner.ts` (planner test); e2e test 10 (holder and agent inboxes, replay, revoked mandate); [05](05-claim-changes-and-notifications.md) §4 | PV-11, PV-12 PROPOSED; Q9-9 for counsel; template texts not reviewed by native speakers |
| P9-F3 mandate-aware views | **Built (weeks 1–2)**, in review: API side (week 1); week 2: the claim pages ask for the principal's claims when the person acts under a mandate (the Phase 3 banner shows on every page), and say when the mandate does not cover claims | `mandate-authority.ts`; `iam.record_mandate_use`; DB tests 9–11; e2e tests 5–7, 9; `claimsPath` unit test; [05](05-claim-changes-and-notifications.md) §6 | Browser journey (week 3) |
| P9-F4 diploma issuance in bulk | Not started | — | Waits for P9-DEC1 |
| P9-F5 verification by QR or link | Not started | — | Waits for P9-DEC1 |
| P9-DB1 `integrations.status_subscription` | **Built (week 1)**, in review | Migration `1767744000000`; row security; DB tests 1–8 | Retention rule (Q9-6) |
| P9-DB2 `wallet.issuer_profile` for education | Not started | — | Waits for P9-DEC1 |
| P9-DB3 `cases` templates for attestations | Not started | — | Week 3 (synthetic case types) |
| P9-API1 `GET /v1/benefits/claims` | **Built (weeks 1–2)**, in review; also `POST`, `DELETE`, and (week 2) `GET /v1/benefits/claims/{id}` | OpenAPI contract (113 paths, 129 operations); e2e tests 1–13 | — |
| P9-API2 `POST /v1/issuers/{id}/credentials:batch` | Not started | — | Waits for P9-DEC1 |
| P9-API3 `GET /v1/verify/{credentialId}` | Not started | — | Waits for P9-DEC1 |
| P9-SEC1 minors (parental mandate) | Not started | — | Week 4, PROPOSED DEFAULTS until Q9-1 |
| P9-SEC2 issuer authentication | Not started | — | Waits for P9-DEC1 |
| P9-T1 E2E J3 | Not started | — | Week 3 |
| P9-T2 diploma batch tests | Not started | — | Waits for P9-DEC1 |
| P9-T3 verification tests | Not started | — | Waits for P9-DEC1 |
| P9-AC1 1,000 synthetic diplomas in < 10 minutes | **Not met** (not started) | — | Waits for P9-DEC1 |
| P9-AC2 verification offline and online | **Not met** (not started) | — | Waits for P9-DEC1 |

### 1.1 Test and CI evidence, by head

| Pull request, head | Local (PostgreSQL 16) | CI on that head | Notes |
|---|---|---|---|
| #60, `2e90ca6` | New files 10/10, 11/11, 8/8; whole core suite 473 pass, 1 fail, 2 skipped | Build (pull request run) **cancelled** after a hang; `SIMULATED fund` test **failed**; Medplum image **failed** (inherited, S7-14); every other check passed | Causes and fixes in [02](02-claim-status-design.md) §6 |
| #60, `8a79bad` | Adapter 12/12; **whole core suite re-run in full: 478 tests, 476 pass, 0 fail, 2 skipped** (S3, ClamAV); `arch:check`, `openapi:check`, crypto inventory pass | All 41 check runs finished (pull_request run 49984430756 and push run 49984421199): **39 passed**, including the build with the whole core suite (no hang) and the CodeQL, ABAC, FHIR, Keycloak-realm, gateway, k3s, DR, PostgreSQL HA, staging, load-test and image checks. **2 failed: the Medplum third-party image check on each run, CVE-2026-136270 (libc6, HIGH)**: inherited, register S7-14, also failing on `main`; not caused by this PR and not waived | Not acceptance. Merging still needs human review and branch protection |
| #60, `bc0f282` (registers only) | Not re-run (documents only) | 20 check runs (documents-only change: fewer workflows run). Push run 49987451365 finished: **every check passed except the Medplum third-party image check, CVE-2026-136270 (libc6, HIGH)**, inherited (S7-14). Pull-request run 49987457590: Medplum failed the same way; the build was still running when this row was written | Not acceptance. The PR's description carries the final result |
| Week 2 branch `claude/phase-9-week-2`, before its pull request | Week-2 files: DB 9/9 with week 1's 11/11; benefits e2e 13/13 (twice); adapter and planner 28/28; **whole core suite after merging week 1's head: 497 tests, 495 pass, 0 fail, 2 skipped** (S3, ClamAV); web unit tests 125/125; web typecheck and `next build` pass; `arch:check`, `openapi:check` (113 paths, 129 operations), crypto inventory, promtool `check rules` and `test rules` pass; migrations up, down two, up again | Pending: recorded by the week-2 pull request | |

## 2. Dependency register

| Dependency | Needed for | State on 17 Dec 2026 | Effect |
|---|---|---|---|
| P3 mandates (voluntary) | J3, P9-F3 | Built, not accepted | Enough to build on |
| P4 wallet | P9-O2, A2, F4, F5, AC1, AC2 | In progress, not accepted | Enough to build on; unused until P9-DEC1 |
| P6 cases, notifications, Workspace | P9-F2, DB3 | Built, not accepted; its close-out [PR #36](https://github.com/harounghorbel14-star/civora/pull/36) not merged | Enough to build on |
| E-01 private university partner | A pilot of the education half | **NOT STARTED**; the letter in [01](01-university-pilot-proposal.md) is a draft, not sent | No pilot; P9-DEC1 decides whether the education half is built first |
| S-01 CNAM, S-02 CNSS, S-03 CNRPS | Real claim statuses | **NOT STARTED**, class 3 | Simulated fund only; no real claim may be shown |
| X-02 civil registry | Proof of a parent–child link (P9-SEC1) | NOT STARTED | Parental mandates set at a counter after a document check (week 4, PROPOSED) |
| [PR #54](https://github.com/harounghorbel14-star/civora/pull/54) test-harness role race | Reliable CI for every core pull request | Open, awaiting review; its checks passed except the inherited Medplum check | Until it merges, any core pull request's build can hang on the race ([02](02-claim-status-design.md) §6). PR #60 carries the same helper, byte for byte |
| S7-14 Medplum image CVE | A green CI | Open: CVE-2026-136270 in libc6 (HIGH); fails on `main` too | Not caused by Phase 9; needs a human assessment |

## 3. Decision register

### 3.1 Decisions

| Id | Decision | By | State |
|---|---|---|---|
| P9-DEC0 | Start Phase 9 | Founder, 14 Dec 2026 | Taken |
| P9-DEC1 | Build on a simulated university now (a), also hold acceptance for a university's use (b), or build the social-funds half only (c) | Founder | **OPEN**. Recommended (a). Weeks 5–7 wait for it |
| P9-API1 | The `integrations` module serves `/v1/benefits/claims`; no new bounded context; ADR-001 unchanged | Engineering, recorded in [02](02-claim-status-design.md) §5 | Taken (an engineering decision the specification left open; the founder may revisit it) |

### 3.2 PROPOSED values (not decisions)

| Id | Value | Where | Needs |
|---|---|---|---|
| PV-1 | A holder check, given with the claim reference, is required to follow a claim | [02](02-claim-status-design.md) §2.2 | Founder, a fund (Q9-5) |
| PV-2 | Status list: `received`, `under-review`, `action-needed`, `approved`, `paid`, `rejected`; actions `missing-document`, `contact-fund`, `confirm-bank-details` | [02](02-claim-status-design.md) §2.2 | A fund (Q9-5) |
| PV-3 | 10 follow attempts that find no claim per actor per hour; 429 with `Retry-After: 3600`; attempts kept 24 hours | [02](02-claim-status-design.md) §3.2 | Founder; counsel for the 24 hours (Q9-6) |
| PV-4 | 20 claims followed at once per holder | [02](02-claim-status-design.md) §3.2 | Founder |
| PV-5 | An agent's read logged once per ten minutes in the principal's log; every submit logged | [02](02-claim-status-design.md) §4 | Founder; counsel (P3-AC3) |
| PV-6 | Ended subscriptions kept, invisible to the application, until a retention rule exists | [02](02-claim-status-design.md) §3.3 | Counsel (Q9-6) |
| PV-7 | J3's anti-abuse step for principals over 70 | Week 3 | Founder, counsel (Q9-8) |
| PV-8 | Parental mandate: legal bases, document check at a counter, end at majority, minimum data on the minor | Week 4 | Counsel (Q9-1) |
| PV-9 | Scheduled read every 15 minutes, of claims not asked about for 6 hours; paid and rejected claims not read | [05](05-claim-changes-and-notifications.md) §3.2 | Founder; a fund (Q9-5) |
| PV-10 | Fund callback event ids kept 30 days to refuse replays | [05](05-claim-changes-and-notifications.md) §3.1 | Founder; counsel (Q9-6) |
| PV-11 | The agent who followed a claim is told of its changes while their mandate covers `benefits:read`, by inbox and e-mail, without an entry in the mandate's log; the text does not name the principal | [05](05-claim-changes-and-notifications.md) §4 | Founder; counsel (Q9-9) |
| PV-12 | SMS to the holder only, for `action-needed`, `paid` and `rejected` | [05](05-claim-changes-and-notifications.md) §4 | Founder |

### 3.3 Open questions

| Id | Owner | State on 17 Dec 2026 |
|---|---|---|
| Q9-1 minors and the parental mandate | Counsel | Open; review requested in [04](04-review-requests.md) §1 |
| Q9-2 legal value of a diploma; trust list | Counsel, founder | Open (education half) |
| Q9-3 who issues and revokes at a university | Founder, universities | Open (education half) |
| Q9-4 employers' basis for verifying | Counsel, founder | Open (education half) |
| Q9-5 first fund, reference, holder check, statuses, channel | Founder, funds | Open |
| Q9-6 retention of statuses, subscriptions and attempts; lasting verifiability of diplomas | Counsel | Open; review requested in [04](04-review-requests.md) §1 |
| Q9-7 age of a cached status list offline | Founder, universities, employers | Open (education half) |
| Q9-8 J3's anti-abuse check | Founder, counsel | Open; review requested in [04](04-review-requests.md) §1 |
| Q9-9 telling an agent of the principal's claim changes; whether that must be in the mandate's log | Counsel, founder | Open (new in week 2); review requested in [04](04-review-requests.md) §1.6 |

## 4. Review register

Reviews that only people can do. A row moves to "done" only with the reviewer's written answer recorded here; until then it is **pending**, whatever the code or the tests show.

| Review | Scope | Request | State |
|---|---|---|---|
| Counsel: retention | Q9-6 and PV-3, PV-5, PV-6, PV-10 | [04](04-review-requests.md) §1 | **Pending**, not sent: the founder sends it |
| Counsel: telling the agent | Q9-9, PV-11 | [04](04-review-requests.md) §1.6 | **Pending**, not sent |
| Counsel: anti-abuse | Q9-8, PV-3, PV-7 | [04](04-review-requests.md) §1 | **Pending**, not sent |
| Counsel: minors | Q9-1, PV-8 | [04](04-review-requests.md) §1 | **Pending**, not sent |
| Native speakers: Arabic and French | Every Phase 9 label: week 1's mandate words; week 2's claim pages and 10 notification templates | [04](04-review-requests.md) §2 | **Pending**, not sent |
| Founder: PROPOSED values | PV-1 to PV-12 | §3.2 | **Pending** |
| Code review of each pull request | #60 and later | GitHub | **Pending** for #60 and for week 2's pull request |

## 5. Acceptance record

| Criterion (original specification) | State |
|---|---|
| A university can issue 1,000 synthetic diplomas in < 10 minutes | **Not met**: not started; waits for P9-DEC1 |
| Verification works offline/online | **Not met**: not started; waits for P9-DEC1 |
| Testing: E2E J3; diploma batch tests; verification tests | **Not met**: J3 is week 3; the others wait for P9-DEC1 |
| Security: minors' data protections (parental mandate); issuer authentication | **Not met**: week 4; issuer authentication waits for P9-DEC1 |

**Phase 9: NOT accepted.** Before the founder can judge acceptance: P9-DEC1 taken; weeks 3 to 8 built (week 2 is built and in review, not accepted); the reviews of §4 answered; the founder's answers on PV-1 to PV-12; every required check green on the head that is merged.
