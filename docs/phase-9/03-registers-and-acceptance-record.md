# 03 — Phase 9 registers: evidence, dependencies, decisions, reviews, acceptance

| | |
|---|---|
| Kept since | 17 December 2026. Updated by each Phase 9 pull request; the latest row wins |
| Status | **Phase 9 is NOT accepted.** No pull request merge, CI result or test count is acceptance. Acceptance is the founder's decision, against the acceptance criteria of the original specification ([00](00-phase-9-start-and-specification-audit.md) §1), after the human reviews of §4 |
| Decision P9-DEC1 | **Taken on 18 Dec 2026: option (a)** ([00](00-phase-9-start-and-specification-audit.md) §2.2, §7): the whole of Phase 9 is built on a SIMULATED university and SIMULATED funds, synthetic data only; E-01 gates the pilot; acceptance stays the founder's decision. Weeks 5 to 7 (education: issuer profile, bulk issuance, verification) may start |
| Data | Synthetic only (ADR-025). The fund is SIMULATED (register S-01, class 3); no fund, university, claimant, student or minor is real or contacted |
| PROPOSED values | Every value marked PROPOSED is a default to build with, not a decision. None becomes policy without the founder's (and, where named, counsel's) answer. §3.2 lists them |

## 1. Evidence register

One row per specification item ([00](00-phase-9-start-and-specification-audit.md) §1.1). "Built" means code and tests exist; it never means accepted.

| Id | State | Evidence | Gaps |
|---|---|---|---|
| P9-O1 status-tracking patterns for social funds | **Built (week 1)**, merged (PR #60), not accepted | [02](02-claim-status-design.md) §2; [PR #60](https://github.com/harounghorbel14-star/civora/pull/60) | No real fund (S-01 to S-03 NOT STARTED) |
| P9-O2 verifiable diplomas | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-D1 status adapter pattern (simulated) | **Built (weeks 1–2)**, merged (PR #60, #61), not accepted | `ports/status-feed.ts`; `status-feed.contract.ts` (7 contract tests); `simulated-fund.adapter.ts`; mode refused in pilot and production (`statusFeedMode`, test in every environment). Week 2: signed callbacks (`verifyCallback`, `POST /v1/webhooks/status-feed/{provider}`, replay refused by event id) and a scheduled read with a lease; [05](05-claim-changes-and-notifications.md) §3 | A real fund's callback scheme and addresses (Q9-5) |
| P9-D2 reimbursement tracking UX (J3) | **Built (weeks 2–3)**, in review: citizen pages to follow a claim, list claims, see one with its steps and changes, stop following, in Arabic, French and English (week 2); driven in Chromium by J3 with axe-core, acting under a mandate (week 3) | `apps/web/app/[lang]/benefits/`; `lib/benefits.ts` (10 unit tests); `j3.cjs`; [05](05-claim-changes-and-notifications.md) §6; [06](06-counter-mandate-and-j3.md) §4 | Texts not reviewed by native speakers; no voice channel (J3 names one) |
| P9-D3 diploma issuer portal | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-D4 employer verification portal | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-A1 `StatusFeed` adapters (inbound) | **Built (week 1)**, merged (PR #60), not accepted | [02](02-claim-status-design.md) §2; naming note in Phase 2 doc 11 §11.2 | — |
| P9-A2 wallet issuer profiles for education | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-F1 claim status timeline | **Built (weeks 1–2)**, merged (PR #60, #61), not accepted: the fund's steps (`history`) and the changes CIVORA saw (`changes`: status, when, how learned), append-only with row security, shown on the claim page | `integrations.status_change`; `GET /v1/benefits/claims/{id}`; DB tests (9); e2e tests 9–13; [05](05-claim-changes-and-notifications.md) §2 | Retention of changes (Q9-6) |
| P9-F2 notifications | **Built (week 2)**, merged (PR #61), not accepted: the holder (inbox, e-mail; SMS for action-needed, paid, rejected) and the agent while their mandate covers `benefits:read` (inbox, e-mail) hear of each change; through the integrations outbox (ADR-008) | Migration `1767830460000` (69 templates); `planner.ts` (planner test); e2e test 10 (holder and agent inboxes, replay, revoked mandate); [05](05-claim-changes-and-notifications.md) §4 | PV-11, PV-12 PROPOSED; Q9-9 for counsel; template texts not reviewed by native speakers |
| P9-F3 mandate-aware views | **Built (weeks 1–3)**, weeks 1–2 merged (PR #60, #61), week 3 in review, not accepted: API side (week 1); week 2: the claim pages ask for the principal's claims when the person acts under a mandate (the Phase 3 banner shows on every page), and say when the mandate does not cover claims | `mandate-authority.ts`; `iam.record_mandate_use`; DB tests 9–11; e2e tests 5–7, 9; `claimsPath` unit test; [05](05-claim-changes-and-notifications.md) §6; J3 in Chromium: the daughter follows her father's claim under a counter mandate, and loses it when he revokes ([06](06-counter-mandate-and-j3.md) §4) | — |
| P9-F4 diploma issuance in bulk | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-F5 verification by QR or link | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-DB1 `integrations.status_subscription` | **Built (week 1)**, merged (PR #60), not accepted | Migration `1767744000000`; row security; DB tests 1–8 | Retention rule (Q9-6) |
| P9-DB2 `wallet.issuer_profile` for education | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-DB3 `cases` templates for attestations | **Built (week 3)**, in review: two synthetic case types in the TN pack, `CT-TN-SOC-AFFILIATION-ATTESTATION` and `CT-TN-EDU-ENROLMENT-ATTESTATION` | [06](06-counter-mandate-and-j3.md) §3; pack manifest; `case-types.test.ts`; Phase 6's AC1 test runs every transition of both | Not real procedures (Phase 5 rule); not yet issued as verifiable credentials (week 5) |
| P9-API1 `GET /v1/benefits/claims` | **Built (weeks 1–2)**, merged; also `POST`, `DELETE`, and (week 2) `GET /v1/benefits/claims/{id}`. Week 3 adds `POST /v1/workspace/counter-mandates` (J3's mandate at a counter); week 4 `POST /v1/workspace/minor-mandates` and `POST /v1/workspace/counter-revocations` | OpenAPI contract (114 paths, 130 operations with week 3; 116 and 132 with week 4); e2e tests 1–13 | — |
| P9-API2 `POST /v1/issuers/{id}/credentials:batch` | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-API3 `GET /v1/verify/{credentialId}` | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-SEC1 minors (parental mandate) | **Built (week 4)**, in review, on PROPOSED DEFAULTS until Q9-1: a parental or guardianship mandate recorded at a counter, active at once, ending at majority; the minor kept as a keyed digest and a date of majority only; revocation at a counter. A Phase 3 rule changed: a mandate not yet accepted can now be revoked ([07](07-minor-mandate-and-counter-revocation.md) §5) | Migration `1768003200000`; `minor-mandate.ts`, `counter-revocation.ts`; `POST /v1/workspace/minor-mandates`, `/counter-revocations`; tests 10 unit, 12 DB; J3 steps 5–6; [07](07-minor-mandate-and-counter-revocation.md) | Q9-1 unanswered: no real minor's data may be processed; ending a minor's mandate early, emancipation, what a minor may do alone: not built ([07](07-minor-mandate-and-counter-revocation.md) §2.4) |
| P9-SEC2 issuer authentication | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-T1 E2E J3 | **Built (weeks 3–4)**, in review: `j3.cjs` in Chromium against Keycloak 26.8.1, the core, both web deployments, the e-mail catcher and the SIMULATED fund; part `j3` of the nightly realm job. Week 4 adds revocation at a counter and a guardianship mandate (steps 5–6) | [06](06-counter-mandate-and-j3.md) §4; [07](07-minor-mandate-and-counter-revocation.md) §4; §1.1 below | J3's SMS to the agent, voice updates, and revocation by phone are not built ([06](06-counter-mandate-and-j3.md) §4) |
| P9-T2 diploma batch tests | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-T3 verification tests | Not started | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-AC1 1,000 synthetic diplomas in < 10 minutes | **Not met** (not started) | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |
| P9-AC2 verification offline and online | **Not met** (not started) | — | Planned, weeks 5–7 (P9-DEC1 taken: option (a)) |

### 1.1 Test and CI evidence, by head

| Pull request, head | Local (PostgreSQL 16) | CI on that head | Notes |
|---|---|---|---|
| #60, `2e90ca6` | New files 10/10, 11/11, 8/8; whole core suite 473 pass, 1 fail, 2 skipped | Build (pull request run) **cancelled** after a hang; `SIMULATED fund` test **failed**; Medplum image **failed** (inherited, S7-14); every other check passed | Causes and fixes in [02](02-claim-status-design.md) §6 |
| #60, `8a79bad` | Adapter 12/12; **whole core suite re-run in full: 478 tests, 476 pass, 0 fail, 2 skipped** (S3, ClamAV); `arch:check`, `openapi:check`, crypto inventory pass | All 41 check runs finished (pull_request run 49984430756 and push run 49984421199): **39 passed**, including the build with the whole core suite (no hang) and the CodeQL, ABAC, FHIR, Keycloak-realm, gateway, k3s, DR, PostgreSQL HA, staging, load-test and image checks. **2 failed: the Medplum third-party image check on each run, CVE-2026-136270 (libc6, HIGH)**: inherited, register S7-14, also failing on `main`; not caused by this PR and not waived | Not acceptance. Merging still needs human review and branch protection |
| #60, `bc0f282` (registers only) | Not re-run (documents only) | 20 check runs (documents-only change: fewer workflows run). Push run 49987451365 finished: **every check passed except the Medplum third-party image check, CVE-2026-136270 (libc6, HIGH)**, inherited (S7-14). Pull-request run 49987457590: Medplum failed the same way; the build was still running when this row was written | Not acceptance. The PR's description carries the final result |
| Week 2 branch `claude/phase-9-week-2`, before its pull request | Week-2 files: DB 9/9 with week 1's 11/11; benefits e2e 13/13 (twice); adapter and planner 28/28; **whole core suite after merging week 1's head: 497 tests, 495 pass, 0 fail, 2 skipped** (S3, ClamAV); web unit tests 125/125; web typecheck and `next build` pass; `arch:check`, `openapi:check` (113 paths, 129 operations), crypto inventory, promtool `check rules` and `test rules` pass; migrations up, down two, up again | Pending: recorded by the week-2 pull request | |
| #60, `0959f9e` (final head) | As `8a79bad`, with the registers | **39 of 41 passed; 2 failed: the Medplum third-party image check on each run** (CVE-2026-136270, inherited, S7-14) | Merged on 18 Dec 2026 as `69ae859`. No review was recorded on GitHub; `main` has no branch protection. Not acceptance |
| #61, `b883e04` (final head) | As the week-2 branch row, after week 1's merge | **39 of 41 passed, the 5 realm groups included ("web app and SMS" too); 2 failed: the Medplum image check** (S7-14, inherited) | Merged on 18 Dec 2026 as `77cdce3`. No review was recorded on GitHub. Not acceptance |
| Week 3 branch `claude/phase-9-week-3`, before its pull request | Counter mandate 10/10 and DB 9/9. **Whole core suite on a fresh database: 517 tests, 515 pass, 0 fail, 2 skipped** (S3, ClamAV); a first run had 5 failures, all from the two new case types and the newer migration (tests that counted the pack's case types, or went down a fixed number of migrations); they now read the pack and the migration list. Web unit tests 127/127 and typecheck; country packs 21/21, manifest verified; `arch:check` (after a `+2162…` number in a unit test was replaced with a synthetic `+2160…` one), `openapi:check` (114 paths, 130 operations), crypto inventory pass; migrations up, down one, up again. **J3 in Chromium** (local Docker): the first run found two faults in the test itself (a non-synthetic phone number, which the simulated SMS refused; the claim page the app opens after a claim is followed), both fixed; **the re-run passed all 27 J3 checks** ("ALL CHECKS PASSED"), axe-core and the CSP check included | Pending: recorded by the week-3 pull request | Not acceptance |
| #64, `c3c366e` (week 3, first head) | As the row above | Superseded within minutes by `e2f45df`; its runs were cancelled or not read | The web unit test `cases.test.ts` still counted three case types, so this head's CI would fail: the local web run recorded above (127/127) did not catch it, because the web tests were not re-run after the two case types were added |
| #64, `e2f45df` (week 3, current head) | Web: `cases.test.ts` now reads the pack (at least the five codes) | **In progress when this row was written**: 30 passed, 3 failed, 9 running. Failed: **the Medplum third-party image check, twice** (CVE-2026-136270, inherited, S7-14) and **the nightly Valkey failover check** (scenario A, primary pod deleted), which also failed on `main`'s scheduled nightly that morning, before week 3 (§2: intermittent, not caused by this PR). The PR's description carries the final result | Not acceptance. Needs human review |
| Week 4 branch `claude/phase-9-week-4`, before its pull request (on top of week 3's `e2f45df`) | Week-4 files: unit 10/10, DB 12/12 with `identity.e2e` (37/37 together). **Whole core suite on a fresh database: 539 tests, 537 pass, 0 fail, 2 skipped** (S3, ClamAV). Web unit tests 128/128; web and core typecheck; web `next build` (both new pages); `arch:check`; `openapi:check` and `openapi:validate` (116 paths, 132 operations); crypto inventory (180 uses, 19 pairs, no weak algorithm); migrations up, down one, up again. **J3 in Chromium** (local Docker) with steps 5–6: **ALL CHECKS PASSED, 38 checks** (week 3: 27), axe-core, the CSP check and the database and log check of both document numbers included | Pending: recorded by the week-4 pull request | Not acceptance |

## 2. Dependency register

| Dependency | Needed for | State on 18 Dec 2026 | Effect |
|---|---|---|---|
| P3 mandates (voluntary) | J3, P9-F3, P9-SEC1 | Built, not accepted | Enough to build on. Week 3 adds a mandate set up at a counter on the same model ([06](06-counter-mandate-and-j3.md) §2); week 4 adds a legal basis and fixes a Phase 3 check that kept a proposed mandate from being revoked ([07](07-minor-mandate-and-counter-revocation.md) §5) |
| P4 wallet | P9-O2, A2, F4, F5, AC1, AC2 | In progress, not accepted | Enough to build on; unused until P9-DEC1 |
| P6 cases, notifications, Workspace | P9-F2, DB3 | Built, not accepted; its close-out [PR #36](https://github.com/harounghorbel14-star/civora/pull/36) not merged | Enough to build on |
| E-01 private university partner | A pilot of the education half | **NOT STARTED**; the letter in [01](01-university-pilot-proposal.md) is a draft, not sent | No pilot; P9-DEC1 decides whether the education half is built first |
| S-01 CNAM, S-02 CNSS, S-03 CNRPS | Real claim statuses | **NOT STARTED**, class 3 | Simulated fund only; no real claim may be shown |
| X-02 civil registry | Proof of a parent–child link (P9-SEC1) | NOT STARTED | Mandates for a minor are recorded at a counter after the agent checks the link document and says so (week 4, PROPOSED); nothing is checked against a registry |
| [PR #54](https://github.com/harounghorbel14-star/civora/pull/54) test-harness role race | Reliable CI for every core pull request | Still open, awaiting review. Its core-test helper reached `main` with PR #60 (merged as `69ae859`), byte for byte | The core's role race is fixed on `main`; PR #54's other fix (the health k3s image import) is only in PR #54 |
| S7-14 Medplum image CVE | A green CI | Open: CVE-2026-136270 in libc6 (HIGH); fails on `main` too | Not caused by Phase 9; needs a human assessment |
| Nightly Valkey failover check (k3s, Sentinel, scenario A "primary pod deleted") | A green CI | Intermittent: failed on `main`'s scheduled nightly of 18 Dec 2026 (`862435f`, run 50241704101: "the confirmed write is on the new primary") and on PR #64's push run (`e2f45df`, run 50312623030: Sentinels did not promote in time; the deleted pod's name did not resolve); passed on #60's and #61's heads | Not caused by Phase 9 (no Phase 9 change touches the chart or its test); needs a human look at the test's timing |

## 3. Decision register

### 3.1 Decisions

| Id | Decision | By | State |
|---|---|---|---|
| P9-DEC0 | Start Phase 9 | Founder, 14 Dec 2026 | Taken |
| P9-DEC1 | Build on a simulated university now (a), also hold acceptance for a university's use (b), or build the social-funds half only (c) | Founder, 18 Dec 2026 | **Taken: (a)**, "Simulated, all weeks". Weeks 5–7 may start; E-01 gates the pilot; acceptance stays the founder's |
| P9-RW1 | The production health bridge on Railway crashes because it has no configuration (`HEALTH_PUBLIC_URL` unset; it fails closed by design). Asked whether to change Railway | Founder, 18 Dec 2026 | **Leave it as it is.** Phase 9 work changes nothing in Railway |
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
| PV-7 | J3's anti-abuse step, the same for every principal (no age is known): at a counter the officer states they spoke with the person alone and heard them say what the agent may do; both recorded, both required by the API and the database | [06](06-counter-mandate-and-j3.md) §2.3 | Founder, counsel (Q9-8) |
| PV-8 | Mandates for a minor: bases `parental` (birth certificate) and `guardianship` (court decision); recorded only at a counter after an agent checks the parent's identity document and the link document; active at once; end at majority; minimum data on the minor | [07](07-minor-mandate-and-counter-revocation.md) §2 | Counsel (Q9-1) |
| PV-9 | Scheduled read every 15 minutes, of claims not asked about for 6 hours; paid and rejected claims not read | [05](05-claim-changes-and-notifications.md) §3.2 | Founder; a fund (Q9-5) |
| PV-10 | Fund callback event ids kept 30 days to refuse replays | [05](05-claim-changes-and-notifications.md) §3.1 | Founder; counsel (Q9-6) |
| PV-11 | The agent who followed a claim is told of its changes while their mandate covers `benefits:read`, by inbox and e-mail, without an entry in the mandate's log; the text does not name the principal | [05](05-claim-changes-and-notifications.md) §4 | Founder; counsel (Q9-9) |
| PV-12 | SMS to the holder only, for `action-needed`, `paid` and `rejected` | [05](05-claim-changes-and-notifications.md) §4 | Founder |
| PV-13 | Counter mandates: an officer 20 attempts an hour; a principal 3 in 30 days (beside Phase 3's 30 mandates a day) | [06](06-counter-mandate-and-j3.md) §2.5 | Founder |
| PV-14 | Counter-mandate attempts kept 400 days (a keyed digest of the document number, no name), then removed | [06](06-counter-mandate-and-j3.md) §2.5 | Counsel (Q9-6) |
| PV-15 | The principal told at once of a mandate set up at a counter, by SMS (verified number) and e-mail, in their language, with how to revoke (in the app, or at a counter since week 4) | [06](06-counter-mandate-and-j3.md) §2.4 | Founder |
| PV-16 | Majority at 18 years; born on 29 February, of age on 1 March in a common year | [07](07-minor-mandate-and-counter-revocation.md) §2.3 | Counsel (Q9-1) |
| PV-17 | At most two active parental or guardianship mandates per minor | [07](07-minor-mandate-and-counter-revocation.md) §2.3 | Counsel (Q9-1), founder |
| PV-18 | About a minor, only a keyed digest of the document number and the date of majority are kept; the date of birth is used once and dropped | [07](07-minor-mandate-and-counter-revocation.md) §2.2 | Counsel (Q9-1, Q9-6) |
| PV-19 | The parent told by SMS and e-mail; other holders for the same minor by e-mail, without the new holder's name | [07](07-minor-mandate-and-counter-revocation.md) §2.2 | Counsel (Q9-1), founder |
| PV-20 | Revocation at a counter: one mandate by its number, or every open one; the principal told by SMS and e-mail; attempts counted and kept as for a counter mandate (PV-13, PV-14) | [07](07-minor-mandate-and-counter-revocation.md) §3 | Founder, counsel (Q9-8) |

### 3.3 Open questions

| Id | Owner | State on 18 Dec 2026 |
|---|---|---|
| Q9-1 minors and the parental mandate | Counsel | Open; PV-8, PV-16 to PV-19 built as PROPOSED in week 4 ([07](07-minor-mandate-and-counter-revocation.md) §2); review requested in [04](04-review-requests.md) §1.4, §1.8 |
| Q9-2 legal value of a diploma; trust list | Counsel, founder | Open (education half) |
| Q9-3 who issues and revokes at a university | Founder, universities | Open (education half) |
| Q9-4 employers' basis for verifying | Counsel, founder | Open (education half) |
| Q9-5 first fund, reference, holder check, statuses, channel | Founder, funds | Open |
| Q9-6 retention of statuses, subscriptions and attempts; lasting verifiability of diplomas | Counsel | Open; review requested in [04](04-review-requests.md) §1 |
| Q9-7 age of a cached status list offline | Founder, universities, employers | Open (education half) |
| Q9-8 J3's anti-abuse check | Founder, counsel | Open; PV-7 built as PROPOSED in week 3 ([06](06-counter-mandate-and-j3.md) §2.3); review requested in [04](04-review-requests.md) §1.3, §1.7 |
| Q9-9 telling an agent of the principal's claim changes; whether that must be in the mandate's log | Counsel, founder | Open (new in week 2); review requested in [04](04-review-requests.md) §1.6 |

## 4. Review register

Reviews that only people can do. A row moves to "done" only with the reviewer's written answer recorded here; until then it is **pending**, whatever the code or the tests show.

| Review | Scope | Request | State |
|---|---|---|---|
| Counsel: retention | Q9-6 and PV-3, PV-5, PV-6, PV-10, PV-14 | [04](04-review-requests.md) §1 | **Pending**, not sent: the founder sends it |
| Counsel: telling the agent | Q9-9, PV-11 | [04](04-review-requests.md) §1.6 | **Pending**, not sent |
| Counsel: anti-abuse | Q9-8, PV-3, PV-7, PV-13, PV-15 (the counter mandate), PV-20 (revocation at a counter) | [04](04-review-requests.md) §1.3, §1.7, §1.8 | **Pending**, not sent |
| Counsel: minors | Q9-1, PV-8, PV-16 to PV-19 | [04](04-review-requests.md) §1.4, §1.8 | **Pending**, not sent |
| Native speakers: Arabic and French | Every Phase 9 label: week 1's mandate words; week 2's claim pages and 10 notification templates; week 3's counter-mandate page, notices and the principal's SMS and e-mail, and the attestation case types' labels; week 4's two counter pages, the parent's, other holder's and revocation messages, and the basis words | [04](04-review-requests.md) §2 | **Pending**, not sent |
| Founder: PROPOSED values | PV-1 to PV-20 | §3.2 | **Pending** |
| Founder: a Phase 3 rule changed | A mandate not yet accepted can now be revoked ([07](07-minor-mandate-and-counter-revocation.md) §5) | §1 (P9-SEC1) | **Pending**: to note |
| Code review of each pull request | #60 and later | GitHub | #60 and #61 were merged with no review recorded on GitHub (`main` has no branch protection); **pending** for week 3's ([PR #64](https://github.com/harounghorbel14-star/civora/pull/64)) and week 4's pull requests |

## 5. Acceptance record

| Criterion (original specification) | State |
|---|---|
| A university can issue 1,000 synthetic diplomas in < 10 minutes | **Not met**: not started; weeks 5–6 (P9-DEC1 taken: option (a)) |
| Verification works offline/online | **Not met**: not started; week 7 |
| Testing: E2E J3; diploma batch tests; verification tests | **Not met**: J3 is built (weeks 3–4, in review; revocation at a counter added in week 4; the agent's SMS, voice updates and revocation by phone are not built, [06](06-counter-mandate-and-j3.md) §4); diploma batch and verification tests are weeks 6–7 |
| Security: minors' data protections (parental mandate); issuer authentication | **Not met**: the parental mandate is built on PROPOSED DEFAULTS (week 4, in review) and cannot be met before counsel answers Q9-1; issuer authentication week 5 |

**Phase 9: NOT accepted.** Before the founder can judge acceptance: weeks 5 to 8 built (weeks 1–2 merged, weeks 3–4 in review, none accepted); the reviews of §4 answered; the founder's answers on PV-1 to PV-20; every required check green on the head that is merged.
