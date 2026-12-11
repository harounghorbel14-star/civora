# 10 — ASVS Level 3 checklist for the consent and health APIs (finding S7-7)

| | |
|---|---|
| Finding | **S7-7** "No ASVS Level 3 checklist for the consent and health APIs, which Phase 0 §10.1 requires" ([07](07-security-review-readiness-and-acceptance.md) §1) |
| Standard | OWASP Application Security Verification Standard **5.0.0**: the same requirement list as Phase 3 (`5.0/docs_en/OWASP_Application_Security_Verification_Standard_5.0.0_en.csv`, SHA-256 `98c8fe91…cf680`, 345 requirements), read again from the OWASP repository on 10 Dec 2026 with the same digest. ASVS is © OWASP, CC BY-SA 4.0; the subjects below are our own short wording, the identifiers and levels are ASVS's |
| Scope | `civora-health-bridge` (every route of [its OpenAPI document](../../services/health-bridge/openapi/health-bridge.openapi.json)), the health gateway in front of it, and the parts of the web app and Keycloak that serve the health area |
| Who assessed | Engineering, as a **self-assessment** against the code, the configuration and test runs. It is **not** an independent verification: it is an input for the reviewer of condition **P7-C7**, who must check it |
| Date | 10 Dec 2026, on the branch `claude/phase-7-healthcare-prototype`; **updated 11 Dec 2026**: V2.4.2, V11.1.3, V11.1.4, V13.3.4 and V14.3.1 closed ([12](12-runbook-gaps-and-asvs-close-out.md)); then TLS with a client certificate from the gateway to the bridge: V12.1.3, V12.3.1 and V12.3.3 met, V12.3.5 narrowed ([13](13-tls-gateway-to-bridge.md)) |
| Data | Synthetic only (decision P7-DEC1) |

## 1. Scope and result

Phase 0 §10.1 asks for ASVS Level 3 on the identity, consent, health and trust APIs. Phase 3 assessed the identity
system ([Phase 3 doc 11](../phase-3/11-security-verification.md): V3, V6, V7, V8, V9, V10). The health APIs reuse that
identity system (the same realms, sign-in factors and web app), so V6 Authentication, V7 Session Management and V3 Web
Frontend Security are **not repeated here**: the health clients, the health pages and the clinic pages run on what
Phase 3 assessed. V5 File Handling does not apply (the health APIs take no file; `Binary` and `DocumentReference` are
refused) and neither does V17 WebRTC (no video, P7-F4).

**Every requirement of levels 1 to 3** in the other twelve chapters is assessed against the bridge: **223 of ASVS's
345**. A row is "Met" only with evidence: a test that fails if it stops being true, a database constraint, a checked
setting, or a named document.

| Chapter | Requirements (L1–L3) | Met | Met, deviation documented | Partial | Gap | Not applicable |
|---|---|---|---|---|---|---|
| V1 Encoding and Sanitization | 30 | 17 | 0 | 0 | 0 | 13 |
| V2 Validation and Business Logic | 13 | 12 | 1 | 0 | 0 | 0 |
| V4 API and Web Service | 16 | 7 | 0 | 1 | 0 | 8 |
| V8 Authorization | 13 | 10 | 2 | 1 | 0 | 0 |
| V9 Self-contained Tokens | 7 | 7 | 0 | 0 | 0 | 0 |
| V10 OAuth and OIDC | 36 | 27 | 0 | 4 | 0 | 5 |
| V11 Cryptography | 24 | 19 | 1 | 0 | 1 | 3 |
| V12 Secure Communication | 12 | 9 | 0 | 2 | 1 | 0 |
| V13 Configuration | 21 | 19 | 1 | 0 | 0 | 1 |
| V14 Data Protection | 13 | 10 | 1 | 0 | 1 | 1 |
| V15 Secure Coding and Architecture | 21 | 19 | 0 | 2 | 0 | 0 |
| V16 Security Logging and Error Handling | 17 | 16 | 0 | 1 | 0 | 0 |
| **Total** | **223** | **172** | **6** | **11** | **3** | **31** |

**Met (including documented deviations): 178 of 192 applicable requirements (92.7 %)**, up from 170 of 191 (89.0 %)
on 10 Dec. On 11 Dec five partial requirements were closed ([12](12-runbook-gaps-and-asvs-close-out.md) §6), then TLS
with a client certificate from the gateway to the bridge closed two more, and made V12.1.3 applicable and met
([13](13-tls-gateway-to-bridge.md) §5). The health APIs do **not yet** meet ASVS Level 3 in full: 11 requirements are
partial and 3 are gaps (§5), each with an owner
and a plan. This remains a self-assessment for the P7-C7 reviewer, not a verification. None of them is a reason to stop the synthetic prototype; several must be closed before real data
([07](07-security-review-readiness-and-acceptance.md) §4).

**Found and fixed during the assessment** (§4): the bridge's per-person rate limits were written and unit-tested in
S7-5 but **never called** by the HTTP layer, so only the gateway's per-address limits applied (F-1, the most
important finding of this review); JSON answers named no character set (F-2); outbound calls followed redirects
(F-3); the database connection was not required to use TLS outside dev and test (F-4); the gateway's access log
carried every request's path and query, so the patient's record id of each FHIR search (F-5).

## 2. Documentation ASVS asks for

### 2.1 Input rules (V2.1.1, V2.1.2)

The OpenAPI document gives every field's pattern, enum and length; CI validates it and checks that the routes and the
document match both ways. The rules that combine fields:

| Operation | Rule | Refused with |
|---|---|---|
| Give a consent | one clinician (`PR-` and 8 digits) with an active licence at the source; kinds of record from the fixed list; purpose `TREAT` only; 1 to 720 hours; a sign-in within the step-up window; not under a mandate | `step-up-required`, `no-mandate-for-health`, `invalid-practitioner-id`, `invalid-resource-types`, `invalid-purpose`, `invalid-duration`, `licence-not-active` |
| Access request | the clinician named by the consent, signed in at the clinic (staff realm, role `clinician`, DPoP-bound token), with the code the patient gave; the consent active | 403 or 404 codes, logged in the patient's log |
| Identity check | a clinician; a synthetic national id (`99` and 6 digits in dev and test) | `not-a-clinician`, `synthetic-national-id-required`, `no-record` |
| Emergency access | an identity check of the same clinician, unused and under 10 minutes old; a justification of 20 to 1000 characters | `identity-check-required`, `identity-check-not-found`, `identity-check-used`, `justification-required`, `justification-too-long` |
| FHIR read or search | a scoped token for this patient and this kind of record; only `patient` and `status` or `clinical-status`; no write, no export-like path | `unsupported-search-parameter`, 403, OperationOutcome |
| eID link | an attempt of the same account, single use, under 10 minutes; an ID token of the configured eID for the health client, with the attempt's nonce, a level of assurance substantial or high and an authentication at most 10 minutes old | `code-and-state-required`, `no-such-link-attempt`, `eid-rejected`, `no-record`, `record-linked-elsewhere`, `too-many-link-attempts` |

### 2.2 Business limits (V2.1.3)

| Limit | Where | Value |
|---|---|---|
| Per client address, per route | the health gateway (record 08 §2.1) | as record 08 |
| Per person, per class of route | the bridge (`rate-limit.ts`, now applied: F-1) | FHIR 120 a minute; access requests 20 a minute; emergency accesses 5 in 10 minutes; identity checks 10 in 10 minutes; consent changes 20 in 10 minutes; linking 10 an hour; supervision reviews 60 in 10 minutes; other routes 300 a minute |
| eID link attempts | the bridge's database | 5 an hour per account (`too-many-link-attempts`) |
| Anomalies (not limits: flagged to the supervising authority) | the bridge's database | 5 refusals in an hour; 3 emergency accesses in 24 hours; reads after a revocation; 5 unused identity checks in an hour (`identity-lookup-burst`) |
| Body size | the gateway and the bridge | 16 KiB |

### 2.3 Context in authorisation decisions (V8.1.3, V8.1.4)

| Attribute | Used for |
|---|---|
| Time | the consent's period (at most 30 days); scoped tokens of 15 minutes, never past the consent; identity checks and eID attempts of 10 minutes; the 72-hour review window of an emergency access |
| Recency of authentication (`auth_time`) | consent changes need a recent sign-in (RFC 9470 challenge); the eID link needs a fresh authentication at the eID (`prompt=login`, maximum age 10 minutes) |
| Level of assurance | the eID link accepts `substantial` or `high` only |
| Device binding (DPoP key) | every token of the health clients, and the scoped token issued from it, is bound to the client's key; each proof is single use |
| Client and tenant | the client must be one of the health clients; staff tokens carry a tenant; the supervising authority is one tenant |
| Licence | read from the record source at each decision, cached at most 60 seconds |
| Location, address, time of day | **not used**, as Phase 3 deviation D4: they would refuse real emergencies and add data about people |

### 2.4 Cryptographic inventory and secrets (V11.1.2, V13.1.4)

| Item | Algorithm | Where the key lives | Rotation |
|---|---|---|---|
| Receipts, scoped tokens, log checkpoints | ECDSA P-256 (ES256) | OpenBao Transit `health-signing`, not exportable | by a custodian; old versions stay published (record 08 §3.2) |
| Justification, review note, link-removal note | AES-256-GCM with key derivation, the row as context | OpenBao Transit `health-field` | new versions for new values; existing values rewrapped by `rewrap-fields` (runbook R-2, [12](12-runbook-gaps-and-asvs-close-out.md) §3) |
| Patient code lookup | HMAC-SHA-256 | OpenBao Transit `health-code`, pinned version | on suspected compromise only (record 08 §3.2); eID links are confirmed again after a change ([12](12-runbook-gaps-and-asvs-close-out.md) §4) |
| National id in link records | HMAC-SHA-256 digest | as above | as above |
| Access log chain | SHA-256 | — | — |
| DPoP thumbprints, digests | SHA-256 (RFC 7638) | — | — |
| Keycloak tokens (verified) | RS256, PS256 or ES256 | Keycloak realm keys | Keycloak (Phase 3) |
| TLS | TLS 1.3 on the Medplum front; TLS 1.2 and 1.3 elsewhere | cert-manager from the health cell's CA (30 days) | automatic |
| Gateway secret | shared secret, compared on SHA-256 digests in constant time | a Secret (OpenBao KV in a cell) | 90 days, `health-rotate-secrets.sh gateway` ([12](12-runbook-gaps-and-asvs-close-out.md) §5) |
| The bridge's server certificate and the gateway's client certificate | ECDSA P-256, TLS 1.3 | cert-manager from the health cell's CA, a new key each time (dev cell: `health-secrets.sh`) | 30 days, renewed 10 days before; the bridge reads its files again every hour, the gateway restarts when its mounted certificate or CA changes ([13](13-tls-gateway-to-bridge.md) §3) |
| AppRole secret id of the bridge, database password of the bridge | shared secrets | OpenBao AppRole; a Secret | 90 days: the secret id **expires** after 90 days; `health-rotate-secrets.sh approle` and `db-app`, and `check` fails past 90 days ([12](12-runbook-gaps-and-asvs-close-out.md) §5) |
| eID client secret, Medplum client, source secret | shared secrets | Secrets (OpenBao KV in a cell); the Medplum client written by the provisioning job | eID: as the eID requires (Q7-11, deviation D-6); Medplum client and source secret: on compromise (runbook R-2) |

**Discovery (V11.1.3).** `scripts/check-crypto-inventory.mjs` runs in CI: it finds every use of a hash, MAC,
cipher, key derivation, key generation, curve, JOSE algorithm, OpenBao Transit operation, random number source and
constant-time comparison in the bridge and the web app, and fails when a use is not in `scripts/crypto-inventory.json`
(with its purpose and file), when an entry is no longer found, or when a weak algorithm appears anywhere (MD5, SHA-1,
DES, RC4, ECB, JWS `none`). On 11 Dec: 110 uses, 19 primitive and algorithm pairs, 19 files, no weak algorithm.

### 2.4.1 Post-quantum migration plan (V11.1.4)

A **proposal by engineering**, for the security lead to approve with the other records; the target dates are targets,
reviewed each year and at each pinned-image update.

| Item | Exposure to a quantum computer | Step | Target |
|---|---|---|---|
| TLS key exchange (gateway, Medplum front, internal TLS) | **Highest**: health data recorded today could be decrypted later ("harvest now, decrypt later") | Hybrid key exchange (X25519 with ML-KEM-768) wherever the TLS library of a pinned image offers it; checked at each image update | Before real data where available; otherwise at the first image that offers it |
| ES256 signatures on receipts, log checkpoints and break declarations | Long-lived evidence: a future forger could make false receipts or checkpoints | Keep ES256; add an ML-DSA (FIPS 204) signature next to it once OpenBao Transit and the JOSE library support it (not checked here: to verify at that review); re-sign the existing checkpoints with it | Review in Q3 2027 |
| ES256 scoped tokens, DPoP proofs, `private_key_jwt` | Low: they live for minutes | Follow Keycloak and the JOSE drafts; the verifiers take the algorithm from an allow-list, so a new one is a configuration change | With Keycloak's support |
| RS256 and PS256 tokens from Keycloak and the eID (verified only) | As above | The realms' algorithm is a setting (D-4) | With Keycloak and the eID (Q7-11) |
| AES-256-GCM, HMAC-SHA-256, SHA-256 | Low: Grover's algorithm leaves about 128 bits | None needed | — |

The inventory above and its CI check (V11.1.3) are what this plan is kept against.

### 2.5 Connections and resources (V13.1.2, V13.1.3, V15.1.3)

| Connection | Limit | Timeout | When it fails |
|---|---|---|---|
| pg-health | pool of 10 per replica | statement 10 s | 503 or 500; nothing is half-written (one transaction per operation) |
| Record source | one request per read | 5 s | 502 `source-unavailable`, nothing shown, logged |
| Medplum (FHIR store) | one request per copy | 10 s | 503 for consent copies; revocation still works |
| Health OpenBao | one request per operation | 5 s | 503 `key-service-unavailable`; readiness fails |
| Keycloak key sets | cached, cool-down 30 s | 3 s | 401 |
| eID token endpoint and key set | one per link | 10 s and 5 s | 503 `eid-unavailable` |

The heavy operations are a FHIR search (bounded to one patient and one kind of record), the emergency dataset (three
searches) and the log verification (supervisors only, the whole chain). Each is behind the limits of §2.2.

### 2.6 Risky components and dangerous functionality (V15.1.4, V15.1.5)

| What | Why it is risky | Extra protection |
|---|---|---|
| Medplum (third-party FHIR server) | large surface; first-boot administrator; its own access control | reached by the bridge only; administrator refused (P7-C1); access policy (P7-C4); image provenance, SBOM and vulnerabilities verified (S7-4); TLS front |
| `jose` (token library) | every token decision depends on it | pinned in the lockfile; algorithms, issuers, audiences and types set explicitly on every call |
| APISIX (gateway) | the only way in | standalone, no admin API, allow-listed routes, pinned by digest |
| Break-glass (emergency access) | opens a record without consent | identity check, justification, limits, notice to the patient at once, supervisor review, anomaly rules |
| eID link | ties an account to a record | single-use attempt, nonce, PKCE, fresh authentication, the national id kept only as a digest, refused if the record is linked elsewhere (logged for that record's patient) |
| Log verification | reads the whole log | supervisors only; read-only |

### 2.7 Log inventory (V16.1.1, V16.2.3)

| Log | Written by | Contents | Never contains | Kept and protected |
|---|---|---|---|---|
| Patient's access log (`health.access_log`) | one bridge function | time, actor, action, kind of record, count, purpose, outcome, reason | clinical content, codes, tokens | append-only, hash chain, signed checkpoints; mirrored once to Medplum as AuditEvent |
| Bridge process log | the bridge (stdout, JSON lines) | time, route name, method, status, duration, request id; errors by type | path, query, body, token, patient id | the platform's collector (Phase 2) |
| Gateway access log | APISIX (stdout) | client address, time, method, status, sizes, times, request id | request path, query, referer, user agent (F-5) | as above |
| Gateway error log | nginx (stderr) | the error, and for a failed request its request line | — (it can hold a request's path and query: §3 D-5) | as above |
| OpenBao audit log | the health OpenBao | each key use, values HMACed | plaintext | the health OpenBao (record 08 §3) |
| Keycloak events | Keycloak | sign-ins and failures (Phase 3) | passwords | Phase 3 |

## 3. Documented deviations

| # | ASVS | Deviation | Why it is acceptable |
|---|---|---|---|
| D-1 | V2.3.5 | An emergency access is opened by one clinician, with no second approver | An emergency cannot wait for a second person. Instead: a confirmed identity, a justification, the emergency dataset only for 30 minutes, the patient told at once, the supervising authority's review within 72 hours (overdue flagged), anomaly rules and limits |
| D-2 | V8.2.4 | Location, address and time of day are not used | As Phase 3 D4. Time, recency of sign-in and the DPoP key are used (§2.3) |
| D-3 | V8.3.2 | A withdrawn licence is seen within 60 seconds | The source is asked at most once a minute per clinician; a consent's revocation is seen at the next request |
| D-4 | V11.3.1 | Keycloak's tokens are signed with RS256 (RSASSA-PKCS1-v1_5) by default | A signature scheme still approved (FIPS 186-5), not an encryption padding; the realms' algorithm can be changed to PS256 or ES256 without a change in the bridge, which accepts both |
| D-6 | V13.3.4 | The eID client secret is rotated when the eID asks, not every 90 days; the cell's rotation of Secrets (Kubernetes) is written but was run only in the dev cell | The eID sets its own credential rules (Q7-11); the steps are the same with Secrets in place of files ([12](12-runbook-gaps-and-asvs-close-out.md) §5) |
| D-5 | V14.2.1 | FHIR search carries the patient's record id in the query | The FHIR REST convention (`?patient=`), which the clinic systems expect. The bridge logs route names only, the gateway's access log has no request path or query (F-5); nginx's error log keeps the request line of a failed request, which stays in the health cluster's logs |

## 4. Found and fixed during the assessment

| # | Finding | Fix | Evidence | ASVS |
|---|---|---|---|---|
| F-1 | **The per-person limits of S7-5 were never applied.** `rate-limit.ts` and its unit test existed and record 08 §2.2 described them, but the HTTP layer created the limiter and never called it. Only the gateway's per-address limits held | The limit is taken once the token is verified, keyed on the person it names (realm and subject, or the scoped token's practitioner), before the route does anything | New unit test "per-person limits at the HTTP layer" (429 with `retry-after`, nothing done, other people unaffected, an invalid token counts for nobody, metrics). The end-to-end suite runs with raised limits, and says so | V2.3.2, V2.4.1 |
| F-2 | JSON answers named no character set | `charset=utf-8` on every JSON, problem and FHIR answer | Unit test | V4.1.1 |
| F-3 | Calls to the source, Medplum, OpenBao and the eID followed redirects | `redirect: 'error'` on each | Unit test (a redirecting source is unavailable and the redirect is not followed) | V15.3.2, V1.3.6 |
| F-4 | The database connection could be plain or unverified outside dev and test | The bridge refuses to start outside dev and test without `sslmode=verify-full` | Config tests | V12.3.1, V12.3.3 |
| F-5 | The gateway's access log had APISIX's default format: the request line with its query (the patient's record id of each FHIR search), the referer and the user agent | A format with the method, status, sizes, times and request id only, in the dev cell and the chart (kept identical) | Gateway run: no path, query or id in the access log; `validate-manifests.sh` refuses a format with one | V14.2.1, V16.2.5 |

## 5. Partial requirements and gaps, with a plan

| ASVS | What is missing | Plan | Owner | Before real data? |
|---|---|---|---|---|
| V4.1.5 | DPoP signs the method, URL and token, not the body | Sign the emergency access body (a detached JWS with the DPoP key), if the P7-C7 reviewer asks for it | Engineering | No |
| V8.4.2 | No device-posture check for the supervision page | Platform decision with Phase 11's admin access design | Platform | Before a pilot |
| V10.4.12, V10.4.13, V10.4.16 | The bridge's eID client uses a client secret and no PAR | Use `private_key_jwt` and PAR if the real national eID supports them (open question Q7-11) | Engineering with the eID provider | **Yes** |
| V10.7.2 | The privacy notice is a draft; no native-speaker or counsel review | PR-3, PR-4 ([09](09-verified-link-identity-check-and-privacy-notice.md) §3) | Counsel, native speakers | **Yes** |
| V11.7.1 (gap) | No memory encryption | Depends on the hosting provider (E-07) | Founder (provider) | Decided with the provider |
| V12.1.4 | Internal certificates are short-lived, not revocable by OCSP | Keep 30-day certificates; OCSP at the public edge | Platform | No |
| V12.1.5 (gap) | No Encrypted Client Hello | With the load balancer (E-07) | Platform | No |
| V12.3.5 | The bridge's own outbound connections authenticate with credentials over verified TLS (AppRole, client credentials, a password, a secret), not certificates. The gateway-to-bridge link was closed on 11 Dec: TLS 1.3 with the gateway's client certificate ([13](13-tls-gateway-to-bridge.md)) | Certificate authentication for pg-health and OpenBao, or a service mesh; client certificates per client system at the health edge (record 08 §2.3) | Engineering, platform | Before a pilot |
| V14.2.7 (gap) | No retention period | Counsel (Q7-9, privacy finding PR-5) | Counsel, founder | **Yes** |
| V15.1.1 | No written remediation time frames | Write them with Phase 11 (for example: critical 7 days, high 30 days) | Founder | Before a pilot |
| V15.3.4 | The gateway's per-address limit sees the load balancer's address until the edge passes a trusted forwarded address | Configure the real-address module for the chosen load balancer (E-07) | Platform | **Yes** |
| V16.4.3 | No log store of the health cluster's own | A health log store, or the platform's with a tenant the core cannot read (P7-C8) | Platform | **Yes** |

## 6. Test evidence

| Check | Result (10 Dec 2026) | Result (11 Dec 2026, after records [12](12-runbook-gaps-and-asvs-close-out.md) and [13](13-tls-gateway-to-bridge.md)) |
|---|---|---|
| Bridge unit tests | part of the 49 below | 36 of 36, among them the TLS tests (V12.1.3, V12.3.1) and the check that every route name has its metric label |
| Bridge database and end-to-end tests (PostgreSQL 16) | 49 of 49 (unit and database together) before this review's last changes | 24 of 24, among them the too-fast refusal (V2.4.2) and the check that the gateway routes every API operation |
| Web app tests and build | — | 85 of 85; `next build` passes with the `/auth/logout` route |
| Health harness (Chromium, eID link, identity check, break-glass, unlink, axe-core) | ALL CHECKS PASSED (85 checks) on the bridge before F-1 | see the pull request: the first run found the gateway defect of record 12 §7; Clear-Site-Data is checked on every sign-out (V14.3.1) |
| Cryptographic inventory (`check-crypto-inventory.mjs`, V11.1.3) | — | up to date: 110 uses, 19 pairs, 19 files, no weak algorithm; in CI from now on |
| 90-day rotation in the dev cell (V13.3.4) | — | gateway, database and AppRole rotated; 25 of 25 cluster checks before and after |
| `validate-manifests.sh` (charts, refusals, gateway log format, TLS wiring) | see the pull request's CI | passes locally (89 checks; one chart render is strict only on GitHub runners) |
| Health cell from scratch, TLS to the bridge ([13](13-tls-gateway-to-bridge.md) §6) | — | 26 of 26 checks: plain HTTP and TLS 1.2 refused, a server certificate of the health CA refused, the gateway's certificate accepted |
| OpenAPI document validation, routes and document match | CI | valid: 22 paths, 24 operations |
| CodeQL (security-extended), Checkov, Trivy, SBOM | CI on the pull request's head | CI on the pull request's head |

## Appendix: every requirement in scope

### V1 Encoding and Sanitization

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V1.1.1 | L2 | Decode input once, before validation | Met | JSON bodies parsed once (`readJson`), paths matched by anchored patterns on the parsed URL; nothing is decoded again later |
| V1.1.2 | L2 | Encode output at the last step | Met | `JSON.stringify` on every answer; the web app renders through React (Phase 3 V3) |
| V1.2.1 | L1 | Context-relevant output encoding | Met | JSON only (problem details, FHIR JSON); no HTML from the bridge; `nosniff`, `default-src 'none'` |
| V1.2.2 | L1 | Encode untrusted data in built URLs; safe protocols only | Met | outbound URLs built from allow-listed resource types and pattern-checked ids; search parameters through `URLSearchParams`; the eID authorization URL from fixed settings and server-made state, nonce and challenge |
| V1.2.3 | L1 | Escape when building JS or JSON | Met | JSON is produced by `JSON.stringify` only; no string-built JSON |
| V1.2.4 | L1 | Parameterised queries | Met | every SQL statement in `db/repository.ts` uses `$n` parameters; the only text added to a statement is a fixed `for update` or a fixed `where` chosen from an enum |
| V1.2.5 | L1 | No OS command injection | Not applicable | the bridge starts no process |
| V1.2.6 | L2 | No LDAP injection | Not applicable | no LDAP |
| V1.2.7 | L2 | No XPath injection | Not applicable | no XML |
| V1.2.8 | L2 | Safe LaTeX | Not applicable | no LaTeX |
| V1.2.9 | L2 | Escape regular-expression metacharacters | Met | no regular expression is built from input (the one `new RegExp` joins fixed patterns) |
| V1.2.10 | L3 | CSV and formula injection | Not applicable | no CSV or spreadsheet output (no export, P7-SEC3) |
| V1.3.1 | L1 | Sanitise WYSIWYG HTML | Not applicable | no HTML input |
| V1.3.2 | L1 | No eval or dynamic code | Met | none in the bridge (CodeQL, security-extended queries, on every pull request) |
| V1.3.3 | L2 | Sanitise data for dangerous contexts | Met | free text (justification, review note) is length-checked, encrypted and only ever returned as JSON |
| V1.3.4 | L2 | Sanitise user SVG | Not applicable | no files or images (Binary and DocumentReference refused) |
| V1.3.5 | L2 | Sanitise template or markup languages | Not applicable | no Markdown, CSS or XSL input |
| V1.3.6 | L2 | SSRF protection | Met | outbound hosts are fixed by configuration (source, Medplum, OpenBao, eID, JWKS); no caller-supplied URL is fetched; redirects are refused (V15.3.2); default-deny egress NetworkPolicies (record 08 §5.2) |
| V1.3.7 | L2 | No template injection | Not applicable | no server-side templates |
| V1.3.8 | L2 | No JNDI injection | Not applicable | not Java |
| V1.3.9 | L2 | Sanitise data sent to memcache | Not applicable | the bridge uses no cache server |
| V1.3.10 | L2 | Safe format strings | Met | template literals only; no `util.format` with input |
| V1.3.11 | L2 | No mail injection | Not applicable | the bridge sends no mail (notices stay in the health area, DPIA DR-6) |
| V1.3.12 | L3 | No ReDoS | Met | every pattern is anchored with bounded repetitions on short inputs (bodies at most 16 KiB, ids at most 64 characters); no nested quantifiers |
| V1.4.1 | L2 | Memory-safe strings and copies | Met | TypeScript on Node.js; no native add-on in the bridge |
| V1.4.2 | L2 | No integer overflows | Met | numbers range-checked (hours 1 to 720, year of birth, limits); counters are JavaScript numbers far below 2^53 |
| V1.4.3 | L2 | Release memory and resources | Met | garbage-collected runtime; database clients released in `finally`; the limiter sweeps old windows and caps its size |
| V1.5.1 | L1 | Restrictive XML parsers | Not applicable | no XML (JSON-only FHIR, `format: [json]`) |
| V1.5.2 | L2 | Safe deserialisation | Met | `JSON.parse` into plain values, then explicit field-by-field checks; no class revival, no prototype use (V15.3.6) |
| V1.5.3 | L3 | Consistent parsers | Met | one JSON parser and one URL parser (WHATWG `URL`) in the bridge; UTF-8 everywhere |

### V2 Validation and Business Logic

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V2.1.1 | L1 | Documented input rules | Met | OpenAPI document (`openapi/health-bridge.openapi.json`, validated in CI) with patterns, enums and lengths; §2 below |
| V2.1.2 | L2 | Documented rules for combined items | Met | §2: a consent names one clinician, resource types from a fixed list and a period of at most 30 days; an emergency access needs a confirmed identity check of the same clinician, unused and under 10 minutes old |
| V2.1.3 | L2 | Documented business limits, per user and global | Met | record 08 §2 (gateway per address, bridge per person) and §2 below (link attempts 5 an hour; identity checks 10 in 10 minutes; emergency accesses 5 in 10 minutes) |
| V2.2.1 | L1 | Positive validation of input | Met | allow-lists and patterns for every field (`bridge.ts`); unknown search parameters refused (`unsupported-search-parameter`) |
| V2.2.2 | L1 | Validation at a trusted layer | Met | the bridge validates everything; the web app's checks (justification length) are for usability only and the server refuses the same (journey: `clinicJustification`) |
| V2.2.3 | L2 | Combinations of items reasonable | Met | the clinician of an access request must be the one the consent names, with an active licence; the identity check must belong to the clinician who uses it (tests) |
| V2.3.1 | L1 | Steps in order, none skipped | Met | eID link: start then complete, with a single-use attempt bound to the account; emergency: identity check then access; FHIR reads only with a scoped token from an access request or an emergency access (tests) |
| V2.3.2 | L2 | Business limits enforced | Met | link attempts, identity checks and emergency accesses counted in the database; per-person and per-address limits (wired into the HTTP layer during this review, §4 F-1) |
| V2.3.3 | L2 | Transactions at the business level | Met | grant, revoke, link, identity check, emergency access and review each run in one database transaction with their log entries (`repo.tx`) |
| V2.3.4 | L2 | Locking against double use | Met | `for update` on the grant, the emergency access and the identity check; an advisory lock per account for link attempts; one identity check opens one access (409 `identity-check-used`) |
| V2.3.5 | L3 | Multi-user approval for high-value flows | Met, deviation documented | D-1 (§3): an emergency access is opened by one clinician, by design; justification, the patient told at once, the supervisor's review within 72 hours, anomaly rules and limits instead of a second approver |
| V2.4.1 | L2 | Anti-automation | Met | gateway limits per address, bridge limits per person (F-1), anomaly rules on bursts (refusals, emergency accesses, identity look-ups) |
| V2.4.2 | L3 | Realistic human timing | Met | an emergency access sooner than 3 s after its identity check is refused (`too-fast`, logged, counted by the refusal-burst rule; `IDENTITY_CONFIRM_SECONDS`), rates are capped and bursts flagged; database test |

### V4 API and Web Service

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V4.1.1 | L1 | Content-Type with charset on every body | Met | `application/json`, `application/problem+json` and `application/fhir+json`, each with `charset=utf-8` (changed during this review, unit test) |
| V4.1.2 | L2 | No transparent HTTP to HTTPS redirect on APIs | Met | the bridge and the gateway never redirect; TLS is terminated in front (record 08 §2) |
| V4.1.3 | L2 | Intermediary headers not overridable | Met | the gateway removes a client's `x-civora-health-gateway` and sets its own; the bridge reads no forwarded address; the mandate header can only restrict (it makes health refuse) |
| V4.1.4 | L3 | Only supported HTTP methods | Met | each route has one method; anything else is 405 (`method-not-allowed`), including OPTIONS and TRACE; writes under `/fhir` refused and logged (unit test) |
| V4.1.5 | L3 | Per-message signatures for sensitive requests | Partial | DPoP proofs sign the method, URL, time and token of every clinic and scoped-token request (single use); the request body is not signed |
| V4.2.1 | L2 | Consistent message framing (no smuggling) | Met | Node.js's strict parser (`insecureHTTPParser` never set) behind nginx (APISIX); both reject conflicting Content-Length and Transfer-Encoding |
| V4.2.2 | L3 | Correct Content-Length when generating | Met | set by Node.js and by the fetch implementation, never by hand |
| V4.2.3 | L3 | No connection-specific headers in HTTP/2 or /3 | Not applicable | the bridge and the gateway speak HTTP/1.1 only; to revisit with the cell's load balancer (E-07) |
| V4.2.4 | L3 | No CR or LF in HTTP/2 or /3 headers | Not applicable | as V4.2.3 |
| V4.2.5 | L3 | Validated outbound URIs and headers | Met | as V1.2.2; outbound headers carry only configured secrets and tokens the bridge obtained itself |
| V4.3.1 | L2 | GraphQL query limits | Not applicable | no GraphQL |
| V4.3.2 | L2 | GraphQL introspection off | Not applicable | no GraphQL |
| V4.4.1 | L1 | WebSocket over TLS | Not applicable | no WebSocket |
| V4.4.2 | L2 | WebSocket Origin check | Not applicable | no WebSocket |
| V4.4.3 | L2 | WebSocket session tokens | Not applicable | no WebSocket |
| V4.4.4 | L2 | WebSocket tokens from the HTTPS session | Not applicable | no WebSocket |

### V8 Authorization

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V8.1.1 | L1 | Documented function and data rules | Met | Cedar policy (`packages/policies`), the 32-decision matrix (P7-T2), [03](03-health-bridge-and-health-cluster.md) §1 |
| V8.1.2 | L2 | Documented field-level rules | Met | resource types per consent; the emergency dataset's three kinds; what each role sees ([06](06-privacy-review.md) §2); the identity check shows a name and a year only |
| V8.1.3 | L3 | Documented contextual attributes | Met | §2: consent period, token lifetime, authentication recency, DPoP key, client, tenant, licence; location and address deliberately not used |
| V8.1.4 | L3 | How context is used in decisions | Met | §2 |
| V8.2.1 | L1 | Function-level access only with permission | Met | roles `clinician` and `health-supervisor` in the staff realm; citizens' routes need a citizen token; Cedar on every read (tests) |
| V8.2.2 | L1 | Data-level access (no IDOR) | Met | patient isolation (P7-C6): another patient's code, records, log and notices refused (tests); ids are random UUIDs, checked against the caller |
| V8.2.3 | L2 | Field-level access | Met | only the resource types the consent names; no FHIR writes; the identity check returns two fields |
| V8.2.4 | L3 | Adaptive controls on context | Met, deviation documented | D-2 (§3): time (period, expiry, review window), recency of sign-in (step-up for consents; `prompt=login` and a maximum authentication age for eID links) and device binding (DPoP); location and address not used, as Phase 3 deviation D4 |
| V8.3.1 | L1 | Rules enforced at a trusted layer | Met | the bridge decides; the web app only shows |
| V8.3.2 | L3 | Changes take effect at once | Met, deviation documented | D-3 (§3): a revoked consent is refused at the next request (tests, journey J6); a withdrawn licence is seen within 60 seconds (the source adapter's cache) |
| V8.3.3 | L3 | Decisions on the originating subject | Met | decisions use the clinician's token, consent and licence; the bridge's own Medplum and source credentials are limited to what the bridge needs (P7-C4 access policy) |
| V8.4.1 | L2 | Cross-tenant controls | Met | staff tokens must carry a tenant; the supervising authority is one fixed tenant (`SUPERVISOR_TENANT_ID`); clinicians act only on their own requests and accesses |
| V8.4.2 | L3 | Layered security on administrative interfaces | Partial | the bridge has no administrative interface; the supervision page needs a security key (Phase 3); Medplum's administrator refused (P7-C1) and OpenBao's root token revoked; no device-posture check |

### V9 Self-contained Tokens

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V9.1.1 | L1 | Signature checked before use | Met | `jose` `jwtVerify` for Keycloak tokens, scoped tokens, receipts and eID ID tokens |
| V9.1.2 | L1 | Algorithm allow-list, no none | Met | Keycloak tokens: RS256, PS256, ES256; the bridge's own: ES256 only; eID ID tokens: the realm's algorithms; `none` and HMAC refused |
| V9.1.3 | L1 | Keys from trusted pre-configured sources | Met | JWKS URL per configured issuer (https outside dev and test); the bridge's keys from the health key service; `jku`, `x5u` and embedded keys ignored |
| V9.2.1 | L1 | Validity period checked | Met | `exp` and `nbf` checked with 30 seconds of tolerance; scoped tokens never outlive the consent |
| V9.2.2 | L2 | Token type and purpose checked | Met | Keycloak `typ` must be `Bearer` or `DPoP` (with `cnf.jkt`); scoped tokens `at+jwt`; receipts and checkpoints have their own `typ` |
| V9.2.3 | L2 | Audience checked | Met | Keycloak tokens: `civora-health` only (the core's audience refused, T-48); scoped tokens: the FHIR base; eID: the health client |
| V9.2.4 | L2 | Audience restriction when one key serves several audiences | Met | the health signing key issues scoped tokens (audience: the FHIR base) and signed objects distinguished by `typ` |

### V10 OAuth and OIDC

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V10.1.1 | L2 | Tokens only where needed | Met | health tokens stay in the web app's server-side session, never in the browser or the core (P7-C8); the scoped token goes to the clinic app's server only |
| V10.1.2 | L2 | Accept only values from a flow this client started | Met | eID: state bound to a single-use attempt of the same account, PKCE verifier and nonce kept server-side; the web app checks the attempt in its session |
| V10.2.1 | L2 | CSRF protection on the code flow | Met | state (43 characters), PKCE S256 and nonce; SameSite=Strict session (interstitial for the cross-site return) |
| V10.2.2 | L2 | Mix-up defence | Met | one eID authorization server per deployment; its issuer is checked in the ID token |
| V10.2.3 | L3 | Only required scopes | Met | `scope=openid` for the eID link; the health clients request their own scopes only (Phase 3 checker) |
| V10.3.1 | L2 | Resource server checks the audience | Met | as V9.2.3 |
| V10.3.2 | L2 | Authorisation from delegated claims | Met | `sub`, realm roles, `practitioner_id`, tenant and client checked per route |
| V10.3.3 | L2 | Unique user from iss and sub | Met | the issuer selects the realm; links key on issuer and subject (`health.patient_link`) |
| V10.3.4 | L2 | Authentication strength and recency checked | Met | `auth_time` for consent changes (`step-up-required` with RFC 9470 challenge); eID: `auth_time` within the maximum age and level of assurance substantial or high |
| V10.3.5 | L3 | Sender-constrained access tokens | Met | DPoP required for `civora-health-web`, `civora-clinic` and `civora-mobile` (`DPOP_REQUIRED_CLIENTS`); scoped tokens bound to the clinic token's key; proofs single use (tests) |
| V10.4.1 | L1 | Exact redirect URI allow-list | Met | Keycloak exact URIs for the health clients and the eID client (realm JSON; the harness sets the test origin) |
| V10.4.2 | L1 | Single-use authorization code | Met | Keycloak (Phase 3, N19) |
| V10.4.3 | L1 | Short-lived authorization code | Met | Keycloak realm settings (Phase 3) |
| V10.4.4 | L1 | Only needed grants per client | Met | health clients: code only, no direct grants, no implicit (realm JSON) |
| V10.4.5 | L1 | Refresh token replay (public clients) | Not applicable | the health clients are confidential |
| V10.4.6 | L2 | PKCE required | Met | S256 on the health clients and the eID client |
| V10.4.7 | L2 | Unauthenticated dynamic registration | Met | refused (Phase 3, N22) |
| V10.4.8 | L2 | Absolute refresh-token expiry | Met | Keycloak session maximum (Phase 3) |
| V10.4.9 | L2 | Users can revoke refresh tokens | Met | sessions page (Phase 3) |
| V10.4.10 | L2 | Confidential clients authenticate on the back channel | Met | health clients: `private_key_jwt`; eID client: client secret |
| V10.4.11 | L2 | Only required scopes assigned | Met | realm JSON, Phase 3 checker |
| V10.4.12 | L3 | Only the needed response_mode | Partial | the health clients require PAR, which fixes the request (as Phase 3 doc 14); the bridge's eID client does not (Q7-11) |
| V10.4.13 | L3 | Code grant always with PAR | Partial | `civora-health-web` and `civora-clinic` require PAR; the bridge's eID client does not (the SIMULATED eID; what the real eID supports is open question Q7-11) |
| V10.4.14 | L3 | Only sender-constrained access tokens | Met | the health clients' tokens are DPoP-bound; the bridge's scoped tokens are bound to the same key |
| V10.4.15 | L3 | authorization_details checked for server-side clients | Not applicable | not used |
| V10.4.16 | L3 | Strong client authentication | Partial | health clients: `private_key_jwt`; the bridge's eID client: a client secret (Q7-11) |
| V10.5.1 | L2 | ID token replay (nonce) | Met | nonce kept with the attempt, checked in the ID token (unit test: 14 refusal cases) |
| V10.5.2 | L2 | Unique user from ID token | Met | the eID's `sub`, with the national id as an HMAC digest only |
| V10.5.3 | L2 | Issuer metadata impersonation | Met | no discovery: issuer, token endpoint and keys are configured |
| V10.5.4 | L2 | ID token audience is this client | Met | `aud` and `azp` must be the health eID client (unit test) |
| V10.5.5 | L2 | Back-channel logout safety | Not applicable | no back-channel logout to the bridge |
| V10.6.1 | L2 | OP response modes | Not applicable | the bridge is not an OpenID Provider |
| V10.6.2 | L2 | OP forced-logout protection | Not applicable | as V10.6.1 |
| V10.7.1 | L2 | User consents to each authorization request | Met | the health consent is the patient's explicit act, after a recent sign-in, per clinician and kinds of record |
| V10.7.2 | L2 | Clear consent information | Partial | the consent screen names the clinician, the kinds and the end date, and links the privacy notice; the notice is a draft and the wording has no native-speaker or counsel review (PR-3, PR-4) |
| V10.7.3 | L2 | Review and revoke consents | Met | the patient lists and withdraws consents in one step (journey J6) |

### V11 Cryptography

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V11.1.1 | L2 | Key management policy and life cycle | Met | ADR-012 and record 08 §3 (health OpenBao, Transit keys, rotation); the key ceremony and custodians for a cell are the founder's |
| V11.1.2 | L2 | Cryptographic inventory | Met | §2.4 below |
| V11.1.3 | L3 | Cryptographic discovery | Met | `scripts/check-crypto-inventory.mjs` in CI against `scripts/crypto-inventory.json` (§2.4) |
| V11.1.4 | L3 | Inventory with a post-quantum migration plan | Met | §2.4.1, a proposal with targets, for the security lead's approval |
| V11.2.1 | L2 | Validated implementations | Met | OpenSSL through `node:crypto`, `jose`, OpenBao Transit; no own primitive |
| V11.2.2 | L2 | Crypto agility | Met | keys and versions live in OpenBao; tokens and checkpoints carry `kid`; the code hash carries a key version (`HEALTH_CODE_KEY_VERSION`); sealed fields carry their key version |
| V11.2.3 | L2 | At least 128-bit security | Met | P-256, AES-256-GCM, HMAC-SHA-256, SHA-256; Keycloak RSA keys 2048 bits or more |
| V11.2.4 | L3 | Constant-time operations | Met | `timingSafeEqual` for the gateway secret (on digests); token and HMAC checks in OpenSSL and OpenBao |
| V11.2.5 | L3 | Fail securely | Met | a failed decryption or signature check refuses the request (401, 503); AES-GCM gives no padding oracle |
| V11.3.1 | L1 | No ECB, no weak padding | Met, deviation documented | D-4 (§3): no ECB and no RSA encryption; Keycloak's realm keys sign with RS256 (RSASSA-PKCS1-v1_5) by default, accepted next to PS256 and ES256 |
| V11.3.2 | L1 | Approved ciphers and modes only | Met | AES-256-GCM (OpenBao `aes256-gcm96`; `aes-256-gcm` in dev) |
| V11.3.3 | L2 | Authenticated encryption | Met | GCM; sealed fields bound to their row by associated data |
| V11.3.4 | L3 | Nonces never reused | Met | OpenBao generates a 96-bit random nonce per encryption; in dev 12 random bytes per field |
| V11.3.5 | L3 | Encrypt-then-MAC when combined | Not applicable | only AEAD is used |
| V11.4.1 | L1 | Approved hash functions | Met | SHA-256 (log chain, DPoP thumbprints, digests), HMAC-SHA-256 |
| V11.4.2 | L2 | Password hashing | Not applicable | the bridge stores no password (Keycloak, Phase 3) |
| V11.4.3 | L2 | Collision-resistant hashes for integrity | Met | SHA-256 for the hash chain and checkpoints |
| V11.4.4 | L2 | KDF from passwords | Not applicable | no key is derived from a password |
| V11.5.1 | L2 | CSPRNG for non-guessable values | Met | `randomUUID` and `randomBytes` (ids, state, nonce, PKCE verifier, codes) |
| V11.5.2 | L3 | CSPRNG under load | Met | the operating system's generator through OpenSSL |
| V11.6.1 | L2 | Approved algorithms for keys and signatures | Met | ECDSA P-256 keys generated inside OpenBao; RSA keys by Keycloak |
| V11.6.2 | L3 | Approved key exchange | Met | TLS 1.3 only on the Medplum front and the bridge's listeners; TLS 1.2 and 1.3 with ECDHE elsewhere (V12) |
| V11.7.1 | L3 | Full memory encryption | Gap | no confidential-computing hosts; the provider is not chosen (E-07). Plan in §4 |
| V11.7.2 | L3 | Minimal data in memory, encrypted soon after use | Met | clinical records are never stored, only passed through; free text sealed before it is written |

### V12 Secure Communication

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V12.1.1 | L1 | TLS 1.2 or 1.3 only | Met | the Medplum front and the bridge's listeners: TLS 1.3 only (unit tests; the bridge's also in the cluster check); the edge and load balancer: platform settings (Phase 2, E-07) |
| V12.1.2 | L2 | Recommended cipher suites | Met | Node.js and nginx defaults for TLS 1.3; the edge as Phase 2 |
| V12.1.3 | L2 | mTLS client certificates validated | Met | the bridge's API listener validates the gateway's client certificate: chain to the health CA and `clientAuth` in the TLS handshake, a name from `TLS_CLIENT_NAMES` on each request, TLS 1.3; every refused handshake is logged and counted (`tls.test.ts`, the cluster check; [13](13-tls-gateway-to-bridge.md) §1, §4a) |
| V12.1.4 | L3 | OCSP stapling | Partial | the platform's public edge (Phase 2); internal certificates from the cell CA are short-lived (30 days) instead of revocable |
| V12.1.5 | L3 | Encrypted Client Hello | Gap | not available on the chosen components; to revisit with the load balancer (E-07) |
| V12.2.1 | L1 | TLS for all external connections | Met | the bridge refuses http for every outbound URL outside dev and test; the public side is TLS at the edge |
| V12.2.2 | L1 | Publicly trusted certificates outside | Met | the edge (Phase 2) |
| V12.3.1 | L2 | TLS for every inbound and outbound connection | Met | outbound: TLS for the source, Medplum, OpenBao, Keycloak, the eID and the database (`sslmode=verify-full`, added in this review). Inbound: the API, the metrics and the probes are TLS 1.3 only, required outside dev and test (11 Dec, [13](13-tls-gateway-to-bridge.md)) |
| V12.3.2 | L2 | TLS clients validate certificates | Met | Node.js verifies by default (`NODE_TLS_REJECT_UNAUTHORIZED` never set); the cell CA is mounted |
| V12.3.3 | L2 | TLS between internal services | Met | as V12.3.1; Medplum has its TLS front |
| V12.3.4 | L2 | Trusted internal certificates | Met | cert-manager from the health cell's CA; consumers trust that CA only |
| V12.3.5 | L3 | Strong authentication between services | Partial | the gateway proves itself to the bridge with a client certificate and the gateway header (11 Dec, [13](13-tls-gateway-to-bridge.md)); the bridge authenticates to OpenBao (AppRole), Medplum (client credentials), the source (secret) and the database (password), each over verified TLS but not with a certificate. Plan: §5 |

### V13 Configuration

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V13.1.1 | L2 | Communication needs documented | Met | [03](03-health-bridge-and-health-cluster.md) §1.1, record 08 §5.2 (every allowed flow as a NetworkPolicy) |
| V13.1.2 | L3 | Connection limits documented | Met | §2.5: database pool 10 per replica, statement timeout 10 s; outbound timeouts 5 to 10 s |
| V13.1.3 | L3 | Resource strategy per external system | Met | §2.5 |
| V13.1.4 | L3 | Critical secrets and rotation schedule documented | Met | §2.4 and record 08 §3.2 |
| V13.2.1 | L2 | Service authentication without user sessions | Met | as V12.3.5 |
| V13.2.2 | L2 | Least privilege between components | Met | the bridge's database role cannot bypass row security and owns nothing; its OpenBao policy uses three keys and cannot export; its Medplum client is limited to Consent, AuditEvent and Provenance (P7-C4) |
| V13.2.3 | L2 | No default credentials | Met | P7-C1 (Medplum administrator refused); every secret generated (`health-secrets.sh`) or from OpenBao |
| V13.2.4 | L2 | Outbound allow-list | Met | NetworkPolicies, default deny, per destination (record 08 §5.2) |
| V13.2.5 | L2 | Server-side request allow-list | Met | as V13.2.4 and V1.3.6 |
| V13.2.6 | L3 | Each connection as documented | Met | §2.5, from the code |
| V13.3.1 | L2 | Secrets in a vault | Met | health OpenBao (Transit for keys; KV through External Secrets in a cell); files only in dev and test, refused elsewhere |
| V13.3.2 | L2 | Least-privilege access to secrets | Met | each workload mounts only its own secrets (chart); AppRole policy per key |
| V13.3.3 | L3 | Crypto in an isolated module | Met | signing, field encryption and code hashing happen inside OpenBao Transit (keys never leave it); an HSM behind OpenBao is the cell's (ADR-012) |
| V13.3.4 | L3 | Secrets expire and rotate | Met, deviation D-6 | keys: record 08 §3.2; the bridge's AppRole secret id expires after 90 days; gateway secret, database password and secret id rotated by `infra/scripts/health-rotate-secrets.sh`, whose `check` fails past 90 days; run in the dev cell ([12](12-runbook-gaps-and-asvs-close-out.md) §5) |
| V13.4.1 | L1 | No source-control metadata deployed | Met | the runtime stage of the image copies the build output only (`services/health-bridge/Dockerfile`) |
| V13.4.2 | L2 | No debug modes in production | Met | no debug switch exists; dev-only settings refused outside dev and test (config tests) |
| V13.4.3 | L2 | No directory listings | Met | the bridge serves no files; the gateway serves the bridge's routes only |
| V13.4.4 | L2 | No TRACE | Met | the gateway routes named methods only (404 otherwise); the bridge answers 405 |
| V13.4.5 | L2 | No documentation or monitoring endpoints exposed | Met | metrics on their own port, not routed by the gateway (unit test); the OpenAPI document is not served; `/fhir/R4/metadata` and the public keys are intended |
| V13.4.6 | L3 | No backend version details | Met | no `Server` header from the bridge; the gateway hides its version (cluster check); the build version only on the metrics port |
| V13.4.7 | L3 | Serve only intended file types | Not applicable | the bridge and the gateway serve no files |

### V14 Data Protection

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V14.1.1 | L2 | Sensitive data identified and classified | Met | [06](06-privacy-review.md) §2 (every store, what, protection, who, how long); Tier T0 (Phase 0 §10) |
| V14.1.2 | L2 | Protection requirements per level | Met | Phase 0 §10.1 (T0) and [06](06-privacy-review.md) §2 |
| V14.2.1 | L1 | No sensitive data in URLs | Met, deviation documented | D-5 (§3): FHIR search puts the patient's record id in the query (the FHIR REST convention); it is never logged by the bridge (route names only) or the gateway (no path or query in its access log since this review); nginx's error log keeps the request line of a failed request |
| V14.2.2 | L2 | Not cached in server components | Met | `cache-control: no-store` on every answer; the gateway has no cache plugin |
| V14.2.3 | L2 | Not sent to untrusted parties | Met | no analytics or trackers (CSP `default-src 'none'` on the API; the web app's CSP, Phase 3) |
| V14.2.4 | L2 | Controls per data class implemented | Met | [06](06-privacy-review.md) §2 and §3, with tests |
| V14.2.5 | L3 | Caching only of expected content | Met | nothing is cached |
| V14.2.6 | L3 | Minimum data returned | Met | consents list the clinician and kinds, not the code; the identity check returns a name and a year; the emergency dataset is three kinds |
| V14.2.7 | L3 | Retention and automatic deletion | Gap | no retention period (privacy finding PR-5, open question Q7-9): a counsel item |
| V14.2.8 | L3 | Metadata removed from user files | Not applicable | no files |
| V14.3.1 | L1 | Client storage cleared at sign-out | Met | sign-out (`/auth/logout`) ends the server-side session (and its health tokens) and Keycloak's, deletes the cookie and sends `Clear-Site-Data: "cache", "storage"`; checked in the web journey in each language |
| V14.3.2 | L2 | Anti-caching headers | Met | `no-store` and `pragma: no-cache` from the bridge; the web app's health pages are dynamic and no-store |
| V14.3.3 | L2 | No sensitive data in browser storage | Met | the web app keeps the session id only (Phase 3) |

### V15 Secure Coding and Architecture

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V15.1.1 | L1 | Documented remediation time frames | Partial | CI fails on fixable HIGH and CRITICAL vulnerabilities in the image (Trivy) and Dependabot proposes updates; no written time frame per severity (§4) |
| V15.1.2 | L2 | SBOM | Met | CycloneDX SBOM of the bridge's image on every pull request; Medplum's SBOM verified (record 08 §6) |
| V15.1.3 | L2 | Resource-demanding functions documented | Met | §2.5: FHIR searches (bounded by one patient and one type), the emergency dataset (three searches), log verification (supervisors only) |
| V15.1.4 | L3 | Risky third-party components named | Met | §2.6 |
| V15.1.5 | L3 | Dangerous functionality named | Met | §2.6: break-glass, the eID link, log verification |
| V15.2.1 | L1 | Components within remediation time frames | Met | no fixable HIGH or CRITICAL finding in the image (CI) |
| V15.2.2 | L2 | Availability defences for heavy functions | Met | limits per person and address; timeouts on every outbound call; statement timeout; body limit 16 KiB |
| V15.2.3 | L2 | Only needed functionality in production | Met | simulated source, synthetic links and local keys refused outside dev and test (config tests, chart refusals) |
| V15.2.4 | L3 | Dependencies from expected repositories | Met | `pnpm` lockfile with integrity hashes, `--frozen-lockfile` in CI; images pinned by digest |
| V15.2.5 | L3 | Extra protection around dangerous functionality | Met | break-glass: identity check, justification, notice, review, anomaly rules, limits; eID link: single use, nonce, PKCE, `prompt=login` |
| V15.3.1 | L1 | Only the needed fields returned | Met | answers are built field by field, never a database row (`bridge.ts`) |
| V15.3.2 | L2 | No redirects followed on outbound calls | Met | `redirect: 'error'` on calls to the source, Medplum, OpenBao and the eID token endpoint; `jose` does not follow redirects for key sets (added in this review, unit test) |
| V15.3.3 | L2 | No mass assignment | Met | each field is read by name and checked; unknown fields are ignored and never stored |
| V15.3.4 | L2 | Original client address passed correctly | Partial | the bridge does not use addresses; the gateway limits per address on the connection it sees, which is the load balancer's until the edge passes a trusted forwarded address (E-07) |
| V15.3.5 | L2 | Correct types, strict comparisons | Met | TypeScript `strict`; `===` throughout; `typeof` checks on every input |
| V15.3.6 | L2 | No prototype pollution | Met | parsed JSON is read field by field, never merged into objects; maps and sets for lookups (`Map` in the limiter) |
| V15.3.7 | L2 | No HTTP parameter pollution | Met | one value per allowed search parameter (`get`); unknown parameters refused |
| V15.4.1 | L3 | Safe shared objects | Met | one event-loop thread; database rows locked with `for update` |
| V15.4.2 | L3 | Atomic check and act | Met | checks and changes in one transaction under row locks (grant, identity check, emergency access, link attempt) |
| V15.4.3 | L3 | Consistent locks, no deadlock | Met | one lock per transaction, taken in a fixed order; statement timeout 10 s |
| V15.4.4 | L3 | No starvation | Met | pool of 10 with timeouts; per-person limits |

### V16 Security Logging and Error Handling

| ASVS | Level | Subject (our wording) | Result | Evidence |
|---|---|---|---|---|
| V16.1.1 | L2 | Log inventory | Met | §2.7 |
| V16.2.1 | L2 | When, where, who and what in each entry | Met | access log: time, actor, action, kind, count, purpose, outcome, reason; process log: time, route, method, status, duration, request id |
| V16.2.2 | L2 | Synchronised time, UTC or offset | Met | ISO 8601 UTC in the process log and the gateway's log; `timestamptz` in the database; chrony on every node ([Phase 2 infrastructure plan](../phase-2/16-infrastructure-plan.md)) |
| V16.2.3 | L2 | Logs only to documented places | Met | §2.7 |
| V16.2.4 | L2 | Common, readable format | Met | JSON lines (bridge), a fixed line format (gateway), SQL rows (access log) |
| V16.2.5 | L2 | Logging by protection level | Met | no body, path, query, token or patient id in the process log; no clinical text anywhere (P7-AC3 harness check) |
| V16.3.1 | L2 | Authentication operations logged | Met | Keycloak events (Phase 3); the bridge logs refused tokens as 401 with the route; eID links in the patient's access log (`account-linked`, allowed and refused) |
| V16.3.2 | L2 | Every authorisation decision logged (L3) | Met | every access, refusal, identity look-up and emergency access in the patient's access log, hash-chained (P7-AC2); refusals before a patient is known in the process log |
| V16.3.3 | L2 | Security events and bypass attempts logged | Met | export-like paths and FHIR writes refused and logged against the token's patient; requests around the gateway counted (`not-from-gateway`); anomalies raised |
| V16.3.4 | L2 | Unexpected errors and control failures logged | Met | dependency errors (source, store, key service) and unhandled errors logged with type and request id; metrics and alerts (record 08 §4) |
| V16.4.1 | L2 | No log injection | Met | JSON encoding of every field; the gateway's format has no client-supplied value except the request id, which the bridge accepts only as `[A-Za-z0-9._-]{8,128}` |
| V16.4.2 | L2 | Logs protected and unmodifiable | Met | access log append-only (trigger), written by one function, hash chain with signed checkpoints, verified by the supervisor (P7-C5) |
| V16.4.3 | L2 | Logs sent to a separate system | Partial | the access log is mirrored to the FHIR store as AuditEvents; process logs go to the platform's collector (Phase 2); a log store of the health cluster's own is not built (§4) |
| V16.5.1 | L2 | Generic error messages | Met | problem details with a fixed code, no input echoed, no stack |
| V16.5.2 | L2 | Secure operation when dependencies fail | Met | source down: 502, nothing shown; store down: revocation still works; key service down: 503 (tests) |
| V16.5.3 | L2 | Fail closed | Met | every check throws before work; the catch-all answers 500 and does nothing more |
| V16.5.4 | L3 | Last-resort error handler | Met | the request handler's catch-all; an unhandled rejection ends the process, which the platform restarts |
