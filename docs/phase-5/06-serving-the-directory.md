# 06 — Serving the directory in a cell, rebuilt on publication (P5-D3, P5-A2; P5-T2 schedule)

| | |
|---|---|
| Specification items | P5-D3 public catalogue pages, P5-A2 static generation (the rebuild on publication), P5-T2 (the link check's schedule) |
| Built | 28 Nov 2026 (week 4) |
| Code | `apps/directory/src/server.ts` (`civora-directory serve`), `apps/directory/Dockerfile` (image `civora-directory`); the dev cell's `directory` service (`infra/compose/compose.yaml`, port 3002) and its check in `dev-cell-up.sh`; the gateway routes (`infra/tests/api-gateway/routes.yaml`); the chart `infra/helm/civora-directory` and its staging application (`infra/argocd/apps/directory-staging-tn.yaml`); the image in CI's scan, SBOM and signing job |
| Tests | `server.test.ts` (3); the dev cell from scratch (CI); the gateway test (8 directory checks, §5); the k3s rehearsal from scratch (4 directory checks, §6); manifest validation against a k3s API server (7 checks); Checkov on the chart and the image |
| Not yet | the rest of the web app behind the gateway (Phase 3 PG-8: only the directory's search, report and the app's static files are routed here); a staging cell to deploy to (hosting provider, Phase 1 E-07) |

## 1. How it works

```
civora-directory serve --core http://civora-core:3000 --origin https://www.<cell domain> [--port 8080] [--interval 300] [--link-check 86400]
```

**Building.** The generator of doc 02 runs inside the service. The whole site is held in memory and replaced in one
assignment: readers get the old site or the new one, never a mix.

**Fail-closed.** A build is accepted only if every signature verifies, and every cited source and office is present
(doc 02).
- **A refused build** keeps the site already being served. It is counted (`civora_directory_build_failures_total`),
  logged, and alerted on through the build gauges.
- **Before the first verified build**, every page answers 503 and `/healthz` answers 503. Nothing unverified is ever
  served.

**Rebuild on publication.** Every `--interval` seconds (5 minutes by default) the service reads the published set:
- the list of services;
- each service's versions;
- the offices.

When that set changes (a publication, a supersession, a withdrawal, an office), it rebuilds. **A published version
reaches the public pages within the interval.** Polling rather than a push from the core keeps the public pages
independent of the editors' tools: nothing in the back office can write to the public site.

**Serving** the generated files:
- **Headers:** the production headers of doc 02 (strict CSP, `nosniff`, referrer and permissions policies), the right
  content type, an ETag (304 on a repeat), and a short public cache.
- **Addresses:** one address per page (a page without its trailing slash gets a 301). 405 for any method but GET and
  HEAD; 404 for a path outside the site.
- **Platform endpoints:** `/healthz` for the platform; `/metrics` for the monitoring stack (`civora_directory_site_loaded`,
  `_build_timestamp_seconds`, `_build_failures_total`, `_build_last_failure_timestamp_seconds`, `_services`, and the
  link check's gauges).

**Link check** (P5-T2). The daily check of doc 05 §2 runs in this service, which has the internet access the core
does not, and its gauges are on `/metrics`.

## 2. The image

`apps/directory/Dockerfile` follows the same rules as the core image:
- Node 26, with pnpm from npm in the build stage;
- no package manager at runtime;
- code owned by root;
- UID 10001;
- a health check.

**Checked locally on 28 Nov.** With no core reachable, the image starts and refuses to serve: `/healthz` 503, pages
503, one failure counted and logged.

## 3. In the dev cell

The `directory` service (port 3002) reads the cell's core every 30 seconds. The dev cell publishes no procedure and
has no content key, so the site it builds is the empty, verified directory. A cell with published services and no
key is refused (doc 02).

**What the check proves:**
- the site is loaded;
- the index page in each language is served with the strict CSP.

The link check is off in the dev cell, which has no internet access by design.

## 4. Gateway route: one origin (P5-D3)

The gateway serves the directory and the web app from one origin, as doc 03 §1 requires. The routes are in
`infra/tests/api-gateway/routes.yaml`:

| Paths | Goes to | Methods | Limit per client address |
|---|---|---|---|
| `/<lang>/services/…`, `/<lang>/offices/…`, `/assets/directory.css`, `/sitemap.xml`, `/robots.txt` | the directory | GET, HEAD | 300 a minute |
| `/<lang>/services/search`, `/<lang>/services/report` | the web app (exact paths win over the directory's prefixes) | GET, HEAD | 60 a minute |
| `/<lang>/services/report` | the web app | POST (an error report) | 10 in 10 minutes |
| `/_next/static/…` | the web app (its styles and scripts) | GET, HEAD | 600 a minute |

**Found on the way: the gateway's referrer policy.** The gateway's global rule sets `Referrer-Policy: no-referrer` on
every response. On the web app's pages, that policy would make a form posted without scripts carry `Origin: null`, and
Next would refuse it: the problem doc 03 §4 fixed in the web app would come back at the edge. So each route now sets
its own policy, which the gateway applies after the global rule:
- the directory: `strict-origin-when-cross-origin`, as its pages declare;
- the web app: `same-origin`.

The gateway test checks the policy each route answers with.

## 5. Gateway test

`infra/tests/api-gateway/run.sh` (nightly and on every pull request) now runs:
- the directory image;
- the core with a catalogue database migrated by its own migrations;
- a stub standing for the web app. The web app has no image yet; the stub answers with what it received.

**Checks:**
- the directory's index and offices pages in ar, fr and en are served through the gateway;
- a page has its strict CSP, HSTS from the gateway and its own referrer policy;
- `/fr/services` gets a 301 to `/fr/services/`;
- the stylesheet, the sitemap and `robots.txt` come from the directory;
- search and the report page go to the web app, with `same-origin`;
- the web app's static files go to the web app;
- the static pages take no POST (404);
- error reports are limited (the 11th in 10 minutes gets 429);
- the existing check that every route has a limit covers the new routes.

## 6. Deployment: the chart and staging

**`infra/helm/civora-directory`**, built to the same rules as the core's chart:
- **Image:** by digest outside dev. Staging without a digest is refused, so the cell's admission policy (registry and
  digest, signature) applies as it does to the core.
- **Origin:** must be https and carry no path; anything else is refused.
- **Pods:** two replicas, restricted Pod Security, read-only root file system, no service-account token, a disruption
  budget.
- **Probes:** readiness on `/healthz`, so a pod becomes ready only with a verified site. Liveness is the process (a
  TCP connect): a pod whose first build was refused stays up, keeps retrying and is not ready.
- **Network policy:**
  - in: only from the gateway's namespace and monitoring;
  - out: DNS and the core's pods on their port;
  - with the link check on: HTTPS on port 443 to public addresses only (private, link-local and carrier-grade NAT
    ranges excluded);
  - nothing else, so no database and no Keycloak.
- **The core's network policy** now admits the directory's pods (`networkPolicy.ingressFromPods`).
- **Staging:** the Argo CD application `civora-directory-staging-tn` is in the cell's project and namespace. Ansible's
  Argo CD bootstrap registers it next to the core. The domain is a placeholder until G5.

**The k3s rehearsal from scratch** (`deploy-from-scratch.sh`, nightly and on every pull request) deploys the chart
air-gapped next to the core, then checks:
- both replicas ready, each serving a verified site built from the core, read through both network policies;
- the index in ar, fr and en and the offices page, from an allowed namespace;
- another namespace refused;
- no way from the directory to the database.

**Manifest validation** (CI's infrastructure checks, against a k3s API server):
- lint;
- the refusals above;
- a server dry-run under restricted Pod Security for the local and staging values;
- the shape of the network policy, with and without the link check;
- the core's policy admitting the directory;
- the image admission policy: the staging chart by digest allowed, the same chart by tag denied.

## 7. The image in CI

CI's image job is a matrix over the core and the directory. For each image:
- build, then a vulnerability gate (fixable HIGH and CRITICAL fail the build);
- a CycloneDX SBOM;
- on `main`: pushed, signed keylessly with the SBOM attested, and build provenance (SLSA).

The core's check keeps its name. Checkov scans the directory's Dockerfile and its rendered staging manifests.

## 8. Results

| Test | Result |
|---|---|
| The verified site served with the production headers; ETag and 304; one address per page (301); CSS type; path traversal, dot files and other methods refused; health and metrics | pass |
| Nothing served before the first verified build; no rebuild while the published set is unchanged; a new version published is rebuilt with its new fee; a published version whose content was altered after signing is refused, the previous site stays, counted and logged | pass |
| The link check runs in the service; its gauges are on `/metrics` | pass |
| Gateway (local run, 28 Nov): all checks passed, 8 new directory checks among them | pass |
| Manifest validation against k3s v1.33.4 (local run, 28 Nov): all checks passed, 7 new directory checks among them | pass |
| Checkov 3.2.461 on the rendered chart (90 passed, 2 skipped with reasons) and the Dockerfile (48 passed) | pass |
| The k3s rehearsal with the directory: this sandbox cannot start pods (nested containers refused); runs on the GitHub runner | on GitHub |
