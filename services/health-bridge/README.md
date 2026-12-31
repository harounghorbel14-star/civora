# services/health-bridge — civora-health-bridge (Phase 7)

| | |
|---|---|
| Original roadmap | Workspace created in **Phase 2** (O-D4). Built in **Phase 7** (health records bridge, prototype) |
| Architecture | Separate deployable because health data is Tier T0, special category: its own database cluster, keys and network segment (ADR-001, ADR-003, ADR-012). FHIR store: Medplum (ADR-007, founder decision P7-DEC2 with conditions P7-C1..C8) |
| Data | **Synthetic only** (decision P7-DEC1). The record source is SIMULATED (ADR-028 class 4). No real patient, clinician, clinic, health record or external health system |
| Preconditions for anything real | Counsel's opinion on the legal basis and health-sector authorisations; the independent security review (P7-C7); founder approval. None is met: this is a prototype |

## What it does

The bridge lets a patient grant a named clinician time-limited, read-only access to some kinds of record (allergies,
medications, conditions), and logs every access in a hash-chained log the patient can read. Clinical content passes
through from the record source to the clinic and is **never stored** by the bridge or by Medplum: the bridge's database
holds who asked for which kind of resource, when, why and with what outcome; Medplum holds Consent, AuditEvent and
Provenance only.

- Patient: link (synthetic), grant and revoke consent (step-up), read the access log and notices.
- Clinic: request access with the patient's code (licence checked, Cedar policy), emergency access with justification
  (30 min, reviewed within 72 h), FHIR reads with a scoped, DPoP-bound token (15 min); writes and bulk export refused.
- Supervision: emergency-access review, anomalies, log integrity (signed checkpoints, P7-C5).

Code map: `src/bridge.ts` (rules), `src/http.ts` (API), `src/db/` and `migrations/` (schema `health`), `src/fhir/store.ts`
(Medplum), `src/source/` (SIMULATED source, its own process), `src/auth/` (Keycloak tokens, the bridge's own tokens,
DPoP), `src/tools/provision-medplum.ts` (Medplum provisioning and checks), `../../packages/policies` (Cedar).

## Run

The health cluster is part of the dev cell (`infra/scripts/dev-cell-up.sh`) and also runs on its own:

```sh
infra/scripts/health-cluster-up.sh --fresh     # build the image, start the cluster, run the checks
```

`infra/compose/health.compose.yaml`: pg-health, health-valkey, Medplum 5.2.18 (pinned by digest), medplum-provision
(one-shot), health-migrate (one-shot), health-source-sim, health-bridge (`127.0.0.1:3100`). Secrets are generated
locally by `infra/scripts/health-secrets.sh` (git-ignored), none shared with the core.

One image, four commands: `node dist/src/main.js` (bridge), `node dist/src/source/main.js` (simulated source, dev/test
only), `node dist/src/tools/provision-medplum.js`, and the migrations (`node-pg-migrate`, see the compose file).

`CIVORA_ENV` is required: `dev`, `test`, `staging`, `pilot` or `prod`. The bridge, the simulated source and the operator
tools refuse to start without it, and the image sets none (finding S7-15): an unset value used to mean `dev`, with every
dev relaxation. The bridge runs in the health cluster only (the dev cell, CI, `infra/helm/civora-health`). A platform
that builds the monorepo and starts it with no configuration, as Railway did on 18 Dec 2026, gets a process that exits
at once ([record 14](../../docs/phase-7/14-railway-health-bridge-crash.md)).

## Checks

| What | Where |
|---|---|
| Unit tests (config, field crypto, tokens, Medplum client, source) | `src/unit.test.ts` |
| End to end on PostgreSQL (consent, scoping, isolation P7-C6, revocation, emergency, review, DPoP, log P7-C5, AC3) | `src/bridge.db.test.ts` (`TEST_DATABASE_URL`) |
| FHIR store contract against a provisioned Medplum | `src/medplum.live.test.ts` (`MEDPLUM_LIVE_URL`, `MEDPLUM_LIVE_CLIENT_FILE`) |
| Medplum: no default credentials (P7-C1), terminology validation (P7-C2), the bridge client's narrow policy (P7-C4) | `src/tools/provision-medplum.ts`, on every start |
| Cluster smoke checks and isolation from the core (P7-C8, threat T-48) | `infra/scripts/check-health-cluster.sh` |
| No code path between the core and the bridge (P7-C8) | `scripts/check-module-boundaries.mjs` rule 5 |
| Cedar health policies (32 decisions) | `packages/policies` |
| API description (OpenAPI 3.1): valid, and matched to the routes both ways | `openapi/health-bridge.openapi.json`, `src/bridge.db.test.ts` |
| FHIR conformance of everything the bridge emits, with the official HL7 validator (P7-T1) | `infra/tests/fhir-conformance` (CI job `fhir conformance`) |

CI: `build-test` (unit and PostgreSQL tests, the OpenAPI description), `fhir conformance`, `health cluster` (the cluster from nothing and its checks), the image job
(scan, SBOM, signing), nightly (the whole dev cell, the T-48 probe run from inside the real core container).
