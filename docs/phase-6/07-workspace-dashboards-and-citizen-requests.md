# 07 — Weeks 7–8: the Workspace for officers, dashboards, the citizen request flow

| | |
|---|---|
| Date | 4 Dec 2026 |
| Scope | Weeks 7–8 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)): P6-D1 (Workspace web app for officers, as a confidential client with PAR and DPoP), P6-D6 and P6-F9 (dashboards), P6-D2 (the citizen request flow in the web app). Evidence asked for: Chromium journeys and an accessibility audit |
| Result | **Built and tested on synthetic data.** The Chromium journey passes all 99 of its checks in Arabic, French and English, with no WCAG 2.2 A/AA violation found by axe-core on 24 page audits (local run, 4 Dec 2026; the nightly run in CI is to be read once pushed, §5). The journey found six product defects; all are fixed (§5). Not an acceptance: the texts need native review and the pages a manual audit (§6) |
| Data | Synthetic only (ADR-025): synthetic people, addresses ending in `.invalid`, a test office, the three synthetic case types of the TN pack |
| Needs review | The screen texts in Arabic, French and English (§6), written here and not yet read by native speakers or an institution. The form labels in the country pack (§2). What an automated audit cannot judge: use with a screen reader, plain language, the order of the request form (§5) |

## 1. What weeks 7–8 cover

| Spec item | What exists now | Evidence |
|---|---|---|
| P6-D1 Workspace web app | `apps/web` deployed with `APP_MODE=workspace` for an institution's staff (§2). The work queue (three queues, four filters, deadline, missing documents), the case (claim, assign, record a step with a reason and an internal note, documents, history with its integrity chain), the dashboard, and the supervisor's alerts | Chromium journey `workspace.cjs` (§5); unit tests |
| Confidential client with PAR and DPoP | The staff deployment signs in through `civora-staff-web`: `private_key_jwt`, pushed authorization requests, DPoP-bound tokens kept in the backend-for-frontend, a DPoP proof on every call to the core. Officers sign in with a security key. This is the client built for the directory editors in Phase 5 (doc phase-5/07) | Journey; the realm checks of `run.sh` |
| P6-D2 citizen request flow | In the citizen deployment: choose a request type, fill the form built from the country pack, choose where to file it, follow it (status, history, reasons), answer a step, upload documents, read the inbox | Journey |
| P6-D6, P6-F9 dashboards | `GET /v1/workspace/dashboard` (core, commit fb26919) and its page. For each office the caller may see: open cases now (unassigned, overdue, escalated, waiting for the applicant, by state), and over 7, 30, 90 or 365 days: received, closed by outcome, median and 90th-percentile processing days, deadlines met and missed, reason codes used. Supervisors also see each officer's workload. Everyone sees their own figures | `dashboard.e2e.test.ts` (exact figures per role); journey |
| Form labels | An optional `form` section on a case type in the pack: the label and hint of each intake field and the names of its options, in the three languages (commit fb26919). The loader refuses a form that names a field or option the intake schema lacks, or misses one | Pack tests (19/19); web unit tests read the real pack files |
| Queue | Each queue row lists the required documents not yet provided | `dashboard.e2e.test.ts`; journey |

## 2. How it works, and why

**One web app, four deployments.** `apps/web` now runs as `citizen`, `verifier`, `editor` or `workspace` (`APP_MODE`).
- Why not a separate app in `apps/workspace`: the backend-for-frontend was already built and reviewed (Phase 3 doc 14, Phase 5 doc 07). Tokens never reach the browser, every call carries a DPoP proof, cross-site requests other than a top-level navigation are refused, the Content Security Policy allows only scripts with the page's nonce, and notices come from an allow-list. A second app would repeat all of it.
- Each deployment still has its own origin, realm, client, signing key and session cookie. Pages of another mode answer 404.
- `apps/workspace` is kept as a pointer to this decision ([README](../../apps/workspace/README.md)).

**The request form comes from the pack.** The intake schema says what is valid. The `form` section says how each field is shown (text, number, date, choice, check box) and labelled.
- The core checks the answers against the schema. Its refusal names the fields (`/birthDate must match…`, `must have required property 'fullName'`). The page marks them with `aria-invalid`, links each to its message with `aria-describedby`, and shows the answers again.
- The answers are kept in the server-side session, never in the address. They are shown while the address carries the refusal's notice, for 30 minutes, replaced by the next refusal and dropped once a request is filed. They are not removed while the page is drawn: a page can be drawn more than once for one visit (the action's redirect, then the router).
- "Where to file" lists each institution that offers the case type with each area its offices serve (`GET /v1/case-offerings`, `GET /v1/case-offices`).

**Documents.** Server actions stay limited to 64 KB. An upload goes to a route handler instead.
- The route checks the origin, the size (10 MiB, read before the body), the document code and that there is one file. It sends a new form to the core.
- The core scans the file with ClamAV before anything is stored, recognises PDF, JPEG or PNG by content, and stores it sealed with envelope encryption (week 3, doc 03).
- If the object store refuses the write (full or unreachable), the core answers 503, records nothing and logs the cause for the operators; the page asks to try again. It answered 500 before: a local run found it when the disk filled up (§5).
- A download goes through the backend too. It is sent as an attachment with a cleaned file name, `nosniff`, `no-store` and the policy `default-src 'none'; sandbox`. Only the three accepted types are passed on. Anything else, or a refusal, is a 404 that says nothing about the case.
- The journey found that the pages' policy, set on every response by `proxy.ts`, replaced the document's own. Document routes are now left out of it (§5).

**Every page has a title** (WCAG 2.2 SC 2.4.2): the heading of its section and the app's name, in the page's language (`lib/titles.ts`). A unit test walks every page of the app and fails if one has no title in each language. No page of the web app had one before; the axe audit of this journey found it (§5). A case or a procedure page carries its section's title, not the case's own.

**Steps and reasons.** The case page offers only the steps the core says the caller may take now.
- A step that needs a reason (a correction or a rejection) is refused by the page before the core is called, and by the core in any case.
- Reasons are grouped by kind. An internal note goes with the step and is shown to staff only; the applicant's view of the case never carries it.

**The queue page asks for the queue it shows.** Without a queue in the request, the core picks one from the caller's roles (a supervisor's own queue for a supervisor). The page marked "officers" as current while listing that queue. It now always names the queue it marks, "officers" by default. After a sign-in, the queue, its filter and the dashboard's period are kept.

**Who handles a case.** A colleague is shown by the first characters of their id. There is no staff directory with names yet (§6).

**The inbox and the alerts** read the week 6 API. Each message now also gives its `template`, the key of the text it uses (for a case, the public status it is about). The page needed it to tell messages apart, because the event type of every status change is `case.transitioned`.

## 3. Who may see what

| Who | Queue and cases | Steps | Assign | Figures | Workload per officer | Alerts |
|---|---|---|---|---|---|---|
| Officer (`case-handler` or `officer`, member of the office) | The office's cases (Cedar W1, row-level security) | Those the case type gives officers | Claim an unassigned case | Their office's and their own | — | — |
| Supervisor of the office | Same | Same | To a member of the office | Their office's and their own | ✓ | The office's overdue cases |
| Tenant administrator | — | — | — | — | — | — |
| Citizen | Their own requests | Those the case type gives the applicant | — | — | — | Their inbox |

The rules for figures are Cedar policies `WD1` and `WD2` with a tenant-isolation `forbid` (commit fb26919). Alerts are still guarded by row-level security and the `supervisor` role without a Cedar rule (§6).

## 4. Configuration

| Variable | Effect |
|---|---|
| `APP_MODE=workspace` | The staff deployment of the web app |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID=civora-staff-web`, `OIDC_CLIENT_KEY_FILE`, `OIDC_CLIENT_KEY_ID` | The staff realm and the deployment's own client and signing key (never in Git) |
| `experimental.proxyClientMaxBodySize` (`next.config.ts`) | 11 MB: the largest body the app accepts before the upload route reads it |
| Core: `OBJECT_STORE`, `S3_*`, `OBJECT_KEKS`, `MALWARE_SCANNER`, `CLAMD_*` | As in week 3. Without all three of store, key and scanner, uploads answer 503 and the page says so |

## 5. Tests

| Test | What it covers | Result (local, 4 Dec 2026) |
|---|---|---|
| Web unit tests (`apps/web`, `npm test`) | The form built from the real pack files, the field named in each kind of schema refusal, where a request can go, document headers and file names, the notices, the inbox and alerts, and a title for every page in the three languages | 62/62 |
| Core, full suite (`services/core`, PostgreSQL 16, SeaweedFS, ClamAV, SoftHSM) | All modules. New here: a failed write to the object store answers 503 and records nothing (`cases.e2e`); each message gives its template key (`notifications.e2e`) | 300/300 |
| OpenAPI contract, module boundaries | Unchanged contract (97 paths); no import across bounded contexts | pass |
| **Chromium journey** `workspace.cjs` (`run.sh`, `PARTS=workspace`; nightly group "citizen requests and the Workspace") | Below | **99/99 checks** |

The journey runs against Keycloak 26.8.1 with both realms, the core, SeaweedFS, ClamAV (real signatures, EICAR test file) and the two web deployments, with virtual security keys and authenticator apps. All people and data are synthetic.
- **Set-up by the institution's administrator** (security key): a branch made an office serving one area, the birth extract offered, an officer and a supervisor invited; both enrol a security key before any password.
- **In each language, a citizen and the officer:**
  - the request filed and a PDF accepted;
  - in the first language only: an incomplete form refused by the server (the browser's checks switched off), with the fields marked and described and the answers kept; the EICAR file refused by ClamAV; a text file named `.pdf` refused; the citizen downloads their document, an attachment with `default-src 'none'; sandbox`;
  - the officer finds the case in the queue with its documents complete, claims it, starts the review;
  - a correction without a reason is refused before the core is called; with a reason and an internal note it goes through;
  - in the first language only: the officer downloads the document through the backend, bytes unchanged;
  - the request for information reaches the citizen's inbox within a minute, unread, in the language; marked read;
  - the request page shows the reason and never the internal note; a second document; resubmitted;
  - approved, delivered, closed with no step left; the citizen sees it decided.
- **Isolation:** another citizen cannot open the request or download its document (404); no session gives 401.
- **The supervisor:** sees a new request unassigned, assigns it to the officer (who finds it under "mine"), reads the office figures and the alerts in each language. The officer sees their own and the office's figures but not each colleague's workload; the supervisor does.
- **Accessibility:** axe-core 4.14.0 with the WCAG 2.0, 2.1 and 2.2 A and AA rules, on eight pages in each language (citizen: form, request, list, inbox; Workspace: queue, case, dashboard, alerts): no violation. The language and direction of the Workspace pages are checked in each language.
- **Other:** no Content Security Policy violation on any page; the content of the six documents is in neither a full database dump nor the logs.

**What the journey found.** Four local runs. Run 1 stopped on the first two; runs 2 and 3 found the rest. Each was fixed in the product, not in the test:

| # | Defect | Fix |
|---|---|---|
| 1 | A downloaded document carried the pages' Content Security Policy instead of its own `sandbox` policy: `proxy.ts` set the pages' policy on every response | Document routes are left out of it (§2) |
| 2 | The inbox could not tell a request for information from any other status change: every one is the event `case.transitioned` | The core gives each message its template key; the page shows it (§2) |
| 3 | No page of the web app had a title (WCAG 2.2 SC 2.4.2, level A), since Phase 3 | A title for every page, with a unit test over all pages (§2) |
| 4 | For a supervisor, the queue page marked "officers" while listing the supervisor queue | The page asks for the queue it marks (§2) |
| 5 | After a sign-in, the queue's filter and the dashboard's period were lost | Kept in the return address |
| 6 | A failed write to the object store (the disk was full during run 2) answered 500, an unhandled error | 503, nothing recorded, the cause logged for operators (§2) |

The journey's own mistakes, fixed along the way: it expected an officer not to see the office's figures (Cedar WD1 lets members see them); it switched off the browser's checks on the wrong element; one selector was not interpolated.

## 6. What is not done, and limits

- **Colleagues are shown by a short id.** The members list gives person ids and roles only. Names need a staff directory with its own privacy rules.
- **Case roles are realm roles given by the cell operator in Keycloak.** An invitation gives the unit role (member or supervisor). The realm role (`case-handler`, `officer`, `supervisor`) is set in Keycloak's console; the journey does it through the admin API. There is no screen for it.
- **Alerts have no Cedar rule yet.** Week 6 left this for weeks 7–8; it was not done. They stay guarded by row-level security and the `supervisor` role.
- **The journey sees the alerts page empty.** No case can pass its deadline during a run without a controlled clock. Escalations and their alerts are tested in the core with a controlled clock (weeks 4 and 6).
- **No appointment pages.** Booking, moving and cancelling appointments (week 5) exist in the API only. *(Built in week 9 for J4: [08 §5](08-journeys-configuration-and-counter-recovery.md).)*
- **No link from a request type to its page in the services directory.** The case types' `catalogueService` is empty: the synthetic case types have no published procedure.
- **The form labels are presentation only and did not change the case types' version** (0.1.0). A label change does not change what a case is, but an institution may want labels versioned with the rules. To be decided with the first real case type.
- **Tables, no charts.** The dashboard is a set of tables with captions: readable with a screen reader and at 200 % zoom. Charts, export and printing are not built.
- **The texts are drafts.** 222 new messages in each language, written here. Native speakers and an institution must review them, Arabic first.
- **Accessibility.** axe-core finds part of the problems only. No one has used the pages with a screen reader or a keyboard alone yet; that is for the week 10 checklist and the pilot.
- **Workspace RF (FR-60–FR-66, bank complaints) is not built.** See the [README](../../apps/workspace/README.md).
- **No load figures.** Week 10.

## 7. Week 6's CI failures, re-checked

The fix described in [06 §5](06-notifications.md) (commit 92daee4) was checked in CI on that commit:
- the PostgreSQL HA role with 2 and 3 nodes, and the staging rehearsal, which failed on 9947b8d: **passed**;
- the Valkey chart on k3s **failed** on 92daee4, in a job that touches neither the core nor the database and passed on 9947b8d. It was re-run once, as allowed, and **passed**. It is recorded as a flaky failover test to watch, not as fixed.
