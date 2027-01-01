# 06 — Alerts on internal errors, and whether anybody reads the numbers

| | |
|---|---|
| Date | 1 January 2027 |
| Findings | S11-14 (from the [dynamic scan](05-dynamic-scan.md)) and S11-15 (found while fixing it), both closed here |
| Status | Tested on the rules, the rendered manifests and one Prometheus by hand. **Never run in a real cell: none exists** |

## 1. What was wrong

| # | Finding | Severity | Status |
|---|---|---|---|
| S11-14 | **Nobody was told when the core or the Guide answered with an internal error.** The core did not count its answers; the Guide did, and no alert read the count | Low | Closed, 1 January 2027 |
| S11-15 | **Prometheus would have read none of the services, so none of their alerts could fire.** Three causes. (1) The chart reads only monitors labelled with its own release name, which under Argo CD is `kube-prometheus-stack-staging-tn`; ours say `kube-prometheus-stack`, and the database router's says nothing. (2) The core and the directory had no monitor at all. (3) cert-manager's metrics were switched off. Silent: payments, benefit claims, the directory, the Guide's abuse alerts, the database router and the expiry of certificates. In the health cluster, which uses the same file, one alert would have said that the bridge is not read | Medium | Closed, 1 January 2027 |

Reading the numbers would also have raised one false alert: in a cell without a services directory, the core said that its integrity check had never run. It says nothing now.

Nothing is deployed, so no alert was missed. The rules had their own tests, which feed them numbers by hand; that the numbers arrive was never tested. Alerts on the database servers, backups, disks and Kubernetes do not depend on this.

## 2. When an alert fires

| Alert | Fires when | Severity |
|---|---|---|
| `CivoraInternalError` | One answer 500 in an hour. Everything refused on purpose has another code, so a 500 is always a fault of ours | Ticket |
| `CivoraServerErrorsHigh` | More than 5% of requests fail with any 5xx for 10 minutes, above 6 requests a minute | Page |

What to do:

1. Read the error lines of the service the alert names. The core's line starts with `unhandled error` and gives the route as the code declares it and, for a database error, its SQLSTATE. It never gives the address as sent.
2. Mostly 503: a dependency is away. See the alerts on the database, Keycloak and the Guide's models first.
3. 500 after a release: go back to the release before, then fix.
4. An internal error that somebody can cause from outside is a security finding: record it ([02](02-findings-register-and-remediation.md) §3).

The thresholds are PROPOSED, to be set with the traffic of a pilot. The count holds the status code only (and the route's name in the Guide): no person, address or institution. Health probes are left out, because in a quiet cell they would hide the failures.

## 3. A service nobody reads

`CivoraServiceNotMonitored` (ticket) fires when the core, the directory or the Guide is deployed and Prometheus has read none of its replicas for 15 minutes. Check, in this order: the ServiceMonitor exists (the charts leave it out when the Prometheus Operator's types are missing at the time of the sync: sync again); the network policy lets `observability` in; `/metrics` answers inside the cell.

`CivoraCertificatesNotMonitored` and `CivoraHealthCertificatesNotMonitored` (ticket) fire when no number has come from cert-manager for an hour. cert-manager is installed before the Prometheus Operator, so it has no monitor: Prometheus finds its pods itself (job `cert-manager`). The health cluster had no alert on expiring certificates; it has the same one now.

In CI, `infra/tests/monitoring/check-scraped.py` follows the whole path in the rendered manifests for five services: the Prometheus object made from our values, the monitor, the Service, the pods' port and the network policy. It fails with the old setting, without the core's monitor, and with a network policy that keeps Prometheus out.

## 4. Limits

- **Receivers are not configured**: an alert is raised, and nobody is called until the on-call rota exists ([doc 15](../phase-2/15-observability-backup-and-dr.md)).
- The citizen app and the Workspace have no count of their own. A failure behind them shows in the core or the Guide; a failure in the web app itself does not.
- cert-manager's job is checked for its syntax and its settings only, not against a running cert-manager.
- Prometheus was run once by hand against the core with one fault made on purpose: `CivoraInternalError` fired. The Operator, which turns monitors into that configuration, was not run.
