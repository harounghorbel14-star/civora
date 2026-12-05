# 01 — FHIR server evaluation (ADR-007): Medplum and HAPI FHIR, measured

| | |
|---|---|
| Date | 5 Dec 2026 (Phase 7, week 0) |
| Question | Q7-2 ([00 §4](00-phase-7-start-and-specification-audit.md)): which FHIR server stores the health data (P7-D2) |
| Criteria | The six of [ADR-007](../phase-2/adr/ADR-007-fhir-server-choice-deferred.md): FHIR R4 conformance; consent and access-grant support; bridge mode (short-lived cache); operation on Tunisian hosting; licence; the language exception |
| Method | Both servers run side by side on one machine, each on PostgreSQL 16. The same checks run against both, **on synthetic records only**. Script: [`infra/tests/fhir-server-evaluation/run.sh`](../../infra/tests/fhir-server-evaluation/run.sh). It re-measures and fails if a result differs from this record |
| Versions | Medplum server **5.2.18** (image `medplum/medplum-server:5.2.18`, Node.js 24). HAPI FHIR JPA server **9.0.0** (image `hapiproject/hapi:v9.0.0-1`, Java 21). PostgreSQL 16, Valkey 9.1.3 |
| Recommendation | **Medplum**, under the conditions in §4. **Approved by the founder on 5 Dec 2026 (decision P7-DEC2)**, with the founder's conditions P7-C1 to P7-C8 ([ADR-007](../phase-2/adr/ADR-007-fhir-server-choice-deferred.md), amendment; [00 §7](00-phase-7-start-and-specification-audit.md)). §4 below is the proposal as written before the decision |
| Not claimed | No server is connected to a real health system. No real data was used. This is not a conformance certificate: the official HL7 validator runs in week 9 (P7-T1) |

## 1. Results

Each check ran on both servers. Both servers were configured as described in §3, not left at their defaults.

| Check (synthetic records) | Medplum 5.2.18 | HAPI FHIR 9.0.0 |
|---|---|---|
| FHIR version; resource types | 4.0.1; 146 | 4.0.1; 146 |
| A request without a token | **Refused** (401) | **Served** (200): the server has no sign-in of its own |
| Create a patient; a transaction bundle of 5 records | Pass; pass. It also accepts a bundle whose entries lack `fullUrl` | Pass; pass. With request validation on, it refuses a bundle whose entries lack `fullUrl` |
| A code outside a required value set (`gender`) | Refused (400), once the project feature `validate-terminology` is on. **Accepted when it is off, which is the default** | Refused (422), with request validation on (a setting) |
| An element that does not exist | Refused (400) | Refused (422) |
| `$validate` | Flags both errors | Flags both errors |
| Store and search a `Consent` (patient-privacy, permit, a period, four classes of record) | Pass | Pass |
| Does the server apply that `Consent` by itself? | **No**: an admin token still reads records outside the consent | **No**: same |
| A client limited to one patient's emergency summary, read only (Medplum `AccessPolicy`) | **9 of 9**: own records read; another patient's records not found; other classes (Observation, Consent) refused; writing refused | Nothing to test: no access control in the server. It would have to be written in Java (an interceptor) |
| `Provenance` | Stored | Stored |
| `AuditEvent` written, then changed and deleted | Both succeed (200, 200) | Both succeed (200, 200) |
| `Patient/$everything` | 7 entries | 7 entries |
| `Patient/$summary` (International Patient Summary) | Works, but **leaves out `MedicationStatement`**: it reads `MedicationRequest` only | Works, includes `MedicationStatement`. The first call after start took 6.6–11.4 s, a later one 0.26 s |
| Versions: update, then read the first version and the history | Pass (version ids are UUIDs) | Pass (version ids are numbers) |
| Hard delete (`$expunge`) of a record and its history | Pass (admin only) | Pass (only with `expunge_enabled`; and with no sign-in, anyone on the network could call it) |
| Operations listed in the CapabilityStatement | None listed, though `$everything`, `$summary`, `$validate`, `$expunge` exist | Listed |
| SMART configuration (`/.well-known/smart-configuration`) | Published: client credentials, authorization code, token exchange; `private_key_jwt`; PKCE S256 | Not published (404) |

Measured on one machine, sequential requests, warm, indicative only:

| | Medplum | HAPI FHIR |
|---|---|---|
| Read a patient, p50 / p95 (200 reads) | 4.6–5.0 / 6.0–6.4 ms | 3.7–7.1 / 7.1–11.3 ms |
| Search allergies by patient, p50 / p95 (100 searches) | 5.9–6.3 / 6.9–11.3 ms | 6.2–12.0 / 10.6–16.5 ms |
| First boot, alone (empty database, its own migrations) | 60 s | 29 s |
| Restart, warm | **6.1 s** | **30.5 s** |
| Memory, during and after the checks (not tuned) | 0.36–1.0 GiB, plus Valkey 34 MiB | 1.0–1.46 GiB (default JVM heap) |
| Image size | 850 MB | 1.1 GB |
| Database after first boot | 150 MB, 524 tables (it loads value sets and profiles) | 12 MB, 60 tables |

Ranges are over the runs of 5 Dec 2026: four for Medplum, three for HAPI FHIR.

## 2. Against the criteria of ADR-007

| Criterion | Medplum | HAPI FHIR |
|---|---|---|
| **FHIR R4 conformance** | R4 4.0.1. Validation is complete only with `validate-terminology` on (condition M-1). Its CapabilityStatement does not list its operations | R4 4.0.1, the reference implementation. Stricter on bundles once request validation is on. Lists its operations |
| **Consent and access-grant support** | Stores `Consent` but does not apply it (neither does HAPI). **Enforces a per-client access policy** at the store (tested): a second barrier behind the bridge's own decision | Stores `Consent` but does not apply it. **No sign-in and no access control** in the server; adding them means writing Java |
| **Bridge mode (short-lived cache)** | `$expunge` and `Provenance` work. No expiry of its own: the bridge must delete on a schedule | Same. `$expunge` must be enabled |
| **Operation on Tunisian hosting** | A container on PostgreSQL, with a Redis-protocol cache: tested with Valkey, already in the platform (ADR-008). Nothing tested needs a cloud service. Some features default to outside services (AWS e-mail and functions, a speech-to-text endpoint): they stay unused and the network denies them (M-6). Fast restart, lower memory | A container on PostgreSQL. Nothing tested needs a cloud service. A JVM: more memory and slower restarts |
| **Licence** | Apache-2.0 (the image's `LICENSE.txt` and `package.json`) | Apache-2.0 (the `Bundle-License` of `hapi-fhir-base-9.0.0.jar`, read from the image) |
| **Language exception (ADR-002)** | **None**: TypeScript. Its Node.js 24 runs inside its own image; the bridge talks to it over HTTP, so the platform's Node.js 22 is not affected | **Needed** as soon as access control is written in the server (Java). Running the stock image unchanged would be like running Keycloak, which is Java; but then the network is its only protection |

The Phase 2 rule that a division adds no second engine, database technology or language
([phase-2/02](../phase-2/02-business-divisions-and-capability-map.md)) also points to Medplum: it uses PostgreSQL and
Valkey, which the platform already runs, and TypeScript.

## 3. Findings

**Medplum**

| # | Finding | What follows |
|---|---|---|
| M-1 | Terminology checks are off by default: a wrong code in a required value set is stored | Condition: the project feature on; a test that a wrong code is refused |
| M-2 | `$summary` reads `MedicationRequest`, not `MedicationStatement` | The bridge builds the emergency dataset (Q7-5) from explicit searches, never from `$summary`. Break-glass must return that dataset and nothing else (T-49), so this is the design anyway |
| M-3 | **On first boot it creates a super-administrator with a published default password.** The script signs in with it | Condition: replaced before the server is reachable; a test that the default fails |
| M-4 | `AuditEvent` records can be changed and deleted by an admin (HAPI too) | The patient access log (P7-AC2) is kept by the bridge, append-only and hash-chained, as `cases.case_event` is. A server-side `AuditEvent` per request exists (`saveAuditEvents`) but is off by default and was not tested |
| M-5 | It has its own OAuth server and user accounts | People never sign in to Medplum. Keycloak stays the only identity provider (ADR-005). Only the bridge holds a Medplum client |
| M-6 | Many features beyond storage (bots, AI, e-mail, its own web app), some calling outside services by default | Unused; outbound traffic from the health cluster denied by network policy; shown in week 1 |
| M-7 | Fast release cadence: 12 patch releases between 20 Oct and 20 Nov 2026 (5.2.7 to 5.2.18) | Pinned to an exact version and image digest. An upgrade is a pull request that re-runs this evaluation |
| M-8 | The image's provenance and signature were not checked (ADR-027) | Checked in week 1, before the image enters the cell |

**HAPI FHIR**

| # | Finding |
|---|---|
| H-1 | No sign-in: every request is served, including writes and `$expunge` |
| H-2 | Access control means Java code in the server (an authorization interceptor), so an ADR-002 exception and a Java build and review path for T0 code |
| H-3 | More memory and a 30-second restart (JVM, not tuned here) |
| H-4 | `$expunge`, request validation and `$summary` are each off until configured |

**Both**: neither applies a stored `Consent` by itself. Consent is decided by the bridge, in Cedar (ADR-006), on every
request. That was the design before this evaluation; the evaluation confirms it is needed.

## 4. Recommendation

**Medplum 5.2.18**, behind the health-bridge, on the health cluster only, under these conditions:

1. Terminology checks on (M-1), with a test.
2. The default administrator replaced before the server is reachable (M-3), with a test that the default fails.
3. Only the health-bridge can reach it (network policy), and the health cluster cannot reach the internet (M-6).
4. The bridge signs in as a client with a private key (`private_key_jwt`), and its access policy covers the record
   classes it needs and nothing else. No administrator rights at run time.
5. Consent and break-glass are decided in the bridge (Cedar). The emergency dataset is built by the bridge (M-2).
6. The access log is the bridge's own, append-only and hash-chained (M-4).
7. The image is pinned by digest, and its provenance checked (M-7, M-8).
8. The bridge talks plain FHIR REST, without Medplum's client library, so that changing servers later costs little.

Why not HAPI FHIR: it is the stricter reference implementation, but in this platform it would either run with no
protection except the network (H-1), or need Java code for its access control (H-2), which ADR-002 and the Phase 2
"no second language" rule exclude unless an exception is granted. Medplum gives a second, tested barrier at the store,
in the platform's language and on the platform's databases.

What would change this: a requirement from counsel, the Ministry of Health or a clinic for a specific server; or
conditions 1 to 4 failing in week 1.

## 5. Not tested yet

| Item | When |
|---|---|
| SMART app launch, `private_key_jwt` client sign-in, token exchange | Week 3 (P7-A3) |
| Acting on behalf of a patient's grant at the store (a per-grant access policy) | Week 3 |
| High availability (several replicas), backup and restore (ADR-029) | Week 1 for the cluster; a drill before acceptance |
| Binary attachments on S3-compatible storage (SeaweedFS) | Only if the prototype stores documents |
| Server-side `AuditEvent` (`saveAuditEvents`) | Week 5, as a cross-check of the bridge's log |
| Conformance with the official HL7 validator | Week 9 (P7-T1) |
| Load beyond 300 sequential requests | Not planned for the prototype |

## 6. Side observation

The platform already builds one Java component: the Keycloak SMS extension (Java 21,
[phase-3/17](../phase-3/17-sms-sign-in-factor.md)). No ADR-002 exception is recorded for it. It is noted here
because the language question came up. It is not part of this evaluation and nothing is changed for it.

## 7. Re-running

```
bash infra/tests/fhir-server-evaluation/run.sh
```

Needs Docker, curl and Python 3, and about 2 GB of free disk for the two server images. It starts both servers on a private
Docker network with a password generated for the run, runs the checks, compares them with this record, and removes
its containers and their volumes. On 5 Dec 2026 it ended: Medplum 18 of 18 checks and 9 of 9 on the grant; HAPI 17 of
18, as expected (H-1).
