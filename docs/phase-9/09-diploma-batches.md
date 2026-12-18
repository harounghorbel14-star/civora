# 09 — Phase 9 week 6 design record: diplomas issued in bulk, and the issuer portal

| Field | Value |
|---|---|
| Phase | 9, Social Security and Education ([start record](00-phase-9-start-and-specification-audit.md)) |
| Week | 6 of 8: P9-API2 `POST /v1/issuers/{id}/credentials:batch`, P9-F4 diploma issuance in bulk, P9-D3 diploma issuer portal, P9-T2 diploma batch tests, and P9-AC1 measured locally |
| Status | **Built on synthetic data. Not accepted.** The university is SIMULATED (week 5, [08](08-education-issuer.md) §3): no real university is connected (E-01 NOT STARTED), and no real diploma, graduate or student's data is processed |
| Decision P9-DEC1 | Taken on 18 Dec 2026: option (a), build all of Phase 9 on a simulated university and simulated funds ([03](03-registers-and-acceptance-record.md) §3.1) |
| Values marked PROPOSED | PV-25 to PV-28 (§7). Defaults to build with, **not decisions**; listed in [03](03-registers-and-acceptance-record.md) §3.2 |
| Texts | The portal and the wallet's diploma texts in Arabic, French and English: drafts by the engineering team, not reviewed by native speakers; review requested in [04](04-review-requests.md) §2.11 (not sent) |
| Counsel | Q9-2, Q9-3 and Q9-6 stay open; new questions on collection codes, the claims kept, and the lockout in [04](04-review-requests.md) §1.11 (not sent) |
| Builds on | Week 5's education issuer, diploma type, Cedar rules ED1–ED4, FED1, FED2 ([08](08-education-issuer.md)), stacked on [PR #66](https://github.com/harounghorbel14-star/civora/pull/66) |

## 1. What was built

| Item | Where |
|---|---|
| Batches and diplomas in the database | Migration `1768176000000_wallet-diploma-batch.sql`: `wallet.diploma_batch`, `wallet.diploma`, `wallet.diploma_event` (append-only), `wallet.diploma_collection_failure`; row security on, no policy, no grant: the application reaches them only through the functions of §3 |
| The batch endpoint (P9-API2) | `POST /v1/issuers/{id}/credentials:batch` (`DiplomaBatchController`), with an `Idempotency-Key` header |
| The issuer portal's API (P9-D3) | `GET /v1/workspace/issuer/batches`, `GET …/batches/{id}`, `POST …/batches/{id}:approve`, `:reject`, `:new-collection-codes`, `POST …/diplomas/{id}:new-collection-code`, `:suspend`, `:reinstate`, `:revoke` (`DiplomaPortalController`) |
| The graduate's side | `POST /v1/wallet/diplomas:collect`, `GET /v1/wallet/diplomas` (`HeldDiplomasController`, citizens only) |
| Signing | `DiplomaIssuance.approve` (`wallet/diplomas.ts`): one SD-JWT VC per diploma, signed in the HSM with the university's key (`IssuerSigners`, SoftHSM 2 in dev and test), with a status-list entry and an expiry |
| An unbound credential | `@civora/credentials` `issueCredential`: `holderJwk: null` makes a credential without `cnf` (PV-25); `undefined` is still refused, so no caller leaves it out by mistake |
| A body limit for this route only | `src/common/large-json-body.ts`: up to 1 MiB of JSON on the batch route (Nest's default stays 100 kB elsewhere), the same as the gateway's limit for `/v1` (ADR-030) |
| Phase 4's issuance closed to diplomas | `wallet.record_issuance` refuses a type whose claims come from the issuer's batch (22023) |
| The portal in the Workspace | `apps/web/app/[lang]/workspace/issuer/` (the issuer, the batches, one batch), `…/batches/new` (send a CSV file); route handlers `issuer-batches` (the upload), `issuer-codes/[batchId]` (the codes, once), `issuer-template` (an empty CSV file with the columns) |
| The wallet | `apps/web/app/[lang]/wallet/page.tsx`: a "Diplomas" section with the collection form and the graduate's diplomas |
| Texts | `apps/web/lib/messages-diplomas.ts` (107 keys in each of ar, fr, en), 24 notices in `lib/notices.ts` |

OpenAPI: 131 paths, 147 operations (week 5: 119 and 135).

## 2. The flow

1. **Sending.** A diploma officer (ED1) sends the university's rows: a CSV file in the portal, or JSON from the university's own system. The core checks every row with week 5's checks (`diplomaProblems`, PV-23). If any row has a problem, nothing is kept, and the answer lists the problems by row and field (at most 200 rows listed). The database checks again: the institution (FED2), the row count (PV-22, at most 2,000), and diploma numbers given twice in the batch or already issued by this university. Nothing is signed yet.
2. **Sent twice.** The same `Idempotency-Key` with the same rows is the same batch (200). The same key with other rows is refused (409). The key is kept per issuer.
3. **Approval.** A second member of the university's staff (ED3, a `diploma-approver`; FED1, never the person who sent it) opens the batch, reads its rows, and approves or rejects it. This needs a recent sign-in (step-up). The database enforces the second person twice: in `approve_diploma_batch`, and in a table constraint (`diploma_batch_second_person`).
4. **Signing.** On approval, every diploma gets a random free index in the issuer's status list and an expiry (PV-24). The core signs each one and stores it in chunks of 250, with the SHA-256 digest of a new collection code. When none is left to sign, the batch is `issued`. If signing stops part way, approving again resumes it: the diplomas already signed keep their codes.
5. **The codes.** The approver receives the codes once, as a CSV file: row, diploma number, code. The core keeps only their digests. The web app keeps the codes in the approver's server session for at most an hour, never in a URL or a log, and removes them once downloaded. The university gives each graduate their code (PV-26).
6. **Collection.** The graduate signs in to the wallet and enters the code. The diploma becomes theirs and is listed with its claims, its status and the signed credential (an SD-JWT VC with every claim selectively disclosable). Wrong codes are counted per person, and 10 in 24 hours lock collection for a day (PV-27).
7. **Lost codes.** An approver of the institution, other than the person who sent the batch, makes new codes for the diplomas not yet collected: for the whole batch, or for one diploma. The old codes stop working. A collected diploma has no code to replace.
8. **Status.** An approver suspends (`under-review`), reinstates (`review-cleared`) or revokes (`issued-in-error`, `data-changed`, `fraud`) a diploma (ED4, PV-28). The status list's bits change, and so does its version, which the signed status list served at `/v1/status-lists/{id}` carries. Revocation is final. Every change is in `wallet.diploma_event`.
9. **Rejection.** A rejected batch (`errors-in-rows`, `not-ours`, `sent-twice`, `other`) keeps its row count, decision and reason, but its rows are deleted. Nothing is kept of a diploma never issued, and its numbers may be sent again.

## 3. The database

| Function | Does | Refuses |
|---|---|---|
| `prepare_diploma_batch(slug, tenant, actor, key, digest, rows)` | Creates the batch and its rows under an advisory lock per issuer; outcome `created`, `same`, `conflict` or `duplicate` (with the numbers) | Another institution's issuer (42501); more rows than the profile's `max_batch_rows` (22023); an issuer without a diploma type (55000) |
| `approve_diploma_batch(batch, tenant, actor)` | `prepared` → `approved`; status entries and expiries; returns the diplomas still to sign (resumable) | Unknown batch or another institution's (P0002); the person who sent it (42501); a batch already decided (55000) |
| `store_signed_diplomas(batch, actor, items)` | Stores credentials and code digests of diplomas still `signing`; the batch becomes `issued` when none is left | A batch not being issued (55000); items of another batch, or already signed, are not stored or counted |
| `reject_diploma_batch(batch, tenant, actor, reason)` | `prepared` → `rejected`; deletes the rows | As approval |
| `set_diploma_status(diploma, tenant, status, reason, actor)` | Sets the status and the list's bits; returns the list's version | Unknown or another institution's (23503); a reason that does not fit the status (22023); not issued, revoked, or no change (55000) |
| `new_collection_codes(tenant, actor, items)` | New code digests for issued, uncollected diplomas; outcome per item `done`, `unknown`, `collected` | More than 2,000 items (22023) |
| `collect_diploma(person, digest)` | Under an advisory lock per person; outcome `collected`, `already-yours`, `unknown`, `locked` | — (a code collected by someone else answers `unknown`, and is counted) |
| `diplomas_of`, `diploma_batches`, `diploma_batch_one`, `diploma_batch_rows`, `diploma_batch_of` | Reads, each limited to the institution or the holder | — |

Status indexes are drawn at random among the indexes free in both `wallet.issued_credential` and `wallet.diploma`, so a diploma and a Phase 4 credential never share a bit. `record_issuance` checks both tables too.

Constraints keep the states consistent: for example, a `signing` diploma has a status entry and no credential, and a `valid` one has both, a code digest and an issue date. A diploma number is unique per university. The event log's actor is `staff:<uuid>` or `person:<uuid>`. Going below this migration is refused while any batch exists. Otherwise the earlier `record_issuance` is restored exactly.

## 4. Who may do what

| Act | Rule | Checked in |
|---|---|---|
| Send a batch | ED1 (`diploma-officer`), FED2 | Cedar; the database (the issuer of the caller's institution) |
| See batches and rows | ED2 (`diploma-officer` or `diploma-approver`), FED2 | Cedar; every read takes the tenant |
| Approve, reject, new codes | ED3 (`diploma-approver`), FED1 (never the sender), FED2, step-up | Cedar; the database (42501 and a table constraint) |
| Suspend, reinstate, revoke | ED4 (`diploma-approver`), FED2, step-up | Cedar; the database |
| Collect, list one's diplomas | A signed-in citizen, for their own person | The controller (citizens realm); the database (by person) |
| Phase 4's credential officers | Never see or change a diploma ([08](08-education-issuer.md) §5.3) | The database (`demo` issuers only); e2e test 5 |

The roles stay PROPOSED until Q9-3.

## 5. P9-AC1: 1,000 synthetic diplomas in under 10 minutes

The e2e test `P9-AC1` sends 1,000 synthetic diplomas through the HTTP API as a diploma officer. A second member of staff approves them with a fresh sign-in, the core signs all 1,000 in SoftHSM 2 with the university's key, and the test checks that each has a status entry, a stored credential and a code. Measured locally (PostgreSQL 16, SoftHSM 2, one Node process), from the batch being sent to the last diploma stored:

| Run | Time | Limit |
|---|---|---|
| The diploma tests alone | 12.8 s to 13.7 s (several runs) | 600 s |
| Inside the whole core suite (other test files running at the same time) | 18.6 s (signing 18.5 s) | 600 s |

This is a local measurement on synthetic data with a software HSM. It is **not** the acceptance test. A real HSM signs at its own speed (decision Q4-2 open), and the pilot university's own system sends the batch. Week 8 runs AC1 in CI. The founder judges acceptance.

## 6. Security notes

- **Synthetic data only.** The issuer is SIMULATED and its profile says so; the database still refuses a profile that is not simulated, or one with an accreditation (week 5).
- **What is kept.** The rows' claims are kept in `wallet.diploma` beside the signed credential: the university's staff see what they sent, and the graduate's wallet lists it. How long to keep them after collection, or after a university leaves, is Q9-6 ([04](04-review-requests.md) §1.11).
- **Codes.** 100 random bits, written as 20 Crockford base-32 characters in groups of five. Typing is forgiving: spaces, hyphens and case are ignored, O is read as 0, and I and L as 1. Only SHA-256 digests with a domain prefix are kept. A code is shown to one approver once. Guessing is slowed per person (PV-27); at 100 bits it is not the defence anyway. A code collected by someone else answers like an unknown code, so it says nothing about who holds which diploma.
- **No national identity number** or other field travels with a diploma (week 5's checks; "a field that is not a diploma claim").
- **CSV.** The parser follows RFC 4180, with `,` or `;` as separator. Columns are checked against the nine claims. The codes file guards against formula injection: a cell starting with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with `'`.
- **Upload.** A route handler, not a server action (whose limit is 64 kB): same-site posts only (`proxy.ts`), SameSite=Strict session cookie, 1 MiB at most. Refused rows are kept in the session and shown on the page, never put in a URL.
- **Body limit.** Only the batch route takes up to 1 MiB of JSON: `application/json` only (else 415), with the declared or streamed size checked (413), and malformed JSON refused (400). Every other route keeps Nest's 100 kB.
- **Logs** carry the issuer, the batch, counts and timings, never a claim or a code.
- **Cryptography.** No new primitive. SHA-256 for code and batch digests; `randomBytes` for codes; ES256 signatures in the HSM. The crypto inventory now covers `wallet/diplomas.ts` and the portal page's idempotency key (186 uses, 19 pairs, 33 files, no weak algorithm).

### 6.1 Limits, recorded

- **The approver receives every code of the batch.** One person could collect a graduate's diploma with that graduate's code, if they also hold a citizen account and the graduate has not collected it yet. The graduate would then find their code "unknown", and the diploma appears in that person's wallet, in the database and in the event log. Splitting the codes (for example, sending each graduate's code to them directly) needs the graduate's contact details, which a batch does not carry. This is for the founder and the universities (Q9-3).
- **The diploma is not bound to a key** (PV-25). Anyone holding the signed credential can show it. Week 7 is to add a key-bound copy (OID4VCI) with the same status index.
- **One diploma type per cell** (week 5, [08](08-education-issuer.md) §5.4). A second university in the same cell needs a type per issuer.
- **A file near 1 MiB.** The rows sent as JSON are larger than the CSV file. A file close to 1 MiB can pass the web app's check and be refused by the core (413); the portal then says the file is too large. A batch of 2,000 rows of usual length, with Arabic names, is about 0.6 MiB as JSON (0.3 MiB as CSV).
- **The portal shows the rows to the university's own staff**, the claims included. The citizen's names are shown to staff of the institution that issued them, as on the paper register.

## 7. PROPOSED values

| Id | Value | Decides |
|---|---|---|
| PV-25 | A diploma is signed at approval without a holder key (no `cnf`): it is unbound until the graduate takes a key-bound copy (week 7) | Founder; counsel (Q9-2) |
| PV-26 | One-time collection codes: 100 random bits, shown once to the approver, kept as digests; replaced by an approver for diplomas not yet collected, decided like the batch (FED1) | Founder, universities (Q9-3) |
| PV-27 | 10 wrong collection codes per person in 24 hours lock collection for a day; failures kept 24 hours; a code collected by someone else counts as unknown | Founder; counsel (Q9-6) |
| PV-28 | Status reasons: suspend `under-review`; reinstate `review-cleared`; revoke `issued-in-error`, `data-changed` or `fraud`; revocation final. Reject a batch: `errors-in-rows`, `not-ours`, `sent-twice`, `other` | Counsel (Q9-2 question 6), universities |

Also recorded, not numbered: a decision needs a recent sign-in (step-up); a rejected batch's rows are deleted; the 1 MiB limit is for the batch route only.

## 8. Tests

| Test | What it shows |
|---|---|
| `wallet/diplomas.db.test.ts` (7) | The application reaches the tables only through the functions, and cannot issue a diploma through Phase 4's issuance; prepare (idempotency, duplicates, cap, institution); approve and reject by a second person once, status entries for every row; status changes with fitting reasons, revocation final, the list's bits and version; collection, the lock, and new codes only before collection; staff read their institution's batches only; going down refused |
| `wallet/diplomas.e2e.test.ts` (7) | Through the HTTP API, with keys made by the ceremony script: problems listed by row and field; who may send (ED1, FED2); sent twice; FED1; step-up; every diploma signed and verifiable with the issuer's key; collection and the lock; revocation seen in the signed status list; Phase 4's officers never see a diploma; rejection and new codes; **P9-AC1** (§5) |
| `wallet/diplomas.test.ts` (4) | Codes: alphabet, length, normalising, digests; the date in Tunisia |
| `wallet/education.db.test.ts`, `education.e2e.test.ts` (adapted) | `record_issuance` now refuses the diploma type |
| `packages/credentials` (28) | `holderJwk: null` makes a credential without `cnf`; leaving it out is still refused |
| `apps/web/lib/diplomas.test.ts` (6) | The CSV reader (separators, quotes, columns, row cap, formula guard on output), the core's answers to notices, and every text the pages use present in Arabic, French and English |

Local results are in [03](03-registers-and-acceptance-record.md) §1.1.

## 9. Open items

| Item | Owner | Where |
|---|---|---|
| Who issues and revokes at a university; who receives the codes | Founder, universities | Q9-3; PV-21, PV-26; §6.1 |
| How long the claims, events and code digests are kept; lasting verifiability | Counsel | Q9-6; [04](04-review-requests.md) §1.11 |
| Grounds for revocation; telling the graduate | Counsel | Q9-2 question 6; PV-28 |
| The lockout for wrong codes | Founder, counsel | PV-27 |
| The portal's texts in Arabic and French | Native speakers | [04](04-review-requests.md) §2.11 |
| A real university partner | Founder | E-01 (NOT STARTED) |
| Verification online and offline, the employer portal, the key-bound copy, the trust list | Engineering | Week 7 |
| AC1 in CI, the privacy and security self-review, the acceptance checklist | Engineering, then the founder | Week 8 |
