# 08 — Phase 9 week 5 design record: an education issuer (a SIMULATED university)

| Field | Value |
|---|---|
| Phase | 9, Social Security and Education ([start record](00-phase-9-start-and-specification-audit.md)) |
| Week | 5 of 8: P9-A2 "wallet issuer profiles for education", P9-DB2 `wallet.issuer_profile`, P9-SEC2 "issuer authentication"; the diploma credential type that weeks 6 and 7 issue and verify |
| Status | **Built on synthetic data. Not accepted.** The university is SIMULATED: no real university is connected (E-01 NOT STARTED) and no real diploma or student's data is processed |
| Decision P9-DEC1 | Taken on 18 Dec 2026: option (a), build all of Phase 9 on a simulated university and simulated funds ([03](03-registers-and-acceptance-record.md) §3.1) |
| Values marked PROPOSED | PV-21 to PV-24 (§6). Defaults to build with, **not decisions**; listed in [03](03-registers-and-acceptance-record.md) §3.2 |
| Texts | The diploma type's name in Arabic, French and English: drafts by the engineering team, not reviewed by native speakers; review requested in [04](04-review-requests.md) §2.10 (not sent) |
| Counsel | Q9-2 (legal value of a diploma, who accredits a university, trust list) and Q9-3 (who issues and revokes at a university) stay open; questions in [04](04-review-requests.md) §1.10 (not sent) |

## 1. What was built

| Item | Where |
|---|---|
| A second kind of issuer, `education`, beside Phase 4's `demo` | migration `1768089600000_wallet-education-issuer.sql` (constraint `issuer_kind`) |
| The education issuer's profile (P9-DB2) | table `wallet.issuer_profile`: the institution (tenant), the key ceremony's date, token serial and number of witnesses, the key's RFC 7638 thumbprint, the batch rules (PV-21, PV-22), `simulated` (always true) and `accreditation_ref` (always empty, §3). Row security; the application reads, never writes |
| Registration from the key ceremony's record | `wallet.register_education_issuer(slug, issuer URL, names, institution, ceremony record)`; `wallet.jwk_thumbprint(jwk)` (RFC 7638 in SQL, checked against Node's) |
| The diploma credential type | `wallet.register_diploma_type(issuer)`: `urn:civora:tn:synthetic:diploma:1`, nine claims, all selectively disclosable (PV-23), valid 3,650 days (PV-24); claims taken from the issuer's batch only (`claim_source` `issuer-batch`) |
| A diploma is never offered on request | `wallet.create_offer` refuses an `issuer-batch` type; so does `Issuance.createOffer` (400 `invalid_request`) |
| Issuer authentication in the database (P9-SEC2, §5.3) | `wallet.issued_credential_view` and `wallet.officer_set_status` limited to `demo` issuers |
| Who may do what for a university (P9-SEC2, §5.1) | Cedar: entities `Issuer`, `DiplomaBatch`, `IssuedDiploma`; actions `diploma:prepare`, `diploma:view`, `diploma:approve`, `diploma:revoke`; rules ED1 to ED4, FED1, FED2 in `packages/policies/policies/education.cedar`; `PolicyEngine.educationDecision` |
| Two staff roles | `diploma-officer` and `diploma-approver` in the `civora-staff` realm (the realm checker passes, its negative controls included) |
| The published profile (P9-A2) | `GET /v1/issuers` and `GET /v1/issuers/{id}` (`IssuersController`): public, cached five minutes, open to any origin, no personal data |
| The university staff's view | `GET /v1/workspace/issuer` (`WorkspaceIssuerController`): the issuer of the caller's institution and what the caller may do, decided by Cedar. Week 6's issuer portal starts here |
| The row checks week 6 runs before signing | `wallet/education.ts`: `diplomaProblems`, `diplomaClaims` (PV-23) |

## 2. The university's key and its registration

A university's signing key is made the way Phase 4 makes the demo issuers' keys: by the key ceremony script `infra/scripts/issuer-key-ceremony.sh` on a PKCS#11 token (SoftHSM 2 in dev and test, ADR-028; the cell's HSM in production, decision Q4-2 open). The key cannot be exported. The script writes a ceremony record with the public key, its thumbprint, a signature over a fresh challenge checked with the exported public key, the operator and at least one witness.

`wallet.register_education_issuer` takes that record and refuses it (SQLSTATE 22023) unless all of the following hold:

- it is a key-ceremony record;
- its test signature was verified;
- it names at least one witness;
- the key is P-256;
- the thumbprint it states is the thumbprint of its key, recomputed in the database;
- an institution is given.

It then records the issuer and its profile in one transaction. A trigger checks the profile again whenever the profile is written: the issuer must be of kind `education`, and the thumbprint must be its key's (23514).

The names of the operator and the witnesses are **not** stored in the cell, only how many witnesses there were. The ceremony record itself, with the names, stays with the ceremony's paperwork (Phase 4 doc 02, step 7).

Only the database owner can register an issuer or a diploma type: both functions are revoked from `PUBLIC` and not granted to the application role. One institution has one education issuer, and one key belongs to one issuer (both unique).

## 3. What anyone may read: the published profile (P9-A2)

`GET /v1/issuers/{id}` returns:

- the issuer's identifier (its slug) and issuer URL;
- its names in Arabic, French and English;
- `simulated: true`;
- its key as a public JWK with the ceremony's thumbprint, date and number of witnesses;
- its credential types with their claims and validity;
- the issuance rules, marked `proposed: true`.

It never returns a private key, a name from the ceremony, the institution's internal identifier, or any student's data.

**No accreditation can be shown.** Who accredits a university, and who keeps the list of issuers a verifier should trust, is open (Q9-2). Until that is answered, the database refuses any accreditation reference (`issuer_profile_no_accreditation_yet`) and any profile that is not simulated (`issuer_profile_simulated_only`). The profile says so in words: *"No accreditation can be shown … This issuer is SIMULATED."*

Lifting either constraint needs a migration, a review, and the answers to Q9-2 and E-01. It cannot be done by an application setting.

Week 7 adds the signed list of trusted issuers that a verifier can keep for offline checks (P9-AC2, Q9-7).

## 4. The diploma (PROPOSED, PV-23, PV-24)

| Claim | Check before signing (`diplomaProblems`) |
|---|---|
| `given_name`, `family_name` | 1 to 100 letters of any script, with spaces, apostrophes, hyphens and dots; never markup or digits |
| `birth_date`, `award_date` | real calendar dates (YYYY-MM-DD); the award not in the future (Tunisia's date) and at least 16 years after birth (`MIN_AGE_AT_AWARD`) |
| `degree_level` | `licence`, `master`, `ingenieur`, `doctorat` (the LMD levels and the engineering degree, as codes) |
| `degree_title`, `field_of_study` | 1 to 200 characters, starting with a letter or a digit |
| `diploma_number` | 4 to 40 capital letters, digits, `/` or `-` |
| `honours` | `passable`, `assez-bien`, `bien`, `tres-bien`, or absent |

Any other field in a row is a problem: no national identity number or other data travels with a diploma. Every claim is selectively disclosable, so an employer can be shown the degree without the birth date.

The diploma is valid for 3,650 days (PV-24), with reminders 90 and 30 days before the end. Whether a diploma should expire at all, or stay verifiable for life, is part of Q9-6 (lasting verifiability) and Q9-2.

These claims, codes and checks are the engineering team's reading of a common Tunisian diploma. They are **not** taken from any official format; that is for a university and counsel (Q9-2).

A diploma is issued **only** from the university's batch (week 6, P9-API2). A person cannot ask for one: `POST /v1/issuers/{id}/credential-offers` answers 400, and `wallet.create_offer` refuses it in the database too. The Phase 4 demo types are offered as before.

## 5. Issuer authentication (P9-SEC2)

### 5.1 Who may act for a university

The university's own staff, in the staff realm, with their institution's tenant:

| Rule | Who | What |
|---|---|---|
| ED1 | `diploma-officer` | prepare a batch for their institution's issuer |
| ED2 | `diploma-officer` or `diploma-approver` | see their institution's issuer and batches |
| ED3 | `diploma-approver` | approve a batch |
| ED4 | `diploma-approver` | revoke a diploma |
| FED1 | anyone | never approve a batch they prepared themselves (second person, PV-21) |
| FED2 | anyone | never act for another institution's issuer, batch or diploma |

The Cedar tests include negative controls: a mistaken permit is caught by a forbid rule, and removing FED1 changes the decision.

The roles are PROPOSED until Q9-3: who issues and who revokes at a university is the university's and the founder's to say.

### 5.2 The service checks

`GET /v1/workspace/issuer` answers as follows:

| Caller | Answer |
|---|---|
| Anyone without a token | 401 |
| A citizen | 403 |
| Staff of an institution that has no education issuer | 404 |
| Staff of the university without a diploma role | 403 |
| Staff of the university with a diploma role | the issuer, and `may` (prepare, view, approve, revoke) |

### 5.3 A finding in Phase 4, fixed

Phase 4's credential officers (role `credential-officer`, limited to `WALLET_OFFICER_TENANT` outside dev and test) could see, suspend, reinstate and revoke **any** issued credential in the cell. With one demo issuer that was enough. With a university in the cell, it would have let the cell's officers revoke a university's diplomas.

`wallet.issued_credential_view` and `wallet.officer_set_status` now act on `demo` issuers' credentials only. For any other issuer they answer "unknown credential", which the API returns as 404 whether the officer is reading or changing.

The database and API tests check both sides: an officer still sees and revokes a demo credential, cannot see or revoke a university's diploma, and the diploma stays valid. A university's own staff revoke its diplomas from week 6 (ED4).

### 5.4 Limits, recorded

- **One diploma type per cell.** `wallet.credential_type.vct` is unique in the cell (Phase 4), and the diploma's vct is fixed. A second university in the same cell needs a vct per issuer, or a uniqueness per issuer. That is not needed for the simulated pilot, so it is not built.
- **One key per university.** Key rotation and an issuer's second key are not built, as for Phase 4's demo issuers.
- **The profile does not prove the university is real.** It proves which key signs for the issuer in this cell and that the key was made at a witnessed ceremony. Whether the institution is a real, accredited university is Q9-2.

## 6. PROPOSED values

| Id | Value | Decides |
|---|---|---|
| PV-21 | A diploma batch is approved by a second member of the university's staff (`diploma-approver`), never by the person who prepared it | Founder, universities (Q9-3) |
| PV-22 | A batch holds at most 2,000 rows, and the database allows no more: at about 250 bytes a row (more with Arabic names), 2,000 rows stay under the gateway's 1 MiB body limit for `/v1` routes (ADR-030) | Founder, universities |
| PV-23 | The diploma's nine claims, the codes for levels and honours, the checks of §4, and a minimum age of 16 at award | Universities, counsel (Q9-2) |
| PV-24 | A diploma is valid 3,650 days, with reminders 90 and 30 days before | Counsel (Q9-2, Q9-6), founder |

## 7. Security notes

- Synthetic data only. The issuer is named and marked SIMULATED, and the database refuses a non-simulated profile.
- The application role reads profiles and computes thumbprints. It cannot register an issuer, a diploma type or a profile.
- Going below this migration is refused while an education issuer exists, so nothing is lost silently. Otherwise the earlier functions and constraints are restored exactly.
- No new cryptographic primitive is added: SHA-256 for the thumbprint, P-256 keys (crypto inventory unchanged: 180 uses, 19 pairs, no weak algorithm).
- The public endpoints carry no personal data and validate the slug before any query.

## 8. Tests

| Test | What it shows |
|---|---|
| `wallet/education.db.test.ts` (7) | Registration from a real ceremony record (SoftHSM); each refusal; uniqueness and the SIMULATED and no-accreditation constraints; the diploma type; the application's rights; issuer authentication (§5.3); going down refused |
| `wallet/education.e2e.test.ts` (4) | Through the HTTP API, keys made by the ceremony script: the published profile; the staff view and each refusal; a diploma refused on request while a demo type is still offered; a credential officer blocked from a diploma (read and revoke) but not from a demo credential |
| `wallet/education.test.ts` (7) | Row checks and their messages, in Latin and Arabic script; the signed claims; the published view; the Cedar decisions, FED1 included |
| `packages/policies` (22, one new) | ED1 to ED4, FED1, FED2 with negative controls |

Local results are in [03](03-registers-and-acceptance-record.md) §1.1.

## 9. Open items

| Item | Owner | Where |
|---|---|---|
| Who accredits a university; the trust list; the legal value of a diploma | Counsel, founder | Q9-2; [04](04-review-requests.md) §1.10 |
| Who issues and revokes at a university; the two roles; second-person approval | Founder, universities | Q9-3; PV-21 |
| The diploma's claims and checks | Universities, counsel | PV-23 |
| Validity, lasting verifiability | Counsel | PV-24; Q9-6 |
| A real university partner | Founder | E-01 (NOT STARTED); the letter in [01](01-university-pilot-proposal.md) is a draft, not sent |
| The diploma type's names in Arabic and French | Native speakers | [04](04-review-requests.md) §2.10 |
| Batch issuance, the issuer portal, AC1 | Engineering | Week 6 |
| Verification online and offline, the employer portal, the trust list | Engineering | Week 7 |
