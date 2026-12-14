# 03 — Security self-review, traceability, readiness and acceptance checklist (Phase 8, week 6)

| | |
|---|---|
| Date | 14 Dec 2026 |
| Scope | Phase 8 as built: the start record with weeks 1 and 2 ([PR #42](https://github.com/harounghorbel14-star/civora/pull/42)), week 3 ([PR #46](https://github.com/harounghorbel14-star/civora/pull/46)), week 4 ([PR #47](https://github.com/harounghorbel14-star/civora/pull/47)) and week 5 ([PR #48](https://github.com/harounghorbel14-star/civora/pull/48)), each merged into `main` by a person; week 6 on the branch `claude/phase-8-week-6`, in its own pull request |
| Provider and data | **A SIMULATED provider only** (decision P8-DEC1 (a)); synthetic fees, people and payments (ADR-025). No money moved, no card data was seen, no provider was contacted, no merchant account exists |
| Status | **Phase 8 is NOT accepted.** The build follows the specification on a simulated provider, with the findings below. The sandbox test P8-T1 cannot run: no sandbox agreement exists (F-01 to F-03 are NOT STARTED). Acceptance is the founder's decision, and decision P8-DEC1 makes it wait for P8-T1. **No real payment may be taken** before counsel's answer to Q8-1, a provider agreement, the merchant of record (Q8-3) and the open findings marked "Yes" below |

## 1. Security self-review

**Who and how.** Engineering, as a self-review: it is not an independent review and not a PCI DSS assessment. It went
through the four security requirements of the specification (P8-SEC1 to SEC4), the inherited rules of
[00](00-phase-8-start-and-specification-audit.md) §3 (ADR-001, ADR-006, ADR-008, ADR-012, ADR-025, ADR-028, Phase 2
doc 10 §10.3), the payment alerts and their runbooks, and the results of the automatic checks on the pull requests
(CodeQL, the module-boundary check, the crypto inventory, the image scans, the Chromium journeys with axe-core).

| # | Finding | Severity | Status | Before real money? |
|---|---|---|---|---|
| S8-1 | **The first event after a start raised no alert.** Prometheus' `increase()` sees no rise in a series whose first sample is already 1. Only the fraud counters were started at 0. So after each start of an instance, the first amount mismatch, duplicate charge, unknown intent, refused attempt check, refund mismatch, refused refund or failed reconciliation raised nothing, and a threshold alert (signature failures, a provider not answering, many applied differences) needed one event more than its threshold | Medium | **Fixed** (week 6, `194598c`): every label set of the counters the alerts read starts at 0 for the configured provider (`paymentMetrics.start`). The end-to-end test requires each at 0 before any traffic, and fails with the call removed. A promtool case shows one mismatch paging when the count was at 0, and raising nothing when the count first appears at 1 ([01](01-payments-design.md) §4.1) | — |
| S8-2 | **The simulated provider could start in a pilot or production cell.** `PAYMENTS_MODE=simulated` was accepted whatever `CIVORA_ENV` said. ADR-025 refuses a synthetic country pack there, so no synthetic fee can be paid in such a cell today. With a real pack's fees, the simulated provider would mark a fee paid that nobody paid, and issue a receipt for it | High in effect; latent | **Fixed** (week 6): `simulated` stops the start-up in `pilot` and `prod` (`paymentsMode`; unit test `payments-mode.test.ts`; [01](01-payments-design.md) §4) | — |
| S8-3 | **The fraud check could be turned off where payments are taken.** `PAYMENTS_FRAUD_CHECK_SECONDS=0` is for tests. Anywhere else no signal would be recorded, and the staleness alert cannot see a check that never started (its gauge is absent) | Medium | **Fixed** (week 6, `e7c3f3d`; found while writing the alert rules): 0 is refused outside `dev` and `test` ([01](01-payments-design.md) §7.4) | — |
| S8-4 | **An impossible day answered 500.** `GET /v1/admin/reconciliation?to=2026-13-01` answered 500: the default start was computed from the end before the end was checked. `2026-02-30` was taken for `2026-03-02` | Medium | **Fixed** (week 5, `258d8f8`, before PR #48 was merged): each day is checked for its form, that it parses, and that it comes back unchanged. Four impossible ranges answer 400 in the end-to-end test | — |
| S8-5 | **The fraud runbook asked for a reference the provider does not know.** It told finance staff to give the attempts' references to the provider's fraud team. The alerts page showed only CIVORA's payment reference (`PAY-…`), but the provider knows an attempt by CIVORA's intent id, its order reference | Medium | **Fixed** (week 6, `aa5243c`): the page shows each attempt's order reference; the runbook and the page's guidance name it, in the three languages; the journey checks one distinct reference per attempt ([01](01-payments-design.md) §7.3, §7.5) | — |
| S8-6 | **The DPoP replay store's sweep deadlocked under concurrent requests.** This is identity and access, not the payments module, but it is on the path of every signed-in payment request. Two claims could lock expired identifiers in different orders; PostgreSQL ended one, and the core answered 503. Seen once in the Workspace journey on PR #48 | Medium (availability) | **Fixed** in its own pull request ([PR #55](https://github.com/harounghorbel14-star/civora/pull/55), merged 14 Dec): the sweep skips rows another claim holds (migration `1767484800000`). In a 16-client test: 27 deadlocks in 51,307 claims before, none in 221,582 after | — |
| S8-7 | **One webhook secret, read from the environment.** The simulated adapter checks the signature with one secret: `PAYMENTS_SIM_WEBHOOK_SECRET`, or the file named by `PAYMENTS_SIM_WEBHOOK_SECRET_FILE`, of at least 32 bytes. No previous secret is accepted during a rotation. ADR-012 wants the secret from the key service. No deployed configuration turns payments on | Medium | **Open.** Each real provider's adapter brings its own signature scheme. It must read its secret from the key service, and accept the previous secret for an announced overlap | **Yes** |
| S8-8 | **No allow-list of the provider's addresses on the webhook route.** The gateway route takes POST only, at most 64 KiB, at most 300 requests a minute from one address. The signature is the control: Phase 2 doc 10 §10.3 allows an address allow-list only as an extra layer | Low | **Open**: needs the provider's published addresses | Yes, as an extra layer |
| S8-9 | **Fraud alerts: placeholders, and nothing per card.** The thresholds are PROPOSED engineering placeholders (Q8-8). No rule counts per card reference: CIVORA never sees card data, so it needs the provider's card reference. A signal blocks nothing | Medium | **Open** (the founder with the first institution; F-01 to F-03) | **Yes** |
| S8-10 | **Receipts are prototypes.** Every receipt says so. None is signed with a qualified certificate. The receipt credential comes from the demo issuer `demo-payments` (Q8-4) | Medium | **Open** (counsel) | **Yes** |
| S8-11 | **Refund rules are PROPOSED defaults** (Q8-5): who asks, who approves, and the amount above which a second supervisor approves (default 0: every refund). The reconciliation schedule's six-hour wait is PROPOSED too | Low | **Open** (the founder, the institutions) | **Yes** |
| S8-12 | **Only a simulated provider.** The port's contract tests, the chaos tests and the reconciliation datasets all run against CIVORA's own simulated gateway. No real provider's signature scheme, retries, settlement file or timing has been tried (P8-T1) | High for acceptance | **Open**: needs a sandbox agreement (F-01 to F-03). The requests in [02](02-provider-sandbox-requests.md) are drafts, not sent | **Yes** |
| S8-13 | **CodeQL alerts could not be listed** from the engineering session: the code-scanning interface answered 403. The CodeQL checks passed on PR #48's head `258d8f8`; alerts below the checks' failure level were not reviewed | Low (process) | **Open**: a maintainer reviews the code-scanning list | Yes |

**Observed outside Phase 8, not changed here.** The simulated national eID adapter (Phase 3, `EID_MODE`) has the
start-up check that payments had before S8-2: any mode other than `simulated` stops the start-up, and the environment
is not checked. It is for a pull request of its own. The "third-party image medplum" checks fail on every pull
request because of the HIGH vulnerability in the Medplum image (Phase 7 finding S7-14); no exception is added without
an assessment.

**What holds.**

- **CIVORA never holds funds.** The citizen pays on the provider's page. CIVORA keeps an intent, the provider's
  references and the statuses it is told about ([01](01-payments-design.md) §1).
- **No card data** (P8-SEC1). No column, log, event or metric can hold a card number. A webhook body with a
  card-shaped number (a Luhn-valid run of 13 to 19 digits) is refused before it is read. The simulated page asks for no
  card ([01](01-payments-design.md) §4.1, §4.2).
- **The intent decides the amount** (P8-SEC3). The amount comes from the case type's fee, never from the client. A
  webhook or a provider answer with another amount or currency is recorded, refused and alerted.
- **One successful payment per fee** (P8-AC1). A unique partial index allows one. Before an attempt is replaced, the
  provider is asked about it, and earlier pages are closed. The chaos tests found no double charge with seeds 1 to
  30. Without the step that closes an earlier page, they fail ([01](01-payments-design.md) §2.3, §5.1).
- **Signed webhooks** (P8-SEC2). HMAC-SHA-256 over the timestamp and the raw body, compared in constant time, within a
  five-minute window. Each provider event id is applied once. A refused webhook leaves nothing behind.
- **Idempotency** (P8-A4): an `Idempotency-Key` on every intent creation.
- **Access.** Row-level security on the payments tables, with writes through SECURITY DEFINER functions. Events,
  reconciliation batches and fraud signals are append-only. Cedar decides every staff read and action:
  `payment:view`, `payment:refund`, `payment:refund-approve`, `reconciliation:view`, `reconciliation:run` and
  `payment-alerts:view`. A refund needs a second supervisor. Another institution's objects answer "not found".
- **Reconciliation** found every injected difference and nothing else, with 6 seeds ([01](01-payments-design.md) §6.4).
- **Logs and metrics** carry references and fixed labels only: never a body, a header, an amount or a person.

## 2. Traceability: every specification item

The identifiers are those of [00](00-phase-8-start-and-specification-audit.md) §1.1.

| ID | Built in | Evidence | Status |
|---|---|---|---|
| P8-O1 payment orchestration through licensed providers | The `payments` module and the `PaymentProvider` port; the SIMULATED card gateway | [01](01-payments-design.md) §1, §4 | Built on a simulated provider. No licensed provider is connected (F-01 to F-03). Whether CIVORA needs a licence is Q8-1 |
| P8-O2 receipts | `payments.receipt`; the receipt page and credential | [01](01-payments-design.md) §2.5 | Built, tested. Prototype (Q8-4) |
| P8-O3 reconciliation | The daily schedule and finance staff's runs | [01](01-payments-design.md) §6.1 | Built, tested on the simulated provider |
| P8-D1 payment-intent service | `POST /v1/payment-intents`, `GET /v1/payment-intents/{id}` | [01](01-payments-design.md) §2.1, §3.1 | Built, tested |
| P8-D2 provider adapters: card gateway, e-Dinar/D17 [U], PSP | The port and its contract tests; the SIMULATED card gateway | [01](01-payments-design.md) §4; `payment-provider.contract.ts` | **In part**: the simulated card gateway only. No e-Dinar/D17 or PSP adapter, because there is no sandbox (F-02, F-03; Q8-6) |
| P8-D3 receipts as credentials | SD-JWT VC `urn:civora:tn:synthetic:payment-receipt:1` from the demo issuer `demo-payments` | [01](01-payments-design.md) §2.5 | Built, tested. Demo issuer; prototype |
| P8-D4 reconciliation reports | Batches, lines and differences; the Workspace pages for finance staff | [01](01-payments-design.md) §6.1, §6.3 | Built, tested |
| P8-A1 `payments` module | A bounded context with its own schema | Module-boundary check (9 bounded contexts) | Built |
| P8-A2 provider adapters | `integrations/adapters/payment-provider/simulated-card`; modes `off` and `simulated` | [01](01-payments-design.md) §4; `payments-mode.test.ts` | Built for the simulated mode, refused in pilot and production (S8-2). No sandbox or production mode: no agreement |
| P8-A3 webhook ingestion with signature verification | `POST /v1/webhooks/payments/{provider}` | [01](01-payments-design.md) §3.2, §4.1 | Built, tested |
| P8-A4 idempotency | `Idempotency-Key`; the provider's event id applied once | [01](01-payments-design.md) §2.1, §2.2 | Built, tested |
| P8-F1 pay a case fee | The citizen's fee pages in Arabic, French and English | [01](01-payments-design.md) §2.4; Chromium journey | Built, tested. Synthetic fees (Q8-2) |
| P8-F2 receipts | The payer's receipt; staff of the office that holds the case | [01](01-payments-design.md) §2.5 | Built, tested. Labelled a prototype (Q8-4) |
| P8-F3 refunds workflow (institution-initiated) | A supervisor asks, a second approves; refund webhooks | [01](01-payments-design.md) §2.6 | Built, tested. PROPOSED defaults (Q8-5) |
| P8-F4 payment status in case timeline | Read side by side with the case's history | [01](01-payments-design.md) §2.4 | Built, tested. Payments are not copied into the case's history (the reason is in §2.4) |
| P8-DB1 to DB4 | `payment_intent`, `payment_event`, `receipt`, `reconciliation_batch` | [01](01-payments-design.md) §2.1, §2.2, §2.5, §6.1 | Built, tested |
| P8-API1 to API5 | The five endpoints of the specification, at its paths | [01](01-payments-design.md) §3.1 to §3.5; the OpenAPI check | Built, tested |
| P8-SEC1 never store card data | No card field anywhere; card-shaped bodies refused; the provider's page | [01](01-payments-design.md) §1, §4.1, §4.2 | Built, tested. The PCI scope with a real provider is to be confirmed with it (S8-12) |
| P8-SEC2 webhook signing | HMAC-SHA-256 and a five-minute window | [01](01-payments-design.md) §4.1 | Built, tested. One secret, no overlap for a rotation (S8-7) |
| P8-SEC3 amount integrity checks | The amount from the fee; mismatches recorded, refused and alerted | [01](01-payments-design.md) §1, §4.1 | Built, tested |
| P8-SEC4 fraud alerts | Four rules, the check, three alert rules, the Workspace page | [01](01-payments-design.md) §7 | Built, tested. PROPOSED thresholds; no rule per card (S8-9) |
| P8-T1 sandbox E2E | — | — | **Not met**: no sandbox (F-01 to F-03) |
| P8-T2 failure, timeout and duplicate webhook tests | The webhook tests; the chaos tests | [01](01-payments-design.md) §4.1, §5.1 | Done on the simulated provider |
| P8-T3 reconciliation tests | Database, API and web tests; a Chromium journey | [01](01-payments-design.md) §6.4 | Done on the simulated provider |
| **P8-AC1** zero double-charges in chaos tests | The chaos tests | [01](01-payments-design.md) §5.1 | Evidence present on the simulated provider |
| **P8-AC2** reconciliation matches 100 % on test datasets | Injected differences, 6 seeds | [01](01-payments-design.md) §6.4 | Evidence present on synthetic datasets |
| P8-DEP dependencies | P6 is enough to build on (its close-out, PR #36, is still open). F-01 to F-03 are NOT STARTED in the integration register | [00](00-phase-8-start-and-specification-audit.md) §2 | **Not met** for the sandbox; decision P8-DEC1 (a) |
| P8-TIME 6 weeks | The six weeks of the plan were built in order | This record | Not a calendar measurement |
| P8-RISK provider sandbox availability; merchant onboarding delays | Both have happened: no sandbox and no merchant account | S8-12; Q8-3 | Open |
| P8-BUD 80–120k TND | Not tracked by engineering | — | For the founder |

## 3. Founder decisions and open questions

| Id | Decision | How it was kept |
|---|---|---|
| P8-DEC0 (11 Dec 2026) | Start Phase 8 | The six weeks were built in order; the roadmap and Phase 8's acceptance criteria are unchanged |
| P8-DEC1 (12 Dec 2026) | **(a)**: build on a SIMULATED provider; the sandbox agreements gate P8-T1 and acceptance | Only the modes `off` and `simulated` exist, and `simulated` is refused in pilot and production (S8-2). The simulated page says it is a simulation, and every receipt says it is a prototype (tests). No provider was contacted. P8-T1 is not claimed |

| Question ([00](00-phase-8-start-and-specification-audit.md) §4) | Owner | State on 14 Dec 2026 |
|---|---|---|
| Q8-1 licence, agreement or registration with the BCT | Counsel | Open |
| Q8-2 which fees are real, and where they are published | Founder, editors, counsel | Open: the fees are synthetic |
| Q8-3 merchant of record | Founder, counsel, providers | Open: built for the institution (recommended) |
| Q8-4 legal value of an electronic receipt; qualified signature | Counsel | Open: receipts labelled prototypes (S8-10) |
| Q8-5 refund rules | Founder, institutions | Open: PROPOSED defaults (S8-11) |
| Q8-6 e-Dinar/D17 sandbox | Founder | Open |
| Q8-7 retention of payment records | Counsel | Open |
| Q8-8 fraud alert thresholds | Founder with the first institution | Open: PROPOSED defaults (S8-9) |

## 4. Readiness

| For | Ready? | What is missing |
|---|---|---|
| The founder's review of the build on the simulated provider | **Yes**, once CI is green on the week-6 pull request's head (apart from the Medplum image checks, S7-14) and the nightly Workspace journey has passed on it | — |
| Merging the week-6 pull request | After a person's review, with green required checks on its head | Human review |
| A demonstration | Only as a prototype on a simulated provider, saying that no money moves | — |
| The sandbox test P8-T1 | **No** | A sandbox agreement (F-01, F-02 or F-03). The requests in [02](02-provider-sandbox-requests.md) are drafts, not sent |
| **Any real payment, real fee or pilot** | **No** | Counsel's answers to Q8-1, Q8-4 and Q8-7; the founder's answers to Q8-2, Q8-3, Q8-5 and Q8-8; a provider agreement and the merchant's onboarding; P8-T1 passed; the open findings S8-7 to S8-13; an independent security review of the payment path, with the provider's confirmation of the PCI scope |

## 5. Acceptance checklist

| Item | Evidence | Result |
|---|---|---|
| P8-AC1 zero double-charges in chaos tests | [01](01-payments-design.md) §5.1 | Evidence present on the simulated provider, for the founder's review. To be shown on the sandbox (P8-T1) |
| P8-AC2 reconciliation matches 100 % on test datasets | [01](01-payments-design.md) §6.4 | Evidence present on synthetic datasets, for the founder's review. To be shown on the sandbox's files |
| Deliverables P8-D1 to D4 | §2 | D1, D3 and D4 built; D2 in part (the simulated card gateway only) |
| Security requirements P8-SEC1 to SEC4 | §1, §2 | Built; SEC4 with PROPOSED thresholds |
| Testing P8-T1 to T3 | §2 | T2 and T3 done on the simulated provider; **T1 not met** |
| Dependency: PSP sandbox agreements (F-01 to F-03) | Integration register: NOT STARTED | **Not met** |
| Counsel's answers to Q8-1, Q8-4 and Q8-7 | None recorded | **Not met** |
| The founder's acceptance decision | None | **Not taken** |

**Result: Phase 8 is NOT accepted.** The evidence above is for the founder to review. Passing tests, a green CI,
merged pull requests and this record are not acceptance. Even with the founder's approval of the build, decision
P8-DEC1 keeps Phase 8 unaccepted until the sandbox test P8-T1 has passed with a provider.
