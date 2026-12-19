# Phase 9 — Social Security and Education: start record and specification audit

| | |
|---|---|
| Started | **14 December 2026**, decision **P9-DEC0**: the founder's instruction "I want you do 100% and go to next phase", and "Continue" after Phase 8's sixth week. Phase 8's build is finished but **not accepted**: weeks 1 to 5 were merged with [PR #42](https://github.com/harounghorbel14-star/civora/pull/42), [#46](https://github.com/harounghorbel14-star/civora/pull/46), [#47](https://github.com/harounghorbel14-star/civora/pull/47) and [#48](https://github.com/harounghorbel14-star/civora/pull/48); week 6, with its security self-review and acceptance checklist, is in [PR #56](https://github.com/harounghorbel14-star/civora/pull/56), not merged. Phase 8's human gates stay open (counsel Q8-1 to Q8-8, the sandbox agreements F-01 to F-03 and the sandbox test P8-T1, the founder's acceptance) |
| What "started" covers | This record: the specification word for word, the audit of each item, the dependency check, inherited constraints, open questions and the plan. One dependency, a private university partner (E-01), is **not met**; the specification makes it a dependency "for a pilot". Building now needed the founder's decision **P9-DEC1** (§2.2): **taken on 18 Dec 2026, option (a)**, build the whole of Phase 9 on a SIMULATED university and SIMULATED funds; E-01 gates the pilot |
| Roadmap | Phases 0 → 15 are unchanged, in their canonical order. Phase 9 keeps its full original scope, deliverables and acceptance criteria (P1-D4) |
| Data | **Synthetic only** (ADR-025). No real diploma, student, graduate, claimant, minor, university or social fund. No university and no fund is connected. Every university and fund in Phase 9 is **SIMULATED** (class 4) until an agreement exists (ADR-028) |
| Labelling | Every diploma, verification page, claim and claim timeline says it is a prototype with synthetic data. A synthetic diploma has no legal value, and its verification page says so |
| Records | This record. [01](01-university-pilot-proposal.md) a draft letter proposing a pilot to private universities (E-01), not sent. [02](02-claim-status-design.md) week 1's design record. [03](03-registers-and-acceptance-record.md) the evidence, dependency, decision and review registers and the acceptance record, kept up to date by each pull request. [04](04-review-requests.md) requests to counsel and to native speakers, drafts not sent. [05](05-claim-changes-and-notifications.md) week 2's design record (claim changes, fund callbacks, scheduled read, notifications, claim pages). [06](06-counter-mandate-and-j3.md) week 3's design record (a mandate set up at a counter, J3 in Chromium, attestation case types). [07](07-minor-mandate-and-counter-revocation.md) week 4's design record (mandates for a minor on PROPOSED defaults, revocation at a counter, a Phase 3 finding). [08](08-education-issuer.md) week 5's design record (a SIMULATED university as an issuer of diplomas, its published profile, the diploma type, issuer authentication, a Phase 4 finding). [09](09-diploma-batches.md) week 6's design record (diplomas issued in bulk by the SIMULATED university, second-person approval, collection codes, revocation, the issuer portal, P9-AC1 measured locally). [10](10-verification.md) week 7's design record (checking a diploma by a link, by a QR code offline and from a wallet app; the employer's page; the trust list; the graduate's log; P9-AC2 shown locally). [11](11-week-8-review-and-acceptance-checklist.md) week 8's review and acceptance checklist (the batch and verification journeys in Chromium, the privacy review of minors, employers and graduates, a security self-review, a link's token kept out of the gateway's access log, a PROPOSED edge treatment of Phase 4's endpoints, the traceability matrix and the checklist for the founder). In Phase 2's records: a row for Phase 9 in doc 10 §10.4, which had none, and a note on `StatusFeed` in doc 11 §11.2 (P9-A1). Weeks 1 to 4 were merged with PR #60, #61, [#64](https://github.com/harounghorbel14-star/civora/pull/64) and [#65](https://github.com/harounghorbel14-star/civora/pull/65) (no human review was recorded on any of them; `main` has no branch protection); week 5 is in review in [#66](https://github.com/harounghorbel14-star/civora/pull/66), week 6 in [#68](https://github.com/harounghorbel14-star/civora/pull/68) stacked on it, week 7 in [#69](https://github.com/harounghorbel14-star/civora/pull/69) stacked on #68, and week 8 in [#70](https://github.com/harounghorbel14-star/civora/pull/70), which the repository owner merged into #69's branch on 19 December (not into `main`), so it is reviewed with #69; nothing of Phase 9 is accepted |

## 1. Original Phase 9 specification (Phase 0 §19, word for word)

> ## Phase 9 — Social Security and Education
>
> - **Objectives:** status-tracking patterns for social funds; verifiable diplomas for institutions.
> - **Deliverables:** social-security status adapter pattern (simulated); reimbursement tracking UX (J3); diploma issuer portal for universities; employer verification portal.
> - **Architecture:** `StatusFeed` adapters; wallet issuer profiles for education.
> - **Features:** claim status timeline; notifications; mandate-aware views; diploma issuance in bulk; verification by QR or link.
> - **Database changes:** `integrations.status_subscription`; `wallet.issuer_profile` for education; `cases` templates for attestations.
> - **API endpoints:**
>   - `GET /v1/benefits/claims` (adapter-backed)
>   - `POST /v1/issuers/{id}/credentials:batch`
>   - `GET /v1/verify/{credentialId}`
> - **Dependencies:** P4, P6; at least one private university partner for a pilot (E-01).
> - **Security requirements:** minors' data protections (parental mandate); issuer authentication.
> - **Testing:** E2E J3; diploma batch tests; verification tests.
> - **Acceptance criteria:** a university can issue 1,000 synthetic diplomas in < 10 minutes; verification works offline/online.
> - **Time:** 8 weeks.
> - **Risks:** low institutional readiness.
> - **Budget:** 150–220k TND.

### 1.1 Specification audit

Every item gets an identifier for traceability. Nothing is removed or renamed.

| Id | Item | Notes |
|---|---|---|
| P9-O1 | Status-tracking patterns for social funds | A pattern, not a connection: no fund is connected (S-01 CNAM, S-02 CNSS and S-03 CNRPS are NOT STARTED, class 3). Built against a simulated fund |
| P9-O2 | Verifiable diplomas for institutions | Through the wallet of Phase 4 (SD-JWT VC, OpenID4VCI, OpenID4VP, status lists), from an education issuer (P9-A2), and by a link or a QR code (P9-F5) |
| P9-D1 | Social-security status adapter pattern (simulated) | The specification itself says simulated. A port, a SIMULATED fund adapter and the contract tests that every mode must pass (ADR-028); production refused unless the register entry is AUTHORIZED |
| P9-D2 | Reimbursement tracking UX (J3) | Journey J3 ([Phase 1 doc 14](../phase-1/14-user-journeys.md), GB2): Hédi, over 70, and his daughter, under a **voluntary** mandate (built in Phase 3). A timeline of statuses, "action needed", a text message to Hédi in Arabic (simulated, Q3-1). J3's back stage names an "anti-abuse check (70+ principal)", which Phase 3 did not build, and the core cannot know a person's age (P9-SEC1 note): Q9-8 |
| P9-D3 | Diploma issuer portal for universities | University staff in the Workspace (staff realm, ADR-016: the university is a tenant): send a batch, check it, approve it, issue, revoke |
| P9-D4 | Employer verification portal | Builds on Phase 4's verifier pages (P4-D3). An employer checks a diploma by QR code or link (P9-F5), or asks the holder to present it from the wallet (OpenID4VP) |
| P9-A1 | `StatusFeed` adapters | **Naming conflict to record.** [Phase 0 doc 08](../phase-0/08-technical-architecture.md) lists `StatusFeed` among the adapter interfaces without a direction. [Phase 2 doc 11](../phase-2/11-integration-architecture.md) §11.2 gives it "case status to institution systems / webhooks" (outbound, first consumer Phase 6); nothing was built under that name. Phase 9 needs the other direction: claim statuses **from** a fund **into** CIVORA. The original specification governs: Phase 9 builds `StatusFeed` as an inbound port, and doc 11 gets a note in this pull request |
| P9-A2 | Wallet issuer profiles for education | Today `wallet.issuer.kind` accepts only `demo` (Phase 4). A profile says what kind of issuer it is (education), its accreditation reference (Q9-2), its credential types (diploma), its staff, and its signing key from a ceremony ([Phase 4 doc 02](../phase-4/02-issuer-keys-and-ceremony.md)) |
| P9-F1 | Claim status timeline | Like the case timeline of Phase 6 and the payment status of Phase 8 |
| P9-F2 | Notifications | Through Phase 6's notifications module and outbox (ADR-008), in each person's language. Text messages stay simulated (Q3-1) |
| P9-F3 | Mandate-aware views | An agent sees a principal's claims only within the mandate's scope (`benefits:read`; `benefits` is already one of the mandate domains built in Phase 3), with the "acting on behalf of" banner (P3-F6); every action is in the log the principal sees (P3-AC3) |
| P9-F4 | Diploma issuance in bulk | P9-API2, P9-AC1 |
| P9-F5 | Verification by QR or link | A link is online by nature. Offline (P9-AC2) needs the QR code to carry the signed diploma itself, so it can be checked with keys and a status list fetched beforehand (§2.1, P4). **Privacy**: a link must be unguessable, show only what the holder chose, and every use must be logged and shown to the holder (Q9-4) |
| P9-DB1 | `integrations.status_subscription` | A person, or an agent under a mandate, follows a claim at a fund. Row-level security, as for every schema |
| P9-DB2 | `wallet.issuer_profile` for education | P9-A2 |
| P9-DB3 | `cases` templates for attestations | Case types in the country pack, like the three that exist (`status: synthetic-development-only`); an attestation requested as a case and delivered as a document or a credential. A real attestation needs a cited, approved procedure (Phase 5) |
| P9-API1 | `GET /v1/benefits/claims` (adapter-backed) | ADR-001 has no `benefits` bounded context. Proposal: the `integrations` module, which owns the port, its adapters and `status_subscription`, serves this route, so no new bounded context and ADR-001 is unchanged. Decided in week 1's design record |
| P9-API2 | `POST /v1/issuers/{id}/credentials:batch` | Phase 4's issuer routes name an issuer by its slug (`/v1/issuers/{slug}/credential-offers`). The specification's path governs; which identifier `{id}` takes is decided in week 5's design record. Idempotent (ADR-015) |
| P9-API3 | `GET /v1/verify/{credentialId}` | Phase 4 has `POST /v1/verify` (a presentation from the wallet). This route is the link of P9-F5, with the privacy note there |
| P9-SEC1 | Minors' data protections (parental mandate) | **Not built.** Phase 3 built voluntary mandates only: the principal, who has an account, creates one, it lasts at most 366 days, and it has no legal basis field. [Phase 0 doc 09](../phase-0/09-database-architecture.md) designed `legal_basis "parental\|guardianship\|voluntary"`. The core keeps no date of birth, and its identity claims are keyed digests, never the values (`iam.identity_claim`: national-id link, phone, e-mail, legal name), so it cannot tell who is a minor or prove a parent–child link: a source is needed (the civil registry through X-02, NOT STARTED, or a check at a counter). The [Phase 1 catalogue](../phase-1/05-government-master-service-catalog.md) puts education at tiers T1–T2, "minors: parental mandate". Counsel: Q9-1 |
| P9-SEC2 | Issuer authentication | Two senses, both kept. (1) The university's staff prove who they are before they issue or revoke: staff realm, strong authentication, Cedar, perhaps a second approver for a batch (Q9-3). (2) A verifier can trust that a diploma comes from that university: the issuer's metadata and keys, the key ceremony, and a list of the issuers to trust, kept by whoever accredits universities (Q9-2) |
| P9-T1 | E2E J3 | Against the simulated fund |
| P9-T2 | Diploma batch tests | Including a malformed row, a duplicate row, a batch sent twice, revocation after issuance |
| P9-T3 | Verification tests | Online and offline; revoked, expired, altered and unknown diplomas |
| P9-AC1 | A university can issue 1,000 synthetic diplomas in < 10 minutes | The criterion is on synthetic diplomas, so it can be shown without a real university. **What is timed needs a definition**; proposed: from the batch being sent to all 1,000 diplomas signed, verifiable by link and QR code, with their wallet offers ready. Collection by 1,000 holders is not counted: it depends on 1,000 people. Measured with the test HSM (SoftHSM); the production HSM's signing rate is a readiness item (Q4-2) |
| P9-AC2 | Verification works offline/online | Online: link and wallet presentation. Offline: the QR code checked by a verifier page that holds the issuer keys and status lists fetched beforehand. Phase 4's grace rule applies: a cached status list is used until its own `exp` (24 h by default, Q4-4), then verification says the status is unavailable (Q9-7) |
| P9-DEP | P4, P6; at least one private university partner for a pilot (E-01) | §2 |
| P9-TIME | 8 weeks | §5 |
| P9-RISK | Low institutional readiness | A working portal on a simulated university, to show; a draft letter to universities (E-01) for the founder, not sent ([01](01-university-pilot-proposal.md)); batches from a plain file that any student system can export |
| P9-BUD | 150–220k TND | Not an engineering item; recorded as specified |

## 2. Dependency check

### 2.1 Each dependency

| Dependency | State on 14 Dec 2026 | Met? |
|---|---|---|
| **P4** (digital documents wallet) | **In progress**, not accepted. Built: issuer keys in the HSM and the key ceremony, OpenID4VCI issuance, the holder library, the OpenID4VP verifier API, status lists, revocation, offline grace in the verifier service, the citizen's documents page and the verifier pages. Not built: the mobile app (P4-D2) and the conformance runs (P4-T1). Offline checking on a device with no network needs either that app or a verifier page that keeps its trust material; Phase 9 plans the page (§5, week 7), so it does not wait for P4-D2 | **Enough to build on**, as P3 was for Phases 6 and 7 |
| **P6** (civil registry workflows, Workspace v1) | Built, not accepted. PR #35 is merged; the review fixes and the close-out record are in PR #36, **not merged**. Cases, case types in the country pack, notifications with the outbox, and the Workspace exist | **Enough to build on** |
| P3 (mandates; not named, but J3 and "mandate-aware views" need them) | Built, not accepted. Voluntary mandates with scopes, acceptance, revocation, the "acting on behalf of" banner and a log the principal sees. No parental mandate (P9-SEC1) | Enough for J3; the parental mandate is Phase 9 work |
| **E-01** (a private university partner, for a pilot) | **NOT STARTED**, class 3, in the [integration status register](../phase-0/integration-status-register.md): no contact, no agreement | **Not met** |
| S-01 to S-03 (CNAM, CNSS, CNRPS) | Not a dependency: the specification asks for a simulated adapter pattern. All three NOT STARTED, class 3. Real statuses in J3 need one of them AUTHORIZED | Not needed to build; needed for real claims |

### 2.2 What the founder's rules say, and the decision needed

The founder's rules (P1-D4, [roadmap protection matrix](../phase-1/roadmap-protection-matrix.md) §3): "Dependencies must
always be respected." The specification limits E-01 to "a pilot", and its acceptance criteria speak of synthetic
diplomas. Building before E-01 is still a choice for the founder, as it was for Phases 7 and 8 (P7-DEC1, P8-DEC1).
**Decision P9-DEC1 — taken on 18 Dec 2026: option (a).** The founder chose "(a) Simulated, all weeks" when asked again on 18 Dec 2026, with the instruction "I want you complete phase 9". Recorded in §7 and in [03](03-registers-and-acceptance-record.md) §3.1.

| Option | What it means |
|---|---|
| **(a) Build now on a SIMULATED university and SIMULATED social funds; E-01 gates the pilot, as the specification says** | The whole of Phase 9 on synthetic data. Acceptance is judged on the acceptance criteria, which are on synthetic diplomas, and is the founder's decision. No real university, student or fund; nothing presented as connected to one; no pilot until E-01 exists |
| (b) As (a), and also hold acceptance until a partner university (E-01) has used the issuer portal | Stricter than the specification: acceptance waits for a university's staff to have tried it |
| (c) Build only the social-funds half now (simulated, as the specification asks); start the education half when E-01 exists | Diplomas, the issuer portal, the employer portal and P9-AC1 wait for a university partner |

**Recommended: (a).** The specification ties E-01 to a pilot and asks for synthetic diplomas in its acceptance
criterion. The risk it names, "low institutional readiness", is better met with a portal that a university can see
working. ADR-028 requires the simulated and production adapters to pass the same contract tests, so nothing is wasted
when a partner signs. The dependency is not waived: no pilot, and no real diploma, without E-01.

Under every option this desk work is possible now:
- this record;
- a draft letter to private universities proposing a pilot (E-01), for the founder to send: drafted in [01](01-university-pilot-proposal.md), **not sent**;
- the counsel questions of §4.

## 3. Inherited decisions and constraints

| Source | What it requires of Phase 9 |
|---|---|
| ADR-001 | No new bounded context unless an ADR says so: claims through `integrations` (P9-API1), diplomas through `wallet`, mandates in `identity-access`, attestations in `cases`. Modules use each other's public API or events, never each other's tables |
| ADR-028, Phase 2 doc 11 §11.1–11.2 | Port `StatusFeed` (inbound, P9-A1); adapters in `integrations/adapters/<port>/<provider>`; modes simulated, sandbox, production; production only when the register entry is AUTHORIZED, the cell flag is on and the tenant's activation is recorded; every call in the integration log without payloads. A simulated adapter must refuse to run in pilot and production, as Phase 8's week 6 makes `PAYMENTS_MODE` do (self-review finding S8-2, PR #56) |
| ADR-009, Phase 4 | Diplomas are SD-JWT VCs from an issuer key in the HSM, made in a recorded ceremony; status lists for revocation; OpenID4VP for presentation; the grace rule for offline verification (P4-F4) |
| ADR-016 | The university is a tenant. A university's staff see only their university's batches and diplomas |
| ADR-006 | Cedar decides who may send, approve, issue and revoke a batch, who may read a claim, and what an agent may do under a mandate |
| ADR-008 | Outbox for status changes and notifications; events carry references, not personal data |
| ADR-012 | Issuer keys in the HSM; webhook secrets of a fund from the key service, never in committed files |
| ADR-015, Phase 2 doc 10 §10.3 | Idempotency for the batch; RFC 9457 errors; every route with an authorisation test (another tenant's object → 404, wrong role → 403) |
| ADR-017 | Attestation templates are case types in the country pack, checked like the others |
| ADR-018 | Minors' data is classified apart from adults'. The Phase 1 catalogue puts social services at tier T1 and education at T1–T2 |
| ADR-014 | Every screen in Arabic (right to left), French and English, checked with axe |
| ADR-025 | Synthetic data only; synthetic packs refused in pilot and production |
| Phase 3 | Voluntary mandates, scopes, the "acting on behalf of" banner, the log the principal sees (P3-AC3), assisted use at a counter (P3-RISK) |
| Phase 5 | A real attestation or a real claim status shown to a citizen must come from a cited, approved procedure |
| Phase 6 | Case types, the case timeline, notifications, the Workspace |

## 4. Open questions that Phase 9 must not assume away

| Id | Question | Owner | Blocks |
|---|---|---|---|
| Q9-1 | Minors: what does Tunisian law require before a minor's personal data is processed, and before a parent or guardian acts for a minor? Up to what age, with what proof of the parent–child link or of guardianship, and what may a minor see or do alone? The Phase 1 catalogue lists "Law 2004-63 (minors)"; the repository has not verified its articles | Counsel | Any real minor's data; the rules of the parental mandate (built with PROPOSED DEFAULTS on synthetic data) |
| Q9-2 | Diplomas: what legal value does an electronic diploma or attestation have? Who accredits private universities, and who keeps the list of issuers a verifier should trust? Must a diploma be signed with a qualified certificate (TunTrust, I-02)? The Phase 1 catalogue marks "Diploma regulations" as an assumption [A] | Counsel; the founder with the ministry in charge of higher education | A real diploma's wording and signature; the trust list |
| Q9-3 | Issuers: who at a university may issue and revoke, with what authentication? Does a batch need a second approver? Who holds a university's signing key (CIVORA's HSM for that tenant, or the university's own) and who attends its ceremony (Q4-2)? | Founder, universities | The issuer portal's defaults (PROPOSED until answered) |
| Q9-4 | Employers: on what basis may an employer verify a diploma: the holder's consent each time (wallet presentation), or anyone who holds the link or QR code? What may the page show, how long does a link work, may the holder switch it off, and is each check shown to the holder? | Counsel, founder | The verification link's defaults |
| Q9-5 | Funds: which fund and which statuses first (J3 speaks of reimbursement claims), through which channel (UXP X-01 or direct), and which claim reference a person can enter? | Founder, funds | A real adapter. The simulated fund uses a synthetic list of statuses |
| Q9-6 | Retention and lasting verifiability: how long must a diploma stay verifiable, and what happens to keys and status lists if a university closes or its contract with CIVORA ends? How long are claim statuses and subscriptions kept? | Counsel | Retention settings |
| Q9-7 | Offline: how old may a cached status list be when a diploma is checked offline? Phase 4's default is the list's own `exp`, 24 h (Q4-4) | Founder with universities and employers | The offline default |
| Q9-8 | J3's "anti-abuse check (70+ principal)": what check, when the core knows no one's age? | Founder, counsel | J3's protection step (a PROPOSED design until answered) |

## 5. Plan (8 weeks)

The plan follows option (a). Under (c), weeks 1 to 4 only, until E-01 exists. Under (b), the same weeks as (a).

| Week | Work | Items |
|---|---|---|
| 1 | Design record. The inbound `StatusFeed` port, a SIMULATED fund adapter and their contract tests; the mode refused in pilot and production; `integrations.status_subscription` with row security; `GET /v1/benefits/claims`, mandate-aware (`benefits:read`). **Built, not accepted:** [02](02-claim-status-design.md) | P9-O1, D1, A1, DB1, API1 |
| 2 | Status changes from the fund (signed callbacks and a scheduled read), the claim timeline, notifications to the person and to an agent, in each one's language; the citizen's pages in Arabic, French and English with the "acting on behalf of" banner | P9-F1, F2, F3, D2 |
| 3 | J3 end to end in Chromium: the mandate at a counter, the daughter's acceptance, the claim reference, the timeline, "action needed", the payment notice; the PROPOSED anti-abuse step (Q9-8). Attestation case types in the pack (synthetic) | P9-T1, DB3 |
| 4 | Parental mandate on synthetic data: a legal basis on mandates (parental, guardianship, voluntary), set at a counter after a document check, ending at majority; what is stored about a minor, kept to the minimum; PROPOSED DEFAULTS until Q9-1 | P9-SEC1 |
| 5 | Education issuer profile; a SIMULATED university with its key from a ceremony; university staff roles in the staff realm and Cedar; issuer authentication with PROPOSED DEFAULTS (Q9-3); the diploma credential type | P9-A2, DB2, SEC2 |
| 6 | Bulk issuance: `POST /v1/issuers/{id}/credentials:batch` (idempotent, every row checked, diplomas signed, status list entries, wallet offers); the issuer portal in the Workspace; batch tests; P9-AC1 timed | P9-D3, F4, API2, T2, AC1 |
| 7 | Verification: `GET /v1/verify/{credentialId}`; the QR code with the signed diploma; the employer verification portal, which keeps issuer keys and status lists for offline checks; presentation from the wallet; every check in the holder's log; verification tests | P9-D4, F5, API3, T3, AC2 |
| 8 | P9-AC1 again in CI; privacy review (minors, employers); security self-review; traceability, readiness and the acceptance checklist | All |

## 6. Constraints kept

- No real diploma, student, claimant, minor, university or fund. Nothing is presented as connected to a university or a fund.
- Every simulated university and fund is labelled SIMULATED in the code, the register and the screens.
- A synthetic diploma never looks like a real one: each says it is a prototype with no legal value.
- No real minor's data before counsel answers Q9-1.
- The roadmap and Phase 9's acceptance criteria are unchanged. Phase 9 is not accepted because its pull request is open or its checks pass.

## 7. Founder decisions for Phase 9 (register)

| Id | Date | Decision | Status |
|---|---|---|---|
| P9-DEC0 | 14 Dec 2026 | Start Phase 9 ("I want you do 100% and go to next phase", then "Continue") | Recorded |
| P9-DEC1 | 18 Dec 2026 | Build before a university partner (E-01) exists: **option (a)** of §2.2. The whole of Phase 9 on a SIMULATED university and SIMULATED funds, synthetic data only; E-01 gates the pilot; acceptance stays the founder's decision on the acceptance criteria. Weeks 5 to 7 may start | **Decided** (asked on 14 Dec, answered on 18 Dec 2026) |
