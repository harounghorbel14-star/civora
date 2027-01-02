# 8. Threat Model (STRIDE)

| | |
|---|---|
| Original deliverable | **O-D2** "full STRIDE threat model". Acceptance **O-AC3**: "threat model reviewed by an external security adviser" |
| Status | **Draft v1.1, 1 January 2027. NOT externally reviewed.** No adviser is engaged yet (founder action) |
| What v1.1 changes | Phase 11, P11-D4: each of the 52 threats of v1.0 (19 Nov 2026) was checked against the code and its tests, with the result in a new column; 27 threats added for what Phases 3 to 10 built; the residual risk of 12 raised, of none lowered. Wording, controls and L × I ratings of v1.0 are unchanged. What is missing is in the [findings register](../phase-11/02-findings-register-and-remediation.md) ([summary](../phase-11/03-threat-model-refresh.md)) |
| Builds on | Phase 0 §10.2 (STRIDE summary); DFDs in [09](09-data-flow-diagrams.md); controls in [06](06-identity-and-access.md), [07](07-security-and-privacy-architecture.md) |
| Method | STRIDE per element on DFD-0 to DFD-8, plus abuse cases for the first product. Score = **Likelihood (1–3) × Impact (1–3)**: 1–2 Low, 3–4 Medium, 6–9 High. Ratings are the author's judgement before external review |

## 8.1 Scope and assumptions

**In scope:**
- one country cell (TN) with its tenants;
- the global supply chain;
- the first product's flows (Workspace RF);
- the Government, health, payment, social-fund, diploma and AI flows built in Phases 3 to 10, **on synthetic data and simulated providers**.

**Not built:** Workspace RF, the financial-sector product of v1.0. The case engine of Phase 6 serves Government case types. Threats that only Workspace RF has are marked so.

**Out of scope:**
- physical security of the hosting provider (to be covered by the provider's label and the ANCS audit);
- the security of external systems themselves (IdPs, SMS gateways, UXP).

**Assumptions:**
- **A1.** The hosting provider is N-Cloud/G-Cloud labelled or CNI, and supplies DDoS protection upstream (D9; [13](13-cloud-and-deployment-architecture.md) §13.6).
- **A2.** Institutions run their own IdPs with MFA for staff.
- **A3.** No real personal data exists in any environment before Phase 13 and the legal gates.
- **A4.** At least two engineers exist before pilot (the review rule depends on it).

## 8.2 Assets

| Asset | Tier | Why it matters |
|---|---|---|
| Complaint content, complainant identity, account references | T1 | Banking secrecy (Law 2016-48 Art. 61); personal data (Law 2004-63) |
| Regulatory deadlines and their history | T2 | Regulatory compliance of the tenant (BCT 2022-08); evidence in disputes |
| Audit chain and break-glass records | T1 | Accountability (Law 2004-63 Art. 18–19); proof for the BCT and courts |
| Tenant data keys, HSM keys, cell secrets | — | Loss compromises every T1 field |
| Identity tokens and sessions | T2 | Account takeover |
| Rule packs and country packs | T3 (integrity-critical) | A tampered ceiling silently breaks compliance for every tenant |
| Signed images, CI pipeline, repository | — | Supply-chain compromise reaches every cell |
| Health records (Phase 7) | T0 | Special category |
| AI corpus and prompts (Phase 10) | T3 | Wrong official guidance; prompt injection |
| Questions, notices and documents given to the Guide and the assistant (Phase 10) | T1 in transit, T2 stored | People paste identity numbers and official letters |
| Citizens' requests and documents (Phase 6) | T1 | Personal data of everyone who uses a public service |
| Payment intents, refunds, receipts (Phase 8) | T2 (integrity-critical) | A fee marked paid that was not, or money returned to the wrong person |
| Mandates, minors included (Phases 3, 9) | T1 | Acting as somebody else, often an older person or a child |
| Issuer keys and the trust list (Phases 4, 9) | — | Whoever signs can forge any diploma |
| Published procedures (Phase 5) | T3 (integrity-critical) | People act on them |

## 8.3 Threat agents

| Agent | Capability | Motivation |
|---|---|---|
| External attacker | Internet access; commodity tools; credential stuffing | Data theft, fraud, extortion |
| Malicious or curious customer | Valid case reference; phone | Enumerate other cases; harass; fraud |
| Malicious insider at a tenant | Valid staff account | Hide complaints or deadline breaches; bulk export |
| Compromised or malicious CIVORA operator | Platform access, possibly break-glass | Data theft; cover-up |
| Other tenant | Valid account in the same cell | Competitor intelligence |
| Supply-chain attacker | Compromised dependency, action or image | Wide-scale access |
| Advanced actor | Targeted attacks; zero-days | Espionage on government or financial data |
| Prompt injector (Phase 10) | Crafted documents or questions | Data exfiltration through AI tools |
| Dishonest officer at a counter (Phases 6, 9) | Valid staff account; meets people in person | Mandates or recoveries for people who did not come; curiosity |
| Relative or helper (Phase 9) | The trust of an older person; their documents | Money, control |
| Fraudulent payer (Phase 8) | Stolen cards; many accounts | Card testing, refunds |

## 8.4 STRIDE per element (summary)

| Element | S | T | R | I | D | E |
|---|---|---|---|---|---|---|
| Ingress / WAF (P1) | ● | | | ● | ● | |
| Keycloak (P3) | ● | ● | ● | ● | ● | ● |
| civora-core (P4) | ● | ● | ● | ● | ● | ● |
| Status page + OTP (P6) | ● | | | ● | ● | |
| pg-core (D1) | | ● | | ● | ● | ● |
| Audit store (D2) | | ● | ● | ● | | |
| Object storage (D3) | | ● | | ● | ● | |
| Redis (D4) | ● | ● | | ● | ● | |
| OpenBao / HSM (P5) | ● | ● | ● | ● | ● | ● |
| Supply chain (P20–P23) | ● | ● | ● | | | ● |
| Observability (P30–P31) | | ● | | ● | ● | |
| Backups (DFD-6) | | ● | | ● | ● | |
| Adapters / TB9 | ● | ● | ● | ● | ● | |
| AI guide (TB8) | ● | ● | ● | ● | ● | ● |
| Health bridge (TB7) | ● | ● | ● | ● | ● | ● |
| Payments and the provider's webhook (TB9) | ● | ● | ● | ● | ● | ● |
| Wallet, issuer keys, verification (TB1, TB4) | ● | ● | ● | ● | | ● |
| Mandates and counters (TB2) | ● | | ● | ● | | ● |
| Directory and catalogue, pg-public (TB1) | | ● | | | ● | |
| Workspace assistant (TB8) | | ● | | ● | | ● |

● = at least one threat in the register.

## 8.5 Threat register

State on 1 January 2027, from the code and its tests, not from the plans:
- **Tested**: the control exists and a test that can fail shows it, in CI or the nightly run;
- **Partly**: part of the designed control is missing; the row says what;
- **Not built**: the control, or the feature it protects, does not exist;
- **People**: waits for the founder or another person.

Nothing has run on a real host: "tested" means disposable containers, synthetic data and simulated providers. Test files are named without their folder.

### Threats of v1.0

| ID | Element | STRIDE | Threat | L | I | Score | Controls (as designed in v1.0) | State | Evidence, and what is missing | Residual |
|---|---|---|---|---|---|---|---|---|---|---|
| T-01 | P3 Keycloak / F1 | S | Credential stuffing against local accounts | 3 | 2 | 6 | SSO-first (no local passwords for tenant staff); brute-force protection and password policy (realm config); MFA by policy | Tested | `check-realm-security.py` with negative controls; `keycloak-realms/run.sh` (lockout after 5, deny list) | Low |
| T-02 | F1–F2 | S | Phished staff session (AiTM) | 2 | 3 | 6 | FIDO2 for admins and break-glass (AAL3); short tokens; re-auth for sensitive actions | Partly | Officers: password and security key only; new devices told to the person; a fresh sign-in for sensitive actions. **Missing:** approved key models (PG-3); an institution cannot end a leaver's session at once (SR-3) | Medium |
| T-03 | F4 | S/E | Forged or replayed JWT; algorithm confusion | 1 | 3 | 3 | Signature + `aud`/`iss`/`exp` checks; fixed algorithm list; 5-min tokens; no tokens in URLs | Tested | `token-verifier.test.ts`. Use of a stolen token: T-53 | Low |
| T-04 | P4 | E | **Cross-tenant access** (IDOR, missing tenant filter) | 2 | 3 | 6 | Tenant from token only; Cedar `forbid` cross-tenant (spike C04/C05/C15); RLS with `NOBYPASSRLS` role; per-tenant keys; IDOR suite | Partly | `database-access.db.test.ts` (new: every table the request role reads has a row policy, or is listed with a reason); `packages/policies/src/index.test.ts`; refusals across tenants in the tests of each module. **Missing:** per-tenant keys (S11-4); one log the role reads whole (S11-7) | Low |
| T-05 | P4 | E | Handler escalates to supervisor actions or exports | 2 | 2 | 4 | Role + unit scoping in policy (C03, C08, C10, C16); server-side checks only | Tested | For Government cases: `cases.db.test.ts`, `cases.e2e.test.ts` (queues, four-eyes) | Low |
| T-06 | P4 | T | Tampering with a deadline to hide a breach (backdating acknowledgement, editing due date) | 2 | 3 | 6 | Due date computed by the server from the rule pack and frozen with the pack version; no API to edit it; every change is an event in the hash chain; supervisor-only suspension, if counsel allows (Q-07) | Partly | For Government cases: `sla.test.ts`, `cases.db.test.ts`. The chain is not anchored outside the database (SR6-6). Workspace RF's 15-day ceiling has no product yet | Low |
| T-07 | Rule packs | T | Tampered or wrong rule pack (e.g. ceiling 15 → 30) | 1 | 3 | 3 | SHA-256 manifest + schema validation; fail closed; digest shown on `/health`; two-person review incl. compliance; tenant overrides only *below* the ceiling | Partly | CI step "Country-pack integrity"; `case-types.test.ts`. **Missing:** nothing enforces the two-person review (S11-2) | **Medium** (was Low) |
| T-08 | P4 | R | Staff deny actions on cases | 2 | 2 | 4 | Hash-chained audit with actor, purpose, time; daily signed anchor | Partly | Every step is a chained event with its actor: `cases.db.test.ts`. So is every read by staff since the read log ([Phase 11, 04](../phase-11/04-read-log-design.md)). **Missing:** the signed daily anchor (SR6-6) | **Medium** (was Low) |
| T-09 | D2 audit | T | Insider or operator deletes or alters audit events | 1 | 3 | 3 | Append-only DB role; separate cluster; hash chain; daily HSM-signed anchor off-cluster; WORM backups | Partly | The request role cannot write or change events: `cases.db.test.ts`. **Missing:** the separate audit cluster, the signed anchor (SR6-6), write-once backups (S11-5). The health log has signed checkpoints: `bridge.db.test.ts` | **Medium** (was Low) |
| T-10 | P6 status page | I | **Enumeration of case references** | 3 | 2 | 6 | References are non-sequential; no existence oracle before the OTP; rate limits per IP and reference; generic messages | Tested | `status-access.test.ts`, `identity.e2e.test.ts` (same answer for known and unknown) | Low |
| T-11 | P6 / F13 | S | OTP brute force | 2 | 2 | 4 | 6-digit OTP, 5-min TTL, max 5 attempts, hashed in Redis | Tested | `identity.e2e.test.ts`: 5 tries, single use. As built: 10 minutes, and the digest is in PostgreSQL, not Redis | Low |
| T-12 | F13 | D | **SMS pumping / toll fraud** via the OTP endpoint | 3 | 2 | 6 | OTP only to the contact on file (never a user-supplied number); per-tenant SMS quotas; anomaly alerts | Partly | Only to the contact on file; 3 codes per reference in 15 minutes: `status-access.test.ts`, `identity.e2e.test.ts`. **Missing:** quota and alert on the volume (S11-6). No cost today: the provider is simulated | **Medium** (was Low) |
| T-13 | F13 | S | SIM swap leading to a takeover of the status view | 2 | 1 | 2 | Status page exposes T2 only; no actions with financial effect | Tested | `cases.e2e.test.ts`: the page shows the public status and the institution only | Low |
| T-14 | P4 | I | Personal data leaks into logs or traces | 2 | 3 | 6 | Fixed-field logger; no body/header logging; collector allow-list + scrubber; scrubbing test | Tested | `log-privacy.e2e.test.ts`, `tracing.test.ts`; `keycloak-realms/run.sh` searches every log and a full database dump | Low |
| T-15 | P4 | I | Verbose errors reveal internals | 2 | 1 | 2 | RFC 9457 filter; no stacks; no input echo (e2e test) | Tested | `app.e2e.test.ts`, `problem-details.filter.test.ts` | Low |
| T-16 | P4 | T | Header injection via `X-Request-Id` | 2 | 1 | 2 | Strict pattern; replaced if invalid (e2e test) | Tested | `app.e2e.test.ts` | Low |
| T-17 | P4 | I | Mediator or customer export includes internal notes | 2 | 3 | 6 | Export DTOs exclude notes by construction; test; audit of exports (FR-26) | Not built | No mediator export exists (Workspace RF) | — (to rate when built) |
| T-18 | P4 | I | Bulk export by a malicious tenant insider | 2 | 3 | 6 | Export permission separate from read; step-up MFA; volume alerts; audit visible to the tenant's security contact | Partly | The core has no export route. Opening cases one by one is recorded (T-56). **Missing:** nobody is warned of unusual numbers (S11-12) | Medium |
| T-19 | D1 pg-core | I | Database dump stolen (backup or disk) | 1 | 3 | 3 | Volume encryption; T1 field encryption with per-tenant keys in OpenBao/HSM; encrypted backups with separate keys | Partly | Documents sealed one by one: `storage.test.ts`. Backups encrypted, one passphrase per site: `dr.sh`. **Missing:** the forms of requests are in clear in the database, and no tenant has keys (S11-4); disk encryption is left to the host | **Medium** (was Low) |
| T-20 | D1 | E | SQL injection | 1 | 3 | 3 | Parameterised queries only (review rule); least-privilege role; RLS limits blast radius; CodeQL | Tested | Writes through functions with a fixed `search_path`, none open to everyone: `database-access.db.test.ts`; CodeQL on every pull request; the scan of [phase 11](../phase-11/05-dynamic-scan.md) each night | Low |
| T-21 | D3 object storage | I | Public bucket or guessable object URLs | 2 | 3 | 6 | Anonymous access refused (dev-cell smoke test); pre-signed URLs, short expiry, tenant prefix; object lock | Tested | No pre-signed address: every file passes through the core's access check, `cases.e2e.test.ts`, `storage.test.ts`. Object lock is not used | Low |
| T-22 | D3 | T | Malicious upload (malware, polyglot) | 2 | 2 | 4 | Malware scan before attach; content-type sniffing; served with `Content-Disposition: attachment` | Partly | ClamAV before storing, closed when it cannot answer: `cases.e2e.test.ts`, `storage.test.ts`. **Missing:** no deployment file brings up the scanner or the store (S11-8) | Low |
| T-23 | D4 Redis | S/I | Unauthenticated Redis access | 2 | 2 | 4 | Password required (smoke test); network policy; TLS in staging; no T0/T1 payloads | Tested | `valkey-ha/k8s.sh` (password, NetworkPolicy). No CIVORA service stores anything there yet; Medplum has its own | Low |
| T-24 | P5 OpenBao | E | Workload reads another tenant's key | 1 | 3 | 3 | Per-tenant transit keys; OpenBao policies by service identity; audit device | Partly | Health: `keys.live.test.ts` (the bridge's token can do nothing else). **Missing:** the core has no tenant keys, and its key-encryption key is a setting, not a key the key service keeps (S11-4) | **Medium** (was Low) |
| T-25 | P5 | D | OpenBao sealed or unavailable → service outage | 2 | 2 | 4 | HA (Raft, 3 nodes); auto-unseal via HSM; cached wrapped DEKs with short TTL | Partly | Three replicas are configured; never run on real hosts; unsealing is manual. The loss of the key service has not been rehearsed (Phase 11, work package 7) | Medium |
| T-26 | P5 | I | Unseal or root keys held by one person | 2 | 3 | 6 | M-of-N key shares; key ceremonies recorded; no single person with sole access (Phase 0 §10.11) | People | Issuer keys: `issuer-key-ceremony.sh`, with a witness. The shares of the key service and who holds them are not decided | Medium |
| T-27 | P20–P21 | T/E | Compromised dependency or install script | 2 | 3 | 6 | Exact pins + lockfile integrity; install scripts blocked; `pnpm audit`; Trivy; Dependabot; review of new dependencies | Partly | Lockfile, audit, Trivy and a 14-day wait before a new release. **Missing:** GitHub's Dependabot alerts are off for the repository | Medium |
| T-28 | P21 | T | Compromised GitHub Action | 1 | 3 | 3 | Actions pinned to commit SHAs; read-only token by default; per-job permissions | Tested | All actions pinned to a commit (counted on 1 January) | Low |
| T-29 | P21 → D20 | T/S | Unsigned or substituted image deployed | 1 | 3 | 3 | Cosign keyless signature + provenance; deploy by digest (chart enforces outside dev); admission verification | Tested | `image-signatures/run.sh`, nightly: unsigned or changed images are refused at admission. Not seen on a real cluster | Low |
| T-30 | P20 | E | A single developer merges malicious code | 2 | 3 | 6 | 2-reviewer rule + code owners + signed commits | People | Still one engineer, and GitHub enforces no review (S11-2) | **High** |
| T-31 | P20 | I | Secret committed to Git | 2 | 2 | 4 | gitleaks on full history (no leaks found); `.env` ignored; `NAME_FILE` pattern | Tested | gitleaks on the whole history, on every pull request | Low |
| T-32 | P22–P23 | E | Privileged pod or container escape | 1 | 3 | 3 | Restricted PSA (privileged pod rejected in test); non-root, read-only FS, no capabilities, seccomp | Tested | `validate-manifests.sh` against a real API server; Checkov | Low |
| T-33 | P23 | I/T | Lateral movement between pods | 2 | 2 | 4 | Default-deny NetworkPolicy; empty allow-list denies all; service-account tokens not mounted | Tested | `health-k8s/run.sh` and `valkey-ha/k8s.sh` try the forbidden connections; `check-rendered.py` for the Guide | Low |
| T-34 | TB5 | T | Malicious change to Argo CD project scope | 1 | 3 | 3 | AppProject restricted to one repo and namespace; no cluster-scoped resources except Namespace; PR review | Tested | `validate-manifests.sh` | Low |
| T-35 | P1 ingress | D | Volumetric DDoS around deadlines | 2 | 2 | 4 | Upstream DDoS protection (A1); rate limits; queue-based intake; HPA | Partly | A limit on every edge route: `api-gateway/run.sh`. **Missing:** a web application firewall (S11-9); a hosting provider, so no upstream protection | Medium |
| T-36 | P4 | D | Noisy tenant exhausts workers or DB | 2 | 2 | 4 | Per-tenant rate limits and fair queues; bounded pools | Partly | Limits per address at the edge; daily quotas per person; the Guide's quotas per tenant: `gateway.test.ts`. **Missing:** messages of all tenants wait in one queue, oldest first (S11-11); booking quota (SR6-3) | **Medium** (was Low) |
| T-37 | P30–P31 | I | Observability exposes tenant metadata to unauthorised staff | 2 | 2 | 4 | Grafana requires login (smoke test); SSO + RBAC; no PD in signals | Partly | Sign-in required, no anonymous access. **Missing:** single sign-on and roles: one shared administrator account (S11-10) | **Medium** (was Low) |
| T-38 | DFD-6 | T/D | Ransomware encrypts backups | 1 | 3 | 3 | WORM on repo 2; separate credentials; offline unseal shares; restore drills | Partly | Two repositories at two sites with two passphrases, rebuilt every night: `dr.sh`. All four databases restored every night on synthetic data: `restore-drills/run.sh`. **Missing:** a copy that cannot be deleted (S11-5); backups of the key service (S11-18); a drill with people (S7-13) | **Medium** (was Low) |
| T-39 | DFD-6 | I | Backups stored abroad | 1 | 3 | 3 | Residency precondition in the cell module (tested); both sites in TN | Tested | `tofu-guards.sh` | Low |
| T-40 | TB9 adapters | S | Fake callback from a gateway or partner | 2 | 2 | 4 | mTLS or signatures; replay window; adapter contract tests | Tested | Payments and social funds: signature, time window, one use: `payments.e2e.test.ts`, `benefits.e2e.test.ts`. No real partner was tried (S8-12) | **Medium** (was Low) until a real partner |
| T-41 | TB9 | E | Production adapter enabled without authorisation | 1 | 3 | 3 | Locked flag `integrations.production-adapters` (tested: tenants cannot override); register gate (ADR-028) | Tested | `adapter-registry.test.ts`, `simulated-card.adapter.test.ts` | Low |
| T-42 | Break-glass | E/R | Operator abuses break-glass | 1 | 3 | 3 | MFA + justification + read-only (spike C17–C21); tenant notified; 72 h review | Not built | No break-glass for operators exists in the core; only its policy rules are proven. Whoever holds the database owner's password reads everything in clear, unrecorded (S11-4) | **Medium** (was Low) |
| T-43 | Cell | I | Cross-border support access | 1 | 3 | 3 | Disabled by default; in-country staff; break-glass with customer approval (Phase 0 §8.4) | Not built | No support access exists. To design before a pilot | Low |
| T-44 | Synthetic data | I | Real personal data used in dev or CI | 2 | 3 | 6 | Reserved ranges; fitness check fails on real-looking CIN/+216; synthetic pack refused in pilot/prod; demo banner flag | Tested | `check-module-boundaries.mjs`; synthetic packs are refused outside dev and test | Low |
| T-45 | TB8 AI | I/E | Prompt injection triggers tool calls that leak data | 2 | 3 | 6 | Agent principal + Cedar; read-only tools by default; human approval for writes; no DB credentials; injection test suites | Tested | `guide.db.test.ts`, `documents.test.ts`, `gateway.test.ts`. No agent can write without a person: `agent-drafts.e2e.test.ts`. Not tried by an outsider | Medium |
| T-46 | TB8 | I | Personal data sent to a foreign model | 2 | 3 | 6 | Redaction before the gateway; location policy from the pack; foreign routes absent from pilot packs | Tested | `gateway.test.ts`. The Tunisian pack has no foreign route, and the models run in the cell | Low |
| T-47 | TB8 | T | Poisoned corpus gives wrong official guidance | 2 | 2 | 4 | Official sources only; provenance; four-eyes review; citation verification | Partly | Citations checked, sources withdrawn with a reason: `guide.db.test.ts`, `console.db.test.ts`. **Missing:** no procedure is published, so the 26 drafts serve dev and test only | **Medium** (was Low) |
| T-48 | TB7 health | I | Core reads T0 data directly | 1 | 3 | 3 | Separate deployable, cluster, keys, network segment; no core credentials | Tested | CI job "health cluster" and `health-k8s/run.sh`; `check-module-boundaries.mjs` | Low |
| T-49 | TB7 | E | Break-glass on health data | 1 | 3 | 3 | Emergency summary only; patient and supervisor notified; review within 72 h | Tested | `bridge.db.test.ts`: justification, notice, review, alerts on bursts and late reviews. Who reviews is not named (S7-13) | Low |
| T-50 | Global layer | I | Personal data flows to the global layer (telemetry) | 1 | 3 | 3 | Telemetry opt-in, anonymous; no outbound flows from cells except Argo CD pulls | Not built | No telemetry exists. Network policies allow listed destinations only | Low |
| T-51 | Keycloak (P3) | E | Tenant admin creates a super-admin or alters another tenant's IdP | 1 | 3 | 3 | Organisation-scoped admin; platform realm separate; admin events audited | Tested | No institution has an administrator in Keycloak: the operator sets up each one, and staff are invited through the core (`identity.e2e.test.ts`) | Low |
| T-52 | Repo protection | E | Branch protection not applied | 3 | 3 | **9** | Founder must apply settings (§7.7) | People | **Open since 19 November** (S11-2, overdue) | **High** |

### Threats added in v1.1

L and I are engineering's judgement, like those of v1.0, and wait for the external review.

| ID | Element | STRIDE | Threat | L | I | Score | Controls | State | Evidence, and what is missing | Residual |
|---|---|---|---|---|---|---|---|---|---|---|
| T-53 | P3, P4 | S | **Stolen access token** used from elsewhere | 2 | 3 | 6 | Tokens bound to a key (DPoP), single-use proofs, 5-minute life | Partly | `dpop.test.ts`, `dpop-jti.db.test.ts`. **Missing:** other clients still get bearer tokens (SR-4), among them `civora-workspace` in the staff realm (SR6-2) | Medium |
| T-54 | P3, counters | S | Account taken over through **recovery** (e-mail, phone, eID or counter) | 2 | 3 | 6 | Two proofs, or an officer who compares the document; limits per person and per officer; every way to sign in reset; the person told | Tested | `account-recovery.test.ts`, `counter-recovery.db.test.ts`, `identity.e2e.test.ts`. The eID is simulated | Medium |
| T-55 | TB9 eID | S | The **simulated eID** taken for real in a pilot cell | 1 | 3 | 3 | A pilot or production core refuses to start with it | Tested | `simulated-oidc.adapter.test.ts`; Phase 3 pilot gate PG-5 | Low |
| T-56 | P4 cases | I/R | **Staff open requests or documents they have no need to see** | 3 | 2 | 6 | Only the staff of the case's office; Phase 0 §10 also wants each read recorded with its purpose and shown to the citizen | Partly | Office limits: `cases.e2e.test.ts`. Every read recorded with its reason before anything is given, and shown to the citizen: `cases.db.test.ts`, `cases.e2e.test.ts`, `workspace.cjs`. **Missing:** a warning on unusual numbers (S11-12) | Medium |
| T-57 | P4, D1 | E | A flaw in a request reaches **background work's rights**, which span tenants | 1 | 3 | 3 | A second database role for background work | Not built | SR6-1, open | Medium |
| T-58 | P4 cases | I | Requests and documents **kept for ever** | 3 | 2 | 6 | A period per case type, then deletion | Not built | SR6-4: waits for counsel (Q6-5). Health records: PR-5 | **High** before real data |
| T-59 | Appointments | D | A few accounts hold **all the places** of an office | 2 | 2 | 4 | Limit per person and office; a daily quota | Partly | `appointments.db.test.ts`. **Missing:** the daily quota (SR6-3) | Medium |
| T-60 | Payments | S/T | A forged, repeated or altered **webhook marks a fee paid** | 2 | 3 | 6 | Signature on the exact bytes, time window, one use, amount compared with the intent; alerts | Tested | `payments.e2e.test.ts`, `payments.db.test.ts`, `payments.chaos.test.ts`. One secret, no overlap when it changes (S8-7); no real provider (S8-12) | Medium |
| T-61 | Payments | T | A person is **charged twice** | 2 | 2 | 4 | One open attempt per fee; idempotency keys; a daily comparison with the provider's file | Tested | `payments.db.test.ts` (20 at once), `reconciliation.db.test.ts` | Low |
| T-62 | Payments | E | **Refund fraud** by staff | 2 | 3 | 6 | A second person decides; to the original payment only; alerts on mismatches | Tested | `payments.db.test.ts`. The rules are proposals (S8-11) | Medium |
| T-63 | Payments | I | **Card numbers** reach CIVORA | 2 | 3 | 6 | Card entry on the provider's page only; card-like numbers refused | Tested | `card-data.test.ts` | Low |
| T-64 | Payments | S | **Stolen cards tested** on small fees | 2 | 2 | 4 | Signals on repeated failures, per person and per institution | Partly | `fraud.db.test.ts`. Thresholds are placeholders, and nothing counts per card (S8-9) | Medium |
| T-65 | Mandates | S/E | An older person is **pressed into a mandate**, or an officer makes one for somebody absent | 2 | 3 | 6 | Two statements by the officer; the person told at once by SMS and e-mail; limits; revoked at a counter | Tested | `counter-mandate.db.test.ts`. Whether that is enough is for counsel (Q9-8) | Medium |
| T-66 | Mandates | S | Somebody claims to be the **parent of a child** | 2 | 3 | 6 | The parent's document compared with the account; the proof of the link checked by an officer; two holders at most, each told | Tested | `minor-mandate.db.test.ts` | Medium |
| T-67 | Social funds | I | Reading **another person's claim** with its reference | 2 | 3 | 6 | Reference and holder check; limited attempts; a mandate for somebody else's | Tested | `status-subscription.db.test.ts`, `benefits.e2e.test.ts`. The fund is simulated | Low |
| T-68 | Issuer keys | S | **Forged diploma** or credential: stolen key, or an issuer slipped into the trust list | 1 | 3 | 3 | Keys in the HSM after a witnessed ceremony; signature and status checked each time | Tested | `pkcs11.test.ts`, `education.db.test.ts`, `offline-verify.test.ts`. The trust list is not signed as a whole (Q9-2) | Medium |
| T-69 | Issuer | E | **One person alone** issues or revokes diplomas | 2 | 3 | 6 | Security keys; a second person approves | Tested | `education.test.ts`, `diplomas.db.test.ts` | Low |
| T-70 | Verification | I | A **sharing link** guessed or leaked through logs | 2 | 2 | 4 | 256-bit token, digest only; masked in the access log; switched off by the graduate | Tested | `diploma-verify.db.test.ts`, `api-gateway/run.sh`. The gateway's own error line can still hold it (Phase 9, doc 11 §5.1) | Low |
| T-71 | Verification | T | A **revoked** credential accepted offline | 2 | 2 | 4 | Signed status lists that expire after 24 hours; then "status unknown" | Tested | `offline-verify.test.ts`. Up to 24 hours late (Q9-7) | Low |
| T-72 | Verification | I | An employer or office **asks for more** than it needs | 2 | 2 | 4 | Each verifier is registered with the claims it may ask for; the holder sees them | Tested | `presentation.e2e.test.ts` | Low |
| T-73 | Directory | T | A **published procedure altered** | 1 | 3 | 3 | Four-eyes publishing; signed content; a daily integrity check with an alert | Tested | `integrity.test.ts`, `catalogue.e2e.test.ts`. The keys that check it come from the same service (S10-9) | Low |
| T-74 | Guide | I | **Personal data in questions and notices** kept or logged | 3 | 2 | 6 | Redaction before anything else; 30 days; history only when asked for | Tested | `guide.db.test.ts`, `notice.db.test.ts`, `history.db.test.ts`. Recall in real use is not measured (S10-8) | Medium |
| T-75 | Guide | D | A **crafted text or a flood** keeps guide-ai busy | 2 | 2 | 4 | Limits per client and conversation; deadlines; bounded patterns | Tested | `notice.db.test.ts` (S10-12, fixed), `guide.db.test.ts`. S10-7 open; no public route (Q10-4) | Low |
| T-76 | Assistant | T | An officer **accepts what the assistant read** without looking | 3 | 2 | 6 | Every value is a proposal; what two readers do not agree on must be checked; a person decides | Partly | `agent-drafts.e2e.test.ts`, `documents.test.ts`. How officers really behave is not known: dev and test only (Q10-7) | Medium |
| T-77 | Model files | T | A **swapped model file** | 1 | 3 | 3 | SHA-256 in the reviewed pack; a difference stops the start | Tested | `model.test.ts` | Low |
| T-78 | Medplum image | E | **Known vulnerabilities** in the image that stores health records | 2 | 3 | 6 | Scanned in CI without exception; isolated network; no real data | Partly | S7-14 and S11-1, open: no newer release is clean | **High** |
| T-79 | Hosting | I/E | A service runs **outside a cell**, without its network, keys or limits | 2 | 3 | 6 | `CIVORA_ENV` has no default, so nothing starts by accident; the health bridge was removed | Partly | `app-config.test.ts`; S7-15 and S7-16, closed. The core still runs on Railway as dev, without database or address, by the founder's choice | Medium |

## 8.6 Abuse cases

### Workspace RF (not built; kept from v1.0)

| Abuse case | Threats | Key controls |
|---|---|---|
| A bank hides complaints to improve its annual statement | T-06, T-08, T-09 | Cases cannot be deleted, only closed with a reason; statements computed from the immutable event history; auditor role |
| A handler marks a complaint as an "information request" to escape the deadline | T-05, T-06 | Case-type change is an audited event and needs supervisor approval; statement counts reclassifications (FR-60) |
| A customer enumerates other customers' cases | T-10, T-11 | See T-10 |
| A competitor tenant probes another bank's data | T-04 | Isolation in depth ([04](04-multi-tenant-architecture.md) §4.3) |
| An attacker drives SMS cost | T-12 | See T-12 |
| A mediator export leaks internal investigation notes | T-17 | See T-17 |

### What is built (v1.1)

| Abuse case | Threats | Key controls |
|---|---|---|
| An officer looks up a neighbour's request | T-56, T-18 | Office limits; the neighbour sees in their request that staff opened it, and the supervisor sees who. Nobody is warned (S11-12) |
| A helper has an older person sign a mandate, then reads everything | T-65 | The person is told at once and can revoke; every use is in their log |
| Somebody sends the payment webhook themselves | T-60 | See T-60 |
| A student edits their diploma | T-68, T-71 | The signature no longer verifies |
| A document tells the assistant what to answer | T-45, T-76 | The line is cut or the value marked "to check"; a person decides |
| A clinician opens a record out of curiosity | T-49 | Justification, notice to the patient, review, alerts |

## 8.7 Highest residual risks

| Rank | ID | Risk | Needed |
|---|---|---|---|
| 1 | T-52, T-30 | `main` is not protected, and one engineer merges alone. Every control in this repository can be undone by one account | **Founder**: turn on the GitHub settings (Q11-4); a second reviewer |
| 2 | T-78 | Known vulnerabilities in the Medplum image | A clean release, CIVORA's own rebuild, or a founder's decision (S7-14, S11-1) |
| 3 | T-58 | Nothing is ever deleted | **Founder and counsel**: the periods (Q6-5); then engineering |
| 4 | T-08, T-09, T-38 | The records that prove what happened can be rewritten or deleted by whoever holds the owner's password | **Engineering**: signed checkpoints outside the database, as on the health side (SR6-6); a write-once backup (S11-5) |
| 5 | T-19, T-24, T-42 | Requests are in clear in the database | **Engineering, with the founder**: encryption with keys per tenant (S11-4) |
| 6 | T-26, T-35 | Key custody; protection against floods | Before a pilot: a ceremony with several people; a provider (E-07, Q11-7) |

Before real data, ranks 1 to 5 should be closed. That is engineering's advice; the decision belongs to the founder and the CISO (gate 11a).

## 8.8 External review plan (O-AC3)

| Item | Detail |
|---|---|
| Reviewer profile | Independent adviser with application security and cloud/Kubernetes experience; ANCS certification preferred (the same firm may later do the ANCS audit) |
| Materials | This document, [09](09-data-flow-diagrams.md), [04](04-multi-tenant-architecture.md), [06](06-identity-and-access.md), [07](07-security-and-privacy-architecture.md), ADR-005/006/012/013/016/027, the [findings register](../phase-11/02-findings-register-and-remediation.md), the repository |
| Questions for the reviewer | (1) Are any STRIDE categories missing for the elements in §8.4? (2) Are the likelihood/impact ratings reasonable for Tunisian banks? (3) Is RLS + Cedar + per-tenant keys sufficient for banking-secrecy expectations, or is dedicated-DB the right default for banks? (4) Is the break-glass design acceptable to a BCT inspection? (5) What is missing before a pilot with real data? (6) Are the 27 threats of v1.1 the right ones for payments, diplomas, mandates, health and AI, and are engineering's ratings fair? |
| Output | Written findings with severity; each finding gets an owner and a target phase; the next version of this document |
| Request text | Can be added to the Phase 1 quote requests (security auditors, founder action 10) as a separate line item: "threat-model review, 2–3 days" |
