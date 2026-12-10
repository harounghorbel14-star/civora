# 03 — The health bridge and the health cluster (Phase 7, weeks 1 to 6)

| | |
|---|---|
| Specification items | P7-D1 to D5, P7-A1 to A3, P7-F1 to F3, P7-DB1 to DB3, P7-API1 to API4, P7-SEC2 to SEC5, P7-T2, P7-T3; founder conditions P7-C1 to P7-C6 and P7-C8 ([00 §7](00-phase-7-start-and-specification-audit.md)) |
| Data | **Synthetic only** (decision P7-DEC1). The record source is SIMULATED (adapter class 4, ADR-028). No real patient, clinician, clinic or health system |
| Commits | `778989f` bridge, policies, boundary rule; `f8016e7` Medplum provisioning; `0e29d6d` health cluster; `1439355` API paths as specified; `79423f8` FHIR conformance (see [05](05-journeys-and-fhir-conformance.md)); `fa9faa1` OpenAPI description |
| Status | Built and tested. **Not accepted** (§6) |

## 1. What was built

### 1.1 A separate deployable on its own cluster (P7-D1, P7-A1, P7-C8)

| Part | What it is |
|---|---|
| `services/health-bridge` | Its own package and image (`civora-health-bridge`), built from the bridge and `@civora/policies` only. Non-root, no package manager in the image. One image runs four commands: the bridge, the SIMULATED record source, Medplum provisioning and the migrations |
| Module boundary | Rule 5 of the boundary check: the bridge imports nothing of the core or the apps; the core and the apps never name the bridge's database |
| `infra/compose/health.compose.yaml` | The health cluster, in the dev cell or on its own (`infra/scripts/health-cluster-up.sh`): `pg-health` (the bridge's schema and Medplum's own database), `health-valkey`, Medplum 5.2.18 pinned by digest, one-shot provisioning and migrations, the simulated source, the bridge |
| Networks | `health` and `health-source` are internal. `health-edge` carries only the bridge and Keycloak (the bridge reads the realms' keys there). The core, its databases and its Redis are on none of them. Only the bridge publishes a port, on 127.0.0.1 |
| `infra/scripts/check-health-cluster.sh` | Provisioning passed, bridge ready, FHIR refusals, the store contract against the real Medplum, port exposure, `pg-health` roles, and the **T-48 probe** with positive controls: from the core's place nothing of the cluster resolves or answers; from the edge and the source segment only what should. Standalone run: 13 of 13. The probe was shown to fail when run from inside the health network |
| CI | Job "health cluster" (the script above), the bridge in the image matrix and in Checkov (48 of 48). The nightly dev cell runs the probe from inside the core container |

### 1.2 The FHIR store (P7-D2, P7-A2, P7-DB1; ADR-007, decision P7-DEC2)

Medplum holds **Consent, AuditEvent and Provenance only**, never clinical records. `provision-medplum` runs once on a
running Medplum and checks the founder's conditions there:

| Condition | What provisioning does and proves |
|---|---|
| P7-C1 no default credentials | The first-boot administrator gets a generated password and client (cell secrets); provisioning proves the published default login is refused and that self-registration and new projects are off |
| P7-C2 terminology validation | The project is created in strict mode with `validate-terminology`; provisioning proves a resource with a wrong code is refused |
| P7-C4 fine-grained authorisation (store side) | The bridge's client gets an access policy limited to Consent, AuditEvent and Provenance, plus read-only ValueSet and CodeSystem (terminology validation needs them); provisioning proves clinical reads, writes and deletes are refused |

Found against the real server and fixed: `Provenance.sigFormat` has no content in Medplum, so strict validation refused
every value (the field is dropped); the AuditEvent mirror matched by prefix (it now matches exactly); the Provenance
create is conditional, so a retry adds nothing. `medplum.live.test.ts` runs the store contract against a provisioned
Medplum (3 of 3).

### 1.3 Consent, access and the FHIR proxy (P7-D3, F1, F2, A3, DB2, API1, API2, API4)

| Item | How it works |
|---|---|
| Linking (dev and test only) | `POST /v1/health/link`: a citizen account is linked to a synthetic record by a synthetic national id (`99xxxxxx`). Refused outside dev and test (`SYNTHETIC_LINKS`, ADR-025). A real deployment needs a verified identity link (Phase 3 eID), not built |
| Consent (P7-F1, API1) | `POST /v1/health/consents` names one clinician (licence number), the kinds of record (AllergyIntolerance, MedicationRequest, MedicationStatement, Condition) and a period (1 hour to 30 days). **A sign-in older than the step-up limit is refused** (`step-up-required`; 300 s by default). The grant (`health.access_grant`) has a signed receipt; a FHIR Consent copy goes to Medplum. A suspended licence is refused. The patient receives a 10-character code to give the clinician |
| Revocation | `POST /v1/health/consents/{id}:revoke`, with step-up. Takes effect at once, even while the FHIR store is down; the Consent copy follows |
| Access request (P7-F2, API2) | `POST /v1/health/access-requests` with the patient's code: only the clinician the patient named, with an active licence, for the kinds the consent names. Every refusal is logged against the patient and counted |
| Scoped tokens (P7-A3) | The bridge issues its own short-lived token (15 minutes, never past the consent's end) naming the patient, the kinds of record and the purpose; bound to the clinic's DPoP key when the clinic's token was |
| FHIR proxy (P7-API4) | `/fhir/R4/...`: reads only, with the bridge's scoped tokens only. Each read checks the token, the consent or emergency access (still active), the licence and the Cedar policy for this patient, kind and purpose. Writes and export-like paths (`$export`, `$everything`, `Binary`, `DocumentReference`, bulk) are refused and logged (P7-SEC3) |
| Policies (P7-C4, ADR-006) | `packages/policies/policies/health.cedar` with its schema and a conformance matrix of 32 decisions: consent, emergency dataset, break-glass, no write or export, no health under a mandate, supervisor review |

### 1.4 The record source (week 4; ADR-028)

A SIMULATED source in its own process and network segment (`health-source`), reached only by the bridge with a shared
secret. Five synthetic patients (99000001 to 99000005) and a synthetic licence register (PR-99000101 and PR-99000102
active, PR-99000103 suspended; Q7-4). Every resource is tagged as synthetic test data. Records are read from it for each
request and **kept nowhere**: no cache, no copy in Medplum or in the bridge's database (P7-AC3).

### 1.5 The access log (P7-D5, API3, SEC5; P7-C5)

`GET /v1/health/access-log`. Every consent, request, read, refusal, emergency access and review is appended to
`health.access_log`: who, when, which kind of record and how many, why, the outcome. Never the clinical content. The
log is **hash-chained**, with **signed checkpoints**, in the bridge's own database outside the FHIR store (P7-C5), and
mirrored once to Medplum as AuditEvent. The database role cannot rewrite the log or the consents; the owner is stopped by
triggers. A rewritten chain is detected by the checkpoints.

### 1.6 Break-glass (P7-D4, F3, DB3, SEC2; threat T-49)

`POST /v1/health/emergency-access` with a synthetic national id and a justification (20 to 1000 characters, stored
encrypted with the bridge's field key). The token reads the **emergency dataset only** (`/Patient/{id}/$emergency-dataset`):
allergies, medicines and **active** conditions (Q7-5, a proposal open to clinical review), built from explicit searches,
so a medicine recorded only as a MedicationStatement is included (P7-C3). 30 minutes. The patient and the supervising
authority are told at once. A member of the supervising authority (tenant set by `SUPERVISOR_TENANT_ID`, role
`health-supervisor`; Q7-6) reviews it once, within 72 hours; the patient is told the outcome; overdue reviews are
flagged once. A consent token cannot open the emergency dataset.

### 1.7 Anomaly rules (P7-SEC4)

Three or more emergency accesses by one clinician in 24 hours, five or more refusals in an hour, and any read after a
revocation raise an anomaly and a notice to the supervising authority. They decide nothing about the patient.

## 2. Tests

| Suite | Count | What it shows |
|---|---|---|
| `bridge.db.test.ts` (PostgreSQL) | 19 | Health checks and keys; linking; J6 steps 1 to 4 and 6 at the API; patient isolation (P7-C6); every access and refusal in the log, chain verified (P7-AC2); revocation at once, also with the store down; a consent token refused on the emergency dataset; the review; anomalies; DPoP on clinic and scoped tokens; the roles cannot rewrite the log; AuditEvent mirror once; no clinical content in the bridge's database or the store (P7-AC3); overdue reviews; tamper detection (P7-C5); the OpenAPI description and the routes match both ways |
| `unit.test.ts` | 8 | Configuration, tokens, field encryption, DPoP |
| `medplum.live.test.ts` | 3 | The store contract against a provisioned Medplum (when `MEDPLUM_LIVE_URL` is set) |
| Cedar conformance (`packages/policies`) | 32 decisions | The authorisation matrix (P7-T2) |
| `check-health-cluster.sh` | 13 checks | P7-C1, C2, C4 on the running store; T-48 probe with positive controls |
| Realm conformance | 18 negative controls | Health clients get only the `civora-health` audience; no other client gets it; clinic tokens carry tenant and licence ([04](04-patient-screens-clinic-app-and-telemedicine.md) §1) |

## 3. The API as specified

`openapi/health-bridge.openapi.json` (OpenAPI 3.1) describes the patient, clinician and supervision routes; the FHIR
proxy is described by its CapabilityStatement. CI validates it with the core's rules, and the PostgreSQL test checks that
the description and the routes match both ways. The paths are those of the specification (P7-API1 to API3).

## 4. Limits

- **Keys.** When this record was written, the bridge's keys were files made by `health-secrets.sh`. Since 7 Dec they are
  in a separate health OpenBao (finding S7-3, [08](08-key-service-gateway-monitoring-and-deployment.md) §3); the files remain a
  dev-only option.
- **Deployment.** When this record was written, the cluster ran under Docker Compose only, with nothing in front of the
  bridge. Since 7 Dec: a health gateway with limits (S7-5), a Helm chart with NetworkPolicies and the health cluster's own
  Argo CD applications, tested on k3s (S7-6) ([08](08-key-service-gateway-monitoring-and-deployment.md) §2, §5).
- **Linking.** Synthetic only. How a real patient's account is matched to the source's record is open (DPIA risk DR-4).
- **Emergency dataset.** A proposal (Q7-5), not a clinical standard.

## 5. Open questions unchanged

Q7-1 (legal opinion), Q7-3 (source and clinic), Q7-4 (licence register), Q7-5 (emergency dataset), Q7-6 (supervising
authority), Q7-8 (minors, mandates), Q7-9 (retention) stay open ([00 §4](00-phase-7-start-and-specification-audit.md)).

## 6. Not accepted

This record shows what was built and tested on synthetic data. Acceptance of Phase 7 is the founder's decision, and it
waits for counsel's answers to Q1(d) and Q9 (decision P7-DEC1). Condition P7-C7 (an independent security review) gates
any real health data.
