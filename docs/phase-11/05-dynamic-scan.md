# 05 — Dynamic security scan

| | |
|---|---|
| Item | P11-T2 (DAST), work package 4 |
| Code | `infra/tests/keycloak-realms/dast.cjs`, `dast-reviewed.json`; part `dast` of `run.sh`; job "dynamic security scan" of `nightly.yml` |
| State | Built; it runs each night, and on a push that changes `infra/tests`. Synthetic people and data, on the runner only. **It is not a penetration test** and it replaces none (Q11-2) |

## 1. What runs

The real services are started as in the other journeys (Keycloak, PostgreSQL, the core, guide-ai, both web apps, the object store, the malware scanner). Then:

1. **Every route of the contract is called with the wrong identity.** The 163 operations come from the OpenAPI file, so a new route is included without anybody thinking of it.
2. **OWASP ZAP 2.17.1 attacks them**, signed in. The image is pinned by digest, contacts nobody (`-silent`), holds no capability, and its API needs a random key.

| Scan | Signed in as | What |
|---|---|---|
| `core-public` | nobody | The 40 operations open to all |
| `core-citizen` | a citizen | 67 operations |
| `core-supervisor` | a supervisor who also handles requests | 56 operations |
| `core-admin` | the institution's administrator | 49 operations |
| `citizen-app`, `workspace`, `guide-console` | a citizen, a supervisor, an editor of the Guide | Pages and forms, in English |
| `guide-public` | nobody | The Guide's conversation routes |

It fails on: an alert of Low risk or more that is not on the reviewed list; any answer 500 or 502; an error line in a service's log; a scan that lost its sign-in.

**A scanner that finds nothing may be broken**, so each run first scans a small page that answers as if its files could be read (it reads none). If ZAP does not report it, the run fails.

## 2. What it found on 1 January 2027

| # | Finding | Severity | Status |
|---|---|---|---|
| S11-13 | **A zero byte in an address or a text made the core and the Guide answer "internal error"**, without signing in. PostgreSQL cannot store that character and its refusal was not recognised. Nothing was shown or changed; anyone could fill the error log | Low | Closed, 1 January 2027 |
| S11-14 | **Nobody is told when the core or the Guide answers with internal errors.** The core does not count its answers; the Guide does, and no alert reads the count. Only the health bridge has such an alert | Low | Closed, 1 January 2027 ([06](06-internal-error-alerts.md)) |

S11-13 is fixed in both services: the answer is now 400, and the log names the route and the database's code, never the address as sent. The health bridge was read and does not have it: its identifiers must match strict patterns, and its free texts are encrypted before they are stored.

The identity checks found nothing: without a token each of the other 123 operations answers 401; a citizen succeeds on none of the 53 staff routes; another citizen reaches nothing of the first one's request.

## 3. The reviewed list

Seven kinds of alert are expected. Each entry names the scans and, where it can, the addresses it covers; the same alert elsewhere fails the run.

| Alert | Why it is not a weakness here |
|---|---|
| Any site may read the trust list, the issuers and the claim vocabulary | On purpose: a third party needs them to check a document. No cookie or token is accepted there |
| A time in the trust list | Its own signing times |
| No token in the forms | The session cookie is `SameSite=Strict`, the proxy refuses what a browser marks as cross-site, and each action checks where the form came from. **Each run proves it** with a real session: the same form is refused from another site and answered from here |
| `report-uri` is an old word | The policy sends the new one too |
| An internal address on the security page | The person's own list of sign-ins; here it is the container network's |
| A redirect with a large body | The Guide console before its own sign-in. **Each run reads the whole answer**: no person, institution, request or part of the console is in it |
| The site has no HTTPS | The test apps speak plain HTTP. HTTPS belongs to the public edge: the check that HTTP is sent to HTTPS there is built and waits for the production domain ([gap G5](../phase-3/18-hsts-preload-readiness.md)). ZAP raises it on GitHub's runners and not on the development machine; why was not found |

An entry says that an alert is wrong, or points to an open finding. **A real weakness is never put there to make the run pass**: it goes in the register.

## 4. Limits

- **Most requests reach nothing.** ZAP changes each part of an address, so about 80% of its requests to the core were answered "not found". The core answered 888, 1,122, 305 and 37 times with 200 in the four scans. Rules that depend on a business state (a request already decided, a paid fee) are for the services' own tests and a human tester.
- **Left out on purpose:** ending sessions, removing sign-in methods, and changing members, offices and offerings. They would end the scan's own sign-in or its institution.
- **Off:** rules for other databases; the DOM cross-site scripting rule, which needs a browser in the scanner; anything that needs a server on the internet.
- **Not scanned:** Keycloak, the health bridge and Medplum, the public directory, the Arabic and French pages (same code), and the gateway with its headers and limits. The gateway has its own tests (`infra/tests/api-gateway`).
- guide-ai's staff routes take only tokens bound to the Workspace's key, so they are reached through its console, not directly.
- The step-up limit is 5 minutes in this part (30 seconds in the others), the longest that payments accept.
- The alerts' severities are the scanner's.

## 5. Run it

```bash
pnpm build
PARTS=dast ARTIFACT_DIR=/tmp/scan infra/tests/keycloak-realms/run.sh   # about 12 minutes; /tmp/scan/dast.json has each alert
DAST_ONLY=core-public,workspace DAST_MINUTES=2 PARTS=dast …             # some scans only
```
