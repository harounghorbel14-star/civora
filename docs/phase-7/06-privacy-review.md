# 06 — Privacy review of the health prototype (P7-T4)

| | |
|---|---|
| Specification item | **P7-T4** "Testing: privacy review" ([00 §1](00-phase-7-start-and-specification-audit.md)) |
| Date | 6 Dec 2026 (Phase 7, week 10); status of the findings updated 10 Dec 2026 (§6) |
| Who | Engineering, as a **self-review**. It is not the DPO's or counsel's review: no DPO is appointed and no counsel is engaged. Their review of this record and of the DPIA is counsel's item H3 ([counsel brief](../phase-1/validation/counsel-engagement-brief.md), Tier H) |
| What was reviewed | The code and settings of Phase 7 as built on the branch `claude/phase-7-healthcare-prototype` (PR #37): the bridge's schema and process logs, the FHIR store's contents, the notices, the patient's and the clinic's screens, the core's telemedicine scheduling. Each statement below points to the code or to a test |
| Data | **Synthetic only** (decision P7-DEC1). No real person's data was processed, so this review checks the design as built, not a live processing |
| Result | The design keeps clinical content out of every store and log, and shows every access to the patient. **Nine findings** (§4), none blocking the synthetic prototype; four must be closed before any real data. The DPIA's Part B is updated from this review ([02](02-dpia-template.md) B2, B6 to B8) |

## 1. How the review was done

1. Every place the prototype writes data was listed from the code: databases, the FHIR store, process logs, the web app's session, notices, the core.
2. For each, what is written was read from the schema or the code, and checked against Phase 0 §10.6 (minimisation) and the DPIA's Part B (B4, B5).
3. A claim counts only with evidence: a test that fails if it stops being true, or a constraint in the database.

## 2. What is stored, where, and why (as built)

| Data | Where | What exactly | Protection | Who sees it | Kept |
|---|---|---|---|---|---|
| Clinical records (allergies, medicines, conditions) | **Nowhere.** Read from the SIMULATED source for each request and passed to the clinic | The FHIR resources the consent or the emergency dataset names | Each read checks the scoped token, the consent or emergency access, the licence and the Cedar policy | The clinician named in the consent; in an emergency, the clinician who opened it | Not kept: no cache, no copy in the bridge's database, the FHIR store, the core or the web apps (P7-AC3: `bridge.db.test.ts`; the harness post-check in [05](05-journeys-and-fhir-conformance.md) §4) |
| Account link | `health.patient_link` (pg-health) | The account's issuer and subject at the health client, and the source's patient id. Since 10 Dec also how it was made (`synthetic` or `eid-simulated`) and, for an eID link, the level of assurance, the time of the eID authentication and a **keyed digest of the national id** (never the id itself) | Row security; one record, one account; one national identity, one account; the core has no account or route (T-48) | The patient (their own); the bridge | Until a period is set (Q7-9) |
| Link attempt (since 10 Dec) | `health.link_attempt` | The account, a SHA-256 of the state, the nonce and PKCE verifier, the times and the outcome | Single use, 10 minutes; useless without the code that only the person's browser receives | The bridge | Until a period is set (Q7-9) |
| Identity check (since 10 Dec) | `health.identity_check` | The clinician, the clinic, the patient's source id, the times and the emergency access it opened. **The name and year of birth shown are read from the source and not stored** | Never deleted; may only be marked used, once (trigger) | The bridge; each look-up is in the patient's log | Until a period is set (Q7-9) |
| Consent (access grant) | `health.access_grant`; a FHIR Consent copy in Medplum | One clinician's licence number, the kinds of record, the purpose (`TREAT` only), the period (at most 30 days), a signed receipt, a **keyed hash of the patient code** (since 7 Dec, PR-6; the code itself is shown once and not stored) | The owner cannot change a grant except to revoke it (trigger) | The patient; the named clinician through the code | Until a period is set (Q7-9) |
| Emergency access | `health.break_glass_event` | The clinician, the clinic, the patient, the times, **the justification** and the review | Justification and review note **encrypted** with the health field key, bound to the row | The patient (their own); the supervising authority | Until a period is set (Q7-9) |
| Access log | `health.access_log`; each entry mirrored once to Medplum as AuditEvent | Who, when, which action, which kind of record and how many, the purpose, the outcome and the reason | Hash chain and signed checkpoints; never updated or deleted (trigger); written only through one function | The patient (their own entries); the supervisor checks the chain | Until a period is set (Q7-9) |
| Notices | `health.notice` | The kind of event and a reference to it | Never carries clinical content (the kind is one of six fixed values) | The patient; the supervising authority | Until a period is set (Q7-9) |
| Anomalies | `health.anomaly` | The rule, the clinician, a reference, and a count or a resource type | Fixed rules; details under 2000 bytes | The supervising authority | Until a period is set (Q7-9) |
| Bridge process log | Container output | Route name (a fixed name, never the path), method, status, duration, request id; errors by type | No body, no patient id, no token | Operators | As the platform's logs (ADR-029) |
| Health tokens | The web app's server-side session (process memory, one replica) | The citizen's or clinic's access token for the bridge, bound to a DPoP key | Never sent to the browser or to the core | Nobody (server-side) | The session's life |
| Telemedicine appointment | The core (`appointment.mode`) | The office, the time and `in-person` or `remote` | As any appointment (Phase 6) | The applicant and the office | As any appointment |

**What the core holds about health: nothing.** Its tokens are refused at the bridge and the bridge's at the core (audience
`civora-health` only, [04](04-patient-screens-clinic-app-and-telemedicine.md) §1); it has no route to the health cluster
(T-48 probe); the harness searches its database dump and logs for the synthetic records and finds none (P7-AC3).
A remote appointment says nothing about health: no clinical content, no link to join.

## 3. The checks of Phase 0 §10.6

| Check | Result | Evidence |
|---|---|---|
| Collect only what the purpose needs | Met. The bridge stores who, when, what kind and why; never content. The emergency dataset is three kinds of record (a proposal, Q7-5) | Schema; `bridge.db.test.ts` (no clinical content in the bridge's database or the store) |
| Purpose limitation | Met. One purpose per path: `TREAT` with consent, `ETREAT` in an emergency. Every read declares it and the log shows it | Cedar matrix (32 decisions); access-log rows in the journeys |
| No forced consent | Met in the design. Health is a separate area of the web app; refusing or withdrawing a consent changes nothing else; there is no consent to the platform as a whole | The health pages; the citizen's other pages work without a link |
| Withdrawal as easy as giving | Met. One step, with the same recent sign-in as granting; effective at the next request, even while the FHIR store is down | `bridge.db.test.ts`; journey J6 (the clinic's next view says the access ended) |
| Transparency to the person | Met for accesses: every access and refusal is in the patient's log, with who and why (P7-AC2); since 10 Dec also each link of their record and each time a clinic looked up their identity. **Information before consent: a draft only** (finding PR-3): a notice exists since 10 Dec, marked as not in force, with the controller, basis, retention and rights left to counsel | Journey J6 reads the log; [04](04-patient-screens-clinic-app-and-telemedicine.md) §6 |
| Data kept no longer than needed | **Open.** Nothing is deleted automatically; no period is set (Q7-9). Clinical content is not kept at all | Schema; finding PR-5 |
| Security proportionate to T0 | Met for the prototype: separate cluster, keys and network; field encryption; no export route; tamper-evident log. Since 7 Dec the keys are in the health cluster's own key service, not files (finding S7-3, [08](08-key-service-gateway-monitoring-and-deployment.md) §3) | [03](03-health-bridge-and-health-cluster.md) |
| Special cases: minors, representatives | Out of scope by design: no access under a mandate (the bridge refuses it; the page says so); minors not handled (Q7-8) | Cedar matrix; the health page under a mandate |

## 4. Findings

| # | Finding | Effect on the person | Before real data? | Proposed action |
|---|---|---|---|---|
| PR-1 | **Linking an account to a record is synthetic.** Any signed-in account may link to a synthetic national id in dev and test. There is no verified match between a real account and a real record | The wrong person's record could be linked (DPIA DR-4) | **Yes** | A verified identity link from Phase 3's eID (open question Q7-11, added to [00 §4](00-phase-7-start-and-specification-audit.md)). Linking stays refused outside dev and test (`SYNTHETIC_LINKS`) |
| PR-2 | **The clinic sees no identity of the patient** to confirm it is the right person. DPIA B6 planned "the clinic sees the patient's name and date of birth to confirm". In an emergency the clinician types a national id; a typing error opens another person's emergency dataset (which is logged, notified and reviewed) | The wrong person's emergency dataset is shown | **Yes** | Show a minimal identity confirmation (name and year of birth) before the dataset; decide with the clinical adviser (Q7-5) |
| PR-3 | **No health privacy notice.** The consent screen names the clinician, the kinds and the end date, but there is no notice of who is the controller, the basis, the rights and the retention | The patient may not understand what they agree to (DR-7) | **Yes** | Draft in three languages after counsel's answers to Q1(d) and Q9 (DPIA B7) |
| PR-4 | The wording of the consent and emergency screens has **no native-speaker or counsel review** | As PR-3 | **Yes** | Review planned in DPIA B6 (DR-7) |
| PR-5 | **No retention period.** Consents, the log, emergency accesses, notices and anomalies are kept with no end | Data kept longer than needed (DR-8) | Before a pilot | Set with counsel (Q7-9); the log's hash chain must allow a documented end (for example by closing it with a signed checkpoint) |
| PR-6 | The **patient code is stored in clear** in `health.access_grant` while the consent lasts. Only the named clinician can use it, with an active licence and the clinic's DPoP-bound token | Someone reading the database learns codes that are useless without the clinician's sign-in | No | Store a keyed hash of the code instead; the code is shown once and never needed again in clear |
| PR-7 | The **supervising authority sees the patient's source id** with each emergency access | More identity than the review may need | No | Decide with the supervising authority (Q7-6) whether the review needs it |
| PR-8 | The web app keeps sessions in its process memory. A shared session store, needed for a second replica (Phase 3 pilot gate), would hold **health tokens**; the cell's Valkey is the core's | A core-side store would hold credentials to the bridge (P7-C8) | Before a second replica | A session store on the health side, or the health tokens kept apart from the core's store |
| PR-9 | The FHIR store keeps **Consent and AuditEvent copies** with the source's patient id | A second place holding the fact that a patient consulted a clinician | No | Kept by design (P7-DB1, ADR-007); same retention as the bridge's records once Q7-9 is set |

## 5. What this review does not cover

- The legal basis, the controller and the INPDP's role: counsel (Q1(d), Q9). Nothing here says that real health data may be processed.
- The record source and the clinic: simulated (Q7-3).
- An independent review: condition P7-C7 for security; the DPO's or counsel's opinion for privacy (DPIA B8).

## 6. Status of the findings (10 Dec 2026)

| # | Status | Where | Still needed before real data |
|---|---|---|---|
| PR-1 | **Built for the prototype.** The account is linked through the (SIMULATED) national eID, with the bridge as the eID's relying party; the national id is kept only as a keyed digest; a refused attempt by another account is in the record's patient's log | [09](09-verified-link-identity-check-and-privacy-notice.md) §1 | The real national eID (Q7-11): its protocol, attributes, client authentication; a record source searchable by national id |
| PR-2 | **Built for the prototype.** Before an emergency access the clinician sees the patient's name and year of birth, and one check opens one access; each look-up is in the patient's log; a burst of unused look-ups is an anomaly | [09](09-verified-link-identity-check-and-privacy-notice.md) §2 | The clinical adviser's decision on what confirms a patient (Q7-5) |
| PR-3 | **A draft** in three languages at `/{lang}/health/privacy`, linked from the health page and the consent form, marked as not in force. Controller, basis, retention and rights are "to be decided by counsel"; no law is cited | [09](09-verified-link-identity-check-and-privacy-notice.md) §3 | Counsel's answers to Q1(d) and Q9 and counsel's review of the text; native speakers (PR-4); the DPO |
| PR-4 | Open | — | Native-speaker and counsel review of the consent, emergency and notice wording (DPIA B6) |
| PR-5 | Open | — | Retention periods with counsel (Q7-9) |
| PR-6 | **Fixed** (7 Dec): a keyed hash of the patient code (HMAC in the health key service), never the code | [08](08-key-service-gateway-monitoring-and-deployment.md) §3.1 | — |
| PR-7 | Open | — | The supervising authority (Q7-6) |
| PR-8 | Open | — | Before a second replica of the web app |
| PR-9 | Kept by design | — | Retention as PR-5 |

This update is still engineering's self-review; it is not the DPO's or counsel's review.
