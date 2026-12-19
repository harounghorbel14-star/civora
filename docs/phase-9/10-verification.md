# 10 — Phase 9 week 7 design record: checking a diploma online and offline, and the employer's page

| Field | Value |
|---|---|
| Phase | 9, Social Security and Education ([start record](00-phase-9-start-and-specification-audit.md)) |
| Week | 7 of 8: P9-API3 `GET /v1/verify/{credentialId}`, P9-F5 verification by QR code or link, P9-D4 the employer verification portal, P9-T3 verification tests, and P9-AC2 shown locally |
| Status | **Built on synthetic data. Not accepted.** The university is SIMULATED (week 5, [08](08-education-issuer.md) §3) and so is every diploma. No real university (E-01 NOT STARTED), employer, graduate or diploma is involved |
| Decision P9-DEC1 | Taken on 18 Dec 2026: option (a), build all of Phase 9 on a simulated university and simulated funds ([03](03-registers-and-acceptance-record.md) §3.1) |
| Values marked PROPOSED | PV-29 to PV-32 (§7). Defaults to build with, **not decisions**; listed in [03](03-registers-and-acceptance-record.md) §3.2 |
| Texts | The diploma page, the public check page and the employer's page in Arabic, French and English (111 texts each): drafts by the engineering team, not reviewed by native speakers; review requested in [04](04-review-requests.md) §2.12 (not sent) |
| Counsel | Q9-4 (on what basis an employer may check) and Q9-7 (how old an offline status list may be) stay open; questions in [04](04-review-requests.md) §1.12 (not sent) |
| Builds on | Week 6's diplomas issued in bulk and collected by the graduate ([09](09-diploma-batches.md)), stacked on [PR #68](https://github.com/harounghorbel14-star/civora/pull/68); Phase 4's OpenID4VCI, OpenID4VP, SD-JWT VC and status lists |

## 1. What was built

| Item | Where |
|---|---|
| Links, checks and copies in the database | Migration `1768262400000_wallet-diploma-verification.sql`: `wallet.diploma_link` (the digest of a link's token, the claims it shows, until when), `wallet.diploma_check` (append-only: each check, for the graduate), `wallet.diploma_copy` (copies bound to a wallet's key). Row security on, no policy, no grant: the application reaches them only through the ten functions of §3 |
| The public check (P9-API3) | `GET /v1/verify/{credentialId}` (`DiplomaCheckController`). `{credentialId}` is the link's token, not the diploma's id (§2.1) |
| The trust list for offline checks | `GET /v1/trust-list` (`DiplomaCheckController`), public, cached five minutes (§2.4) |
| The graduate's side | `POST /v1/wallet/diplomas/{id}:share`, `GET /v1/wallet/diplomas/{id}/links`, `POST /v1/wallet/diploma-links/{id}:stop`, `GET /v1/wallet/diplomas/{id}/checks`, `POST /v1/wallet/diplomas/{id}:present`, `POST /v1/wallet/diplomas/{id}:offer` (`DiplomaSharingController`, citizens only, their own diplomas only) |
| A copy bound to the wallet's key | Phase 4's OpenID4VCI (pre-authorised code with a transaction code, proof of possession). For the diploma type, the credential step issues from the stored diploma: the same claims, the same status entry and the same expiry, signed in the HSM with the university's key, with the wallet's key as `cnf` (`issuance.ts`, `wallet.issue_diploma_copy`) |
| Showing it from a wallet | Phase 4's OpenID4VP: a registered verifier asks, the wallet answers with key binding, the cell checks. A diploma shown this way is now written in the graduate's log with the verifier's registered name (`verification.ts`) |
| Checking offline | `packages/offline-verify`: `parseTrustList`, `verifyOffline`, `statusUsableUntil`. Web Crypto only, so the same code runs in a browser and in Node; no network |
| The web | The diploma page `/{lang}/wallet/diplomas/{id}` (share by a link, the links, a QR code for offline checks, a copy for a wallet app, the log of checks); the public page `/{lang}/verify/{token}`; the employer's page `/{lang}/employer` with its service worker `/employer-sw.js` and the same-origin trust list `/trust-list` |
| The edge | Two public routes in the gateway (ADR-030): GET and HEAD of a link token and of the trust list (§6) |
| Texts | `apps/web/lib/messages-verify.ts` (111 keys in each of ar, fr, en), 7 notices in `lib/notices.ts` |

OpenAPI: 139 paths, 155 operations (week 6: 131 and 147).

## 2. The flows

### 2.1 By a link (online)

1. On the diploma's page the graduate ticks what the link shows (by default the names, level, degree, field and date
   awarded; the date of birth and the diploma's number only if ticked) and how long it works (1, 7, 30 or 90 days;
   30 by default). Only a valid diploma can be shared.
2. The core draws 256 random bits, writes them as 43 base64url characters, and keeps only
   `SHA-256("diploma-link\0" || token)`. The page shows the link and its QR code **once**.
3. Whoever has the link opens `/{lang}/verify/{token}` (the web app asks the core inside the cell), or calls
   `GET /v1/verify/{token}`.
4. The core finds the link by its digest. Unknown, switched-off and expired links all get the same 404. It then checks
   the stored diploma **now**: the issuer's key from the cell's registry, the signature, the type, the expiry and the
   signed status list.
5. The answer: the result (valid, suspended, revoked or expired), when it was checked, the issuer (marked SIMULATED),
   until when the diploma and the link work, and only the chosen claims. An expired diploma shows no claims. A stored
   diploma that no longer verifies, or whose issuer is no longer trusted, answers `invalid` and shows nothing.
6. Each answered check goes in the graduate's log: when, "by a link", the result. Nothing about who opened it.

The specification names the route `GET /v1/verify/{credentialId}`. We read `{credentialId}` as the link's identifier.
A diploma's own id would let anyone who learns it check the diploma for ever, with every claim, and the graduate
could not switch it off. That would break P9-F5's privacy note (unguessable, only what the holder chose, can be
stopped).

### 2.2 By a QR code (offline)

1. On the diploma's page the graduate ticks what the QR code shows. The core returns an SD-JWT presentation of the
   stored diploma with only those disclosures and no key binding (PV-32).
2. The page draws it as a QR code at error-correction level L, which holds up to 2,953 bytes. With six claims it is
   1,629 bytes; if the chosen claims do not fit, the page says so.
3. The employer's page has the trust list from an earlier visit (§2.4). It reads the QR code from a photo (jsQR, in
   the browser) or from text pasted from a scanner. `verifyOffline` then checks it on the device: the issuer and key
   from the trust list, the signature, the type, that every disclosure is referenced by the issuer's signature once,
   the expiry, and the status bit in the kept status list, itself signed by the issuer.
4. The status list is used until its own `exp`, which follows Phase 4's default of 24 hours (Q4-4). After that the
   result is "status unknown", never "valid" (Q9-7).
5. Nothing is sent anywhere, so an offline check **cannot be in the graduate's log** (§6.1).

### 2.3 From a wallet app (online, key-bound)

1. On the diploma's page the graduate asks for a copy for their wallet app. The page shows a Phase 4 offer with a
   transaction code, valid at most 30 minutes; at most 5 open offers per person.
2. The wallet app takes it through OpenID4VCI with proof of possession. The copy has the same claims, status entry and
   expiry as the diploma, and the wallet's key as `cnf`. Revoking or suspending the diploma reaches every copy.
3. A registered verifier (an employer registered in the cell, Phase 4) asks for a presentation through OpenID4VP. The
   wallet answers with key binding to the verifier's nonce; the cell checks it and keeps only the claims asked for.
4. The graduate's log shows the check with the verifier's registered name.

This is the path a replayed QR code cannot take: a key-bound presentation proves the wallet holds the key, for this
verifier and this nonce.

### 2.4 The trust list

`GET /v1/trust-list` returns, as public JSON: the type `civora-trust-list` and version 1, when it was made, the cell,
a note, and for each active education issuer with a diploma type (SIMULATED, all of them) its id, issuer URL, name,
the `simulated` mark, its diploma type, and its public keys (P-256, ES256). It also returns each of those issuers'
status lists as the signed tokens the cell serves at `/v1/status-lists/{id}`. A demo issuer or a suspended issuer is
not on it.

The employer's page keeps it in the browser (`localStorage`, key `civora.trust-list.v1`). Public data only. It shows
the list's date, how many universities, and "revocations known until": the earliest `exp` of the kept status lists.
`parseTrustList` refuses anything but public P-256 keys and issuer URLs over https. The list is not signed as a
whole (§6.1, Q9-2).

## 3. The database

| Function | Who calls it | What it does | Refusals |
|---|---|---|---|
| `create_diploma_link` | The graduate | A link for their own valid diploma: claims among the diploma's own, each once; 1, 7, 30 or 90 days | Outcomes `unknown` (not theirs), `not-valid`, `too-many` (10 open), `bad-claims`; other days 22023 |
| `diploma_links` | The graduate | Their links for one diploma, with the count of checks; never a token | — |
| `stop_diploma_link` | The graduate | Switches off one of their open links | `false` if not theirs or already off |
| `diploma_by_link` | Anyone with a link | The diploma and chosen claims for an open link's digest | Nothing for unknown, switched-off or expired |
| `record_diploma_link_check` | The check | Appends a link check (valid, suspended, revoked, expired) | — |
| `record_diploma_presentation` | The cell's verifier | Appends a wallet check by status entry, with the verifier's id | `false` if no diploma has that entry |
| `diploma_checks` | The graduate | Their log for one diploma, newest first, with the verifier's registered name; at most 200 rows | — |
| `create_diploma_offer` | The graduate | A Phase 4 offer for a copy of their own valid diploma, at most 30 minutes | P0002 not theirs; 55000 not valid; 54000 five open offers |
| `issue_diploma_copy` | OpenID4VCI's credential step | Uses the access token once, records the copy and the wallet key's thumbprint, returns the diploma | 28000 token not usable; 22023 not a diploma offer; 55000 no longer valid |
| `trust_list` | Anyone | The issuers, keys and status lists of §2.4 | — |

Table constraints: a link's token digest is 32 bytes and unique; at most 9 claims; a link expires within 90 days of
being made; a check is either a link check (with its link, no verifier) or a wallet check (with a verifier, no link);
outcomes are only valid, suspended, revoked or expired. Going below this migration is refused while any link, check
or copy exists.

## 4. Who may do what

| Who | May | May not |
|---|---|---|
| The graduate (citizen realm) | Share, list and switch off links; show a QR code; take a copy; read the log, for their own diplomas | Act on another person's diploma (404, the same as an unknown diploma) |
| Anyone with a link (no account) | `GET` the diploma's state and the chosen claims while the link works | List links, learn whether another token exists, or see anything the graduate did not tick |
| An employer with the employer's page (no account) | Check a QR code offline against the trust list | Learn anything the QR code does not carry |
| A registered verifier (Phase 4) | Ask for a presentation from the wallet; see only the claims its registration allows | See claims it did not ask for (dropped, not stored) |
| University staff | Unchanged from week 6: suspend, reinstate or revoke (that reaches links, QR codes and copies) | See the graduate's links or log |

## 5. P9-AC2 and P9-T3: what the tests show

| Case | Online, by link | Online, from a wallet | Offline, by QR code |
|---|---|---|---|
| Valid | e2e 1 | e2e 5 | e2e 2; `offline-verify` 1 |
| Suspended, revoked | e2e 1 | e2e 5 (revoked) | e2e 2; `offline-verify` 2 |
| Expired | e2e 3 | — | e2e 3; `offline-verify` 2 |
| Altered | e2e 4 (a stored diploma that no longer verifies) | Phase 4's verification tests | e2e 2, e2e 4; `offline-verify` 3 (a claim, the signature, a disclosure not signed for, repeated or reserved; a key-bound credential) |
| Unknown | e2e 1: unknown, switched-off and expired links give the same 404 | — | `offline-verify` 4: another issuer, type or key |
| Status too old | — | — | e2e 2; `offline-verify` 2: past its `exp`, missing, another URI or key: status unknown |

**P9-AC2 is not met.** It is built and tested on a SIMULATED university, locally only. Not yet in CI, not yet driven
in Chromium (week 8), and the founder has not judged it. The specification's "the verifier page holds the issuer keys
and status lists fetched beforehand" is shown by e2e 2: the employer's page keeps the trust list, the check runs on
it with no network, and its result matches the cell's for the same diploma.

## 6. Security notes

- **Synthetic data only.** Every issuer on the trust list is SIMULATED, and every page that shows a result says so.
- **Link tokens.** 256 bits from `randomBytes`, base64url. Only the digest is kept, with a domain prefix. The token is
  shown once. Guessing is not a practical attack at 256 bits, and the edge limits each client address anyway.
- **One answer** for unknown, switched-off and expired links (status, code and text), so a probe learns nothing.
- **What a link reveals.** Only the claims the graduate ticked; the date of birth and the diploma number are off by
  default. The answer and the page carry `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and
  `X-Robots-Tag: noindex, nofollow`. The page is `noindex` and rendered on each request.
- **The graduate's log** (PV-30) keeps the time, the channel, the result, and for a wallet check the verifier's id. No
  address, browser or identity of whoever opened a link is kept: the table has no column for one. A check that ends
  `invalid` is not written in the log; the service log keeps the link's id and the reason, never the token.
- **Copies.** A copy carries the diploma's status entry and expiry, so revocation reaches it (e2e 5). The offer's
  transaction code is shown once; at most 5 open offers per person, at most 30 minutes each.
- **The employer's page** checks on the device and sends nothing. The service worker's scope is `/{lang}/employer`.
  It keeps that page (fetched from the network first; the kept copy only when there is no network) and the site's own
  `/_next/static/` files, nothing else: no other page, no answer of the core, no personal data. The CSP adds
  `worker-src 'self'`.
- **The trust list** is public data: keys, types, signed status lists. It is answered with
  `Access-Control-Allow-Origin: *` so other verifiers can read it, and `nosniff`.
- **Body sizes.** The offline checker refuses a presentation above 8 KiB; a clock skew of 60 seconds is allowed.
- **Cryptography.** No new primitive. SHA-256 for link digests; `randomBytes` for tokens; ES256 in the HSM for copies;
  Web Crypto (ECDSA P-256 with SHA-256, and SHA-256 digests) in `offline-verify`. The crypto inventory now covers
  `wallet/diploma-verify.ts` and `packages/offline-verify` (195 uses, 23 pairs, 35 files, no weak algorithm). Its
  OpenBao pattern read `/verify/${token}` as a transit verify; it now needs the transit mount or the word `transit`,
  and still finds all five OpenBao uses.
- **The edge** (ADR-030). `GET` and `HEAD` of `/v1/verify/` followed by a 43-character token, and of
  `/v1/trust-list`, need no user token; each is limited to 60 requests a minute per client address. `POST /v1/verify`
  (Phase 4's OpenID4VP answers), a token of another length and `POST /v1/trust-list` keep the API route and its access
  token. The gateway test checks all of this (section 12, five checks); the whole gateway test passed locally (44
  checks).

### 6.1 Limits, recorded

- **An offline check cannot be logged.** P9-F5 asks that every use of a link or QR code be logged and shown to the
  holder. That holds for links and wallet checks. An offline check never reaches the cell, so it cannot be in the log.
  The diploma page tells the graduate so before they make a QR code (`dipl.offline.notLogged`: the check happens on
  the employer's device and is not in their list of checks). For counsel and the founder (Q9-4).
- **A QR code can be shown again by anyone who sees it.** It is not bound to a key: a photo of it can be presented
  elsewhere, until the diploma expires, with the claims the graduate chose. A key-bound copy shown from a wallet app
  (§2.3) is the answer where that matters. Binding the offline QR code to a key would need the graduate's wallet app
  at the time of the check, which the employer's page cannot verify offline without its own exchange.
- **The token is in the URL path.** The core never logs it, and the page and answer send no referrer. But a
  gateway's or proxy's access log records request paths. The production log pipeline must drop or mask the path after
  `/v1/verify/` and `/{lang}/verify/`. Not done yet: for week 8's security self-review.
- **The trust list is not signed as a whole.** The employer's page gets it from the cell's own origin over TLS. Each
  status list in it is signed by its issuer, but whoever controls the origin could add an issuer. Who keeps the list
  of universities a verifier should trust is Q9-2.
- **Other Phase 4 endpoints are not public at the edge.** OpenID4VCI's metadata, token, nonce and credential steps,
  the status lists, OpenID4VP's request objects and answers, and `GET /v1/issuers` still sit behind the API route's
  access token. The web app reaches them inside the cell, so every journey here works. A wallet app or verifier
  outside the cell would need routes for them. That is Phase 4's edge, recorded for week 8; nothing is changed there
  in week 7.
- **The offline status age** is the status list's own `exp`, 24 hours by default (Q4-4). Whether a university or an
  employer needs another age is Q9-7.
- **One diploma type per cell** (week 5), so the trust list has one type per issuer.

## 7. PROPOSED values

| Id | Value | Decides |
|---|---|---|
| PV-29 | Links: a 256-bit token shown once, only its digest kept; the graduate chooses the claims (the date of birth and the diploma's number off by default); 1, 7, 30 or 90 days, 30 by default; at most 10 open links per diploma; switched off at any time; one 404 for unknown, switched-off and expired links; only a valid diploma can be shared | Founder; counsel (Q9-4) |
| PV-30 | The graduate's log: each link check and each wallet check, with the time, the channel, the result, and the verifier's registered name for a wallet check; nothing about who opened a link; kept until Q9-6 is answered | Founder; counsel (Q9-4, Q9-6) |
| PV-31 | The offline trust list: the cell's active education issuers (SIMULATED), their public keys and diploma type, and their signed status lists; usable until the earliest status list's own `exp` (24 hours, Q4-4), then "status unknown"; not signed as a whole | Founder with universities and employers (Q9-7); counsel (Q9-2) |
| PV-32 | The offline QR code: an SD-JWT presentation of the stored diploma with only the claims the graduate chose, no key binding, at error-correction level L; a copy bound to a wallet's key shares the diploma's status entry and expiry; offers at most 5 open per person, 30 minutes each | Founder; counsel (Q9-2, Q9-4) |

Also recorded, not numbered: the edge limit of 60 requests a minute per address for each public route; the
employer's page keeps the trust list in the browser.

## 8. Tests

| Test | What it shows |
|---|---|
| `wallet/diploma-verify.db.test.ts` (6) | The application reaches the tables only through the functions; links (PV-29): own valid diploma, days, own claims each once, at most 10 open, switched off by the holder only, one answer for unknown, switched-off and expired; the log (PV-30): newest first, the verifier's name, nothing about who opened a link, the holder only; offers and copies: the holder's own valid diploma, the token used once, the diploma's claims, status entry and expiry; the trust list: no demo issuer, no suspended issuer; going down refused while rows exist |
| `wallet/diploma-verify.e2e.test.ts` (5) | Through the HTTP API, with keys made by the ceremony script on SoftHSM 2: links and the one 404 (e2e 1); **P9-AC2**, the employer's page offline with the kept trust list, results matching the cell's, status unknown once the lists are too old (e2e 2); an expired diploma (e2e 3); an altered stored diploma (e2e 4); a key-bound copy taken by the holder library through OpenID4VCI, shown to a registered verifier through OpenID4VP, logged, and reached by revocation (e2e 5) |
| `packages/offline-verify` (4) | Valid, revoked, suspended, expired, status unknown, altered, not trusted (§5) |
| `apps/web/lib/diploma-share.test.ts` (7) | The claims and days a form sends; a token taken only in its exact form; links and checks read from the core (a link check names no one); the QR code up to level L's capacity, decoded back exactly by jsQR; a link's result; notices; every text the pages use present in Arabic, French and English |
| `infra/tests/api-gateway/run.sh`, section 12 (5) | The two public routes, their limit, and that nothing else under those paths opened |

Local results are in [03](03-registers-and-acceptance-record.md) §1.1.

## 9. Open items

| Item | Owner | Where |
|---|---|---|
| On what basis an employer may check; what a link shows and for how long; whether an offline check that cannot be logged is acceptable | Counsel, founder | Q9-4; PV-29, PV-30, PV-32; §6.1 |
| How old an offline status list may be | Founder with universities and employers | Q9-7; PV-31 |
| Who keeps the list of trusted universities; signing the trust list | Counsel, founder | Q9-2; PV-31 |
| How long the log and the links are kept | Counsel | Q9-6; PV-30 |
| The texts in Arabic and French | Native speakers | [04](04-review-requests.md) §2.12 |
| Masking link tokens in access logs; Phase 4's endpoints at the edge | Engineering | Week 8 (§6.1) |
| The employer's journey in Chromium; P9-AC2 in CI; the privacy and security self-review; the acceptance checklist | Engineering, then the founder | Week 8 |
| A real university partner | Founder | E-01 (NOT STARTED) |
