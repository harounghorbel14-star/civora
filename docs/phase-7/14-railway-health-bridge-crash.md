# 14 — The health bridge on Railway: the crash, its cause and the fix (findings S7-15 and S7-16)

| | |
|---|---|
| Date | 28 Dec 2026 (investigation and fix). The crash itself: 18 Dec 2026, 13:23 to 13:33 UTC |
| Where | Railway project `truthful-endurance`, environment `production`, service `@civora/health-bridge`, deployment `a1bdb528-8b13-471c-867e-e05576fbc8ea` (the merge of [PR #60](https://github.com/harounghorbel14-star/civora/pull/60), `69ae859`) |
| Data | **None.** The bridge stopped at its first configuration value and never served a request, opened a database connection or held a key. Phase 7's rules stand: synthetic data only, no production deployment, no external health integration |
| Status | **Root cause found.** Finding S7-15 (a fail-open default found by the inspection) is **fixed** by [PR #73](https://github.com/harounghorbel14-star/civora/pull/73) (not merged). Finding S7-16 (the bridge deployed outside the health cluster) is **closed on Railway**: on the founder's instruction the service `@civora/health-bridge` was **deleted from the Railway project** on 28 Dec 2026 (§7.3). **The bridge does not run on Railway, and it should not:** its only verified runtime is the health cluster (§8) |

## 1. Summary

Railway reported initialisation, build, deploy and post-deploy as passed, and the service as CRASHED. The pipeline
passing meant only that an image was built and a process started. The process exited within about a quarter of a
second, every time: **`HEALTH_PUBLIC_URL is not set`**. Railway started it 25 times or more and then marked the
deployment crashed.

**Root cause.** Railway is connected to the repository and keeps a service for each of the monorepo's deployables,
including the health bridge. On 18 Dec 2026 it built `main` and started the bridge in the core's project, in an
environment named `production`, with **no variable at all**. The bridge's configuration check refused to start without
its public URL, its first required value. That refusal is the bridge's designed behaviour: it fails closed. The
defect is not in the code that refused. It is where the code was started. The health bridge runs in the health cluster
only: its own cluster, database, keys, network segment and Argo CD (ADR-001, ADR-003, ADR-012, condition P7-C8, threat
T-48, [08](08-key-service-gateway-monitoring-and-deployment.md) §5). None of that exists on Railway.

**A second defect found by the inspection (S7-15).** With `CIVORA_ENV` unset the bridge assumed `dev`, and its image
set `CIVORA_ENV=dev`. Had someone "fixed" the crash by adding the variables the error messages asked for, one by one,
the bridge would have come up on Railway with every dev relaxation, in a network it shares with the core (§5.2). That
is fixed: `CIVORA_ENV` is now required and has no default.

## 2. What Railway shows

Railway reads (28 Dec 2026, Railway's MCP tools, read-only):

| Deployment | Commit | Status | What happened |
|---|---|---|---|
| `9175df86` | `862435f`, merge of #57 | FAILED at BUILD_IMAGE, 18 Dec 13:21 | Image build failed. Its build log is past the plan's 7-day retention; not read |
| **`a1bdb528`** | **`69ae859`, merge of #60** | **CRASHED**, 18 Dec 13:23 to 13:33 | Built and started; the process exited each time (§3) |
| 9 later deployments | merges of #63, #61, #65, #68, #67, #69, #71, #36 | SKIPPED | The service watches `/services/health-bridge/**`. None of those merges changed it, so `a1bdb528` stayed the latest |

The service configuration: builder Railpack (not the bridge's Dockerfile); build
`pnpm --filter @civora/health-bridge... run build`; start `pnpm --filter @civora/health-bridge start`
(`node dist/src/main.js`); one replica in `us-west2`; **no variables, no volume, no domain, no TCP proxy, no health
check path**; the private name `civorahealth-bridge`. Railway's own diagnosis for the deployment is empty (no failure
stage, no reason), and its failure summary reads "It started, then exited".

## 3. The first fatal error: log evidence

The workspace's plan keeps runtime logs for 7 days, so the lines of 18 Dec are no longer in Railway. A query on
28 Dec returns `E_RANGE_BEFORE_RETENTION`. They were read from Railway on 18 Dec 2026 with
`railql-query logs{deployment=a1bdb528-8b13-471c-867e-e05576fbc8ea}`, 13:20 to 13:36 UTC: 200 rows, the query's limit,
newest first, from 13:27:25 to 13:33:10. Every start in that window is the same sequence:

```
> @civora/health-bridge@0.1.0 start /app/services/health-bridge
> node dist/src/main.js

HEALTH_PUBLIC_URL is not set
/app/services/health-bridge:
 ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL  @civora/health-bridge@0.1.0 start: `node dist/src/main.js`
Exit status 1
```

Counts in the 200 rows: 25 times "HEALTH_PUBLIC_URL is not set", 25 times "Exit status 1", and twice "Restarting VM for
replica 1". There is no other message: no stack trace, no connection error, no port message. The rows before 13:27:25
were not read (the query's limit). Each start takes about 150 ms from `node dist/src/main.js` to the refusal: the
configuration is read before anything else.

**Reproduced on 28 Dec.** The bridge's code has not changed since `69ae859`; only `packages/policies` gained rules.
Built with Railway's own build command and started with its start command, with an empty environment (only `PATH` and
a port): the same line, `{"level":"fatal","service":"civora-health-bridge","msg":"HEALTH_PUBLIC_URL is not set"}`, and
exit status 1. The source is `services/health-bridge/src/config.ts`: `need('HEALTH_PUBLIC_URL')`, the first required
value it reads.

## 4. Inspection

| What | On Railway | What the bridge needs (outside dev and test) |
|---|---|---|
| Start-up | Railpack image; `pnpm … start` | The bridge's own image (signed, by digest, ADR-027) started by the chart, after the migration and Medplum's provisioning |
| Environment | **No variable.** `CIVORA_ENV` unset, so `dev` before S7-15 | `CIVORA_ENV`; `HEALTH_PUBLIC_URL` (https); the database URL from a file, with `sslmode=verify-full`; `OPENBAO_ADDR` (https) with the AppRole from files; `SOURCE_URL` (https) and its secret file; `MEDPLUM_URL` and the client file; `GATEWAY_SECRET_FILE`; three TLS files; `SUPERVISOR_TENANT_ID`; the realms' issuers. Secrets come from mounted files only (ADR-012) |
| Port binding | Not reached. The bridge listens on `PORT` (Railway sets it) on 0.0.0.0, metrics on 9464 | API on 3100, behind the health gateway with client certificates; metrics on 9464 for the health Prometheus only |
| Database | None: no URL, no PostgreSQL service in the project | `pg-health`, the health cluster's own T0 database nodes (ADR-003), TLS verified |
| Health check | None configured; never reached | The probe (`dist/src/tools/probe.js`) and the dependency gauges on the metrics port |
| Migrations | Not run: the start command does not run them, and there is no pre-deploy step | `health-migrate` as the owner role, before the bridge (Helm pre-install and pre-upgrade, Argo CD PreSync) |
| External dependencies | None present | The health OpenBao, Medplum behind its TLS front, the record source (SIMULATED), the health gateway, Valkey for Medplum, the realms' key endpoints |
| Network | The project's private network, shared by all four services: `civorahealth-bridge`, `civoracore`, `civoraweb`, `civoradirectory` | Default-deny NetworkPolicies; no rule admits a core namespace (P7-C8, T-48) |
| Medplum | Absent | Medplum 5.2.18 by digest; its image carries the open HIGH finding S7-14 (CVE-2026-136270), with no exception. It runs in dev and CI only |

## 5. Root cause

### 5.1 The crash

Railway started the bridge where it was never meant to run, with nothing configured, and the bridge refused at its
first required value. The crash is correct behaviour. Any variable the error messages ask for would only move the
refusal to the next missing value. Satisfying all of them would mean building the health cluster inside the core's
Railway project: a database, a key service, Medplum (S7-14), the record source and a gateway with client
certificates. That would breach P7-C8 and Phase 7's rule of no production deployment.

### 5.2 Finding S7-15: `CIVORA_ENV` defaulted to `dev`

`config.ts` (`env.CIVORA_ENV ?? 'dev'`), the simulated source's entry point and the operator tools' environment
(`tool-env.ts`) all treated an unset `CIVORA_ENV` as `dev`. The image's `Dockerfile` also set `CIVORA_ENV=dev`.
Demonstrated on 28 Dec: with `CIVORA_ENV` unset and seven ordinary variables (a public URL, a source URL and secret
file, a database URL, a signing key file, a field key file, a supervising tenant) plus `SYNTHETIC_LINKS=on`, the
configuration loaded with:

| Setting | Value |
|---|---|
| `env` | `dev` |
| keys | from files, not the health key service |
| TLS on the API | none |
| gateway secret | none: any caller reaches the API |
| synthetic links | on |
| public URL and source URL | plain HTTP accepted |
| database TLS | none required |
| FHIR store | none |

On Railway that would have been a bridge in dev mode, reachable from the core's service over the project's private
network. It did not happen: the deployment stopped at its first variable, and nobody set any variable. The default is
the defect. The dev cell, CI and the chart always set `CIVORA_ENV` explicitly, so nothing relied on it.

## 6. Scope: other services

| Service | Where | State | Affected? |
|---|---|---|---|
| Health gateway, Medplum and its provisioning, the record source, health OpenBao, `pg-health`, health Valkey, the migration | Not on Railway; the dev cell and CI only | Healthy in the health cluster (§8) | **No** |
| `@civora/core` | Railway, same project | SUCCESS (20 Dec, merge of #36); about 195 MB held steadily over the last 24 h; **no log line in the 7 days kept**; no domain; no variables | Not a health service. **Same default**: `services/core/src/config/app-config.ts` reads `CIVORA_ENV ?? 'dev'` and its Dockerfile sets `CIVORA_ENV=dev`. With no variables on Railway it runs as `dev`. Not changed here (§7.4) |
| `@civora/web` | Railway, same project | SUCCESS (19 Dec, merge of #69); about 136 MB; no log line in 7 days; no domain; no variables | Not a health service; not inspected further. **Same default**: `apps/web/lib/config.ts` reads `CIVORA_ENV ?? 'dev'`; with no variables on Railway it runs as `dev`. Not changed: the founder's decision P9-RW2 (b) covered the core |
| `@civora/directory` | Railway, same project | SUCCESS (18 Dec, after Railway's own fix, #63); about 95 MB; 2,017 log lines in 7 days, all `info`; no domain; no variables | Not a health service. Railway's bot opened #63, which removed the optional proxy-CA build secret from `apps/directory/Dockerfile` so that Railway could build it. The owner merged it on 18 Dec with no review recorded. It does not touch the health cluster |

"SUCCESS" for core, web and directory means Railway kept a process running. With no domain, no variables and no logs
from two of them, it does not show that any of them serves anything. They were not checked further: the founder's
decision P9-RW1 (leave Railway as it is) covers them, and this investigation was about the health bridge.

## 7. The fix

### 7.1 Code: finding S7-15

| File | Change |
|---|---|
| `services/health-bridge/src/environment.ts` (new) | `civoraEnvironment(env)`: `CIVORA_ENV` is required and must be `dev`, `test`, `staging`, `pilot` or `prod` (the chart's list). The error names the variable, the allowed values, and where the bridge runs |
| `src/config.ts` | The bridge's configuration reads it first: a start with no configuration now names `CIVORA_ENV`, not a URL |
| `src/source/main.ts` | The simulated source: refused without it, and still refused outside dev and test |
| `src/tools/tool-env.ts` | The operator tools (`declare-log-break`, `rewrap-fields`): refused without it, before any connection or key is touched |
| `services/health-bridge/Dockerfile` | No `CIVORA_ENV` in the image. The compose file and the chart set it |
| `src/unit.test.ts` | The Railway case (no variable at all); an empty value; a platform's own name (`production`); a different spelling; all five values; the dev configuration of §5.2 refused without it and accepted with `dev`; both tools refused; the bridge and the source started as processes exit 1 with the reason |
| `services/health-bridge/README.md` | `CIVORA_ENV` is required; the bridge runs in the health cluster only |

### 7.2 What it does not do

It does not make the bridge run on Railway, and it does not change any security setting of the bridge, its image scan
or the Medplum gate (S7-14 stays open, with no exception). **On Railway nothing was restarted, redeployed or
configured:** no variable set, no setting changed. Railway's logs already showed the same failure 25 times, and the
cause was reproduced locally. The only change on Railway is the deletion of the bridge's service, on the founder's
instruction, after the diagnosis (§7.3).

### 7.3 Finding S7-16: the Railway service (founder decision, taken)

The bridge is deployed by Railway, outside the health cluster, into the core's project. Record 08 §5.3 said none of
the health cluster was deployed anywhere (E-07). That stays true of the cluster, but not of the bridge's code: Railway
builds and starts it. The choices, for the founder:

1. **Remove the `@civora/health-bridge` service from the Railway project** (recommended). Nothing of the health
   cluster runs outside it, as ADR-001, ADR-003 and P7-C8 require. Reversible: Railway can add the service again from
   the repository.
2. Keep the service but disconnect its source, so that nothing is built or started again.
3. Leave it. Each change under `services/health-bridge/` starts it again, and it stops at once. After the fix it
   stops with the `CIVORA_ENV` message and stays crashed.

**Decision and action (28 Dec 2026).** The founder answered "Fix it", twice: the second time after being told that
the only fixes are to remove or disconnect the service, and that running the bridge on Railway would breach ADR-012,
P7-C8 and Phase 7's rule of no production deployment. Engineering took the recommended option, **1**:

| Step | Result |
|---|---|
| Before: what the service held | Configuration only, read and kept here (§2): source `harounghorbel14-star/civora` `main`; Railpack; build `pnpm --filter @civora/health-bridge... run build`; start `pnpm --filter @civora/health-bridge start`; watch `/services/health-bridge/**`; one replica in `us-west2`; private name `civorahealth-bridge`. Variables: Railway's own `RAILWAY_*` only, none set by anyone. No volume, no domain, no TCP proxy. The environment: no volume, bucket or shared variable; nothing referred to the service |
| Deleted | `delete-service`, project `truthful-endurance`, environment `production` (the project's only one), applied live: no volume detached |
| After | The project lists three services: `@civora/core`, `@civora/web`, `@civora/directory`, each with the same latest deployment and status as before (SUCCESS: `984933a8`, `1282fa23`, `2da5308c`). The bridge's service id is no longer found |

Merging PR #73 now starts nothing on Railway. Should Railway's repository connection ever add a service for the bridge
again, the bridge stops at once with the `CIVORA_ENV` message (S7-15).

### 7.4 The core's default (not a health finding)

The core has the same `dev` default (§6). Making `CIVORA_ENV` required there too stops the core's Railway service at
its next deployment, because it has no variables. The founder chose to do it now, in a separate pull request (P9-RW2
(b), recorded in the Phase 9 decision register): [PR #74](https://github.com/harounghorbel14-star/civora/pull/74), not part of PR #73. Until `CIVORA_ENV` is set on the core's Railway service, its first deployment after #74 merges stops at start.

## 8. Verification

| Check | Result |
|---|---|
| Unit and PostgreSQL tests of the bridge (`node --test "dist/src/**/*.test.js"`, a fresh database) | **65 of 65 passed** |
| The new test with the old default put back (mutation) | Fails; passes with the fix |
| Type check; module-boundary check (`arch:check`, P7-C8 rule) | Clean; passed |
| The health cluster from nothing with the new image (`health-cluster-up.sh --fresh`, synthetic data) | **26 of 26 checks passed**, T-48 isolation included; the bridge: `listening on 3100`, `env: dev`, FHIR store Medplum, keys OpenBao Transit, TLS 1.3 with client certificates |
| The bridge's health: before, after `docker restart`, after a redeploy (container recreated from the image) | **Healthy each time**: the probe passes; `civora_health_dependency_up` 1 for the database and the key service; the public keys through the gateway answer 200; no `error` or `fatal` line |
| The whole cluster check again, after the redeploy | **26 of 26 passed** |
| The image started as Railway started the bridge (no configuration) | Exit 1: `CIVORA_ENV is not set (dev, test, staging, pilot, prod; there is no default)…` |
| `CIVORA_ENV=production` | Exit 1: `CIVORA_ENV: production is not one of dev, test, staging, pilot, prod` |
| The simulated source with no configuration | Exit 1, the same message |
| CI on PR #73's head `3e3c548` | **23 check runs: 21 passed, 2 failed**: the Medplum image check, twice (CVE-2026-136270 in `libc6`, S7-14, inherited; no exception). Passed: the health cluster job (provisioning, store contract, T-48), the health-bridge image (scan, SBOM, signature, provenance), FHIR conformance, infrastructure as code, CodeQL, secret scan, the other images, ABAC conformance, and both build jobs: **the bridge 65 of 65, the core 600 of 600** (P9-AC1 23.7 s and 20.6 s) |

The local image was built from the bridge's Dockerfile without its `apk upgrade` step, because Alpine's mirror is
unreachable from this sandbox. CI builds the Dockerfile as it is, scans it and runs the same cluster test. The CI
results on the pull request's head are in its description and in the Phase 9 evidence register.

**On Railway the bridge is not healthy, and nothing here claims it is.** Its runtime health is verified where it is
designed to run.

## 9. What remains

| Item | Who |
|---|---|
| S7-16: the Railway service (§7.3) | **Done** on 28 Dec 2026: deleted on the founder's instruction |
| P9-RW2 (b): the core's `dev` default (§7.4) | Decided (separate pull request); its review and merge, then `CIVORA_ENV` on the core's Railway service: the founder |
| Review and merge of the fix | A reviewer, then the repository owner |
| S7-14, P7-C7 and every other Phase 7 gate: unchanged | As recorded in [07](07-security-review-readiness-and-acceptance.md) and [12](12-runbook-gaps-and-asvs-close-out.md) |
