# Phase 8 — Payments and Financial Services: start record and specification audit

| | |
|---|---|
| Started | **11 December 2026**, decision **P8-DEC0**: the founder's instruction "I want you do 100% and go to next phase". Phase 7's build is finished but **not accepted**: its close-out (records `docs/phase-7/12` and `docs/phase-7/13`) was merged with [PR #41](https://github.com/harounghorbel14-star/civora/pull/41) on 11 Dec 2026; the fixes to that pull request's failed checks follow in [PR #43](https://github.com/harounghorbel14-star/civora/pull/43). Its human gates stay open |
| What "started" covers | This record: the specification word for word, the dependency check, inherited constraints, open questions and the plan. One dependency, the payment service providers' sandbox agreements (F-01 to F-03), is **not met**. The founder decided on 12 Dec 2026 to build on a simulated provider (**P8-DEC1 (a)**, §2.2); the agreements now gate the sandbox test P8-T1 and acceptance |
| Roadmap | Phases 0 → 15 are unchanged, in their canonical order (the re-sequencing of Phase 0 §19.1 is superseded). Phase 8 keeps its full original scope, deliverables and acceptance criteria (P1-D4) |
| Data and money | **Synthetic only** (ADR-025). No real money moves, no card number or card data is ever seen or stored, no real provider is connected, and no merchant account exists. Every provider in Phase 8 is **SIMULATED** (class 4) until an agreement exists (ADR-028) |
| Labelling | Every payment screen and receipt says it is a prototype with a simulated provider and that no money was taken |
| Records | [01](01-payments-design.md) payments data model, API and provider contract: a design. [02](02-provider-sandbox-requests.md) draft requests to the providers for sandbox access, not sent. Both were desk work that either option of P8-DEC1 allowed. [03](03-security-review-readiness-and-acceptance.md) (week 6, 14 Dec 2026): the security self-review, the traceability of every item below, readiness and the acceptance checklist. **Phase 8 is NOT accepted** |

## 1. Original Phase 8 specification (Phase 0 §19, word for word)

> ## Phase 8 — Payments and Financial Services
>
> - **Objectives:** payment orchestration through licensed providers; receipts; reconciliation.
> - **Deliverables:** payment-intent service; provider adapters (sandbox: card gateway, e-Dinar/D17 if sandbox available [U], PSP); receipts as credentials; reconciliation reports.
> - **Architecture:** `payments` module; provider adapters; webhook ingestion with signature verification; idempotency.
> - **Features:** pay a case fee; receipts; refunds workflow (institution-initiated); payment status in case timeline.
> - **Database changes:** `payments.payment_intent`, `payments.payment_event`, `payments.receipt`, `payments.reconciliation_batch`.
> - **API endpoints:**
>   - `POST /v1/payment-intents`, `GET /v1/payment-intents/{id}`
>   - `POST /v1/webhooks/payments/{provider}`
>   - `GET /v1/receipts/{id}`
>   - `GET /v1/admin/reconciliation`
> - **Dependencies:** P6; PSP sandbox agreements (F-01..F-03).
> - **Security requirements:** never store card data (PCI scope stays with PSP); webhook signing; amount integrity checks; fraud alerts.
> - **Testing:** sandbox E2E; failure/timeout/duplicate webhook tests; reconciliation tests.
> - **Acceptance criteria:** zero double-charges in chaos tests; reconciliation matches 100% on test datasets.
> - **Time:** 6 weeks.
> - **Risks:** provider sandbox availability; merchant onboarding delays.
> - **Budget:** 80–120k TND.

### 1.1 Specification audit

Every item gets an identifier for traceability. Nothing is removed or renamed.

| Id | Item | Notes |
|---|---|---|
| P8-O1 | Payment orchestration through licensed providers | CIVORA never holds funds: the provider takes the payment for the institution (§4, Q8-1, Q8-3) |
| P8-O2 | Receipts | |
| P8-O3 | Reconciliation | *Week 5: built against the simulated provider (a daily schedule and finance staff's runs); doc 01 §6.1* |
| P8-D1 | Payment-intent service | |
| P8-D2 | Provider adapters: card gateway, e-Dinar/D17 (if a sandbox exists, [U]), PSP | Port `PaymentProvider` (Phase 2 doc 11 §11.2). Simulated until F-01 to F-03 exist |
| P8-D3 | Receipts as credentials | Through the wallet's credential issuer (Phase 4). *Week 4: SD-JWT VC `urn:civora:tn:synthetic:payment-receipt:1` from the demo issuer `demo-payments`; doc 01 §2.5* |
| P8-D4 | Reconciliation reports | *Week 5: batches and their differences, in the Workspace for the institution's finance staff (realm role `finance`, Cedar WP4/FWP3); doc 01 §6.1, §6.3* |
| P8-A1 | `payments` module | Already a placeholder bounded context in `civora-core` (ADR-001) |
| P8-A2 | Provider adapters | Adapter registry with the mode check of ADR-028. *Week 6: `PAYMENTS_MODE` is `off` or `simulated`; `simulated` stops the start-up in a pilot or production cell (self-review finding S8-2, doc 03 §1)* |
| P8-A3 | Webhook ingestion with signature verification | |
| P8-A4 | Idempotency | On intent creation (an `Idempotency-Key`) and on webhooks (the provider's event id) |
| P8-F1 | Pay a case fee | Needs fees on case types (Q8-2) |
| P8-F2 | Receipts | *Week 4: every receipt is labelled a prototype until counsel answers Q8-4; doc 01 §2.5* |
| P8-F3 | Refunds workflow (institution-initiated) | *Week 4: built with PROPOSED DEFAULTS pending Q8-5 (supervisors of the office ask; another supervisor approves above a threshold, default 0); doc 01 §2.6* |
| P8-F4 | Payment status in case timeline | Through a domain event to the cases module (ADR-001, ADR-008). *Week 3: built instead by reading both modules' records side by side, without copying payments into the case's history; reason and limits in doc 01 §2.4* |
| P8-DB1 to DB4 | `payments.payment_intent`, `payments.payment_event`, `payments.receipt`, `payments.reconciliation_batch` | *All four built by week 5 (DB4 with its lines and differences: doc 01 §6.1)* |
| P8-API1 to API5 | The five endpoints above | Phase 2 doc 10 §10.4 lists the family as `/v1/payments/intents`; the original specification's paths govern; doc 10 §10.4 is aligned in this pull request |
| P8-SEC1 | Never store card data (PCI scope stays with the PSP) | The citizen pays on the provider's page; CIVORA sees a provider reference and a status |
| P8-SEC2 | Webhook signing | |
| P8-SEC3 | Amount integrity checks | |
| P8-SEC4 | Fraud alerts | *Week 6: payment attempts and declines counted per person at an institution and per institution, with PROPOSED thresholds pending Q8-8; an alert blocks nothing; the institution's finance staff read the alerts in the Workspace (Cedar WP5/FWP3), never the person; alert rules with a runbook. Per card reference is not built (it needs a provider's card reference: F-01 to F-03); doc 01 §7* |
| P8-T1 | Sandbox E2E | **Needs a provider sandbox** (F-01 to F-03). Until then, E2E against the simulated provider, which is not the same test (§2.2) |
| P8-T2 | Failure, timeout and duplicate webhook tests | *Week 2: webhook ingestion tests (doc 01 §4.1). Week 6: the chaos tests add provider timeouts and webhooks lost, repeated, late, altered or stale, under concurrent payments of one fee (doc 01 §5.1)* |
| P8-T3 | Reconciliation tests | *Week 5: database, API and web tests and a Chromium journey; doc 01 §6.4* |
| P8-AC1 | Zero double-charges in chaos tests | *Week 6: zero double charges in seeded chaos tests on the simulated provider (seeds 1 to 30 pass; with the step that closes an earlier page removed, seeds 1 to 12, 23 and 37 fail with a second charge); doc 01 §5.1. Evidence only: accepted with the provider's sandbox (P8-T1)* |
| P8-AC2 | Reconciliation matches 100 % on test datasets | *Week 5: on synthetic datasets with injected differences (6 seeds), every injected difference is found and nothing else (doc 01 §6.4). Evidence only: accepted on the provider's sandbox files (P8-T1)* |

## 2. Dependency check

### 2.1 Each dependency

| Dependency (P8-DEP) | State on 11 Dec 2026 | Met? |
|---|---|---|
| **P6** (civil registry workflows, Workspace v1) | Built and tested: cases, documents, deadlines, appointments, notifications, Workspace, journeys J1/J4/J7. PR #35 is merged into `main`; the review fixes and the close-out record are in PR #36, **not merged**. Not formally accepted by the founder. A case fee needs cases, their timeline and their events, which exist | **Enough to build on**, as P3 was for Phases 6 and 7 |
| **PSP sandbox agreements** (F-01 card payments, F-02 e-Dinar/D17, F-03 licensed PSPs) | All three **NOT STARTED** in the [integration status register](../phase-0/integration-status-register.md): class 3, "technically possible but not authorized"; no contact, no sandbox account, no merchant agreement | **Not met** |

### 2.2 What the founder's rules say, and the decision needed

The founder's rules (P1-D4, [roadmap protection matrix](../phase-1/roadmap-protection-matrix.md) §3): "Dependencies must
always be respected." The sandbox agreements are not met, so building Phase 8 now needs the founder's decision, as for
Phase 7's legal opinion (P7-DEC1). **Decision P8-DEC1 — decided 12 Dec 2026: option (a).** The founder chose, when
asked, "(a) Simulated now (Recommended)": build the payments module on a SIMULATED provider; the sandbox agreements
gate the sandbox test P8-T1 and acceptance.

| Option | What it means |
|---|---|
| **(a) Build on a SIMULATED provider now; the sandbox agreements gate the sandbox E2E test (P8-T1) and acceptance** | The `PaymentProvider` port and a simulated card gateway, built as ADR-028 requires of every adapter: same contract tests for every mode, production refused unless the register says AUTHORIZED. Until a sandbox exists: no real money, no merchant account, nothing presented as connected to a provider, **P8-T1 not met and Phase 8 not accepted** |
| (b) Wait for at least one sandbox agreement before building | As the rule is written. Phase 8 stops at this record and the desk work below until F-01, F-02 or F-03 has a sandbox |

**Recommended: (a).** The dependency protects the claim that payments work with a real provider. A simulated provider
makes no such claim, and ADR-028 already requires the simulated and production adapters to pass the same contract
tests, so the build is not wasted when a sandbox arrives. The dependency is not waived: it moves from the start of the
build to the sandbox test and to acceptance.

Under either option this desk work is possible now, because it moves no money and touches no provider:
- this record;
- the payments data model and API design ([01](01-payments-design.md));
- the provider adapter contract: the port and the list of its contract tests ([01](01-payments-design.md) §4), written as code only once P8-DEC1 was decided (it was: option (a));
- the requests to providers for sandbox access (F-01 to F-03), for the founder to send: drafted in [02](02-provider-sandbox-requests.md), **not sent**.

## 3. Inherited decisions and constraints

| Source | What it requires of Phase 8 |
|---|---|
| ADR-001 | `payments` is a bounded context of `civora-core`, with its own schema; other modules use its public API or domain events, never its tables |
| ADR-028, Phase 2 doc 11 §11.1–11.2 | Port `PaymentProvider`; adapters in `integrations/adapters/<port>/<provider>`; modes simulated, sandbox, production; **production only when the register entry is AUTHORIZED with an agreement reference, the cell flag is on and the tenant's activation is recorded**; every call in the integration log without payloads |
| Phase 2 doc 10 §10.3 | Inbound callbacks: mTLS or a signature per provider, IP allow-lists only as an extra layer. Every endpoint has an authorisation test (another tenant's object → 404, wrong role → 403) |
| ADR-008 | Transactional outbox; events carry references, not personal payloads (`PaymentSucceeded` is named in doc 11) |
| ADR-016 | The institution is the tenant; a case fee is paid to the institution that handles the case |
| ADR-006 | Cedar decides who may create an intent for a case, refund it, or see reconciliation |
| ADR-012 | Webhook and provider secrets from the key service, never in files committed to the repository |
| ADR-025 | Synthetic data only; refused in pilot and production as for every synthetic pack |
| Phase 4 | Receipts as credentials: issued through the wallet's credential issuer, so a citizen can show a receipt and a verifier can check it |
| Phase 5 | Fee amounts are facts of a procedure; the catalogue cites each fact. A fee shown to a citizen must come from a cited, approved procedure (Q8-2) |
| Phase 6 | The case timeline and the notifications module show payment status; the cases module receives payment events through its public API |
| Phase 2 doc 03, rule pack RP-BCT-2026-10 | BCT Circular 2026-10 applies to payment institutions. The repository has verified only its complaint-handling articles ([Phase 1 BCT verification](../phase-1/validation/bct-regulatory-verification.md)), not the rules on who must be licensed. Whether orchestrating payments through licensed providers makes CIVORA subject to them is a counsel question (Q8-1). CIVORA is designed never to hold funds |

## 4. Open questions that Phase 8 must not assume away

| Id | Question | Owner | Blocks |
|---|---|---|---|
| Q8-1 | Does orchestrating payments through licensed providers, without holding funds, need a licence, an agreement or a registration with the BCT under the rules for payment institutions? The repository has not verified those rules | Counsel | Real payments, the pilot |
| Q8-2 | Which fees are real, and where are they published? Each amount must come from a cited, approved procedure (Phase 5). Until then the case types carry **synthetic** fees, labelled as such | Founder, editors, counsel | Showing a real amount |
| Q8-3 | Who is the merchant of record: the institution (recommended) or CIVORA? Money flows from the citizen through the provider to the institution, never through CIVORA | Founder, counsel, providers | Merchant onboarding |
| Q8-4 | What legal value does an electronic receipt have, and must it be signed with a qualified certificate (TunTrust)? | Counsel | The receipt's wording and signature. *Week 4: receipts are built and every one says it is a prototype; none is signed with a qualified certificate. Open* |
| Q8-5 | Refund rules: who in the institution may refund, up to what amount, with a second approver above a threshold? | Founder, institutions | The refund workflow's defaults. *Week 4: built with PROPOSED DEFAULTS (doc 01 §2.6), configurable; not a decision. Week 5 adds one PROPOSED DEFAULT: the schedule reconciles a day 6 hours after it ends at the provider (`PAYMENTS_RECONCILIATION_READY_AFTER_SECONDS`, doc 01 §6.1); a real provider's settlement time is in its contract. Open* |
| Q8-6 | Does e-Dinar/D17 offer a sandbox? Phase 0 marks it [U] | Founder (contact with La Poste) | F-02 |
| Q8-7 | How long must payment records be kept, and who keeps them (the institution's accounts, CIVORA's records)? | Counsel | Retention settings |
| Q8-8 | Fraud alert thresholds (attempts per person, per card reference, per institution) | Founder with the first institution | Alert defaults (proposed values are labelled as such). *Week 6: built with PROPOSED DEFAULTS, configurable (doc 01 §7.2): a 1-hour window; 10 attempts and 5 declines per person, 300 attempts and 30 declines per institution; the same for every institution of a cell. Engineering placeholders, not chosen from data. Per card reference is not built: it needs a provider's card reference (F-01 to F-03). Open* |

## 5. Plan (6 weeks)

The plan follows option (a). Under option (b) only the desk work of §2.2 is done until a sandbox exists.

| Week | Work | Items |
|---|---|---|
| 1 | Schema `payments` with row security, append-only events and amount checks; the `PaymentProvider` port, its contract tests and a SIMULATED card gateway; `POST /v1/payment-intents` with an `Idempotency-Key`, `GET /v1/payment-intents/{id}` | P8-D1, D2, A1, A2, A4, DB1, DB2, API1 |
| 2 | Webhook ingestion `POST /v1/webhooks/payments/{provider}`: signature over the timestamp and body, a 5-minute window, the provider's event id kept once, amount and currency checked against the intent; the state machine; outbox events | P8-A3, SEC2, SEC3, API2, T2 |
| 3 | Pay a case fee: fees on case types (synthetic), the intent tied to the case, payment status in the case timeline; the citizen's pages in Arabic, French and English | P8-F1, F4 |
| 4 | Receipts: `payments.receipt`, `GET /v1/receipts/{id}`, the receipt as a credential in the wallet; refunds started by the institution | P8-D3, F2, F3, DB3, API3 |
| 5 | Reconciliation: the provider's settlement file (simulated), `payments.reconciliation_batch`, `GET /v1/admin/reconciliation`, the report of differences | P8-D4, O3, DB4, API4, T3, AC2 |
| 6 | Chaos tests (duplicate, late, out-of-order and replayed webhooks; provider timeouts; concurrent payments of one fee); fraud alerts; security self-review, records, acceptance checklist | P8-AC1, SEC4, T2 |

## 6. Constraints kept

- No real money, no card data, no merchant account, no real provider. Nothing is presented as connected to one.
- Every simulated provider is labelled SIMULATED in the code, the register and the screens.
- No fee amount is presented as real without a cited source.
- The roadmap and Phase 8's acceptance criteria are unchanged. Phase 8 is not accepted because its pull request is open or its checks pass.

## 7. Founder decisions for Phase 8 (register)

| Id | Date | Decision | Status |
|---|---|---|---|
| P8-DEC0 | 11 Dec 2026 | Start Phase 8 ("I want you do 100% and go to next phase") | Recorded |
| P8-DEC1 | 12 Dec 2026 | **(a)**: build on a SIMULATED provider now; the sandbox agreements (F-01 to F-03) gate the sandbox test P8-T1 and acceptance, not the build. No real money, no merchant account, nothing presented as connected to a provider (§2.2) | **Decided** |
