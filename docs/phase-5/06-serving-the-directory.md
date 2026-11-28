# 06 — Serving the directory in a cell, rebuilt on publication (P5-D3, P5-A2; P5-T2 schedule)

| | |
|---|---|
| Specification items | P5-D3 public catalogue pages, P5-A2 static generation (the rebuild on publication), P5-T2 (the link check's schedule) |
| Built | 28 Nov 2026 (week 4) |
| Code | `apps/directory/src/server.ts` (`civora-directory serve`), `apps/directory/Dockerfile` (image `civora-directory`); the dev cell's `directory` service (`infra/compose/compose.yaml`, port 3002) and its check in `dev-cell-up.sh` |
| Tests | `server.test.ts` (3); the dev cell from scratch (CI): the site served, built and verified, in ar/fr/en with the strict CSP |
| Not yet | the gateway route (`/<lang>/services/`, `/<lang>/offices/` to this service), the Helm deployment for staging, and the image in CI's scan, SBOM and signing job |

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

## 4. Results

| Test | Result |
|---|---|
| The verified site served with the production headers; ETag and 304; one address per page (301); CSS type; path traversal, dot files and other methods refused; health and metrics | pass |
| Nothing served before the first verified build; no rebuild while the published set is unchanged; a new version published is rebuilt with its new fee; a published version whose content was altered after signing is refused, the previous site stays, counted and logged | pass |
| The link check runs in the service; its gauges are on `/metrics` | pass |
