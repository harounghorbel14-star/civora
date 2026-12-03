# Phase 5 — Government Services Directory: start record and specification audit

| | |
|---|---|
| Started | **27 November 2026**, decision **P5-D0**: the founder's instruction "kamel phase 3 w 4 w 5" (finish Phases 3, 4 and 5) |
| Dependencies | "P2; content team; source permissions (X-04/X-06 in Section 12)" (Phase 0 §19). **P2** done. **Content team**: none yet (founder). **X-04** (Dalil procedures content, Presidency of Government): *authorisation required*; until then the Phase 0 matrix allows **manual curation from public pages**. **X-06** (open data portal): not started |
| Roadmap | The 15 phases are unchanged (canonical order 0 → 15). Phase 5 keeps its full original scope, deliverables and acceptance criteria (P1-D4). Phase 4's renewal deep-links (P4-F6) point at this catalogue's service pages |
| Data | Procedures are public information. Each published fact carries a citation to an official source (a legal text in the official journal, or an official government page), with the date it was last verified. Nothing is published without a source, and no source is invented |
| Status | **Build finished, not accepted (3 Dec 2026, decision P5-D1; [close-out](13-phase-5-close-out.md)).** Neither acceptance criterion is met: 26 cited drafts, none published; the open items are carried over. History — weeks 1–2 built on 27 Nov 2026: catalogue schema, editorial workflow with four-eyes approval and signed versions, read API, search with Arabic normalisation, error reports ([01](01-catalogue-and-editorial-workflow.md)). Then the deployment wiring ([01 §8](01-catalogue-and-editorial-workflow.md)) and the public pages, generated from the signed content ([02](02-public-pages.md)); search and error reports ([03](03-search-and-error-reports.md)); integrity monitoring and freshness ([04](04-integrity-and-freshness.md)); the content QA checklist, link checking and the accessibility audit ([05](05-content-quality-links-and-accessibility.md)); the directory served in a cell, rebuilt on publication, behind the gateway under one origin with the web app, with its chart and staging application ([06](06-serving-the-directory.md)); the editors' screens in the staff deployment of the web app, tested end to end against the staff realm ([07](07-editors-screens.md)). Next: curation of the procedures, which needs the official sources and the content team |

## 1. Original Phase 5 specification (Phase 0 §19, word for word)

| ID | Original text |
|---|---|
| P5-OBJ | Objectives: the authoritative-sourced service catalogue that powers Guide, Workspace and Citizen app. |
| P5-D1 | Deliverable: catalogue data model |
| P5-D2 | Deliverable: editorial back office with four-eyes approval |
| P5-D3 | Deliverable: public catalogue pages (SEO) |
| P5-D4 | Deliverable: search |
| P5-D5 | Deliverable: ≥ 60 Tunisian procedures curated with citations |
| P5-A1 | Architecture: `pg-public` cluster |
| P5-A2 | Architecture: static generation for public pages |
| P5-A3 | Architecture: search (Postgres FTS + Arabic normalisation; OpenSearch later) |
| P5-F1 | Features: service pages (steps, documents, fees, offices, hours, sources, last verified) |
| P5-F2 | Features: office locator |
| P5-F3 | Features: change history |
| P5-F4 | Features: "report an error" |
| P5-DB1 | Database: `catalogue.service` |
| P5-DB2 | Database: `catalogue.service_version` |
| P5-DB3 | Database: `catalogue.requirement` |
| P5-DB4 | Database: `catalogue.source_ref` |
| P5-DB5 | Database: `catalogue.office` |
| P5-DB6 | Database: `catalogue.editorial_review` |
| P5-API1 | `GET /v1/services`, `GET /v1/services/{code}`, `GET /v1/services/{code}/versions/{v}` |
| P5-API2 | `GET /v1/offices` |
| P5-API3 | `POST /v1/admin/services`, `PUT /v1/admin/services/{id}/versions/{v}`, `POST /v1/admin/services/{id}/versions/{v}:approve` |
| P5-API4 | `POST /v1/feedback/content-errors` |
| P5-DEP | Dependencies: P2; content team; source permissions (X-04/X-06 in Section 12) |
| P5-SEC1 | Security: editorial RBAC |
| P5-SEC2 | Security: signed content versions |
| P5-SEC3 | Security: integrity monitoring |
| P5-T1 | Testing: content QA checklist |
| P5-T2 | Testing: link checking |
| P5-T3 | Testing: accessibility |
| P5-T4 | Testing: translation review by native legal-language editors |
| **P5-AC1** | **Acceptance: 60 procedures published with 100% citation coverage** |
| **P5-AC2** | **Acceptance: median "last verified" age < 90 days** |
| P5-TIME | Time: 5 weeks (+ continuous curation) |
| P5-RISK | Risks: content accuracy and staleness (mitigate: verification cadence, error reports) |
| P5-BUD | Budget: 80–120k TND (+ ongoing content ~4–8k TND/month [A]) |

## 2. Inherited decisions and constraints

| Source | What it requires of Phase 5 |
|---|---|
| ADR-001 | A bounded context of its own: the `catalogue` module (already a placeholder) and schema |
| ADR-003, P5-A1 | The catalogue is public data on the `pg-public` cluster (dev cell: `pg-public` service), apart from personal data |
| ADR-011, ADR-018 | No personal data in the catalogue; error reports keep no more than what is needed to answer them |
| Phase 3 | Editors and approvers are staff of the cell's operator (staff realm, roles); step-up before approval |
| Phase 4 | Renewal links: `/<lang>/services/<slug>` must resolve to the service page (doc phase-4/06) |
| X-04 | Until the Presidency of Government licenses the Dalil content, procedures are curated by hand from **public official pages and legal texts**, each fact cited; no bulk copying |

## 3. Open questions that Phase 5 must not assume away

| # | Question | Owner | Until answered |
|---|---|---|---|
| Q5-1 | Content team: who curates, who approves (four-eyes), who reviews translations as native legal-language editors (P5-T4) | Founder | Engineering curates with citations; approval and translation review are recorded as **pending human review**; nothing is marked reviewed that was not |
| Q5-2 | X-04 licence for the Dalil content | Founder / Presidency of Government | Manual curation from public pages, facts cited, no bulk reuse |
| Q5-3 | Which offices (P5-F2) to list and from which official source | Founder | Offices only where an official page lists them, cited |

## 4. Plan (5 weeks)

| Week | Work | Proves |
|---|---|---|
| 1 | Catalogue schema (DB1–DB6) on `pg-public` with versions, citations, reviews; signed versions (SEC2); read API (API1, API2) | database tests; signatures verified |
| 2 | Editorial back office API with four-eyes approval and RBAC (D2, API3, SEC1); change history (F3); "report an error" (F4, API4) | approval cannot be done by the author; history kept |
| 3 | Public pages with static generation (D3, A2) in ar/fr/en; search with Arabic normalisation (D4, A3); office locator (F2) | accessibility checks; search tests in Arabic and French |
| 4–5 | Curation of ≥ 60 procedures with citations (D5); link checking (T2); content QA checklist (T1); integrity monitoring (SEC3) | AC1, AC2 |

## 5a. Update, 3 Dec 2026

Curation has started. The registers live in their own documents:
- the official documentation acquisition register ([08](08-documentation-acquisition-register.md));
- the evidence for each of the 60 procedures ([09](09-procedure-evidence-register.md));
- the task, blocker, decision and test registers, with the completion assessment ([10](10-phase-5-registers.md)).

D5 moves from 0 to 25 % (26 drafts of 60, none published). F2 stays at 75 % (19 offices, one institution, one governorate). **Phase 5: about 86 % (26.75 of 31). Neither acceptance criterion is met.** An engineering estimate, not an acceptance decision.

Two documents prepare what only people can do:
- **The review team** ([12](12-review-team-workflow.md)): roles, the four-eyes workflow, and the attestation the approver gives. No approval, and so no publication, without a human review and a legal verification, enforced by the database.
- **The access-to-information requests** ([11](11-access-to-information-requests.md)): 17 drafted for the founder to file in their own name; none filed.

## 5. Completion estimate (30 Nov 2026, after weeks 1–3, the integrity monitor, the QA, link and accessibility checks, the directory behind the gateway and the editors' screens)

Each of the 31 work items of §1 (objective, dependency, time, budget and risk lines excluded) scored by what is built
**and tested**: 0, 25, 50, 75 or 100 %. **Phase 5: about 86 %** (26.5 of 31), counted the same way as Phases 3 and 4.
The count flatters the phase: **neither acceptance criterion is met**, and its main deliverable is not started — no
procedure has been curated yet (AC1 needs 60 with 100 % citation coverage; AC2 a median last-verified age under
90 days). An engineering estimate, not an acceptance decision.

| Item | Done | What is missing |
|---|---|---|
| D1 data model | 100% | — |
| D2 editorial back office, four-eyes | 100% | API and rules (doc 01); the editors' screens in the web app's editor mode, signed in with a security key through the staff realm, the whole journey (draft, four-eyes approval signed in the HSM, publication, error reports, new version) tested in Chromium ([07](07-editors-screens.md)) |
| D3 public pages (SEO) | 100% | generated from the signed content, with sitemap, alternates, schema.org ([02](02-public-pages.md)); served and rebuilt on publication; routed by the gateway under one origin with the web app's search and report; deployed by its chart in the k3s rehearsal, with the staging application ready ([06](06-serving-the-directory.md)). A staging cell to deploy to comes with the hosting provider, as for every component |
| D4 search | 100% | API with Arabic normalisation; the search page in the web app, without scripts too ([03](03-search-and-error-reports.md)) |
| D5 ≥ 60 procedures with citations | 25% | **3 Dec 2026:** 26 of 60 drafted from official sources read by hand (15 Ministry of Finance, 8 Ministry of Justice, 1 each from Customs, SONEDE and the INAI), 100 % cited, content QA clean, loaded through the editors' API in the end-to-end test; 4 blocked (sources that contradict themselves or are out of date); none approved or published. The other 30 are on official hosts the build environment cannot read (B-02); requests for their internal texts are drafted ([11](11-access-to-information-requests.md)). Evidence: [08](08-documentation-acquisition-register.md), [09](09-procedure-evidence-register.md), [10](10-phase-5-registers.md) |
| A1 pg-public | 100% | own schema, migrations, connection; dev cell, chart and k3s rehearsal wired and passing on GitHub (nightly, PR #25) ([01 §8](01-catalogue-and-editorial-workflow.md)). Staging nodes come with the provider |
| A2 static generation | 100% | — (the generator, failing closed; the served site rebuilt when the published set changes, the last good site kept when a build is refused, [06](06-serving-the-directory.md)) |
| A3 FTS + Arabic normalisation | 100% | — |
| F1 service pages | 100% | steps, documents, fees, offices, hours, sources, last verified ([02 §3](02-public-pages.md)) |
| F2 office locator | 75% | the offices page by governorate with map links, the editors' office API. **3 Dec 2026:** 19 Tunis tax offices curated from the Ministry of Finance's directory and loaded through the API; the courts, the other institutions and the other governorates are not (Q5-3) |
| F3 change history | 100% | — |
| F4 report an error | 100% | the readers' form ([03](03-search-and-error-reports.md)) and the editors' list and decisions ([04 §5](04-integrity-and-freshness.md)); the screens come with the back office (D2) |
| DB1–DB6 | 100% each | — |
| API1–API4 | 100% each | — |
| SEC1 editorial RBAC | 100% | — |
| SEC2 signed content versions | 100% | — |
| SEC3 integrity monitoring | 100% | anyone can check a page; every site build checks every signature; the scheduled monitor with gauges and alerts ([04](04-integrity-and-freshness.md)) |
| T1 content QA checklist | 100% | — (12 rules on the signed content, blocking ones stop the approval; the reviewers' half written, [05 §1](05-content-quality-links-and-accessibility.md)) |
| T2 link checking | 100% | — (internal links at each build; the official sources daily in the directory service, with gauges and alerts, [05 §2](05-content-quality-links-and-accessibility.md), [06](06-serving-the-directory.md)) |
| T3 accessibility | 75% | axe-core in Chromium on every page in three languages, zero WCAG 2.2 A/AA violations, reflow at 320 px, in CI ([05 §3](05-content-quality-links-and-accessibility.md)); a review with assistive-technology users is still to be organised |
| T4 translation review | 0% | needs native legal-language editors (Q5-1); the field records `pending` until then |
| AC1, AC2 | 0% | curation |
