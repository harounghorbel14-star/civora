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
| D2 editorial back office, four-eyes | done | doc 07; the editors' journey in Chromium, 31 checks (local, 30 Nov); commits 17fcfe8, a00beae, 267143d, 086eca9; all 21 push checks green on branch head 2c6ecef | PR for these commits (see B-01) |
| D3 public pages (SEO) | done | docs 02, 06; PR #32 merged after all 29 checks | a staging cell to deploy to (hosting provider) |
| D4 search | done | doc 03 | — |
| D5 ≥ 60 procedures with citations | **23 drafted of 60; 4 blocked** | `content/tn/curation/finance.json` (15), `justice.json` (8); doc 09; `curation.test.ts`; the curated drafts load through the API in `catalogue.e2e.test.ts`; commits b2c87c8, f2963d4 | 37 procedures (30 on hosts the environment cannot reach, B-02); then review, approval and publication by the content team (B-03) |
| A1 pg-public | done | doc 01 §8 | — |
| A2 static generation | done | docs 02, 06 | — |
| A3 search with Arabic normalisation | done | doc 03 | — |
| F1 service pages | done | doc 02 §3 | — |
| F2 office locator | built; **19 offices curated** (Tunis tax offices) | doc 02; the offices API; `finance.json` `offices`; loaded through the API in `catalogue.e2e.test.ts`; commit 6b9d27d | the courts, the other institutions and governorates (their directories are unreachable or unread) |
| F3 change history | done | doc 02 | — |
| F4 report an error | done | docs 03, 04 §5, 07 | — |
| DB1–DB6, API1–API4 | done | doc 01 | — |
| SEC1 editorial RBAC | done, and now every change is attributable | doc 07 §7 (below); migration `1765670400000` | — |
| SEC2 signed content versions | done | doc 01 | — |
| SEC3 integrity monitoring | done | doc 04 | — |
| T1 content QA | done; also run on every curated draft | doc 05 §1; `curation.test.ts` | — |
| T2 link checking | done | doc 05 §2 | — |
| T3 accessibility | automated audit done | doc 05 §3 | a review with assistive-technology users (B-06) |
| T4 translation review | not started | — | native legal-language editors (B-05) |
| AC1 60 procedures, 100 % citation coverage | not met | 23 drafts, 100 % cited, none published | D5, then publication |
| AC2 median last-verified age < 90 days | not met | the drafts were verified on 3 Dec 2026; none published | publication |

## 2. Blocker and decision register

| ID | Blocker or decision | Blocks | Owner | Since | Status and next step |
|---|---|---|---|---|---|
| B-01 | **Opening pull requests from the build session is refused by the session's permission check** ("Undermining Oversight"), twice. Merging after green checks therefore waits | Merging D2, D5 drafts, SEC1 audit | Founder | 30 Nov | Open the PR from branch `claude/keen-albattani-fjugy0` (description drafted), or allow PR creation for this session. Nothing is merged without all checks green on the head |
| B-02 | Official hosts not reachable from the build environment: pm.gov.tn, legislation.tn, e-bawaba.tn, service.gov.tn, portail.interieur.gov.tn, attt, steg, sonede, collectivites locales, data.gov.tn (no DNS answer, though allowed); b3.interieur.gov.tn, douane.gov.tn, cnrps.nat.tn, cpf.gov.tn, servicenligne.domainetat.tn, social.tn (no DNS answer, 3 Dec); iort, interieur, cnss, cnam (HTTP 503) | 30 of the 37 remaining procedures; JORT texts | Environment, institutions | 3 Dec | Ask why allowed hosts do not resolve; retry the 503s; read from Tunisia if they refuse traffic from abroad |
| B-03 | **Content team (Q5-1)**: two people to approve each procedure (four-eyes, signed) | Publication; AC1, AC2 | Founder | 27 Nov | Name the editors and approvers (staff of the cell operator, catalogue roles) |
| B-04 | **Dalil licence (X-04, Q5-2)** | Reuse of the Presidency's procedure content beyond manual curation | Founder, Presidency of Government | 27 Nov | Licence request; until then, manual curation from official public pages, no bulk copy |
| B-05 | **Translation review (T4)**: native legal-language editors for Arabic and French | T4; every draft keeps `translation_review = pending` | Founder | 27 Nov | Engage reviewers |
| B-06 | **Accessibility review with assistive-technology users (T3)** | T3 | Founder | 28 Nov | Organise the sessions (Phase 1 usability kit) |
| B-07 | **Traffic fines: the French and Arabic pages of the Ministry of Finance disagree** (TN-FIN-B01) | That procedure | Ministry of Finance | 3 Dec | Ask the ministry which version is current; nothing published meanwhile |
| B-08 | **Vehicle stickers: the amounts table is headed 2010** (TN-FIN-B02) | That procedure | — | 3 Dec | Read the finance law in force (JORT, B-02) |
| B-09 | **Ministry of Justice guides are dated 2008–2012** | The 8 Justice drafts (TN-JUS-001..008). Two guides are superseded by later laws and blocked (nationality, Law 2010-55; commercial register, Law 2018-52) | Ministry of Justice | 3 Dec | Confirm that the requirements are still current before approval; each draft lists it as missing, and a curation test enforces that for any source more than three years old |
| B-10 | **Internal documents (manuals, circulars)**: obtainable only by access-to-information requests (Organic Law 2016-22) | Requirements not stated on public pages | Founder | 3 Dec | File requests in the founder's or the content team's own name (doc 08, A-18) |

**Decisions taken on the way (defaults, revisable by the founder):**
- **Idaraty.tn is a private platform**, so it is never cited. It is used only to find where an official page is.
- **Copies of legal texts on non-official sites** (DCAF's legislation-securite.tn) may be read, but the citation is the official JORT reference.
- **One language version only:** a fact found on just one version of a page cites that version. A disagreement between the versions blocks the fact until the institution confirms which is right.
- **No fee unless stated:** when a page states no fee, the draft states none, and asserts neither a fee nor that the procedure is free.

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
| 3 Dec | Branch head 2c6ecef on GitHub: all 21 checks — build, unit, integration and contract tests with `pnpm audit`; CodeQL; IaC; secret scan; ABAC; both container image scans; the three realm jobs; both DR jobs; k3s and dev-cell deploys from scratch; the staging rehearsal; PostgreSQL HA with 2 and 3 nodes; Keycloak cluster and Valkey Sentinel; the gateway; image signatures; the Valkey chart | GitHub | all passed. The Valkey chart job hung for 30 minutes and was cancelled (it took about 1 minute on f2963d4, and the commit does not touch it); its one re-run passed in 1 min 29 s |

## 4. Phase 5 completion assessment (3 Dec 2026)

Counted as in doc 00 §5: 31 items, each scored 0, 25, 50, 75 or 100 % by what is built **and tested**.
- **D5 moves from 0 to 25 %:** 23 of 60 procedures are curated with full citations, as drafts (15 Finance, 8 Justice), and 4 are blocked. None is approved or published. 23 of 60 is 38 %, scored at the 25 % step below it.
- **F2 stays at 75 %:** 19 offices are curated, from one institution in one governorate.
- **Nothing else changes.**

**Phase 5: about 86 %** (26.75 of 31; unchanged by the Justice drafts and the offices, which stay within their steps). **Neither acceptance criterion is met.** An engineering estimate, not an
acceptance decision.

**What the remaining 14 % needs, and from whom:**
- **D5:** 37 more procedures. Most need official sources this environment cannot reach (B-02), or requests filed by the founder (B-10). The 8 Justice drafts also need the ministry's confirmation (B-09).
- **AC1 and AC2:** publication, which needs the content team (B-03).
- **F2:** offices from the other official directories (courts, other institutions, other governorates).
- **T3 and T4:** people (B-05, B-06).
