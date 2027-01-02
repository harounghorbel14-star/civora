# 08 — Key service, gateway, monitoring, deployment and the Medplum supply chain (Phase 7, findings S7-3 to S7-8)

| | |
|---|---|
| Date | 7 Dec 2026 |
| Scope | The engineering work on the findings of the security self-review ([07](07-security-review-readiness-and-acceptance.md) §1) that had to be closed before staging or before real data: S7-3 (keys), S7-4 (Medplum image), S7-5 (gateway and limits), S7-6 (deployment as code), S7-8 (monitoring). Branch `claude/phase-7-healthcare-prototype`, [PR #37](https://github.com/harounghorbel14-star/civora/pull/37) |
| Data | **Synthetic only** (decision P7-DEC1) |
| Status | **Built and tested by engineering. Not reviewed independently.** Every control here is an input to the independent security review of condition P7-C7, which has not taken place. Nothing here is deployed: no hosting provider is selected (Phase 1 evidence E-07). **Phase 7 is not accepted** |

## 1. Summary

| Finding | What was built | Evidence | Status |
|---|---|---|---|
| S7-3 keys from files | A health key service: a separate OpenBao for the health cluster, Transit keys that never leave it, the bridge signed in with AppRole (§3) | `keys.live.test.ts` against a real OpenBao; the dev cell, the journeys and the k3s test run on it | Built, tested |
| S7-4 Medplum image not verified | Verification of the pinned digest: provenance, source commit, SBOM, vulnerabilities; CIVORA's signed mirror on `main` (§6) | CI job "third-party image medplum" | Built, runs on every pull request |
| S7-5 nothing in front of the bridge | The health gateway (APISIX 3.19) as the only way in, with an allow-list of routes and limits; per-person limits in the bridge (§2) | Unit tests; the dev cell; the k3s test | Built, tested. **The per-person limits were not wired in until 10 Dec** (correction in §2.2). **Client certificates per client system before production** (§2.3) |
| S7-6 deployment as code | Helm chart `infra/helm/civora-health`, NetworkPolicies with a default deny, the health cluster's own Argo CD applications (§5) | `infra/tests/health-k8s/run.sh` on k3s (30 checks); `validate-manifests.sh`; Checkov | Built, tested on k3s. Not deployed |
| S7-8 no monitoring | Metrics on a port of their own; 17 alert rules on the health cluster's own Prometheus, with unit tests and runbooks (§4) | `promtool test rules`; the k3s test reads the metrics through the NetworkPolicy | Built, tested |

## 2. Gateway and limits (S7-5)

### 2.1 The health gateway

`health-gateway` is APISIX 3.19.0 (the version ADR-030 chose for the core's edge gateway), pinned by digest, in standalone
mode: its routes are a file in Git (`infra/compose/health-gateway/apisix.yaml`; the chart carries an identical copy,
checked by `validate-manifests.sh`), no admin API, no etcd.

- **An allow-list.** Only the bridge's API routes are routed, each with its methods. Probes (`/health/live`,
  `/health/ready`), metrics and any other path answer 404 at the gateway and never reach the bridge.
- **The gateway header.** The gateway sets `x-civora-health-gateway` to a secret on every routed request, replacing
  any value a client sends. Outside dev and test the bridge refuses every API request without it (the configuration
  refuses to start without `GATEWAY_SECRET_FILE`) and counts the refusal as `route="not-from-gateway"`, which pages
  (`CivoraHealthGatewayBypass`, §4.4). In the cluster the NetworkPolicy also lets only the gateway reach the API port.
- **A body limit** of 16 KiB on every route (the bridge's own limit), **a request id** on every answer.
- **Limits per client address** (`limit-count`, per route). The address is a client *system*, not a person: the web
  app's server is one address for every patient and supervisor, a clinic's app one address for all its clinicians. The
  limits are sized for those totals; the per-person limits are in the bridge.

### 2.2 Per-person limits in the bridge

`services/health-bridge/src/rate-limit.ts` limits each signed-in person (the token's realm and subject; for a scoped
token, the practitioner), whatever their address. The count is taken after the token is verified and before any work,
so an invalid token counts for nobody and a refused request does nothing. An answer over the limit is 429 with
`Retry-After`, and is counted in `civora_health_rate_limited_total{limit_class}`.

> **Correction (10 Dec 2026, finding F-1 of the ASVS check, [10](10-asvs-l3-health-apis.md) §4).** When this record was
> written on 7 Dec, the limiter and its unit tests existed and the metric was exported, but **the HTTP layer never
> called the limiter**: the per-person limits were not in force, only the gateway's per-address limits were. The
> earlier "Built, tested" was wrong for this part. Since 10 Dec `http.ts` calls it for every signed-in and scoped
> request, and a unit test drives real HTTP requests through it (`unit.test.ts`, "per-person limits at the HTTP
> layer"): the limit answers 429 and does no work, each person has a separate count, an invalid token is not counted.

| Class | Limit | Why |
|---|---|---|
| `fhir` | 120 a minute | a clinic page makes a few searches; a scoped token lasts 15 minutes |
| `access-request` | 20 a minute | |
| `emergency-access` | 5 in 10 minutes | break-glass is rare; the anomaly rule also flags 3 in 24 hours |
| `emergency-identity` | 10 in 10 minutes | the patient look-up before an emergency access (PR-2, [09](09-verified-link-identity-check-and-privacy-notice.md) §2): a typing error costs a second look-up, not ten |
| `consent-change` | 20 in 10 minutes | |
| `link` | 10 an hour | linking an account to the record source (synthetic link and the eID link, [09](09-verified-link-identity-check-and-privacy-notice.md) §1) |
| `supervision-review` | 60 in 10 minutes | |
| `supervision-link-removal` | 30 in 10 minutes | removing a link between an account and a record (runbook R-3, [12](12-runbook-gaps-and-asvs-close-out.md) §1) |
| other routes | 300 a minute | |

The counters are in each replica's memory: with two replicas a person can reach at most twice a limit. That bound is
accepted for the prototype; a shared counter would need a store on the health cluster (the core's Valkey is never used,
P7-C8).

### 2.3 What remains before production

- **Client certificates.** Each client system (the web app's server, each clinic's app) is to be identified by a
  client certificate at the gateway and given its own limits; an unknown address then gets far less. Not built: it
  needs the cell's PKI and the clinics' onboarding (open with the founder).
- **TLS in front of the gateway** is the cluster's load balancer, which depends on the hosting provider (E-07). Inside
  the cluster the gateway listens on plain HTTP behind the NetworkPolicy (`gatewayFrom`).
- **Behind the gateway** (done 11 Dec 2026): the gateway reaches the bridge over TLS 1.3 with a client certificate of
  the health CA, and Prometheus reads the metrics over TLS 1.3 ([13](13-tls-gateway-to-bridge.md)).

## 3. Key service (S7-3)

### 3.1 The health OpenBao

The bridge's keys are in an OpenBao of the health cluster, never the core's (P7-C8): in the dev cell the
`health-openbao` container (`infra/compose/health-openbao/`), in a cell the openbao chart 0.30.7 with Raft and TLS
(`infra/argocd/health/staging-tn/health-openbao.yaml`, values `infra/argocd/health/values/health-openbao.yaml`).

| Transit key | Type | Use |
|---|---|---|
| `health-signing` | ecdsa-p256, not exportable, no plaintext backup | receipts, scoped tokens, log checkpoints; key id `health-signing-v<version>` |
| `health-field` | aes256-gcm96 with key derivation | the free-text fields (justification, review note, link-removal note); the context (`table.column:row id`) derives the key, so a value moved to another row or column does not decrypt |
| `health-code` | hmac | the patient code's lookup hash (privacy finding PR-6): the code is never stored in clear |

**The bridge's access.** AppRole `health-bridge`; tokens of 1 hour, at most 4. Its policy
(`infra/compose/health-openbao/bridge-policy.hcl`) allows signing, reading the signing key's public halves,
encrypting and decrypting with the field key, and the HMAC: no export, no backup, no rotation, no key configuration, no
other key or mount. `keys.live.test.ts` checks every refusal against a running OpenBao. The bridge refuses to use a
signing key that is exportable or of another type.

**Other AppRoles and tokens** (added 11 Dec 2026, [12](12-runbook-gaps-and-asvs-close-out.md)):

- The `health-bridge` secret id **expires after 90 days** (`secret_id_ttl=2160h`, ASVS V13.3.4).
- `health-rewrap` may only call `transit/rewrap/health-field`. Its tokens last 15 minutes. It has no standing secret
  id: a custodian issues one for a single run of `rewrap-fields` after a rotation.
- Policy `health-secret-rotator` may create, list and destroy secret ids of the `health-bridge` role, and nothing
  else. A custodian holds a token with it to run `health-rotate-secrets.sh approle`. In the dev cell, `init.sh` keeps
  one periodic token on its own volume so that the script can be run there.

**Initialisation.** In the dev cell, `init.sh` creates the keys, the policy and the AppRole, then revokes the root token.
In a cell the same steps are done once by the health key custodians after the first sync, with M-of-N unseal shares
until an HSM or KMS seal exists in the cell (ADR-012). The dev cell's static unseal key is a dev-cell convenience only.

### 3.2 Rotation

- **Signing key.** A custodian rotates `health-signing` in OpenBao. The bridge reads the key list again within a minute
  (cache of 60 s) and signs with the newest version; older versions stay in the published key set, so receipts and
  tokens signed before stay verifiable. A token naming a key id the bridge has not seen makes it read the list at once.
- **Field key.** Rotating `health-field` changes the key for new values; old values still decrypt (Transit keeps
  the versions). `rewrap-fields` then moves every old value to the new version through Transit `rewrap`, without the
  values leaving OpenBao in clear, and records each change; after it, `min_decryption_version` can retire the old
  version ([12](12-runbook-gaps-and-asvs-close-out.md) §3). Tested against local keys and a fake Transit; the live
  drill belongs to the key ceremony.
- **Code key.** The lookup hash uses a pinned key version (`HEALTH_CODE_KEY_VERSION`, chart value
  `bridge.codeKeyVersion`). Moving to a new version makes the codes already given to clinics unusable: the consents
  stay listed, revocable and in the log, and a patient gives a new consent for a new code. So this key is rotated only
  on suspected compromise, or at an announced moment. eID links record their code-key version; after a change the
  patient is asked to confirm through the eID, which recomputes the national-id digest ([12](12-runbook-gaps-and-asvs-close-out.md) §4).

## 4. Monitoring (S7-8)

### 4.1 Metrics

The bridge serves its metrics on port 9464, a port of its own and a Service of its own (`health-bridge-metrics`),
never on the API port and never routed by the gateway. In the cluster only the health cluster's Prometheus may reach
that port (NetworkPolicy `metricsFrom`; the k3s test checks it can and that it cannot reach the API port). The metrics
carry no personal data: route names, status codes and fixed lists only.

`civora_health_http_requests_total`, `civora_health_http_request_duration_seconds`, `civora_health_rate_limited_total`,
`civora_health_dependency_up`, `civora_health_dependency_errors_total`, `civora_health_access_log_integrity_ok`,
`civora_health_access_log_entries`, `civora_health_access_log_unsigned_entries`, `civora_health_anomalies_unacknowledged`,
`civora_health_emergency_reviews_overdue`, `civora_health_job_last_success_timestamp_seconds`,
`civora_health_job_runs_total`, `civora_health_build_info`.

### 4.2 Alert rules

`infra/k8s/monitoring/civora-health-alerts.yaml`: 17 rules for the health cluster's own Prometheus (Argo CD
application `health-monitoring-staging-tn`; the core's monitoring application excludes this file). Unit tests:
`infra/k8s/monitoring/tests/civora-health-alerts.test.yaml`, run with `promtool` by `infra/scripts/test-alert-rules.sh`
in CI. Severity *page* means the on-call engineer now; *ticket* means the next working day.

### 4.3 Runbook: integrity of the access log

| Alert | Severity | What to do |
|---|---|---|
| `CivoraHealthAccessLogTampered` | page | The hash chain or a checkpoint signature no longer verifies: the log was changed outside the bridge. **Handle as a security incident**: keep the database as it is (snapshot, no repair), tell the security lead and the DPO, compare with the last good checkpoint and the AuditEvents mirrored in Medplum, find who had database access. Do not restart the bridge to clear the alert: it measures the data, not the process |
| `CivoraHealthAccessLogNotVerified` | ticket | The verification job has not completed for 30 minutes. With the key service away this is expected, and says nothing about the log (§4.5). Otherwise read the bridge's log (key service or database errors), then run the verification by hand |
| `CivoraHealthLogCheckpointStalled` | page | No signed checkpoint for 15 minutes: usually the key service (§4.5). Entries made meanwhile are chained but not yet signed (`civora_health_access_log_unsigned_entries`); they are signed by the next checkpoint |

### 4.4 Runbook: access

| Alert | Severity | What to do |
|---|---|---|
| `CivoraHealthEmergencyAccessSurge` | page | Many emergency accesses in a short time. Tell the supervising authority's duty officer; check on the supervision page who used them and for which patients |
| `CivoraHealthEmergencyReviewOverdue` | ticket | An emergency access has not been reviewed in time: remind the supervising authority |
| `CivoraHealthReadAfterRevocation` | page | A read happened after the patient withdrew consent. Find the scoped token on the access log; check that revocation reached Medplum (`revocation-sync` job); if a read really passed a revoked consent, it is a security incident and a possible personal-data breach (DPO) |
| `CivoraHealthAnomalyOpen` | ticket | Another anomaly rule (refusals, unusual hours) is waiting on the supervision page |
| `CivoraHealthGatewayBypass` | page | Requests reached the API without the gateway's header: something on the health network is calling the bridge around the gateway, or the gateway secret is wrong. Check the NetworkPolicies and the gateway's Secret; rotate the secret if it may have leaked |
| `CivoraHealthRefusalsHigh` | ticket | Many 401 and 403 answers: a client with an expired configuration, or someone probing. The gateway's logs give the address |
| `CivoraHealthRateLimited` | ticket | One class of limit is hit often: a client in a loop, or a limit too low for real use. Do not raise a limit before knowing which |

### 4.5 Runbook: the service

| Alert | Severity | What to do |
|---|---|---|
| `CivoraHealthKeyServiceDown` | page | The bridge cannot use the health OpenBao: nothing can be signed (consents, tokens, checkpoints). Check the OpenBao pods; if sealed, the custodians unseal; check the AppRole secret id has not expired or been revoked. Meanwhile clinicians cannot read, even with an emergency access already open: tell the clinics. Those accesses work again by themselves if they have not run out |
| `CivoraHealthDatabaseDown` | page | The bridge cannot reach pg-health: the database nodes, then the NetworkPolicy, then the certificate (TLS is verified against the cell CA) |
| `CivoraHealthServerErrors` | page | More than 5 % of requests fail with a server error: read the bridge's log by request id |
| `CivoraHealthDependencyErrors` | ticket | Medplum, the record source or the key service fails requests: see which, then its own runbook |
| `CivoraHealthJobStalled` | ticket | A background job (`audit-mirror`, `revocation-sync`, `overdue-reviews`) has not completed for 15 minutes: read the bridge's log |
| `CivoraHealthLatencyHigh` | ticket | FHIR proxy requests are slow (p95 over 2 s): usually the record source |
| `CivoraHealthMetricsMissing` | ticket | Prometheus gets no metrics from the bridge: none of the alerts above can fire. Check the bridge pods, the metrics Service and the NetworkPolicy `metricsFrom` |

## 5. Deployment as code (S7-6)

### 5.1 The chart

`infra/helm/civora-health` deploys the health workloads into one namespace (`civora-health`) of the health cluster:

| Workload | What it is |
|---|---|
| `health-bridge` | the bridge, 2 replicas; API on 3100 (Service `health-bridge`), metrics on 9464 (Service `health-bridge-metrics`) |
| `medplum` | Medplum 5.2.18 with a second container, the **TLS front** (below); Service on 8443 (TLS only) |
| `health-gateway` | APISIX, 2 replicas; the only way in (§2) |
| `health-valkey` | Medplum's cache and job queues; not the core's Valkey; not a system of record |
| `health-migrate` | the bridge's schema, as the owner role (Helm pre-install and pre-upgrade; Argo CD PreSync) |
| `medplum-provision` | Medplum's project, access policy and the bridge's client, then the P7-C1, P7-C2 and P7-C4 checks; fails when one fails (Helm post-install and post-upgrade; Argo CD Sync hook, wave 1) |
| `health-source-sim` | the SIMULATED record source; dev and test only |

**Order.** Migration first; then Medplum; the provisioning job waits for Medplum, provisions, and writes the bridge's
Medplum client into a Secret through the Kubernetes API (its Role may create Secrets and read or change that one
Secret only); the bridge's pods wait for that Secret (the volume is not optional) and start (wave 2); then the gateway
(wave 3). On an upgrade the job finds the client it made and keeps it (the k3s test checks the client id is the same).

**The TLS front.** Medplum's server speaks plain HTTP only, and the bridge refuses a plain-HTTP FHIR store outside dev
and test. A small process of the bridge's image (`services/health-bridge/src/tools/tls-front.ts`) runs in Medplum's
pod, listens with TLS 1.3 only on 8443 and passes each connection's bytes, unread, to 127.0.0.1:8103. Its certificate
(cert-manager, from the health cell's CA) is read again every hour. Medplum's own port is not in the Service and the
NetworkPolicy closes it from outside the pod. Unit test: `tls-front.test.ts` (passes bytes through; refuses TLS 1.2;
refuses unsafe settings).

**Secrets.** The chart creates none except the Medplum client Secret (written by the job). In a cell they come from the
health OpenBao's KV store (External Secrets, the health cluster's own instance). The bridge and the migration read
theirs from mounted files, and so does Valkey. Medplum reads its database and cache passwords and its first
administrator's credentials from `MEDPLUM_*` environment variables, and APISIX substitutes the gateway secret into its
routes from one, because that is how each is configured; the values still come from Secrets (Checkov exceptions with
these reasons are in the templates).

**Refusals.** The chart does not render outside dev and test if: an image has no digest; the simulated source,
synthetic links or a local key set is on; Medplum's TLS or the database's TLS is off; the cell CA is missing; the public
URL or the key service is not https; the supervising authority's tenant (open question Q7-6) is not set; no record
source is named (ADR-028). `validate-manifests.sh` checks each refusal.

**Security context.** Restricted Pod Security in every namespace: non-root, high UIDs, read-only root file system, no
capabilities, RuntimeDefault seccomp, no service account token except the provisioning job's.

### 5.2 NetworkPolicies

A default deny for every pod of the namespace, ingress and egress (also pods that are not the chart's). Then:

| Workload | In | Out |
|---|---|---|
| `health-gateway` | from `gatewayFrom` (the load balancer's namespace) on 9080 | DNS; the bridge on 3100 |
| `health-bridge` | from the gateway on 3100; from the health Prometheus on 9464 | DNS; pg-health; the health OpenBao; the realms' key endpoints; Medplum on 8443; the record source |
| `medplum` | from the bridge and the provisioning job on 8443 | DNS; pg-health; Valkey |
| `health-valkey` | from Medplum on 6379 | nothing |
| `health-migrate` | nothing | DNS; pg-health |
| `medplum-provision` | nothing | DNS; Medplum; the Kubernetes API |
| `health-source-sim` | from the bridge | nothing |

No rule admits a namespace of the core; `check-rendered.py` fails the validation if one does, or if any rule is open
to every source or destination.

### 5.3 Argo CD

The health cluster has **its own Argo CD**, installed by the same bootstrap role as a cell's: the core's Argo CD holds no
credential for the health cluster and this one none for the core's (P7-C8, T-48). `infra/argocd/health/`:

- two projects: `civora-health-platform` (the health cluster's platform services) and `civora-health` (the chart, in
  `civora-health` only);
- a root application `health-staging-tn` and its children: signature enforcement and the image policy, cert-manager,
  External Secrets, kube-prometheus-stack (the same pinned charts and values as a core cell), the health OpenBao, the
  health alert rules, and the chart with `values-staging.yaml`;
- **not included**: pg-health, which runs on the health cluster's T0 database nodes (Ansible, ADR-003), not on
  Kubernetes.

`validate-manifests.sh` dry-runs every application against the Argo CD CRDs and checks the separation: the health
projects reach no core namespace, the core's projects no health namespace, and the core's monitoring application
excludes the health rules. **None is synced anywhere**: no provider, no cluster (E-07).

**Correction (28 Dec 2026).** None of the health cluster is deployed. The bridge's code was, though: Railway, connected
to the repository for the core, built `main` on 18 Dec 2026 and started the bridge in the core's project with no
configuration. It stopped at its first variable and never served. On the founder's instruction the Railway service was
deleted on 28 Dec 2026. Findings S7-15 (fixed) and S7-16 (closed on Railway): [14](14-railway-health-bridge-crash.md).

### 5.4 The test on Kubernetes

`infra/tests/health-k8s/run.sh` starts an air-gapped k3s 1.33 (images pinned by digest and imported), puts in its own
namespaces what a cell provides outside the chart (pg-health with TLS from a test CA; the health OpenBao with its keys
and AppRole; test pods standing for the load balancer, the health Prometheus and the core), installs the chart with
`values-local.yaml`, then checks 30 things: restricted Pod Security everywhere; both hooks; P7-C1, P7-C2 and P7-C4 on
the running Medplum; the client Secret; Medplum over TLS 1.3 only (TLS 1.2 refused); the gateway (keys served, 401
without a token, probes and unknown paths 404, 413 over 16 KiB); journey J6 end to end through the gateway (link,
consent with a signed receipt and a FHIR Consent in Medplum, access request, scoped token, FHIR read, 403 for a type
not consented, the access in the patient's log); the metrics through their NetworkPolicy; nine NetworkPolicy checks,
each closed path with a positive control (the core reaches nothing of the health namespace; the bridge reaches neither
the core, the Kubernetes API nor the internet; Medplum's plain port is closed; a stray pod in the namespace reaches
nothing); and an upgrade (both hooks run again, the same Medplum client, J6 still works).

Result on 7 Dec 2026, in the development sandbox: **30 of 30 checks passed**, the chart installed and ready in about
150 s. The nightly job "Health cluster chart on Kubernetes" runs it on GitHub's runners. In the sandbox one setting is
needed that a runner does not need: the sandbox refuses negative OOM scores, which runc sets for every pod, so the test
there (and only with `RESTRICT_OOM=1`) tells containerd to clamp them.

**What the test does not show**: a multi-node cluster, the load balancer, cert-manager issuing Medplum's certificate
(the test makes it with openssl), External Secrets, the health OpenBao chart with Raft and TLS (the test runs the dev
cell's configuration), Argo CD syncing, node failure.

## 6. The Medplum image (S7-4)

Medplum does not sign its images. `infra/scripts/verify-medplum-image.sh` checks, on the pinned digest, what can be
checked: the reference is pinned by version and digest; the digest is a multi-platform index whose images each carry an
attestation; the build provenance names `github.com/medplum/medplum` and one commit; that commit is the one the
upstream tag `v5.2.18` points to; an SPDX SBOM names `@medplum/server` 5.2.18; and Trivy finds no fixable HIGH or
CRITICAL vulnerability except the dated, justified entries of `infra/supply-chain/medplum.trivyignore.yaml` (an
expired entry counts again).

The provenance is an unsigned statement stored next to the image: it shows what the publisher says it built, not that
the publisher said it. The compensating control is CIVORA's own: on `main`, the CI job mirrors the verified digest to
CIVORA's registry and signs it (keyless); in a cell, admission accepts only signed images from the cell's registry by
digest (ADR-027), and the staging values point Medplum, APISIX and Valkey at those mirrors. The accepted vulnerability
entries are engineering assessments for the synthetic prototype, not a risk acceptance by the founder; the P7-C7
reviewer assesses them again.

**The gate failed on 10 Dec 2026, and is still failing.** After PR #37 merged, the job reports a new fixable HIGH finding
in the pinned image: `CVE-2026-136270` in `libc6` `2.41-12+deb13u4+dhi1`, fixed in `2.41-12+deb13u6` (the CI runs of
`73aca8f` and of `main` at `5bcdef4`). The finding was published after the pin; nothing in CIVORA changed. **No exception
was added**: the vulnerability's description could not be read from this environment, and an exception for the C
library cannot be justified without it. Medplum `5.2.18` is still its latest release (the newer tags on Docker Hub are
unreleased commit builds, which the provenance check would rightly refuse). The ways out, for the security lead:

1. Medplum's next release with the fixed C library, then move the pin (version, digest, upstream tag) and re-run the job.
2. An assessment of the CVE against Medplum's use of the C library, and, if it does not apply, a dated entry in
   `medplum.trivyignore.yaml` with that reason, as for the existing entries.
3. A CIVORA-built image on top of the verified digest with the fixed package. This changes the model above: the image
   would no longer be the publisher's, so it needs its own provenance and an ADR-027 decision.

Until then the check is red on `main` and on every pull request. The prototype is not deployed anywhere, and no real
data is involved.

## 7. What remains, and who does it

| Item | Who |
|---|---|
| Independent security review of all of the above (condition P7-C7) | An independent reviewer, engaged by the founder |
| Hosting provider for the health cluster (E-07), then the cluster, its load balancer, its database nodes, its CA | Founder (choice), then engineering |
| The health key custodians and the key ceremony (initialise, unseal shares, AppRole secret ids) | Founder names the custodians |
| Client certificates per client system at the gateway (§2.3) | Engineering, once the cell PKI and the clinics' onboarding exist |
| The supervising authority's tenant (Q7-6) and an authorised record source (ADR-028, counsel's opinion on Q1(d)/Q9) | Founder; counsel |
| The new HIGH finding in the Medplum image's C library (`CVE-2026-136270`, §6): move to a fixed release, or assess and record an exception | Security lead; engineering moves the pin |
| Drills of the security runbooks ([11](11-health-security-runbooks.md)), including a pg-health restore (R-6); the gaps they named are built ([12](12-runbook-gaps-and-asvs-close-out.md)) except the R-6 re-import | The security lead runs the drills |
