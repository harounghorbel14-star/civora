# 10 — Deploying the Guide (work package 9, part a)

| | |
|---|---|
| Written | 30 December 2026 |
| Status | Built and tested on synthetic data and the 26 drafts, in the dev cell and against a Kubernetes API server. **Deployed nowhere**: no cluster, no Argo CD application, no edge route (Q10-4). Every size, limit and count in the chart is **PROPOSED** (P10-PV14). **Not acceptance**: Phase 10 is NOT accepted ([01](01-registers-and-acceptance-record.md) §5) |
| Specification | Work package 9: "Deployment (compose, chart, network policy), security self-review, 10a checklist" ([00](00-phase-10-start-and-specification-audit.md) §5). Part a, this record: the image, the dev cell, the chart and its network policy, CI. Part b: the operator's stop without a restart ([04](04-model-gateway-design.md) §4; [11](11-operator-stop-design.md)). Part c: the security self-review and the 10a checklist |

## 1. What part a builds

- **guide-ai's image** (`services/guide/Dockerfile`): Debian, non-root, no package manager, no model and no draft
  inside, and a smoke test that runs it with no route out of its network (§2).
- **The dev cell runs the Guide** (`infra/compose`): `pg-public` on PostgreSQL 16 with pgvector, a cluster of its own
  for the guide store, guide-ai's migrations, the drafts loaded from a read-only mount, and guide-ai on networks that
  reach nothing of the core's data tier (§3).
- **A Helm chart** (`infra/helm/civora-guide`): guide-ai, its two migration Jobs, and network policies that let in the
  web app's server only and let out DNS, the two databases, the staff realm's keys and the catalogue only (§4).
- **CI**: the image in the image matrix (vulnerability gate, SBOM, signature, provenance on `main`) with its smoke
  test; the chart in the manifest validation and in Checkov; the dev cell's Guide checks in the rehearsals (§5).
- **A small change to guide-ai**: the database URLs may be read from files (`GUIDE_PUBLIC_DATABASE_URL_FILE`,
  `GUIDE_STORE_DATABASE_URL_FILE`), so a cluster mounts them from Secrets as the core does, never as environment
  variables. Setting both the variable and its file is refused (§4.2).

## 2. The image

- **Debian (`node:26-trixie-slim`), not Alpine.** The llama.cpp CPU binary (`@node-llama-cpp/linux-x64`, from npm, in
  the lockfile, P10-PV1) links glibc. The image is 481 MB.
- **Built from the lockfile** (`pnpm install --frozen-lockfile`), the guide and its workspace packages compiled, the
  country packs verified, then `pnpm deploy --prod` into `/app`. The build fails if:
  - the image would miss its migrations, templates or evaluation sets;
  - it would hold a Phase 5 curation file;
  - the CPU binary for the build's architecture is missing.
- **Removed from the image**:
  - the other architectures' binaries;
  - llama.cpp's source bundle;
  - test directories;
  - npm, corepack and yarn.
- **Runs as `10001:10001`**, its code not writable by that user; a health check on `/healthz/ready`.
- **Not in the image, by design**:
  - the drafts (P10-DEC2): mounted read-only in dev and test, refused anywhere else;
  - the model weights (P10-PV1): mounted read-only, each file checked against the pack's SHA-256 before loading.
- **The smoke test** (`infra/tests/guide-image/smoke.sh`) runs the image as the chart does: read-only root, a small
  `/tmp`, every capability dropped, no new privileges, on a Docker network with no route out. It checks:
  - non-root, no package manager, no draft or model file in the image, code not writable;
  - the migrations from the image, on pgvector and on a store database of its own;
  - the 26 drafts indexed from a read-only mount;
  - guide-ai ready with no route out;
  - a public question answered with citations and marked as a draft;
  - no question text in guide-ai's log (P10-SEC2);
  - with `MODELS_DIR`, both models load;
  - in a pilot, a drafts directory stops the start (P10-DEC2);
  - a model file whose SHA-256 is not the pack's stops the start.

## 3. The dev cell

- **`pg-public` runs `pgvector/pgvector:0.8.7-pg16`, pinned by digest**: the image CI tests the guide against (DI-37).
  - It is Debian (glibc) where `postgres:16-alpine` is musl, so text sorts differently and a cluster made by the old
    image must not be reused: its indexes on text would be wrong.
  - The volume is therefore new (`pg-public-v2`). The old volume is left untouched, and `dev-cell-up.sh` names it so the
    developer removes it when nothing in it is needed (dev data only).
- **`pg-guide-store`: the guide store in a cluster of its own** (T2, DI-38): never `pg-public` (P10-A2), never `pg-core`.
  guide-ai holds no credential for the core's database (ADR-026), and the core is not on the store's network.
- **Accounts**: `civora_guide_app` on `pg-public` and `civora_guide_store_app` on the store, both NOBYPASSRLS, owning
  nothing; the guide's migrations grant them what they may do. They are made at first start and again by
  `dev-cell-up.sh` for older volumes; their passwords are random, in `.env`.
- **Services**:
  - `guide-migrate-public` and `guide-migrate-store`: as each cluster's owner;
  - `guide-load-drafts`: dev only, the drafts mounted read-only;
  - `guide-ai`: read-only, no capability, on `127.0.0.1:3200`. Its operator tenant is a random UUID in `.env`; a staff
    account given that `tenant_id` and a Guide role uses the console.
- **Networks**: guide-ai is on `guide` (`pg-public`, Keycloak), `guide-store` (its store) and `guide-ingress` (its port).
  `guide` and `guide-store` are internal. Docker publishes no port from an internal network, so `guide-ingress` is an
  ordinary one, and in the dev cell guide-ai has a route out; in a cluster the network policy allows none (§4), and the
  smoke test runs the image with none.
- **No model by default**: every answer quotes the official passages. `guide-models.compose.yaml` mounts the pack's
  models read-only from a directory `fetch-models.js` filled.
- **`GUIDE_TRUST_PROXY=false`** in the dev cell: its port is published on the host, where anyone could name any address.
- **Checks added to `dev-cell-up.sh`**, run inside the real containers:

| Check | How |
|---|---|
| guide-ai ready; the 26 drafts indexed on `pg-public`; no `guide` or `guide_store` schema on `pg-core` | `/healthz/ready`, then counts in each database |
| The guide store on its own cluster, not on `pg-public` or `pg-core` | The schema's presence in each cluster |
| guide-ai's account reads its corpus and nothing of the catalogue | As `civora_guide_app`: `guide.chunk` readable; the catalogue's schema refused ("permission denied for schema catalogue": a missing catalogue would answer "does not exist" and fail the check) |
| A public question is answered with citations, marked as a draft | A conversation and a question through `/v1/guide` |
| guide-ai reaches `pg-public` and its store, and not `pg-core`, the core, Redis, OpenBao or the object store | A TCP connection from inside guide-ai to each |
| The core cannot reach the guide store | A TCP connection from inside the core |

The checks were run here in a partial cell: the three databases, the migrations (the catalogue's included), the drafts
and guide-ai, without the core, Keycloak or the health cluster. The five that need no core passed. The core's side was checked with a container
on the core's networks without its dependencies:
- the core and the directory cannot resolve `pg-guide-store`; the core reaches `pg-public`;
- guide-ai cannot resolve `pg-core` or `pg-consent-audit`;
- each migration job reaches its own database only.

The whole cell, from scratch, runs in the rehearsals on each push (§5).

## 4. The chart

### 4.1 What it deploys

| Object | What |
|---|---|
| Deployment `civora-guide` | guide-ai: Restricted Pod Security (non-root, read-only root, every capability dropped, no privilege escalation, RuntimeDefault seccomp); no service account token; two replicas spread across nodes; probes on `/healthz/live` and `/healthz/ready` |
| Jobs `civora-guide-migrate-public-<revision>`, `-store-<revision>` | The migrations, as each cluster's owner, before install and upgrade (Helm hooks). Expand-only, like the core's (ADR-024) |
| Service, PodDisruptionBudget, ServiceAccount | The Service selects the server's pods only (`component: server`), never the Jobs' |
| NetworkPolicy `civora-guide` | §4.3 |
| NetworkPolicy `civora-guide-migrate` | No ingress; DNS and the two databases out. A hook itself, so it exists before the Jobs run in a namespace that denies by default |

### 4.2 Settings, and what the chart refuses

The chart refuses at render what guide-ai would refuse at start, so a wrong value fails the release, not the rollout:

| Refused | Why |
|---|---|
| No image digest in staging, pilot or production | Signed images by digest (ADR-027) |
| No operator tenant, or one that is not a tenant id | Only the operator's staff manage the Guide (P10-D7) |
| No catalogue URL | The Guide answers from the published catalogue only. The chart has no setting for the drafts at all (P10-DEC2) |
| `http` for the catalogue, the staff issuer or the directory's site outside dev and test | As guide-ai |
| No public URL outside dev and test, or one with a path | DPoP proofs name the URL they were made for ([09](09-guide-console-design.md) §2) |
| The same Secret for the corpus and the store | The store is a cluster of its own (P10-A2) |
| Migrations without each cluster's owner | The runtime accounts own nothing |
| An environment that is not dev, test, staging, pilot or prod | As `CIVORA_ENV` |
| `trustProxy=true` without the network policy, or with anything but the web app's pods let in | §4.3 |

- **The database URLs are files**, mounted from Secrets that External Secrets writes from OpenBao, at mode 0400.
  guide-ai reads `GUIDE_PUBLIC_DATABASE_URL_FILE` and `GUIDE_STORE_DATABASE_URL_FILE`; a Job reads its URL from the file
  into its own process only. No Secret is an environment variable. The database CA can be mounted (`databaseTls`).
- **The models**: `models.existingClaim` names a read-only volume the operator filled with `fetch-models.js`. With it:
  - `GUIDE_MODELS_DIR` is set;
  - the larger resources apply;
  - the startup probe allows five minutes: guide-ai checks 1.7 GB against the pack's SHA-256 and loads both models.
  Without it, no model runs and every answer quotes the official passages.
- **Resources, PROPOSED (P10-PV14)**:
  - without a model: 100m CPU and 256 MiB requested, 512 MiB at most;
  - with the models: 2 CPUs and 3 GiB requested, 4 GiB at most;
  - no CPU limit, as in the other charts.
  None of these numbers was measured in a cell.
- **Two replicas**: the public limits are counted in each replica's memory ([05](05-guide-api-design.md) §6.1), so two
  replicas allow twice as much (P10-PV10).

### 4.3 The network policy

| Direction | Allowed | Not allowed |
|---|---|---|
| In | The web app's server (`app.kubernetes.io/name: civora-web`, the release's namespace), on guide-ai's API port. Prometheus (`observability` namespace, `app.kubernetes.io/name: prometheus`), on the metrics port only (9464; finding S10-2, [12](12-security-self-review-and-10a-checklist.md)) | The edge gateway: opening `/v1/guide/*` there is the founder's decision (Q10-4). The web app on the metrics port; Prometheus on the API port |
| Out | DNS; `pg-public` and the guide store on 5432 (pod selectors in dev, the nodes' addresses otherwise; not through `pg-router`, which fronts `pg-core` only); Keycloak's namespace (the staff realm's keys); where `catalogue.url` is served (the cell's ingress namespace on 443 by default) | The internet (the models come from a volume), `pg-core`, `pg-consent-audit`, OpenBao, the object store, Redis, any other pod |

- **`trustProxy` is true by default.** The web app's server names the person's address in `X-Forwarded-For` and guide-ai
  takes the last entry, so the public limits count per person ([08](08-guide-in-the-apps-design.md) §3). That is safe
  only while nothing but the web app can reach guide-ai, which the chart now enforces (§4.2); the review register's
  row on it stays open for the security reviewer.
- **Checked on every render** (`infra/tests/guide-k8s/check-rendered.py`, local and staging values, with and without
  models):
  - default deny both ways;
  - no rule open to every source, destination or port;
  - in, from the web app only, to the API port, and from Prometheus only, to the metrics port;
  - out, exactly DNS, the databases, Keycloak and the catalogue;
  - Secrets as files;
  - no dev or test setting;
  - restricted containers;
  - the two Services (the API's, and `civora-guide-metrics`) on the server's pods, each on its own port.
  Controls show the check failing when guide-ai is opened to the edge gateway or to the internet, or its metrics to
  anyone but Prometheus.
- **Metrics**: the `civora-guide-metrics` Service, labelled `civora.io/metrics`, and a ServiceMonitor where the Prometheus
  Operator runs (`serviceMonitor.enabled`, true in staging; skipped without its CRD). Plain HTTP inside the cell, as
  the API (Q10-9). What is counted: [05](05-guide-api-design.md) §6.3.

## 5. CI

| Where | What |
|---|---|
| `ci` → image matrix | `container image guide`: built from the lockfile; the smoke test (§2); Trivy fails on a fixable HIGH or CRITICAL vulnerability; an SBOM. On `main` only: pushed, signed and attested with Sigstore, SLSA provenance |
| `ci` → infrastructure | `validate-manifests.sh` against a k3s API server: lint (local, staging), every refusal of §4.2, a server dry-run of both values under restricted Pod Security (the Jobs included), the network policy check and its controls. Checkov over the chart rendered for staging, with and without models, and over the Dockerfile |
| Rehearsals (`nightly.yml`, and each push to a working branch that changes `services/guide/**`, now in its paths) | The dev cell from scratch (`dev-cell-up.sh --fresh`): the guide image built, the Guide's checks of §3 |

Run here before the pull request:
- the smoke test: 10 / 10 checks without models, 11 / 11 with the pack's models (answer quoted, 5 citations);
- Trivy: no fixable HIGH or CRITICAL vulnerability;
- Checkov: chart and compose 520 passed, 0 failed; the Dockerfile passes;
- `validate-manifests.sh`: every check passes, on k3s 1.33.4;
- the guide's tests: 198 / 198 on pgvector 0.8.7.

## 6. What part a does not do

- **No deployment.** No Argo CD application applies the chart: staging is not deployed, and its registry, domains,
  addresses and Secrets are placeholders. The hosting provider is not selected (E-07; Q10-2 for the model).
- **The k3s rehearsal (`deploy-from-scratch.sh`) does not deploy the Guide.** Its `pg-public` has no pgvector. The
  chart is checked against a real API server (§5), not run on one.
- **The web app has no chart.** The network policy lets in pods labelled `app.kubernetes.io/name: civora-web`, the
  label a chart for it would carry.
- **TLS between the cell's services is not settled.** guide-ai serves plain HTTP. Outside dev and test the web app
  requires an `https` `GUIDE_URL` and guide-ai an `https` `CATALOGUE_URL`, so in a cell both hops need TLS. Something
  has to terminate it: the cell's internal ingress (not the edge gateway, Q10-4), a sidecar, or TLS in guide-ai. That
  is chosen with the hosting (Q10-9).
- **The operator's stop without a restart** is part b. **The security self-review and the 10a checklist** are part c.

## 7. Still needs people

- Review of the image, the chart, the network policy and the dev cell's changes (code review).
- Sizing (P10-PV14) measured on the cell's hardware with the real models (Q10-2).
- How TLS reaches guide-ai and the catalogue inside a cell (Q10-9), with the hosting.
- The `X-Forwarded-For` trust (§4.3), by the security reviewer, with the cell's real topology.
- The model's licence before the models are mounted anywhere but development (Q10-8).
