# 05 — Content QA checklist, link checking and the accessibility audit (P5-T1, P5-T2, P5-T3)

| | |
|---|---|
| Specification items | P5-T1 content QA checklist, P5-T2 link checking, P5-T3 accessibility |
| Built | 28 Nov 2026 (week 4) |
| Code | `services/core/src/modules/catalogue/content-qa.ts` (checklist, approval gate), `GET /v1/admin/services/{id}/versions/{v}/qa`; `apps/directory/src/links.ts` and `civora-directory check-links`; alert rules `CivoraDirectoryLinksBroken`, `CivoraDirectoryLinkCheckNotRunning`; `apps/directory/src/a11y.test.ts`; directory styles (`styles.ts`) and the web app's skip link |
| Tests | `content-qa.test.ts` (4); `catalogue.e2e.test.ts` (+1, and the QA route in the approval test); `links.test.ts` (3); promtool (`civora-directory-alerts.test.yaml`, +1); `a11y.test.ts` (2, Chromium with axe-core 4.14.0; required in CI) |

## 1. Content QA checklist (P5-T1)

Every version is checked on its **canonical content**, the exact text that approval signs.

**Blocking rules** (`block`) stop the approval: the approver gets a 400. **Review rules** (`review`) are shown to the
editor and the approver, who confirm them by eye. Editors and approvers read both on
`GET /v1/admin/services/{id}/versions/{v}/qa`: the findings and the whole checklist.

### Automated rules

| Rule | Kind | Check |
|---|---|---|
| Q01 | block | at least one step |
| Q02 | block | steps, documents, conditions and fees each numbered 1, 2, 3… without gaps |
| Q03 | block | every part cites at least one source, and every cited source exists (100 % citation coverage, P5-AC1) |
| Q04 | block | every text in Arabic (Arabic script) and in French (Latin script), and not the same text twice |
| Q05 | block | a fee states its amount in TND |
| Q06 | block | no markup in the texts |
| Q07 | block | a last-verified date, not in the future |
| Q08 | block | a cited legal text has its official journal (JORT) reference |
| Q09 | review | last verified within 90 days (P5-AC2); every source read within 90 days of that date |
| Q10 | review | sources and the online service on a Tunisian (`.tn`) address |
| Q11 | review | no contact details (e-mail, phone) or links in the texts: they belong to the offices and sources |
| Q12 | review | plain language: a title of at most 120 characters, a part of at most 600 |

### The reviewers' half (manual, recorded with the approval)

No rule reads a source's page, so the checklist cannot say whether a step is *right*. Before approving, the approver
checks against each cited source:

1. Each step happens as written, in this order, at the offices listed.
2. The documents asked for are the source's list: nothing added, nothing missing.
3. Each fee is the official amount, in TND, with the text that sets it.
4. The online service link, if any, is the official one.
5. The Arabic and French texts say the same thing. The English, if any, is marked pending until reviewed (T4).
6. Every `review` finding is either corrected or accepted, with a reason in the change note.

**Recording.** Approval records who approved (four-eyes, doc 01) and the digest of what they saw. A request for
changes records the comment.

## 2. Link checking (P5-T2)

**What it checks.** `civora-directory check-links --core <core URL> [--metrics <file>]` reads the published directory
through the public API, then checks:
- every source cited by a published version;
- every office's source;
- every online service.

Superseded versions are history: their sources are not checked.

**How a link is judged:**
- **Reachable:** a 2xx answer over https.
- **Redirected:** redirects are followed by hand, up to 5, and must stay on https. A link that ends on a 2xx after a
  redirect is reported with its final address, so the source record can be updated.
- **Broken:** 4xx, 5xx, a timeout (10 s), a network or TLS error, a redirect to http, a loop, or too many redirects.
- **Politeness:** a few links at a time, with a user agent that names the checker.

**Output.**
- One JSON line per link that is not plainly reachable, each with where it is cited (`TN-CIV-001 v3`, `office TUN-01`).
- A summary line.
- The gauges for the monitoring stack: `civora_directory_links_checked`, `_broken`, `_redirected`,
  `_last_run_timestamp_seconds`.
- Exit status 1 when a link is broken.

**Where it runs.** As its own job, with the internet access the core does not have. It sends nothing about a person.
Its schedule in the cell comes with the directory's serving job (the rebuild on publication).

**Runbook** (`CivoraDirectoryLinksBroken`, a broken link for a day):
1. The JSON line names the link and the versions that cite it.
2. An editor finds the source's new official address. A legal text keeps its JORT reference.
3. The editor re-reads the source and records the new address.
4. A new version is published with a new "last verified" date.

`CivoraDirectoryLinkCheckNotRunning` fires when no run has completed for 2 days.

**Internal links** of the generated pages are already checked at every build (doc 02).

## 3. Accessibility audit (P5-T3)

### What is audited

`a11y.test.ts` covers every page the generator writes: index, service, history and earlier-version pages, and
offices, in Arabic, French and English.
- **Served as in production:** strict CSP, no script, the stylesheet applied. The test checks that the stylesheet
  is applied: an unstyled page would hide real problems.
- **Checked in Chromium** with axe-core 4.14.0 (5 Oct 2026; MPL-2.0, development only), against WCAG 2.2 A and AA
  and the WCAG 2.1 and 2.0 rules beneath them.
- **Also checked:**
  - right to left in Arabic;
  - the language declared on each page;
  - reflow at 320 CSS px (400 % zoom) without horizontal scrolling.

**The bar is zero violations.**

**In CI** it runs with the unit tests. Playwright 1.63.0 is pinned in the workflow, and `CIVORA_A11Y_TESTS=required`
makes a missing browser fail the job instead of skipping the test.

### Found and fixed by the first run

| Finding | Fix |
|---|---|
| Right-to-left pages scrolled sideways: the skip link was hidden by an inline offset (`inset-inline-start: -999px`), which in Arabic lands to the right of the page. **The same rule was in the citizen web app**, whose default language is Arabic | the skip link waits above the page (`inset-block-start: -10rem`) and comes down on focus, in both |
| Navigation and language links were smaller than the minimum target (WCAG 2.2 §2.5.8) | at least 44 × 44 CSS px |
| The facts list (institution, online service, processing time) overflowed at 320 px | label above value on narrow screens; long values wrap |
| The search form overflowed at 320 px | the field and its button wrap |

### Not covered by an audit

A review with people who use assistive technology (screen readers in Arabic and French, keyboard-only and
switch users, low vision) is still to be organised. An automated audit finds about a third of accessibility problems;
reading order, meaning, and plain language need people. The structural checks of doc 02 (headings, landmarks,
labels) run at every build too.
