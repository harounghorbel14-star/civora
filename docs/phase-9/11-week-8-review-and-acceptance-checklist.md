# 11 — Phase 9 week 8: diplomas in Chromium, privacy and security self-reviews, traceability, readiness, acceptance checklist

| | |
|---|---|
| Date | 19 December 2026 |
| Week | 8 of 8 ([00](00-phase-9-start-and-specification-audit.md) §5): "P9-AC1 again in CI; privacy review (minors, employers); security self-review; traceability, readiness and the acceptance checklist" |
| Status | **Phase 9 is NOT accepted.** This record prepares the founder's decision; it does not take it. Nothing here is a review by counsel, by native speakers or by an independent security reviewer: the privacy and security reviews below are engineering's own (§4, §5) |
| Data | Synthetic only (ADR-025). The university is SIMULATED (P9-DEC1, option (a)); no real university, graduate, employer, minor, fund or claimant is involved or contacted |
| Changes | A journey in Chromium (`infra/tests/keycloak-realms/diplomas.cjs`, part `diplomas`, its own nightly group); link tokens masked in the edge gateway's access log (`infra/tests/api-gateway/config.yaml`) with a gateway check; one line in the employer's page (it no longer tries to refresh its kept copy when the browser has no network, §2.1); this record and the registers. **No change to the core, the database or any text** |
| Pull request | [#70](https://github.com/harounghorbel14-star/civora/pull/70), merged on 19 December 2026 by the repository owner into #69's branch; [#69](https://github.com/harounghorbel14-star/civora/pull/69) merged into `main` the same day (`8cc59b0`), before its checks had finished; no review recorded on either |

## 1. What week 8 adds

1. **The diplomas journey in Chromium** (§2): the SIMULATED university's issuer portal (P9-D3) and the employer's page
   (P9-D4), driven end to end with real realms, the core with the wallet on (the university's key made on SoftHSM 2 by
   the ceremony script), and the web app deployed twice. It closes the gaps "not driven in Chromium yet" left by weeks 6
   and 7, and shows P9-AC2's offline check in a real browser with the network switched off.
2. **Link tokens kept out of the edge gateway's access log** (§5.2), a limit recorded in week 7
   ([10](10-verification.md) §6.1).
3. **P9-AC1 measured again in CI** (§3), on week 7's head.
4. The privacy review (§4), the security self-review (§5), the finding on Phase 4's endpoints at the edge with a
   proposal that is **not applied** (§6), the traceability matrix (§7), readiness for a pilot (§8) and the acceptance
   checklist (§9).

## 2. The diplomas journey in Chromium

`diplomas.cjs`, run by `infra/tests/keycloak-realms/run.sh` when `PARTS` includes `diplomas` (in the default set, and
in its own group of the nightly realm job). `run.sh` registers the SIMULATED university for this part: its key `0a`
(`sim-university-1`) made on the same SoftHSM token by `infra/scripts/issuer-key-ceremony.sh`, then
`wallet.register_education_issuer` from the ceremony record and `wallet.register_diploma_type`. The university's
institution is its own (`0e5d7c3a-…`), not the test tenant, so the staff of other journeys are not its staff.

| Step | What the browser does | What the checks show | Items |
|---|---|---|---|
| 1 | A diploma officer (staff realm, role `diploma-officer`, a security key) opens the issuer portal and sends a CSV file of two synthetic diplomas | The portal names the SIMULATED university; the file becomes a batch awaiting a second person; **the officer is not offered approval of their own file** (FED1) | P9-D3, F4, SEC2 |
| 2 | A diploma approver (a second person) opens the batch, approves it (a fresh sign-in when the core asks), downloads the codes | Both diplomas signed and valid; the codes file has a header and one code per diploma with its row and number; **a second download finds nothing** (PV-26) | P9-D3, F4, T2, SEC2 |
| 3 | A graduate (citizens realm, password and authenticator app) types a wrong code, then the right one in lower case with spaces | The wrong code is refused; the right one puts the diploma in the wallet; its page says valid, SIMULATED | P9-F4, PV-27 |
| 4 | The graduate makes a link with the defaults; a browser with no session opens it, then an unknown link, then the link in Arabic | The defaults are the names, level, degree, field and date (not the birth date, number or honours); the link is shown once; "valid" with only the chosen claims; `Referrer-Policy: no-referrer`, `no-store`, `noindex`; the unknown link "does not work"; Arabic right to left | P9-F5, API3, T3, PV-29 |
| 5 | The graduate shows a QR code. An independent decoder reads it. The employer's page keeps the trust list; the network is switched off; the page is reloaded; a picture of the QR code is given to it | An SD-JWT presentation with no key binding (PV-32); the service worker controls the page and keeps only the page and the site's static files; **with no network the page opens, reads the picture and says "valid" with the chosen claims only**; whatever the page asked for while checking came from its service worker, on the device | P9-D4, AC2, PV-31 |
| 6 | The approver revokes the collected diploma; the link is opened; the employer's page updates its list and checks the same QR code; the graduate opens the diploma's page | The link says "revoked" beside the chosen claims; the employer's page says "revoked"; **the graduate's log lists each link check, newest first, names no one, and has no offline check**; the diploma can no longer be shared | P9-F4, F5, T3, AC2, PV-28, PV-30 |
| All | axe-core (WCAG 2.2 A and AA) on 12 page states; the console watched for Content Security Policy reports | No violation; no CSP report | — |

### 2.1 What the runs found

Five runs were needed. Four faults were in the test, one in the page:

- the codes file quotes every cell (`csvCell`), and the test read the quotes as part of the code;
- the "photo" was drawn at a fractional scale (960 px for a code of 169 modules): jsQR missed codes of that size. In a
  trial, 2 of 3 sizes failed at a fractional scale and 3 of 3 decoded with whole pixels per module. The test now
  draws whole pixels. **This is also a readiness item** (§8): a code of this size photographed by a real phone is not
  yet tried;
- requests answered by the service worker were counted as reaching a server; the check now tells the two apart;
- the test expected a revoked diploma's link to show no claims, but the design shows the chosen claims beside
  "revoked" (only an expired diploma shows none, [10](10-verification.md) §2.1), so the test was wrong, not the page;
- **the page**: each time it opened, the employer's page refreshed its kept copy of itself and of its static files.
  Opened with no network, that refresh asked the server for the page (a GET with no diploma data, which failed). It
  came from the page starting, not from the check, but it was a request the page had no reason to make: the page now
  skips the refresh when the browser says it has no network (`OfflineVerifier.tsx`). Web unit tests 142/142,
  typecheck and `next build` pass after the change.

The final local result is in §10.

## 3. P9-AC1 in CI

P9-AC1's definition ([00](00-phase-9-start-and-specification-audit.md) §1.1, [09](09-diploma-batches.md) §5): from
the batch being sent to all 1,000 diplomas signed, each with its status entry and collection code; collection by
1,000 people is not counted. On SoftHSM 2, with the SIMULATED university.

| Where | Head | Result (limit 600 s) |
|---|---|---|
| CI, both build jobs | #68, `f785076` (week 6) | 25.4 s and 17.8 s (runs 50363079860, 50363011310) |
| CI, both build jobs | **#69, `16a5608` (week 7)** | **21.3 s and 22.2 s** (runs [50472488807](https://github.com/harounghorbel14-star/civora/actions/runs/50472488807), [50472446003](https://github.com/harounghorbel14-star/civora/actions/runs/50472446003)); whole core suite 586 tests, 586 pass |
| CI, both build jobs | **[#70](https://github.com/harounghorbel14-star/civora/pull/70), `1980789` (week 8)** | **21.8 s and 25.2 s** (runs [50475993158](https://github.com/harounghorbel14-star/civora/actions/runs/50475993158), [50475989295](https://github.com/harounghorbel14-star/civora/actions/runs/50475989295)); whole core suite 586 tests, 586 pass |
| Local, whole suite | week 7 | 17.0 s and 19.1 s |

These are measurements, not a judgement. A production HSM's signing rate is unknown (Q4-2), and no real university
has sent a real file (E-01).

## 4. Privacy review: minors and employers (engineering's own)

### 4.1 Minors

The core keeps no date of birth for an account. A diploma carries `birth_date`, and PV-23 allows a diploma awarded
at 16, so a graduate can be 16 or 17.

| Id | Finding | State |
|---|---|---|
| M1 | **A graduate aged 16 or 17 collects, shares by link and shows a QR code of their diploma alone.** A parental or guardianship mandate (week 4) covers `cases`, `documents`, `appointments`, `payments` and `benefits` (`MANDATE_DOMAINS`), not the wallet: a parent neither sees nor acts on a minor's diplomas, and is not asked before a link is made. Whether a minor may share their own diploma, and whether a parent must or may take part, is for counsel (Q9-1). Options, none built: (a) as built; (b) no link or QR code before 18, using the diploma's own birth date; (c) a `wallet` mandate domain so that a parent can see and stop links | **Open**: asked in [04](04-review-requests.md) §1.13. No real minor's data may be processed (synthetic only) |
| M2 | The birth date is off by default in links and QR codes (PV-29); shown in Chromium (step 4): an employer sees it only if the graduate ticks it | As built |
| M3 | A minor's collection code reaches them through the university: the approver downloads every code ([09](09-diploma-batches.md) §6.1) | As built; Q9-3 |
| M4 | A mandate for a minor keeps a keyed digest of the document number and the date of majority only (PV-18), recorded at a counter | As built (week 4); Q9-1 |

### 4.2 Employers and anyone who checks

| Id | Finding | State |
|---|---|---|
| E1 | What a checker receives by link: the result now, the issuer marked SIMULATED, and only the chosen claims; for a revoked or suspended diploma the same claims beside the status; for an expired one none. Shown in Chromium (steps 4 and 6) | As built (PV-29) |
| E2 | What CIVORA keeps about a checker: the core writes the time, the channel and the result in the graduate's log, and nothing about who opened the link (no address, browser or name); shown in Chromium (step 6). A registered verifier's name is kept for a wallet check (PV-30) | As built |
| E3 | **The edge gateway's access line keeps the checker's IP address**, the time, the masked path and the status (§5.2), like every other request through the gateway. No Phase 9 rule governs how long. Whether that is acceptable for diploma checks, and for how long, belongs with Q9-4 and Q9-6 | **Open**: asked in [04](04-review-requests.md) §1.13 |
| E4 | The employer's device keeps the trust list only (public keys, types, signed status lists: no personal data) in `localStorage`; the presentation and the result are held in the page's memory, not stored; the service worker keeps the page and `/_next/static/` files only (shown in Chromium, step 5) | As built (PV-31) |
| E5 | The check page sends no referrer, is not stored by caches and not indexed (shown in Chromium, step 4); 60 link checks a minute per address at the edge | As built |
| E6 | A link stays in the checker's browser history: whoever uses that browser can reopen it until it expires or the graduate switches it off (1 to 90 days, PV-29). Inherent in links | Recorded |

### 4.3 Graduates

- Every link check is in the log, newest first; an offline check is not, and the graduate is told so before making a
  QR code (`dipl.offline.notLogged`; [10](10-verification.md) §6.1). Shown in Chromium (step 6).
- A QR code can be shown again by whoever photographs it (PV-32); a key-bound copy from a wallet app is the answer
  where that matters ([10](10-verification.md) §2.3).

## 5. Security self-review (engineering's own, not independent)

### 5.1 Threats and controls, weeks 5 to 8

| Threat | Control | Evidence | What remains |
|---|---|---|---|
| A forged or altered diploma | The university's key made in a witnessed ceremony on the HSM, thumbprint published; every check verifies the signature, type, expiry and signed status now (link) or on the device (offline) | e2e 5 (an altered stored diploma: `invalid` by link and offline); `packages/offline-verify` | The trust list is not signed as a whole; whoever controls the cell's origin could add an issuer (Q9-2) |
| One person issuing or revoking alone; a stolen staff password | Security keys for the university's staff; a second person approves (FED1, also a table constraint); a fresh sign-in for each decision; every read and change limited to the institution (FED2) | Chromium steps 1–2; `diplomas.db.test.ts`, `diplomas.e2e.test.ts`; policies 22/22 | Roles PROPOSED (Q9-3); one approver receives every code ([09](09-diploma-batches.md) §6.1) |
| Guessing a link | 256-bit token, only its digest kept, one 404 for unknown, switched-off and expired | e2e 1; DB tests | — |
| Guessing a collection code | 100 random bits; 10 wrong codes a day per person (PV-27) | Chromium step 3; DB and e2e tests | — |
| A link token leaking through logs | The core logs no request line; traces keep route templates only (`tracing.ts` allow-list); **the edge access log masks the token (week 8, §5.2)** | Gateway check 12 (new); a trial with APISIX 3.19.0 | **nginx's own error line contains the request line with the token when the core cannot be reached** (shown in the trial). No setting formats it. Gateway error logs need the same access control and retention as access logs; the graduate can switch a link off |
| A link token leaking through a referrer, a cache or a search engine | `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow` | Chromium step 4 | — |
| An offline QR code replayed by someone else | Unbound by design (PV-32); claims limited to the graduate's choice; a key-bound copy from a wallet app | e2e 2; [10](10-verification.md) §6.1 | Q9-4 |
| A revoked diploma accepted offline | Signed status lists with their own `exp` (24 h); after that "status unknown", never "valid" | e2e 2; Chromium step 6 (revoked after a refresh) | Up to 24 h of stale status offline (Q9-7) |
| The service worker keeping personal data, or reaching beyond its page | Scope `/{lang}/employer`; keeps the page and `/_next/static/` only; network first for the page | Chromium step 5 | — |
| Script injection | CSP with a nonce and `strict-dynamic`, `worker-src 'self'`; problem answers as `application/problem+json` with `nosniff` | No CSP report on 12 page states in Chromium; CodeQL alert 37 traced ([03](03-registers-and-acceptance-record.md) §4) | Alert 37 open for the founder |
| Flooding | 60 link checks and trust-list reads a minute per address at the edge; 1 MiB bodies; 2,000 rows a batch (PV-22) | Gateway check 12 | — |
| Escalation inside the database | Row security on with no policies; writes only through SECURITY DEFINER functions; the application role cannot bypass row security | DB tests of weeks 5–7 | — |
| Supply chain | `jsqr` 1.4.0 pinned in the lockfile (web app, QR package); no other new dependency in weeks 5–8 | `pnpm-lock.yaml` | Medplum S7-14 is not Phase 9's |

### 5.2 The change: link tokens out of the edge access log

APISIX's default access line holds the request line, the upstream URI, the referrer and the user agent, so a link's
token was written twice. `infra/tests/api-gateway/config.yaml` (the edge's data-plane settings, the same in the
cells) now sets:

- an nginx `map` that writes `/v1/verify/{token}` for `/v1/verify/` followed by 43 token characters, and
  `/{lang}/verify/{token}` for the web app's page should it be routed through this gateway;
- an access line with the address, time, method, masked path, status, sizes, times and request id, and no query
  string, referrer, user agent or upstream URI.

A new gateway check (section 12) reads the gateway's access log after the link checks and requires the masked path
and no token. A trial with APISIX 3.19.0 showed both masks and a path of another shape written as before.

What it does not cover: when the core cannot be reached, nginx writes an error line that holds the whole request
line, token included, and no setting formats that line (the same trial showed it). Until the cell's gateway error logs
are kept under the access log's controls, a link whose check failed that way should be treated as seen by whoever
reads those logs (§5.1, §8, §11).

## 6. Phase 4's endpoints at the edge: finding and proposal (PROPOSED, not applied)

**Finding.** The core serves these Phase 4 routes without a user token, but the edge gateway either does not route
them (`/.well-known/…`) or puts them behind the Keycloak access token of the `/v1/*` route. The web app reaches them
inside the cell, so every journey works. A wallet app or a verifier outside the cell cannot reach them.

| Route (core) | Who needs it from outside | Proposed at the edge |
|---|---|---|
| `GET /.well-known/openid-credential-issuer/issuers/{slug}`, `…/jwt-vc-issuer/…`, `…/oauth-authorization-server/…` | Wallet apps, verifiers | GET and HEAD only, no token, per-address limit |
| `POST /v1/oid4vci/token`, `/nonce`, `/credential` | Wallet apps (pre-authorized code, transaction code, DPoP) | POST only, no Keycloak token (the core checks its own), small bodies, per-address limit |
| `GET /v1/status-lists/{id}` | Verifiers, wallet apps | GET and HEAD only, no token, cacheable |
| `GET /v1/oid4vp/verifiers/{clientId}`, `GET /v1/oid4vp/requests/{id}/object`, `POST /v1/oid4vp/responses` | Wallet apps answering a registered verifier | Exact methods, no token, per-address limit |
| `GET /v1/issuers`, `GET /v1/issuers/{id}` | Anyone checking a university's profile | GET and HEAD only, no token |
| `POST /v1/issuers/{slug}/credential-offers`, `POST /v1/oid4vp/requests`, `GET /v1/oid4vp/requests/{id}`, `GET /v1/oid4vp/log`, `POST /v1/verify` | Signed-in people and staff | Unchanged: behind the access token |

Opening these widens the public surface of the cell and is part of Phase 4's own acceptance, so **it waits for the
founder's decision**. Nothing at the edge was changed for it.

## 7. Traceability matrix

Each item of the original specification ([00](00-phase-9-start-and-specification-audit.md) §1.1) to its design
record, code, tests and state. "Built" never means accepted.

| Id | Design | Code | Tests | State |
|---|---|---|---|---|
| P9-O1 | [02](02-claim-status-design.md) | `integrations` (StatusFeed port, SIMULATED fund) | contract 7; adapter; e2e | Built, merged |
| P9-O2 | [08](08-education-issuer.md), [09](09-diploma-batches.md), [10](10-verification.md) | `wallet` (education issuer, diplomas, verification) | DB, e2e, unit; Chromium `diplomas` | Built, on `main` (no review recorded) |
| P9-D1 | [02](02-claim-status-design.md) §2, [05](05-claim-changes-and-notifications.md) §3 | `ports/status-feed.ts`, `simulated-fund.adapter.ts` | contract 7; callbacks e2e | Built, merged |
| P9-D2 | [05](05-claim-changes-and-notifications.md) §6, [06](06-counter-mandate-and-j3.md) §4 | `apps/web/app/[lang]/benefits/` | web unit; Chromium `j3` | Built, merged |
| P9-D3 | [09](09-diploma-batches.md) §1–§2 | `apps/web/app/[lang]/workspace/issuer/`, `issuer-batches`, `issuer-codes` | web unit 6; **Chromium `diplomas` steps 1–2, 6** | Built, on `main` (no review recorded) |
| P9-D4 | [10](10-verification.md) §2.2, §2.4 | `apps/web/app/[lang]/employer/`, `employer-sw.js`, `trust-list` | offline 4; web 7; e2e 2; **Chromium `diplomas` steps 5–6** | Built, on `main` (no review recorded) |
| P9-A1 | [02](02-claim-status-design.md) §2 | `integrations` inbound port | contract | Built, merged |
| P9-A2 | [08](08-education-issuer.md) §1–§3 | `education.ts`, `issuers.controller.ts` | DB 7, e2e 4, unit 7 | Built, on `main` (no review recorded) |
| P9-F1 | [05](05-claim-changes-and-notifications.md) §2 | `integrations.status_change` | DB 9; e2e 9–13 | Built, merged |
| P9-F2 | [05](05-claim-changes-and-notifications.md) §4 | `planner.ts`, templates | planner; e2e 10 | Built, merged |
| P9-F3 | [05](05-claim-changes-and-notifications.md) §6 | `mandate-authority.ts` | DB 9–11; e2e 5–7, 9; Chromium `j3` | Built, merged |
| P9-F4 | [09](09-diploma-batches.md) | `wallet/diplomas.ts`, `diplomas.controller.ts` | DB 7, e2e 7, unit 4; **Chromium `diplomas`** | Built, on `main` (no review recorded) |
| P9-F5 | [10](10-verification.md) §2.1–§2.2 | `wallet/diploma-verify.ts`, the diploma page | DB 6, e2e 5; **Chromium `diplomas` steps 4–6** | Built, on `main` (no review recorded) |
| P9-DB1 | [02](02-claim-status-design.md) | migration `1767744000000` | DB 1–8 | Built, merged |
| P9-DB2 | [08](08-education-issuer.md) §3 | migration `1768089600000` | DB 7 | Built, on `main` (no review recorded) |
| P9-DB3 | [06](06-counter-mandate-and-j3.md) §3 | TN pack case types | `case-types.test.ts` | Built, merged |
| P9-API1 | [02](02-claim-status-design.md) §5 | `benefits.controller.ts` | e2e 1–13 | Built, merged |
| P9-API2 | [09](09-diploma-batches.md) §1 | `POST /v1/issuers/{id}/credentials:batch` | e2e 1–3 | Built, on `main` (no review recorded) |
| P9-API3 | [10](10-verification.md) §2.1 | `GET /v1/verify/{credentialId}`, edge route | e2e 1, 3, 4; gateway 12; **Chromium step 4** | Built, on `main` (no review recorded) |
| P9-SEC1 | [07](07-minor-mandate-and-counter-revocation.md) §2; §4.1 here | `minor-mandate.ts`, `counter-revocation.ts` | unit 10, DB 12; Chromium `j3` steps 5–6 | Built on PROPOSED defaults, merged; Q9-1 |
| P9-SEC2 | [08](08-education-issuer.md) §5, [09](09-diploma-batches.md) §4; §5.1 here | `education.cedar`, realm roles | policies 22/22; DB, e2e; **Chromium steps 1–2** | Built, on `main` (no review recorded); Q9-3 |
| P9-T1 | [06](06-counter-mandate-and-j3.md) §4, [07](07-minor-mandate-and-counter-revocation.md) §4 | `j3.cjs` | nightly group `j3` | Built, merged |
| P9-T2 | [09](09-diploma-batches.md) §8 | batch tests | DB 7, e2e 7, unit 4, web 6; **Chromium** | Built, on `main` (no review recorded) |
| P9-T3 | [10](10-verification.md) §5 | verification tests | DB 6, e2e 5, offline 4, web 7; **Chromium** | Built, on `main` (no review recorded) |
| P9-AC1 | [09](09-diploma-batches.md) §5; §3 here | — | e2e `P9-AC1` in CI | Measured; not judged |
| P9-AC2 | [10](10-verification.md) §5; §2 here | — | e2e 2; **Chromium step 5 with no network** | Shown; not judged |
| P9-DEP, P9-TIME, P9-RISK, P9-BUD | [00](00-phase-9-start-and-specification-audit.md) §1.1, §2, §5 | — | — | Recorded; E-01 NOT STARTED |

## 8. Readiness for a pilot

What must be true before a real university, graduate, employer or fund is involved. None of it is done by code.

| Item | Owner | State |
|---|---|---|
| A university partner (E-01); the letter in [01](01-university-pilot-proposal.md) | Founder | NOT STARTED; draft not sent |
| A fund (S-01 to S-03) | Founder | NOT STARTED |
| Counsel's answers: Q9-1 to Q9-9, including §1.13 of [04](04-review-requests.md) | Counsel | Not sent |
| The founder's answers on PV-1 to PV-32 | Founder | Pending |
| Native speakers' review of every Phase 9 text (111 texts in week 7 alone) | Native speakers | Not sent; week 8 adds no text |
| Who keeps the list of universities to trust, and a signed trust list (Q9-2) | Founder, counsel | Open |
| The production HSM's signing rate (Q4-2) | Operations | Unknown |
| A trial of the employer's page with real phones photographing a printed and an on-screen QR code (§2.1) | Engineering, with a pilot employer | Not done |
| The edge masking (§5.2) applied to the cell's gateway; gateway error logs kept with access-log controls | Operations | Reference configuration done; cells not deployed |
| Phase 4's endpoints at the edge (§6) | Founder | Proposed, not applied |
| An independent security review before real diplomas | Founder | Recommended here; not requested |
| Human code review of Phase 9 as it is on `main` (#60 to #70 were merged with no review recorded); branch protection on `main` | People | Pending |

## 9. Acceptance checklist (for the founder)

The founder judges each line. A tick from engineering means only that the evidence exists.

| Criterion (original specification) | Evidence to look at | Engineering's note |
|---|---|---|
| A university can issue 1,000 synthetic diplomas in < 10 minutes | §3; [09](09-diploma-batches.md) §5; CI runs on #68, #69 and #70 | Measured at 17.8 to 25.4 s in CI on SoftHSM 2 with a SIMULATED university. Definition of what is timed PROPOSED |
| Verification works offline/online | §2 (steps 4–6); [10](10-verification.md) §5; e2e 2 | Online by link and wallet app; offline in Chromium with no network; revoked shown after a list refresh. Q9-4 and Q9-7 open |
| Testing: E2E J3; diploma batch tests; verification tests | §7; nightly groups `j3` and `diplomas` | All three exist; J3's agent SMS, voice updates and revocation by phone not built ([06](06-counter-mandate-and-j3.md) §4) |
| Security: minors' data protections (parental mandate); issuer authentication | §4.1, §5.1; [07](07-minor-mandate-and-counter-revocation.md); [08](08-education-issuer.md) §5 | The parental mandate rests on PROPOSED defaults and cannot be judged before Q9-1; M1 is new and open; issuer authentication built, roles PROPOSED (Q9-3) |
| Deliverables P9-D1 to P9-D4 | §7 | Built and on `main`; none reviewed or accepted |
| Human reviews ([03](03-registers-and-acceptance-record.md) §4) | Review register | All pending |
| Every required check green on the head that is merged | CI on that head | The Medplum check fails on every head (S7-14, inherited, not waived) |

## 10. Tests run for week 8

| What | Result |
|---|---|
| `diplomas` part in Chromium (local Docker: Keycloak 26.8.1, PostgreSQL 16, SoftHSM 2, both web deployments) | **52 checks, 52 passed** (run five; the journey 104 s). Runs one to four failed for the reasons in §2.1 |
| The gateway test in Docker, with section 12's new check | **45 checks, 45 passed**, the masking check included |
| The web app (one line changed in the employer's page) | Type check clean; 142 of 142 unit tests; production build |
| CI on #70's merged head `1980789` | 43 check runs: 41 passed; the Medplum image check failed twice (S7-14, inherited). The diplomas group 52 checks passed in Chromium; the gateway test passed; core 586 of 586; P9-AC1 21.8 s and 25.2 s. The first head `bbe5f75` failed the diplomas group for want of SoftHSM 2 on the runner, fixed in `1980789` ([03](03-registers-and-acceptance-record.md) §1.1) |
| APISIX 3.19.0 trial of the masked access line | Both masks written, no token in the access log; the error line on an unreachable upstream holds the token (§5.2) |
| QR picture trial (fractional versus whole-pixel scale) | Fractional: 2 of 3 sizes not decoded; whole pixels: 3 of 3 decoded (§2.1) |

## 11. Open items

| Item | Owner | Where |
|---|---|---|
| M1: a minor sharing their own diploma | Counsel | §4.1; Q9-1; [04](04-review-requests.md) §1.13 |
| E3: the gateway's access line keeps the checker's address | Counsel, founder | §4.2; Q9-4, Q9-6 |
| The token in nginx's error line when the core is unreachable | Operations | §5.2 |
| Phase 4's endpoints at the edge | Founder | §6 |
| A real-phone trial of the QR code | Engineering, pilot | §8 |
| An independent security review | Founder | §8 |
| Every earlier open question and PROPOSED value | Founder, counsel | [03](03-registers-and-acceptance-record.md) §3 |
