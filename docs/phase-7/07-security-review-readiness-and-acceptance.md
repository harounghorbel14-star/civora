# 07 — Security self-review, traceability, readiness and acceptance checklist (Phase 7, week 10)

| | |
|---|---|
| Date | 6 Dec 2026; findings updated 10 Dec 2026 (S7-5, S7-7, S7-10 to S7-14; privacy findings PR-1 to PR-3, PR-6), 11 Dec 2026 (S7-7, S7-13; TLS from the gateway to the bridge, [13](13-tls-gateway-to-bridge.md)) and 28 Dec 2026 (S7-15, S7-16: the bridge started by Railway, [14](14-railway-health-bridge-crash.md)) |
| Scope | Phase 7 as built on the branch `claude/phase-7-healthcare-prototype`, [PR #37](https://github.com/harounghorbel14-star/civora/pull/37) |
| Data | **Synthetic only** (decision P7-DEC1) |
| Status | **Phase 7 is NOT accepted.** The build is complete against the specification on synthetic data, with the findings below. Acceptance is the founder's decision, and decision P7-DEC1 makes it wait for counsel's answers to Q1(d) and Q9. **No real health data may be used** before those answers, the authorisations they name, and the independent security review of condition P7-C7 |

## 1. Security self-review

**Who and how.** Engineering, as a self-review: it does not replace the independent review of condition P7-C7. It went
through the threats T-48 and T-49, the T0 rules of Phase 0 §10.1, the eight conditions of decision P7-DEC2, and the
results of the automatic checks on the pull request (CodeQL with the security-extended queries, Checkov, the image scans,
the module-boundary check).

| # | Finding | Severity | Status | Before real data? |
|---|---|---|---|---|
| S7-1 | **CodeQL, high: "user-controlled bypass of a security check"** in the health sign-in callback. When the answer had no code, the callback chose between a new interactive sign-in and an error notice by reading the `error` parameter of the address. Effect was small (at worst one interactive sign-in instead of a notice), but the decision rested on a value the caller controls | High (scanner); low in effect | **Fixed** in week 10: the choice now rests only on the server-side record of the sign-in attempt (a silent attempt becomes one interactive sign-in, which is never silent, so there is no loop) | — |
| S7-2 | **CodeQL, medium (2): "network data written to file".** (a) Provisioning writes the bridge's client id and secret, received from Medplum, to a 0600 file: that is its purpose. (b) The bridge's test writes FHIR answers to files for the HL7 validator, only when `FHIR_SAMPLES_DIR` is set | Medium (scanner); intended writes | **Hardened**: (a) only an id and a secret of the expected form are written, and CodeQL no longer reports it; (b) only a JSON object naming a FHIR resource type. Alert (b) remains, a warning in a test file; the write is intended, and the alert is for a maintainer to dismiss with this reason (dismissing needs rights this session does not have). The CodeQL check passes on `582c785` | — |
| S7-3 | **Keys from files.** The bridge's signing key and field key are files made by `health-secrets.sh`. ADR-012 wants them from the key service (OpenBao with an HSM), separate from the core's | High for real data | **Built** (7 Dec): a separate health OpenBao, Transit keys that never leave it, AppRole with a least-privilege policy ([08](08-key-service-gateway-monitoring-and-deployment.md) §3). Custodians and key ceremony for a cell: founder | **Yes** |
| S7-4 | **Medplum's image is pinned by digest, but its provenance and signature are not checked** (evaluation M-8, engineering condition E7, ADR-027) | Medium | **Built** (7 Dec): provenance, source commit, SBOM and vulnerabilities verified on every pull request; CIVORA's signed mirror on `main` ([08](08-key-service-gateway-monitoring-and-deployment.md) §6) | **Yes** (before the image enters a real cell) |
| S7-5 | **Nothing in front of the bridge**: no gateway route, no TLS termination of its own, no rate limit. The anomaly rules flag 5 refusals in an hour and 3 emergency accesses in 24 hours, but nothing slows a caller down (DPIA DR-9 planned rate limits) | Medium | **Built** (7 Dec): the health gateway as the only way in, per-address and per-person limits ([08](08-key-service-gateway-monitoring-and-deployment.md) §2). **The per-person limits were not called by the HTTP layer until 10 Dec** (S7-12). Client certificates per client system before production | **Yes** |
| S7-6 | **Deployment as code**: the health cluster runs under Docker Compose (dev cell, CI). No Helm chart, Argo CD application or Kubernetes NetworkPolicy; the T-48 isolation is proven on Docker networks only | Medium | **Built** (7 Dec): Helm chart, default-deny NetworkPolicies, the health cluster's own Argo CD applications; 30 checks on k3s ([08](08-key-service-gateway-monitoring-and-deployment.md) §5). Not deployed (E-07) | **Yes** (before staging) |
| S7-7 | **No ASVS Level 3 checklist for the consent and health APIs**, which Phase 0 §10.1 requires. Many controls exist (DPoP, PAR, `private_key_jwt`, step-up, scoped short-lived tokens, Cedar on every read, append-only log); they are not yet checked item by item | Medium | **Done as a self-check** (10 Dec): ASVS 5.0.0, every Level 1 to 3 requirement of the chapters in scope, item by item ([10](10-asvs-l3-health-apis.md)): 170 of 191 applicable met (5 of them as recorded deviations), 18 partial, 3 gaps, each with a plan. Five fixes made during the check (F-1 to F-5). On 11 Dec five partials were closed (V2.4.2, V11.1.3, V11.1.4, V13.3.4, V14.3.1; [12](12-runbook-gaps-and-asvs-close-out.md) §5 and §6): **175 of 191** met (6 as deviations), 13 partial, 3 gaps. Then TLS 1.3 with a client certificate from the gateway to the bridge ([13](13-tls-gateway-to-bridge.md)): **178 of 192** met, 11 partial, 3 gaps. Not an independent assessment | **Yes** (the partials and gaps, [10](10-asvs-l3-health-apis.md) §5; an input for the P7-C7 reviewer) |
| S7-8 | **Monitoring**: the platform's monitoring stack has no metrics or alert rules for the bridge. Anomalies reach the supervising authority's screen, not an operator's alert | Medium | **Built** (7 Dec): metrics on a port of their own; 17 alert rules with unit tests and runbooks ([08](08-key-service-gateway-monitoring-and-deployment.md) §4) | **Yes** |
| S7-9 | **Web app sessions in process memory.** A shared store (needed for a second replica) would hold health tokens; the cell's Valkey is the core's (privacy finding PR-8, condition P7-C8) | Low now | Open | Before a second replica |
| S7-10 | **Patient code in clear** in the bridge's database while the consent lasts; useless without the named clinician's signed-in, DPoP-bound clinic token (privacy finding PR-6) | Low | **Fixed** (7 Dec): only a keyed hash of the code is stored (`patient_code_hash`, HMAC with the health key service's `health-code` key, [08](08-key-service-gateway-monitoring-and-deployment.md) §3.1); the code is shown once | — |
| S7-11 | A searchset Bundle from the bridge has no self link (FHIR validator warning) | Low | **Fixed** (10 Dec, `73aca8f`): every searchset has a self link with the bridge's own address and the accepted parameters only | — |
| S7-12 | **The per-person limits were not in force.** Found by the ASVS check (finding F-1, [10](10-asvs-l3-health-apis.md) §4): `rate-limit.ts` and its unit tests existed and the metric was exported, but the HTTP layer never called the limiter; only the gateway's per-address limits applied. Record 08 had reported them as built and tested | Medium | **Fixed** (10 Dec): called for every signed-in and scoped request after the token is verified; a unit test sends real HTTP requests through it; record 08 §2.2 corrected | **Yes** |
| S7-13 | **No security runbooks** for incidents in the health cluster (exposure, key compromise, wrong-patient link, break-glass misuse, chain break, restore, isolation) beyond the alert runbooks of record 08 §4 | Medium | **Drafts** (10 Dec, [11](11-health-security-runbooks.md)); not drilled. The four gaps they named are **built and tested** (11 Dec, [12](12-runbook-gaps-and-asvs-close-out.md)): unlink by the supervising authority, declared log breaks, rewrap after a field-key rotation with eID reconfirmation after a code-key change, and 90-day rotation of the bridge's secrets. R-6 was wrong and is corrected, and a script drills it every night (2 January 2027, [S11-16](../phase-11/08-restore-drills.md)). Still open: the drills with people, the live rewrap at the key ceremony. Notification duties are counsel's (Q9) | **Yes** (drills) |
| S7-14 | **A new HIGH vulnerability in the Medplum image** (`CVE-2026-136270`, C library, fixed upstream in Debian), published after the pin. The S7-4 gate fails on `main` since 10 Dec | High (scanner); not assessed | **Open**. No fixed Medplum release yet: 5.2.19 (11 Dec 2026) was checked and carries the same `libc6` ([13](13-tls-gateway-to-bridge.md) §4a), and so do 5.2.21 and 5.3.2, scanned on 1 Jan 2027. The image also has four high vulnerabilities of `ws` since 30 Dec: finding S11-1 ([Phase 11](../phase-11/01-registers-and-acceptance-record.md) §5). No exception added without an assessment ([08](08-key-service-gateway-monitoring-and-deployment.md) §6) | **Yes** |
| S7-15 | **`CIVORA_ENV` defaulted to `dev`.** The bridge, the simulated source and the operator tools treated an unset `CIVORA_ENV` as `dev`, and the image set `CIVORA_ENV=dev`. A deployment with no configuration needed only the ordinary variables to come up with every dev relaxation: plain HTTP, keys from files, no gateway secret, no TLS, a database without verified TLS, synthetic links, no FHIR store. Found while investigating the Railway crash ([14](14-railway-health-bridge-crash.md) §5.2); demonstrated with seven variables | High (a fail-open default in a T0 service); not exploited: the Railway deployment stopped at its first variable and no variable was ever set | **Fixed** (28 Dec, [PR #73](https://github.com/harounghorbel14-star/civora/pull/73)): `CIVORA_ENV` required, one of `dev`, `test`, `staging`, `pilot`, `prod`; none in the image; unit tests, a mutation check, the health cluster's 26 checks with the new image ([14](14-railway-health-bridge-crash.md) §7.1, §8). Not merged | **Yes** |
| S7-16 | **The bridge deployed outside the health cluster.** Railway, connected to the repository, built `main` on 18 Dec 2026 and started the bridge in the core's project (environment `production`, a private network shared with the core, the web app and the directory) with no configuration. It stopped at its first variable (`HEALTH_PUBLIC_URL is not set`), 25 times or more, and never served; it held no data. Record [08](08-key-service-gateway-monitoring-and-deployment.md) §5.3 said nothing of the health cluster was deployed (E-07) | High for P7-C8 had it started; none in effect | **Closed on Railway** (28 Dec 2026): on the founder's instruction the Railway service `@civora/health-bridge` was deleted; core, web and directory unchanged ([14](14-railway-health-bridge-crash.md) §7.3). The hosting of the health cluster stays the founder's choice (E-07) | — |

**What holds.** The T-48 probe with positive controls (the core's place reaches nothing of the health cluster); tokens
of each audience refused by the other service; no FHIR write and no export-like path; Cedar on every read with the
consent, licence and purpose; scoped tokens of 15 minutes, never past the consent; DPoP on clinic and scoped tokens;
the access log append-only, hash-chained and checkpointed, tamper detection tested; field encryption of the two free-text
fields; the FHIR store limited by an access policy to Consent, AuditEvent and Provenance, its default administrator
refused and terminology validated ([03](03-health-bridge-and-health-cluster.md)); no clinical text in the core, the
apps' logs or the bridge's database after the journeys ([05](05-journeys-and-fhir-conformance.md) §4).

## 2. Traceability: every specification item

| ID | Built in | Evidence | Status |
|---|---|---|---|
| P7-OBJ | The whole phase | J6 and break-glass end to end ([05](05-journeys-and-fhir-conformance.md)) | Shown on synthetic data |
| P7-D1 health-bridge service | `services/health-bridge` | [03](03-health-bridge-and-health-cluster.md) §1.1, §2 | Built, tested |
| P7-D2 FHIR server (ADR-007) | Medplum 5.2.18 (decision P7-DEC2) | [01](01-fhir-server-evaluation.md); [03](03-health-bridge-and-health-cluster.md) §1.2 | Built, tested |
| P7-D3 consent and access-grant flows | Bridge; patient pages; clinic app | [03](03-health-bridge-and-health-cluster.md) §1.3; [05](05-journeys-and-fhir-conformance.md) §2 | Built, tested |
| P7-D4 break-glass flow | Bridge; clinic app; supervision page | [03](03-health-bridge-and-health-cluster.md) §1.6; [05](05-journeys-and-fhir-conformance.md) §3 | Built, tested |
| P7-D5 patient access log | Bridge; `/[lang]/health/access-log` | [03](03-health-bridge-and-health-cluster.md) §1.5; [05](05-journeys-and-fhir-conformance.md) §2 | Built, tested |
| P7-D6 clinic demo app | The web app in clinic mode | [04](04-patient-screens-clinic-app-and-telemedicine.md) §3; [05](05-journeys-and-fhir-conformance.md) | Built, tested |
| P7-D7 DPIA template | [02](02-dpia-template.md) | Part A; Part B completed for the prototype in week 10 | Written. No DPO or counsel review yet |
| P7-A1 separate deployable, DB cluster, keys, network segment | Own image, `pg-health`, own networks, own OpenBao | T-48 probe; [03](03-health-bridge-and-health-cluster.md) §1.1; [08](08-key-service-gateway-monitoring-and-deployment.md) §3, §5 | Built, tested. Keys in the health key service since 7 Dec (S7-3); NetworkPolicies on k3s (S7-6) |
| P7-A2 FHIR R4 | Bridge, store, source | HL7 validator: 0 errors ([05](05-journeys-and-fhir-conformance.md) §7) | Built, tested |
| P7-A3 SMART-on-FHIR style authorisation | Keycloak clients; the bridge's scoped tokens | [04](04-patient-screens-clinic-app-and-telemedicine.md) §1; [03](03-health-bridge-and-health-cluster.md) §1.3 | Built, tested. "Style": not the SMART App Launch protocol itself |
| P7-F1 patient consent management | Bridge; patient pages | Journey J6 (give, list, withdraw) | Built, tested |
| P7-F2 provider access requests | Bridge; clinic app | Journey J6 | Built, tested |
| P7-F3 emergency dataset | Bridge (`$emergency-dataset`) | Break-glass journey; P7-C3 test | Built, tested. Content a proposal (Q7-5) |
| P7-F4 telemedicine scheduling | Phase 6 appointments: `mode` | [04](04-patient-screens-clinic-app-and-telemedicine.md) §4 | Built, tested. No video, as specified |
| P7-DB1 FHIR store (Consent, AuditEvent, Provenance, minimal clinical resources with synthetic data) | Medplum holds Consent, AuditEvent, Provenance. **The minimal synthetic clinical resources are served by the SIMULATED source**, not stored in Medplum | [03](03-health-bridge-and-health-cluster.md) §1.2, §1.4 | Built, tested. **A reading for the founder to confirm**: J6 step 4 says no copy is retained, so the clinical resources live at the (simulated) source |
| P7-DB2 `health.access_grant` | Bridge schema | `bridge.db.test.ts` | Built, tested |
| P7-DB3 `health.break_glass_event` | Bridge schema | `bridge.db.test.ts` | Built, tested |
| P7-API1 consents (create, list, revoke) | Paths as specified | OpenAPI; routes match both ways | Built, tested |
| P7-API2 access requests, emergency access | Paths as specified | As above | Built, tested |
| P7-API3 access log | `GET /v1/health/access-log` | As above | Built, tested |
| P7-API4 FHIR proxy with scoped tokens | `/fhir/R4/...` | `bridge.db.test.ts`; journeys | Built, tested |
| P7-DEP dependencies | P3 enough to build; P11 not started; legal opinion **not met** | [00 §2](00-phase-7-start-and-specification-audit.md) | Decision P7-DEC1: the opinion gates acceptance and real data |
| P7-SEC1 T0 controls (§10.1) | Separate deployable, cluster, network; field encryption; break-glass; no export; purpose code on every read | [03](03-health-bridge-and-health-cluster.md) | In part: keys (S7-3), gateway and limits (S7-5, S7-12), deployment (S7-6) and monitoring (S7-8) built ([08](08-key-service-gateway-monitoring-and-deployment.md)); ASVS L3 checked as a self-check (S7-7, [10](10-asvs-l3-health-apis.md)) with 11 partials and 3 gaps open (TLS with a client certificate from the gateway to the bridge built, [13](13-tls-gateway-to-bridge.md)); runbooks drafted and their gaps built (S7-13, [11](11-health-security-runbooks.md), [12](12-runbook-gaps-and-asvs-close-out.md)), drills open; MoH and INPDP authorisation before real data |
| P7-SEC2 break-glass review | Supervision page; overdue flag | Break-glass journey; `bridge.db.test.ts` | Built, tested |
| P7-SEC3 no export | Export-like paths refused and logged | `check-health-cluster.sh`; `bridge.db.test.ts` | Built, tested |
| P7-SEC4 anomaly detection | Four rules | `bridge.db.test.ts` | Built, tested. Rate limits since 7 Dec (S7-5, [08](08-key-service-gateway-monitoring-and-deployment.md) §2) |
| P7-SEC5 strict logging | Hash-chained log, signed checkpoints, AuditEvent mirror | `bridge.db.test.ts`; journeys | Built, tested |
| P7-T1 FHIR conformance | HL7 validator 7.0.9 | CI job "fhir conformance": 50 files, 0 errors | Done |
| P7-T2 authorisation matrix | Cedar | 32 decisions; bridge tests; patient isolation (P7-C6) | Done |
| P7-T3 break-glass audits | Bridge; journey | `bridge.db.test.ts`; [05](05-journeys-and-fhir-conformance.md) §3 | Done |
| P7-T4 privacy review | [06](06-privacy-review.md) | Nine findings; PR-1 and PR-2 built for the prototype, PR-3 a draft notice, PR-6 fixed ([06](06-privacy-review.md) §6, [09](09-verified-link-identity-check-and-privacy-notice.md)) | Done as a self-review; DPO or counsel review pending |
| **P7-AC1** J6 end to end on synthetic data | Harness part `health` | [05](05-journeys-and-fhir-conformance.md) §2, §3 | Evidence present |
| **P7-AC2** 100 % of accesses visible to the patient | One logging path; patient's log page | `bridge.db.test.ts` (every access and refusal); journey | Evidence present |
| **P7-AC3** no clinical data persisted in the core | Bridge mode; isolation | `bridge.db.test.ts`; harness post-check ([05](05-journeys-and-fhir-conformance.md) §4) | Evidence present |
| P7-TIME 10 weeks | The ten weeks of [00 §5](00-phase-7-start-and-specification-audit.md) were built in order | This record | Not a calendar measurement |
| P7-RISK labelling; scope creep | A prototype label on every health screen | Journeys check it on the patient's and the clinic's page | Built, tested. No scope added beyond the specification |
| P7-BUD 200–300k TND | Not tracked by engineering | — | For the founder |

## 3. The founder's conditions (P7-DEC2)

| # | Condition | Evidence | Status |
|---|---|---|---|
| P7-C1 | Secure administrator setup; no default credentials | Provisioning proves the default login refused, self-registration and new projects off; `check-health-cluster.sh` | Met |
| P7-C2 | Mandatory terminology validation | Project in strict mode with terminology validation; a wrong code refused at provisioning | Met |
| P7-C3 | Do not rely on `$summary` alone for medication completeness | The emergency dataset from explicit searches; a medicine recorded only as MedicationStatement is included (test) | Met |
| P7-C4 | Fine-grained authorisation by patient and resource type | Cedar on every read (32 decisions); Medplum access policy for the bridge's client; clinical reads, writes and deletes refused at the store | Met |
| P7-C5 | Independent, tamper-resistant audit logging | The bridge's own hash-chained log with signed checkpoints, outside the FHIR store; tamper detection tested; the supervisor sees it verified | Met for the prototype. Checkpoints signed with the health key service's key since 7 Dec (S7-3) |
| P7-C6 | Patient-isolation tests | Bridge test (another patient's code, records and log refused); the break-glass journey shows only the patient's own record | Met |
| P7-C7 | Independent security review before any real health data | Not done. This record lists what the reviewer must see (§1) | **Open: gate for real data** |
| P7-C8 | Strict Health Cluster isolation from the CIVORA Core | T-48 probe; audiences; no clinical data in the core; the clinic app has no address of the core; module-boundary rule 5 | Met for Docker networks, and on Kubernetes with default-deny NetworkPolicies and a separate Argo CD (S7-6, [08](08-key-service-gateway-monitoring-and-deployment.md) §5) |

## 4. Readiness

| For | Ready? | What is missing |
|---|---|---|
| The founder's review of the synthetic prototype | **Yes**, once CI is green on the pull request's head and the nightly group "health records (J6, break-glass)" has passed on it | — |
| Merging PR #37 | After the founder's review and green checks on the head. PR #36 (Phase 6) is independent; the migration numbering keeps the same order whichever merges first ([04](04-patient-screens-clinic-app-and-telemedicine.md) §4) | Human review |
| A demonstration to a third party | Only labelled as a synthetic prototype, never as a health service (P7-RISK) | — |
| **Any real health data, real clinic or real record source** | **No** | Counsel's answers to Q1(d) and Q9 and the authorisations they name (INPDP, Ministry of Health); a signed DPIA; the independent review (P7-C7); the key ceremony and custodians (S7-3); the ASVS partials and gaps ([10](10-asvs-l3-health-apis.md) §5); runbook drills (S7-13); privacy findings PR-1 and PR-2 for a real eID and the clinical adviser's answer (Q7-11, Q7-5), PR-3 reviewed by counsel, PR-4 |

## 5. Acceptance checklist

| Item | Evidence | Result |
|---|---|---|
| P7-AC1 J6 end to end on synthetic data | [05](05-journeys-and-fhir-conformance.md) §2, §3 | Evidence present, for the founder's review |
| P7-AC2 every access visible to the patient | [05](05-journeys-and-fhir-conformance.md) §2; [03](03-health-bridge-and-health-cluster.md) §2 | Evidence present, for the founder's review |
| P7-AC3 no clinical data in the core | [05](05-journeys-and-fhir-conformance.md) §4; [03](03-health-bridge-and-health-cluster.md) §2 | Evidence present, for the founder's review |
| Deliverables P7-D1 to P7-D7 | §2 | Built; the DPIA has no DPO or counsel review |
| Conditions P7-C1 to P7-C8 | §3 | C1 to C6 and C8 met for the prototype; **C7 open** (a gate for real data, not for the prototype) |
| Testing P7-T1 to P7-T4 | §2 | Done; T4 as a self-review |
| Counsel's answers to Q1(d) and Q9 (decision P7-DEC1) | None: no counsel is engaged | **Not met** |
| The founder's acceptance decision | None | **Not taken** |

**Result: Phase 7 is NOT accepted.** The evidence above is for the founder to review. Passing tests, a green CI or an
open pull request are not acceptance. Even with the founder's approval of the prototype, decision P7-DEC1 keeps Phase 7
unaccepted until counsel answers Q1(d) and Q9.
