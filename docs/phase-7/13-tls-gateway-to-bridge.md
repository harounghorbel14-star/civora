# 13 — TLS 1.3 and a client certificate from the health gateway to the bridge

| | |
|---|---|
| Date | 11 Dec 2026, on the branch `claude/phase-7-healthcare-prototype` |
| Data | Synthetic only (decision P7-DEC1). No real health data, no production deployment, no external health integration |
| What this is | Engineering work on the last plain-HTTP link inside the health cluster: the health gateway to the bridge, and the metrics scrape. This was the only open ASVS item marked "before real data" whose owner was Engineering ([10](10-asvs-l3-health-apis.md) §5: V12.3.1, V12.3.3, V12.3.5). Built and tested in the dev cell, against the real APISIX image and in the chart. **Not reviewed by the P7-C7 reviewer, not drilled in a cell, not accepted** |
| What it is not | Acceptance of Phase 7, or a statement that the health APIs meet ASVS Level 3: 11 partial requirements and 3 gaps remain (§5) |

## 1. The bridge

**Before.** The gateway reached the bridge in plain HTTP inside the health namespace. It proved itself with a shared
secret in a header, behind NetworkPolicies. Prometheus also read the metrics in plain HTTP.

**Now** (`services/health-bridge/src/tls.ts`):

- **TLS 1.3 only.** The API listener (3100) and the metrics listener (9464) use TLS 1.3 when the TLS settings are given
  (`TLS_CERT_FILE`, `TLS_KEY_FILE`, `TLS_CLIENT_CA_FILE`). Outside dev and test the bridge refuses to start without
  them, and a partial set is refused everywhere.
- **The client certificate.** The API listener requires a client certificate in the TLS handshake. The checks happen
  in two places.
  - **In the handshake** (`requestCert: true, rejectUnauthorized: true`): the certificate must chain to the health
    cluster's CA and be valid now, and OpenSSL checks that it is made for client authentication (extended key usage
    `clientAuth`). Otherwise the connection is closed before any request is read: no certificate, another CA's, an
    expired one, or a server certificate of the same CA.
  - **On every request** (`trustedClient`): its common name or one of its DNS names must be in `TLS_CLIENT_NAMES`
    (default: `health-gateway`), and the `clientAuth` usage is checked again. Otherwise the answer is
    `403 client-certificate-required`, before any other check. This refuses a certificate the CA issued to another
    workload, for example `medplum`.
- **The gateway header stays.** A request needs both the certificate and the gateway header (`gateway-required`
  otherwise). The two checks are independent, so a stolen header alone is no longer enough.
- **Probes.** `/health/live` and `/health/ready` are served on the metrics listener (9464), in TLS 1.3 without a
  client certificate: the kubelet has none, and they carry no data. On the API listener they answer only in dev and
  test, where it speaks plain HTTP.
- **Every refusal leaves a trace.** Each connection refused in the handshake raises `tlsClientError` on the server. The
  bridge logs it (level `warn`, with OpenSSL's reason) and counts it in `civora_health_tls_refused_total`. This was
  measured on Node 22 for the four cases above: none of them is silent. A request refused by `trustedClient` is
  logged with its request id and counted under the route `no-client-certificate`.
- **A first design, replaced.** The first version of this record let every caller complete the handshake
  (`rejectUnauthorized: false`) and checked the certificate on each request, so that each refusal would be a readable
  problem document. CodeQL flagged it on pull request #41 (high: "Disabling certificate validation"). The concern was
  fair: one missed check in the code would have let any certificate through. The chain is now checked by OpenSSL in
  the handshake, and the metric above keeps the refusals visible.
- **Renewal.** The certificate, the key and the CA are read again every hour, so a renewal takes effect without a
  restart. If a read fails, the previous certificate stays in use and the failure is logged.
- **The image's healthcheck.** It is now `dist/src/tools/probe.js`, which speaks TLS 1.3 to the bridge's metrics
  port (`METRICS_PORT`, default 9464) and checks the bridge's certificate against the CA.

## 2. The gateway (APISIX 3.19.0)

| Where | Setting | Why |
|---|---|---|
| `apisix.yaml` | `ssls: [{id: gateway-client, type: client, cert: $env://…, key: $env://…}]` | the client certificate; its PEM comes from variables, filled from mounted files at start |
| `apisix.yaml` | upstream `scheme: https`, `tls: {client_cert_id: gateway-client, verify: true}` | TLS to the bridge, with the gateway's certificate, the bridge's checked |
| `config.yaml` | `apisix.ssl.ssl_trusted_certificate`: the health CA only | the bridge's certificate is trusted only if the health cluster's CA issued it |
| `config.yaml` | `proxy_ssl_verify on; proxy_ssl_verify_depth 2; proxy_ssl_name health-bridge; proxy_ssl_server_name on; proxy_ssl_protocols TLSv1.3;` | nginx loads the trusted CA only when verification is on in its own configuration; the name checked is `health-bridge` (the Service and the compose service), not the client's Host |
| `config.yaml` | `nginx_config.http.proxy_ssl_server_name: false` | APISIX's default sets the TLS name to the client's Host (`pass_host: pass`), which would make the name above a duplicate directive |

Two of these settings were found by running APISIX, not from its documentation:
- The "duplicate directive" error at start.
- A 502 "self-signed certificate in certificate chain", until `proxy_ssl_verify` was set in nginx's own configuration.

The two copies of each file are identical (`validate-manifests.sh` compares them): the dev cell's
`infra/compose/health-gateway/` and the chart's `files/`.

## 3. Certificates, renewal and the alert

**Dev cell.** `infra/scripts/health-secrets.sh` issues the following, and issues them again when fewer than 7 days
remain; a new CA also reissues both certificates:
- a CA "CIVORA health dev CA", valid 365 days;
- the bridge's certificate: `serverAuth`, name `health-bridge`, 30 days;
- the gateway's certificate: `clientAuth`, name `health-gateway`, 30 days.

**Cell (chart `civora-health`).** cert-manager issues both certificates from the ClusterIssuer
`civora-health-cell-ca`, and both are enabled in `values-staging.yaml`.
- **`health-bridge-tls`:** names `health-bridge`, `health-bridge.<ns>.svc` and `…svc.cluster.local`; usage
  `server auth`.
- **`health-gateway-client-tls`:** name `health-gateway`; usage `client auth`.
- **Both:** ECDSA P-256, a new key at each renewal, 30 days, renewed 10 days before they expire.
- **Probes and metrics.** The bridge's startup, liveness and readiness probes use HTTPS on the metrics port. The
  ServiceMonitor scrapes over HTTPS and checks the name `health-bridge` against the cell CA.

**The gateway after a renewal.** APISIX reads its client certificate once, at start. The renewal is handled in three
steps:
1. At start, the container keeps a copy of the certificate and the CA it loaded.
2. The liveness probe compares that copy with the mounted Secret and CA. When cert-manager renews the certificate, or
   the CA changes, they differ and the probe fails.
3. The kubelet then starts the container again with the new certificate, days before the old one expires.

This was tested with the real image as the chart runs it (read-only root file system, user 10636), against a stand-in
bridge that uses `tls.js`:
- before the renewal, the bridge trusted the gateway over TLS 1.3;
- once a new certificate was written to the Secret's directory, the probe failed;
- after the restart, the probe passed, the loaded certificate had the new serial, and the bridge trusted it.

| Limit | Handling |
|---|---|
| The gateway's replicas see the renewed Secret at about the same time, so both may restart within a minute: a few seconds without a ready gateway | Accepted for the prototype. Staggered restarts (a reloader that rolls the Deployment) are a platform choice for the cell |
| Changing the CA | Put the old and the new CA together in `ca.crt` (the bridge and nginx both accept a bundle), reissue both certificates, then remove the old CA. Written, **not drilled** |

**Alert `CivoraHealthGatewayCertificateRefused`** (page; `infra/k8s/monitoring/civora-health-alerts.yaml`, with a promtool
test). It fires when, in 10 minutes, any connection to the API port is refused in the handshake
(`civora_health_tls_refused_total`) or any request is refused for its client certificate (route
`no-client-certificate`). These refusals are not counted in `CivoraHealthRefusalsHigh`.

**What to do when it fires:**
1. Look at the gateway pods (restarts, readiness) and the Certificate `health-gateway-client-tls` (its Ready condition
   and expiry date). If the certificate expired or was not loaded, restart the gateway:
   `kubectl -n civora-health rollout restart deploy/health-gateway`. If cert-manager cannot issue, fix the issuer first.
2. If the gateway is healthy, something else reached the API port. The bridge logs each refused connection ("refused
   a TLS connection", with OpenSSL's reason) and each refused request with its request id. Handle it as runbook R-7
   (isolation in doubt), as for `CivoraHealthGatewayBypass`.

## 4. A defect found on the way: route names missing from the metrics

The metrics count requests by route name, from a fixed list (`ROUTES` in `metrics.ts`); a name not on the list is
counted as `unmatched`.
- The two link-removal routes of record [12](12-runbook-gaps-and-asvs-close-out.md) were not on the list.
- Neither was the new refusal, so the alert of §3 could never have fired.

All three are on the list now. A unit test reads the route table and the refusals in `http.ts`, and fails on any name
the metrics do not list. It was checked to fail with the new name removed.

## 4a. Found by CI on pull request #41

| Finding | Cause | Fix |
|---|---|---|
| CodeQL, high: certificate validation disabled (`tls.ts`) | The first design (§1) | The handshake checks the chain; refusals are counted |
| The health cluster check "the bridge refuses any API request that did not come through the gateway" failed on every run | The check compared the answer `"403 {…}"` (a string) with the number `403`, so it could never pass. It was written for the plain-HTTP bridge and not run again after the TLS change | Rewritten for the new design: without the gateway's certificate the handshake fails, even with a forged gateway header; with the certificate and a forged header, `403 gateway-required` |
| The check "the bridge holds no key" failed now and then | `docker compose exec … env \| grep -q` under `set -o pipefail`: `grep -q` stops at the first match, the writer gets SIGPIPE (141), and the pipeline fails even though the match was found | Every check of that form in `check-health-cluster.sh` now reads the output into a variable first, then searches it |
| axe-core: `document-title` on the clinic's patient confirmation page (fr), also on `main` | Next.js streams the page's metadata after its content. After a form is sent (server action, then a redirect), the audit ran before the title arrived | The audit waits up to 5 s for a title, then runs. A page that never gets a title still fails, and the failure now prints the title's state. Passed in the three languages afterwards |
| CodeQL, medium: "file data in outbound network request" (`tls.test.ts`, `tools/probe.ts`) | The CA and the certificate files are passed to TLS as options | Not a defect: these are the files TLS needs. Left for the reviewer of the alerts, not dismissed here |
| Medplum image: CVE-2026-136270 (libc6, HIGH, fixed in Debian `2.41-12+deb13u6`) | The pinned image's base layer (finding S7-14, [07](07-security-review-readiness-and-acceptance.md)) | **Open.** The newer release 5.2.19 (11 Dec 2026) was checked with `verify-medplum-image.sh`: provenance and SBOM pass, but it carries the same `libc6 2.41-12+deb13u4`. No exception was added: an exception needs an assessment and a human decision |

## 5. ASVS (self-assessment, [10](10-asvs-l3-health-apis.md))

| Requirement | Before | Now |
|---|---|---|
| V12.1.3 mTLS client certificates validated | Not applicable (no mTLS) | **Met**: chain to the health CA and `clientAuth` in the handshake, allowed names on each request, TLS 1.3 (`tls.test.ts`) |
| V12.3.1 TLS for every inbound and outbound connection | Partial | **Met**: the bridge's API, metrics and probes are TLS 1.3; every outbound connection was already TLS outside dev and test |
| V12.3.3 TLS between internal HTTP services | Partial | **Met**: as V12.3.1; Medplum already had its TLS front |
| V12.3.5 Strong authentication between services | Partial | **Partial, narrower**: the gateway now proves itself to the bridge with a certificate. The bridge's own outbound connections still use credentials over verified TLS, not certificates: an AppRole for OpenBao, client credentials for Medplum, a password for pg-health, a secret for the source. The plan: certificate authentication for pg-health and OpenBao, or a service mesh, with the cell |

**Totals:**
- **178 of 192** applicable requirements met, including documented deviations (92.7 %). Before this record: 175 of
  191. V12.1.3 now applies, so there is one more applicable requirement.
- **11 partial** requirements and **3 gaps** remain.

## 6. Checks run for this record (11 Dec 2026, local)

| Check | Result |
|---|---|
| Bridge unit and TLS tests | 36 of 36 (after §4a). The TLS tests: the gateway's certificate over TLS 1.3 accepted; no certificate, another CA's and a server certificate refused in the handshake, and each refusal counted; another workload's certificate refused (`client-certificate-required`); the gateway's without the header refused (`gateway-required`); the probes on the metrics port, `503` when not ready; TLS 1.2 refused on both listeners; metrics over TLS 1.3 without a client certificate |
| Bridge database tests (PostgreSQL 16) | 24 of 24 |
| Health cell from scratch (`health-cluster-up.sh --fresh`) | 26 of 26 before §4a. After it, in the browser harness's health cell: `fail=0`. The checks: plain HTTP, TLS 1.2 and the bridge's own server certificate refused in the handshake; the gateway's certificate passes and only a forged header is refused; the refusals appear in `civora_health_tls_refused_total`; the probe passes on the metrics port. Every route through the gateway works over the new link |
| The real APISIX image as the chart runs it, renewal and restart | §3 |
| `validate-manifests.sh` | 89 checks pass; one chart render is strict only on GitHub runners, as before. New: the TLS wiring of the staging render (certificates, usages, issuer, HTTPS probes, the gateway's mounts and liveness probe, the ServiceMonitor's TLS) |
| Alert rules (promtool) | pass, including the new alert's test |
| OpenAPI, cryptographic inventory, module boundaries, typecheck | pass |
| Health cluster on Kubernetes (k3s, `infra/tests/health-k8s/run.sh`) | Updated: the test creates the bridge's and the gateway's certificates, and reads the metrics over TLS 1.3 with the CA. Runs in CI; the result is in the pull request, not claimed here |
| Browser journeys (health part, Chromium, axe-core) | After §4a: all checks pass (68), including axe-core in ar, fr and en |
| Browser journeys (web and workspace parts) | Workspace: 55 pass. Web: the result is in the pull request |

## 7. What stays open

| Item | Who |
|---|---|
| Client certificates for each client system at the health edge (the web app's server, each clinic's app; record [08](08-key-service-gateway-monitoring-and-deployment.md) §2.3) | Platform, with the edge (E-07) and the clinics' onboarding |
| The rest of V12.3.5 (§5) | Engineering, with the cell |
| Staggered gateway restarts after a renewal; a drill of changing the CA | Platform |
| Everything listed in [12](12-runbook-gaps-and-asvs-close-out.md) §9, apart from V12.3.1 and V12.3.3, which this record closes | As listed there |
