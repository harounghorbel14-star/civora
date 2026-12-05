# 13 — Phase 5 close-out: what is built, what is not accepted, what is carried over

| | |
|---|---|
| Date | 3 Dec 2026 |
| Decision | **P5-D1**: the founder's instruction "Kamel phase 5 lkol w taada li phase 6" (finish all of Phase 5 and move on to Phase 6), 3 Dec 2026 |
| Result | **The engineering work of Phase 5 is finished and tested. Phase 5 is not accepted:** neither acceptance criterion is met, and what remains needs people, institutions or a hosting provider, not code |
| Roadmap | The 15 phases are unchanged (canonical order 0 → 15). Phase 5 keeps its full scope and acceptance criteria. Its open items are carried over below; they do not block building Phase 6 (§4) |
| Rule | Nothing was published to make the phase look finished. No procedure is approved or published without the content team's human review and legal verification (doc 12) |

## 1. What is done (built and tested)

| Item | Evidence |
|---|---|
| D1 data model; DB1–DB6; A1 `pg-public` | migrations-public; `catalogue.db.test.ts`; doc 01 |
| D2 editorial back office, four-eyes, signed versions | doc 07; the editors' journey in Chromium (nightly, green on PR #34's head); **approval needs the approver's attestation of human review and legal verification**, enforced by the database (doc 12) |
| D3 public pages, A2 static generation | docs 02, 06 |
| D4 search, A3 Arabic normalisation | doc 03 |
| F1 service pages; F3 change history; F4 report an error | docs 02, 03, 07 |
| API1–API4 | doc 01; OpenAPI contract checked in CI |
| SEC1 RBAC and attributable changes; SEC2 signed versions; SEC3 integrity monitoring | docs 01, 04, 07; migrations `1765670400000`, `1765756800000` |
| T1 content QA; T2 link checking; T3 automated accessibility audit | doc 05; `curation.test.ts` |
| Curation tooling | `content/tn/curation/*.json`, `load-curation.ts`, the curation tests; **26 cited drafts**, 4 blocked, 19 offices (doc 09) |
| Documentation acquisition | registers 08 and 09; the access-to-information request pack (doc 11); the review-team workflow (doc 12) |

All of it is merged: PRs #31, #32, #33 and #34, each after every check passed on its head.

## 2. Acceptance checklist

| Criterion | Result | Why |
|---|---|---|
| **AC1** 60 procedures published with 100 % citation coverage | **not met** | 26 drafts, all 100 % cited; 0 approved, 0 published. Publication needs the content team (B-03). 30 procedures need official sources this environment cannot read (B-02), or the requests of doc 11 (B-10) |
| **AC2** median "last verified" age < 90 days | **not met** | Nothing is published. The drafts were verified on 3 Dec 2026, so they meet it once published before 3 Mar 2027, if nothing changes |
| T3 accessibility | partly | Automated audit done; the review with assistive-technology users waits for B-06 |
| T4 translation review by native legal-language editors | not started | B-05 |

## 3. Carried over (Phase 5 stays open on these)

| # | Item | Owner | What unblocks it |
|---|---|---|---|
| C5-1 | Name the review team: two editors and two approvers, one with legal training (B-03) | Founder | Names. Then the four-eyes review of the 26 drafts, each approval with its attestation |
| C5-2 | File the 17 access-to-information requests (B-10), starting with R-01 to R-04 | Founder or content team, in their own name | Filing; answers within 30 days, or the appeals of doc 11 §3 |
| C5-3 | The 30 procedures whose official sites cannot be read here (B-02) | Founder, or someone in Tunisia | Reading the pages in a browser or from Tunisia; or the requests. **Final retry, 3 Dec 2026:** finances.gov.tn answers again (301). cnss, cnam, attt, steg, iort, domainetat and emploi still reset the connection. interieur, cnrps and social.tn send incomplete certificate chains. legislation.tn answers 503 |
| C5-4 | Confirmations from institutions (B-07, B-09, B-11, B-12) | Ministries of Finance and Justice; customs; SONEDE | Requests R-01 to R-04 |
| C5-5 | Translation review, T4 (B-05) | Founder | Native legal-language reviewers |
| C5-6 | Accessibility sessions with assistive-technology users, T3 (B-06) | Founder | The Phase 1 usability kit |
| C5-7 | The Dalil licence (B-04, X-04) | Founder; Presidency of Government | A licence request |
| C5-8 | Deploying the directory to a staging cell (D3) | Founder | The hosting provider (Phase 2 decision pending) |
| C5-9 | Offices beyond the 19 Tunis tax offices (F2) | Content team | The other official directories, once readable |

## 4. What Phase 6 takes from Phase 5

Phase 6 depends on P5 (Phase 0 §19). It uses what is built: catalogue service codes. A case type names the catalogue
service it handles, and the citizen's request flow links to the service page. Building Phase 6 does not need the
procedures to be published.

**Until they are published:**
- A case type may only point to a service code that exists in the catalogue.
- The Workspace shows the latest **published** version of that service, or none. It never shows a draft as if it were reviewed.

## 5. Completion estimate

**Phase 5: about 86 %** (26.75 of 31 items, counted as in doc 00 §5), unchanged. An engineering estimate, not an
acceptance decision.
