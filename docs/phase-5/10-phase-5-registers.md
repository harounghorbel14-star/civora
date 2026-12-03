# 10 — Phase 5 registers: tasks, blockers and decisions, test and CI evidence

| | |
|---|---|
| Kept since | 3 Dec 2026 (replaces the lists scattered in docs 00–07; doc 00 §5 keeps the completion estimate) |
| Rule | An estimate is an engineering estimate, never a formal acceptance. Each "done" names its evidence: a commit, a test, a CI run or a verified document |

## 1. Task register

Phase 5 items as the original specification states them (Phase 0 §19; doc 00 §1). The roadmap, its 16 phases and their
acceptance criteria are unchanged.

| Item | Status | Evidence | What is left |
|---|---|---|---|
| D1 catalogue data model | done | migrations-public `1765238400000`; `catalogue.db.test.ts` | — |
| D2 editorial back office, four-eyes | done; **approval now needs the approver's attestation of the human review and the legal verification** | doc 07; the editors' journey in Chromium, 31 checks (local, 30 Nov); PR #33 merged after 29 checks on its head 5bda63e (3 Dec); the attestation: migration `1765756800000`, enforced in the database, the API and the approve form, tested (doc 12 §4) | the team itself (B-03) |
| D3 public pages (SEO) | done | docs 02, 06; PR #32 merged after all 29 checks | a staging cell to deploy to (hosting provider) |
| D4 search | done | doc 03 | — |
| D5 ≥ 60 procedures with citations | **26 drafted of 60; 4 blocked** | `content/tn/curation/finance.json` (15), `justice.json` (8), `douane.json`, `sonede.json`, `inai.json` (1 each); doc 09; `curation.test.ts`; the curated drafts load through the API in `catalogue.e2e.test.ts` | 34 procedures (30 on hosts the environment cannot read, B-02); the requests of doc 11; then review, approval and publication by the content team (B-03) |
| A1 pg-public | done | doc 01 §8 | — |
| A2 static generation | done | docs 02, 06 | — |
| A3 search with Arabic normalisation | done | doc 03 | — |
| F1 service pages | done | doc 02 §3 | — |
| F2 office locator | built; **19 offices curated** (Tunis tax offices) | doc 02; the offices API; `finance.json` `offices`; loaded through the API in `catalogue.e2e.test.ts`; commit 6b9d27d | the courts, the other institutions and governorates (their directories are unreachable or unread) |
| F3 change history | done | doc 02 | — |
| F4 report an error | done | docs 03, 04 §5, 07 | — |
| DB1–DB6, API1–API4 | done | doc 01 | — |
| SEC1 editorial RBAC | done; every change is attributable, and each approval carries the approver's attestation | doc 07 §7; migrations `1765670400000`, `1765756800000`; doc 12 | — |
| SEC2 signed content versions | done | doc 01 | — |
| SEC3 integrity monitoring | done | doc 04 | — |
| T1 content QA | done; also run on every curated draft | doc 05 §1; `curation.test.ts` | — |
| T2 link checking | done | doc 05 §2 | — |
| T3 accessibility | automated audit done | doc 05 §3 | a review with assistive-technology users (B-06) |
| T4 translation review | not started | — | native legal-language editors (B-05) |
| AC1 60 procedures, 100 % citation coverage | not met | 26 drafts, 100 % cited, none approved or published | D5, then publication |
| AC2 median last-verified age < 90 days | not met | the drafts were verified on 3 Dec 2026; none published | publication |

## 2. Blocker and decision register

| ID | Blocker or decision | Blocks | Owner | Since | Status and next step |
|---|---|---|---|---|---|
| B-01 | Opening pull requests from the build session was refused by the session's permission check, twice | Merging D2, D5 drafts, SEC1 audit | Founder | 30 Nov | **Resolved 3 Dec:** the founder asked for the PR. PR #33 was opened and merged after all 29 checks passed on its head |
| B-02 | Official hosts not readable from the build environment. After the founder approved adding them to the environment (3 Dec), douane, sonede and inai could be read. The rest fail in four ways. **Reset the connection** in the TLS handshake: iort, cnss, cnam, attt, steg, domainetat, social.tn, emploi.nat.tn; finances.gov.tn too on a later try. **Incomplete certificate chain:** interieur and its portal, b3, cnrps, cpf, mes.tn, data.gov.tn. Fetching the missing intermediate from crt.sectigo.com was **refused by the session's permission check**: not retried, and TLS verification is not bypassed. **HTTP 503:** legislation.tn. **The proxy refuses:** service.gov.tn | 30 of the 34 remaining procedures; the JORT texts | Environment, institutions | 3 Dec | Read the pages in a browser or from Tunisia; or file the requests of doc 11 |
| B-03 | **Content team (Q5-1)**: two people to approve each procedure (four-eyes, signed), at least one with legal training | Publication; AC1, AC2 | Founder | 27 Nov | Roles, workflow, attestation checklist and service levels written ([12](12-review-team-workflow.md)). Name two editors and two approvers |
| B-04 | **Dalil licence (X-04, Q5-2)** | Reuse of the Presidency's procedure content beyond manual curation | Founder, Presidency of Government | 27 Nov | Licence request; until then, manual curation from official public pages, no bulk copy |
| B-05 | **Translation review (T4)**: native legal-language editors for Arabic and French | T4; every draft keeps `translation_review = pending` | Founder | 27 Nov | Engage reviewers |
| B-06 | **Accessibility review with assistive-technology users (T3)** | T3 | Founder | 28 Nov | Organise the sessions (Phase 1 usability kit) |
| B-07 | **Traffic fines: the French and Arabic pages of the Ministry of Finance disagree** (TN-FIN-B01) | That procedure | Ministry of Finance | 3 Dec | Ask the ministry which version is current; nothing published meanwhile |
| B-08 | **Vehicle stickers: the amounts table is headed 2010** (TN-FIN-B02) | That procedure | — | 3 Dec | Read the finance law in force (JORT, B-02) |
| B-09 | **Ministry of Justice guides are dated 2008–2012** | The 8 Justice drafts (TN-JUS-001..008). Two guides are superseded by later laws and blocked (nationality, Law 2010-55; commercial register, Law 2018-52) | Ministry of Justice | 3 Dec | Confirm that the requirements are still current before approval; each draft lists it as missing, and a curation test enforces that for any source more than three years old |
| B-10 | **Internal documents (manuals, circulars)**: obtainable only by access-to-information requests (Organic Law 2016-22) | Requirements not stated on public pages | Founder | 3 Dec | 17 requests drafted, with the law read in the JORT, the INAI's forms, the filing steps and a register ([11](11-access-to-information-requests.md)). None filed: the founder or the content team files them in their own name |
| B-11 | **Currency declaration: the customs pages disagree** (French/Arabic): the 10-dinar stamp (on return only, or on every declaration); re-export by non-residents ("exceeds" or "equals or exceeds" 30,000 dinars) | Those two facts; the rest of TN-DOU-001 is drafted | Customs | 3 Dec | Request R-01 (doc 11); left out of the draft meanwhile |
| B-12 | **Water subscription: the SONEDE pages disagree** on who may apply (owner, or owner, holder or occupant); the arrears condition appears in French only | Those facts; the rest of TN-SON-001 is drafted | SONEDE | 3 Dec | Request R-02 (doc 11); left out of the draft meanwhile |

**Decisions taken on the way (defaults, revisable by the founder):**
- **Idaraty.tn is a private platform**, so it is never cited. It is used only to find where an official page is.
- **Copies of legal texts on non-official sites** (DCAF's legislation-securite.tn) may be read, but the citation is the official JORT reference.
- **One language version only:** a fact found on just one version of a page cites that version. A disagreement between the versions blocks the fact until the institution confirms which is right.
- **No fee unless stated:** when a page states no fee, the draft states none, and asserts neither a fee nor that the procedure is free.
- **No approval without the attestation (3 Dec):** the approver attests that the sources were checked, the legal basis is in force and the review findings confirmed, and notes what they verified. The database refuses an approval without it, so no procedure can be published without a human review and a legal verification (doc 12).

## 3. Test and CI evidence

| Date | What ran | Where | Result |
|---|---|---|---|
| 28 Nov | PR #31 (content QA, link checking, accessibility audit, directory in the dev cell): all 27 checks | GitHub | merged, e58b9c4 |
| 28 Nov | PR #32 (directory behind the gateway, Helm chart, CI image matrix): all 29 checks on head e9d7fd7 | GitHub | merged, 19d3574 |
| 30 Nov | The editors' journey in Chromium against the staff realm (Keycloak 26.8.1, SoftHSM content key): 31 checks | local | all passed |
| 30 Nov | Branch head 6a4a859: the 7 push checks (build and tests, CodeQL, IaC, secret scan, ABAC, both container images) | GitHub | all passed; the pull-request checks wait for B-01 |
| 3 Dec | Core suite with PostgreSQL 16 and SoftHSM required: 212 tests, including the curation QA (4), the curated drafts loaded through the API, and the editorial record | local | all passed |
| 3 Dec | Content QA on the 15 curated procedures: nothing blocking; no address, contact or length findings | local (`curation.test.ts`) | passed |
| 3 Dec | Core suite after the 19 offices (6b9d27d): 213 tests; the offices load through the API with their source, a second load changes nothing, an office code is registered once | local | all passed |
| 3 Dec | Core suite after the Justice drafts (f2963d4): 214 tests; content QA on 22 drafts; the dated-source rule; all 22 drafts and 19 offices load through the API, nothing blocking on the server's QA | local | all passed |
| 3 Dec | Branch head f2963d4 on GitHub: all 214 tests passed; the `pnpm audit` step failed on a new critical advisory (cross-spawn, GHSA-ghv9-86vm-4v8m), fixed by a security-floor override in the next commit | GitHub | build job failed on the audit only; fixed, re-run on the new head |
| 3 Dec | Core suite after the land-registration draft (TN-JUS-008): 214 tests; content QA on 23 drafts; all 23 drafts and 19 offices load through the API | local | all passed |
| 3 Dec | Branch head 96461a9 on GitHub: build and tests passed (the cross-spawn floor took effect); both container image scans failed on 7 HIGH findings in the Alpine base packages (busybox CVE-2026-140044; OpenSSL CVE-2026-107494, CVE-2026-124709), fixed upstream but not yet in the pinned base image | GitHub | image scans failed; fixed in 2c6ecef (`apk upgrade --no-cache` in the runtime stage of both images). The image build could not be run locally (no DNS in Docker builds; the proxy refuses the Alpine mirror), so the fix was verified in CI only |
| 3 Dec | PR #33, head 5bda63e: the 7 push checks, the 7 pull-request checks, the nightly rehearsals dispatched on that exact head (14 jobs), and CodeQL: 29 checks | GitHub | all passed; merged, d30da47 |
| 3 Dec | Core suite after the attestation gate and the customs, SONEDE and INAI drafts: 214 tests. They include: an approval without the attestation, with a statement false, with a short note or with an extra key is refused by the database and by the API (400); the old five-argument function no longer exists; the attestation is kept in the editorial record; content QA on 26 drafts; all 26 drafts and 19 offices load through the API | local (PostgreSQL 16, SoftHSM required) | all passed |
| 3 Dec | Web app: type check and 48 tests; the editors' journey script checks the attestation fieldset (syntax checked locally; the journey runs in the nightly rehearsal) | local | all passed |
| 3 Dec | Branch head 2c6ecef on GitHub: all 21 checks — build, unit, integration and contract tests with `pnpm audit`; CodeQL; IaC; secret scan; ABAC; both container image scans; the three realm jobs; both DR jobs; k3s and dev-cell deploys from scratch; the staging rehearsal; PostgreSQL HA with 2 and 3 nodes; Keycloak cluster and Valkey Sentinel; the gateway; image signatures; the Valkey chart | GitHub | all passed. The Valkey chart job hung for 30 minutes and was cancelled (it took about 1 minute on f2963d4, and the commit does not touch it); its one re-run passed in 1 min 29 s |

## 4. Phase 5 completion assessment (3 Dec 2026)

The close-out record, with the acceptance checklist and what is carried over, is [13](13-phase-5-close-out.md).

Counted as in doc 00 §5: 31 items, each scored 0, 25, 50, 75 or 100 % by what is built **and tested**.
- **D5 moves from 0 to 25 %:** 26 of 60 procedures are curated with full citations, as drafts (15 Finance, 8 Justice, 1 each from Customs, SONEDE and the INAI), and 4 are blocked. None is approved or published. 26 of 60 is 43 %, scored at the 25 % step below it.
- **F2 stays at 75 %:** 19 offices are curated, from one institution in one governorate.
- **Nothing else changes.**

**Phase 5: about 86 %** (26.75 of 31; unchanged by the later drafts, the offices and the attestation gate, which stay within their steps). **Neither acceptance criterion is met.** An engineering estimate, not an
acceptance decision.

**What the remaining 14 % needs, and from whom:**
- **D5:** 34 more procedures. 30 need official sources this environment cannot read (B-02), or the requests drafted for the founder to file (B-10, doc 11). The 8 Justice drafts need the ministry's confirmation (B-09), and the customs and SONEDE drafts need theirs for the facts left out (B-11, B-12).
- **AC1 and AC2:** publication, which needs the content team (B-03, doc 12). Each approval requires the approver's attestation.
- **F2:** offices from the other official directories (courts, other institutions, other governorates).
- **T3 and T4:** people (B-05, B-06).
