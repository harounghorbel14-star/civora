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
- **The client certificate.** The API listener asks every caller for a client certificate. An API request is served
  only if the certificate passes all three tests below; otherwise the answer is `403 client-certificate-required`,
  before any other check.
  - It chains to the health cluster's CA.
  - It has the extended key usage `clientAuth`.
  - Its common name or one of its DNS names is in `TLS_CLIENT_NAMES` (default: `health-gateway`).

  A certificate of the same CA issued to a server, or to another workload, is refused.
- **The gateway header stays.** A request needs both the certificate and the gateway header (`gateway-required`
  otherwise). The two checks are independent, so a stolen header alone is no longer enough.
- **Probes.** `/health/live` and `/health/ready` need no client certificate: the kubelet has none, and they carry no
  data. They are still TLS 1.3.
- **Why the handshake is not refused outright.** The server sets `rejectUnauthorized: false`, so a caller without a good
  certificate completes the handshake, and the bridge then checks every request itself (`trustedClient`).
  - The refusal is then a problem document the caller can read, logged with a request id, and counted in the metrics
    (route `no-client-certificate`).
  - A refused handshake would leave no trace at all.
  - The TLS tests prove each refusal.
- **Renewal.** The certificate, the key and the CA are read again every hour, so a renewal takes effect without a
  restart. If a read fails, the previous certificate stays in use and the failure is logged.
- **The image's healthcheck.** It is now `dist/src/tools/probe.js`, which speaks TLS 1.3 to the bridge and checks the
  bridge's certificate against the CA.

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
- **Probes and metrics.** The bridge's probes use HTTPS. The ServiceMonitor scrapes over HTTPS and checks the name
  `health-bridge` against the cell CA.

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
test). It fires on any request refused for a missing or invalid client certificate in 10 minutes. These refusals are
no longer counted in `CivoraHealthRefusalsHigh`.

**What to do when it fires:**
1. Look at the gateway pods (restarts, readiness) and the Certificate `health-gateway-client-tls` (its Ready condition
   and expiry date). If the certificate expired or was not loaded, restart the gateway:
   `kubectl -n civora-health rollout restart deploy/health-gateway`. If cert-manager cannot issue, fix the issuer first.
2. If the gateway is healthy, something else reached the API port. The bridge logs `tlsClientError` and each refused
   request with its request id. Handle it as runbook R-7 (isolation in doubt), as for `CivoraHealthGatewayBypass`.

## 4. A defect found on the way: route names missing from the metrics

The metrics count requests by route name, from a fixed list (`ROUTES` in `metrics.ts`); a name not on the list is
counted as `unmatched`.
- The two link-removal routes of record [12](12-runbook-gaps-and-asvs-close-out.md) were not on the list.
- Neither was the new refusal, so the alert of §3 could never have fired.

All three are on the list now. A unit test reads the route table and the refusals in `http.ts`, and fails on any name
the metrics do not list. It was checked to fail with the new name removed.

## 5. ASVS (self-assessment, [10](10-asvs-l3-health-apis.md))

| Requirement | Before | Now |
|---|---|---|
| V12.1.3 mTLS client certificates validated | Not applicable (no mTLS) | **Met**: chain to the health CA, `clientAuth`, allowed names, TLS 1.3 (`tls.test.ts`) |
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
| Bridge unit and TLS tests | 34 of 34. The TLS tests: the gateway's certificate over TLS 1.3 accepted; no certificate, another CA's, a server certificate and another workload's all refused (`client-certificate-required`); the gateway's without the header refused (`gateway-required`); probes need no certificate; TLS 1.2 refused on both listeners; metrics over TLS 1.3 |
| Bridge database tests (PostgreSQL 16) | 24 of 24 |
| Health cell from scratch (`health-cluster-up.sh --fresh`) | 26 of 26. The new check: plain HTTP and TLS 1.2 refused; a server certificate of the health CA refused (`client-certificate-required`); the gateway's certificate passes and only the missing header is refused. Every route through the gateway works over the new link |
| The real APISIX image as the chart runs it, renewal and restart | §3 |
| `validate-manifests.sh` | 89 checks pass; one chart render is strict only on GitHub runners, as before. New: the TLS wiring of the staging render (certificates, usages, issuer, HTTPS probes, the gateway's mounts and liveness probe, the ServiceMonitor's TLS) |
| Alert rules (promtool) | pass, including the new alert's test |
| OpenAPI, cryptographic inventory, module boundaries, typecheck | pass |
| Health cluster on Kubernetes (k3s, `infra/tests/health-k8s/run.sh`) | Updated: the test creates the bridge's and the gateway's certificates, and reads the metrics over TLS 1.3 with the CA. Runs in CI; the result is in the pull request, not claimed here |
| Browser journeys (web and health parts, Chromium, axe-core) | Run on the new images; the result is in the pull request |

## 7. What stays open

| Item | Who |
|---|---|
| Client certificates for each client system at the health edge (the web app's server, each clinic's app; record [08](08-key-service-gateway-monitoring-and-deployment.md) §2.3) | Platform, with the edge (E-07) and the clinics' onboarding |
| The rest of V12.3.5 (§5) | Engineering, with the cell |
| Staggered gateway restarts after a renewal; a drill of changing the CA | Platform |
| Everything listed in [12](12-runbook-gaps-and-asvs-close-out.md) §9, apart from V12.3.1 and V12.3.3, which this record closes | As listed there |
