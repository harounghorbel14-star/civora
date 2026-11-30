# 07 — The editors' screens: the editorial back office in the web app (P5-D2)

| | |
|---|---|
| Specification items | P5-D2 editorial back office with four-eyes approval (the screens; the API and its rules: doc 01), P5-SEC1 editorial RBAC, P5-F4 (the editors' handling of error reports) |
| Built | 28–30 Nov 2026 (week 4) |
| Code | core: `GET /v1/admin/services`, `GET /v1/admin/services/{id}/versions/{v}`, `GET /v1/admin/sources` (migration `1765584000000_editorial_worklist.sql`); web app: `APP_MODE=editor`, `app/[lang]/editor/**`, `lib/editor.ts`; staff realm: roles `catalogue-editor`, `catalogue-approver`, client `civora-staff-web` |
| Tests | core end to end (1 new test: worklist, version, log, sources, refusals); web unit tests (`lib/editor.test.ts`, 7); realm checker (4 new negative controls); the editors' journey in Chromium against the staff realm (`infra/tests/keycloak-realms/editor.cjs`, nightly and on every pull request) |
| Not yet | curation itself (D5): the screens are ready for the content team |

## 1. Where the screens live

The editors' screens are the citizen web app deployed a second time, for the cell operator's staff:
- **Mode:** `APP_MODE=editor`.
- **Realm and client:** the staff realm, through its own client, `civora-staff-web`. This client follows the same rules
  as the citizens' `civora-web`:
  - a confidential client signing its requests with its own key (`private_key_jwt`);
  - pushed authorization requests (PAR) only;
  - access tokens bound to the session's key (DPoP).
- **Enforcement:** the realm checker holds the client to these rules, with negative controls (§4). The core refuses a
  Bearer token from this client (`DPOP_REQUIRED_CLIENTS`).
- **Sign-in:** like all staff, editors sign in with a security key.

**Why the web app rather than a new application.** The web app already has everything the screens need, tested since
Phase 3:
- a backend-for-frontend that keeps tokens out of the browser;
- the strict Content Security Policy;
- protection against requests from another site;
- the three languages;
- pages that work without scripts.

The Workspace (Phase 6) can take these screens over later.

**Who can use them.** Only staff of the cell operator's institution with the roles `catalogue-editor` (write drafts,
register sources, decide error reports) or `catalogue-approver` (approve, request changes, publish). The core checks
both the role and the institution on every call (P5-SEC1; doc 01). Anyone else sees "your account does not have the
directory roles".

## 2. The screens

| Page | What it shows and does |
|---|---|
| `/<lang>/editor`: work in progress | Approved versions waiting to be published, then versions waiting for an approver (oldest submission first), then drafts. Each row has the last review decision and its comment |
| `/<lang>/editor/services/{id}/v/{v}`: one version | See below |
| `/<lang>/editor/new` | A new procedure: its code, page address and category, and its first draft |
| `/<lang>/editor/sources` | The official sources: registered here with title, publisher, address, the official journal reference for a legal text, and the date read. Drafts cite sources by their identifier |
| `/<lang>/editor/reports` | The readers' open error reports: accept (a new version will correct the page) or reject, with a note. Nothing in a report identifies the reader |

**One version.** The version page shows:
- its state and the people involved;
- what the database says is missing before review;
- the content QA (doc 05 §1): what blocks the approval, and what the reviewers confirm by eye;
- the editorial log;
- the content, editable while it is a draft;
- the next step for its state: save, submit, approve, request changes (with a comment), publish, or start a new version
  from the published one.

**Rules the screens follow:**
- **Approval is never offered to the version's author.** The database refuses it anyway: four-eyes is enforced on the
  person (doc 01).
- **The core decides every step.** The screen turns the core's answer into a notice: saved, submitted, approved,
  published, refused, not possible in this state.
- **What the core answers is checked before it is shown** (`lib/editor.ts`). A row that does not check out is left out,
  never shown half-read.
- **What an editor types is checked before it is sent:** one JSON object within 64 000 characters, with the parts every
  version has. A draft the core refuses is kept in the session and shown again once, so nothing typed is lost; it is
  never put in a URL.

**The content is edited as JSON** (the shape the API takes, doc 01). This is a minimal editor, deliberately: every
field the database stores is visible, and nothing is hidden behind a form that could drift from the schema. A form per
field is for the Workspace.

## 3. The core routes behind the screens

The application account still reads no catalogue table, only published content through views (doc 01). Two new
database functions, `SECURITY DEFINER` and granted to the application role only, are its only way to drafts:
- `editor_worklist` (the work in progress);
- `editor_version` (one version in any state, its draft as `PUT` takes it, what is missing, and the editorial log).

The core calls them only after checking the roles and the institution. `GET /v1/admin/sources` lists the registered
sources for citing them. The OpenAPI contract has the three new operations.

## 4. The staff realm

**Roles.** `catalogue-editor` and `catalogue-approver` are realm roles of the staff realm.

**The client.** `civora-staff-web` has redirect addresses for the editor and verifier deployments (placeholders until
the domain, G5). Its public key is pinned by the realm policy (`apply-realm-policy.py --web-client-jwks`, staff
profile). The dev cell and the realms test each make its key.

**The realm checker** now applies the web app's rules to this client, with 4 negative controls, each rejected:
- a client secret;
- no PAR;
- no DPoP;
- no tenant claim.

The live check of the realm fails if the client's public key is missing.

## 5. The editors' journey, end to end

`infra/tests/keycloak-realms/editor.cjs` (realm test part `editor`, in the "digital documents and directory editors"
half). The setup:
- the core gets the catalogue's own database, migrated by its own migrations;
- the cell's content key is made on SoftHSM by the ceremony script, as in production with an HSM;
- the editor web app runs next to the citizens' one.

**The journey:**
1. Two staff members of the operator's institution, an editor and an approver, enrol a security key and a password from
   their invitations.
2. The editor signs in to the editor app and registers a source.
3. A draft that is not JSON is refused and kept in the form. The procedure is then created: the content checks show
   nothing blocking, the test source flagged for the reviewers, and nothing missing.
4. The editor saves and submits. Approval is not offered to the author.
5. The approver finds the version waiting and sends it back with a comment. The comment shows in the log and on the
   editor's worklist.
6. The editor resubmits. The approver approves (the content signed with the cell's key) and publishes.
7. The public API serves the version with its detached signature, and the content key is published.
8. The log reads: submitted, changes requested, submitted, approved, published.
9. A reader's error report is accepted with a note, and a new version starts from the published one.
10. The worklist works in Arabic (right to left) and English. No Content Security Policy violation on any page.

## 6. Results

| Test | Result |
|---|---|
| Core, whole suite (CIVORA_HSM_TESTS=required, PostgreSQL 16): 206 tests, the new editors' test among them | pass (local, 28 Nov) |
| Web app: 48 unit tests, the type check and the production build | pass (local, 28 Nov) |
| Realm files: both realms conform; 4 new negative controls rejected | pass (local, 28 Nov) |
| The editors' journey in Chromium against the staff realm (Keycloak 26.8.1, SoftHSM content key): 31 checks, both live realms conforming | pass (local, 30 Nov; nightly and the pull request's CI) |

**Found and fixed on the way.** The first local run failed on the reader's error report: the test sent `code` where the
API takes `service_code`. The fix was in the test; the API and the screens were right. The rest of the run went through
with the fix.
