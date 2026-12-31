# 09 — The Guide's admin console (work package 8b, P10-D7)

| | |
|---|---|
| Written | 30 December 2026 |
| Status | Part 1 (this record's §1–§6): guide-ai's side and the staff realm, built and tested on synthetic data and the drafts. Part 2 (§7): the Workspace's pages, the next pull request. **Not acceptance**: Phase 10 is NOT accepted ([01](01-registers-and-acceptance-record.md) §5) |
| Specification | P10-D7: "In the Workspace: corpus sources, reindexing, evaluation runs, the feedback review queue and corpus corrections (§8.6 step 6)" ([00](00-phase-10-start-and-specification-audit.md) §2) |

## 1. What part 1 builds

- **guide-ai accepts staff tokens bound to a key** (DPoP, RFC 9449). The Workspace's tokens are DPoP-bound; until now
  guide-ai took bearer tokens only (§2).
- **The review queue**: the feedback people gave, with the question as stored (redacted) and the Guide's answer, newest
  first, filtered and paged; a review records who, when, the outcome and a note (§3).
- **Withdrawing a corpus source**, which doc 02 §7 left to this work package (§4).
- **The staff realm**: the roles `guide-editor` and `guide-evaluator`, the console's client `civora-guide-web` (tokens
  for guide-ai only), the resource client `civora-guide`, and the realm checker's rules for that kind of client (§5).

## 2. Staff tokens bound to a key

- A token whose `typ` is `DPoP` must name its key (`cnf.jkt`); a `Bearer` token must not. Any other confirmation is
  refused.
- A bound token is accepted only under the `DPoP` scheme, with a proof (`DPoP` header) that:
  - is signed by that key;
  - was made for this method and URL;
  - names this token (`ath`);
  - is at most 60 s old;
  - has not been used before.

  Each proof's identifier is kept two minutes, as a SHA-256 only, in the guide store (`guide_store.dpop_jti`).
- Tokens issued to the console's client (`azp` = `civora-guide-web`, the setting `GUIDE_DPOP_REQUIRED_CLIENTS`) must be
  bound: a bearer token from it is refused. Other staff bearer tokens still work (tools, tests).
- A proof names the URL it was made for, so guide-ai must know the base URLs it is reached at: `GUIDE_PUBLIC_URLS`,
  required outside dev and test. In dev and test without it, the request's own `Host` is used.
- The checks are written again in guide-ai (`src/auth/dpop.ts`), not shared with the core's or the health bridge's
  (ADR-001); they are the same checks.
- The operator's tenant and a Guide role are still required after the token and proof pass.

## 3. The review queue

`GET /v1/admin/feedback?review=&rating=&limit=&after=` (editors and evaluators):

- `review`: `new` (default), `reviewed`, `corrected` or `all`; `rating`: `up`, `down` or `all`; at most 50 a page.
- Each item: the rating, reason and comment (redacted when stored); the review (state, by, at, note); the answer's
  record (the question as stored after redaction, which details were removed, the language, the outcome or refusal,
  the mode, the answer, the procedures and passages cited, the confidence, the draft flag, the corpus version, the
  model file's checksum, the template, the output check's failures).
- Counts per state. Paging with `after`, the previous page's last item (time and id), so no item is skipped.
- Only what has not expired is listed (30 days, P10-PV3). Nothing in the queue names the person who asked: there is no
  account or address in the guide store.

`POST /v1/admin/feedback/{id}:review` with `{review, note?}`:

- `reviewed`: an evaluator or an editor looked at it.
- `corrected`: the corpus was corrected, an editor's word (§8.6 step 6). The correction itself is made where the content
  lives: the directory's editors change the catalogue (four-eyes approval, Phase 5), and guide-ai reindexes it. The note
  says what changed (for example "fee corrected in the catalogue, version 4").
- The note (at most 600 characters) is redacted like a person's comment, so an identity number copied from a question
  does not stay in it.
- A later review replaces an earlier one; nothing goes back to `new`. What the person wrote and what the Guide answered
  are never changed.
- The table enforces it: a review state other than `new` needs who and when, and a note needs a review.

## 4. Withdrawing a source

`POST /v1/admin/corpus/sources/{id}:withdraw` with `{reason}` (editors; 3 to 300 characters, redacted):

- The source is no longer searched or cited, and the corpus version moves on (answers record the version they came
  from).
- Who, when and why are kept on the source; the table refuses a withdrawn source without them.
- Its passages stay. Registering or reindexing it again (an editor's action) brings it back, clears the withdrawal, and
  moves the corpus version on even when the content is unchanged.
- Withdrawing a source that is not active is refused (409).

## 5. The staff realm

| Item | What |
|---|---|
| Roles | `guide-editor`: the corpus (register, reindex, withdraw) and the queue, marking items corrected. `guide-evaluator`: evaluation runs, the queue, marking items reviewed; not the corpus. guide-ai checks that the holder is the cell operator's staff (`GUIDE_OPERATOR_TENANT`) |
| `civora-guide-web` | The console's client, signed in to by the Workspace with its own key (the same key as `civora-staff-web`, one deployable, as the citizen app does for its health client). Confidential with `private_key_jwt`, pushed authorization requests, DPoP-bound tokens; the tenant claim; the audience `civora-guide` and no other |
| `civora-guide` | The resource client the audience names (bearer-only), as `civora-core` and `civora-health` |

The realm checker (`infra/scripts/check-realm-security.py`) has a new kind of client, `guide`:

- a Guide client must be known and in the staff realm;
- it must get the audience `civora-guide` and no other, and it must carry the tenant;
- it is held to the web app's rules (`private_key_jwt`, PAR, DPoP);
- no other client may get the audience `civora-guide`.

Ten negative controls show each rule refusing a weakened realm. `apply-realm-policy.py --guide-client-jwks` pins the
client's key; the realm test and the dev cell pass the Workspace's key.

## 6. Tests

| Test | What it shows |
|---|---|
| guide-ai console test (`src/console.db.test.ts`, 14; PostgreSQL with pgvector, two databases) | A bound token with its proof accepted. Refused: no proof; the Bearer scheme with a bound token, even with a proof; a proof for another method, URL, host, token or key; an old proof or one from the future; a proof without an identifier; a malformed proof; a replayed proof (only SHA-256 digests kept); a bearer token from the console's client; the DPoP scheme with an unbound token; a malformed confirmation; a bound token claiming `Bearer`; another tenant or no Guide role. The queue from real public conversations: newest first, the counts, a rating filter, paging with `after`, bad queries refused. An evaluator's review, its note with a synthetic identity number redacted; `corrected` refused to an evaluator and accepted from an editor. Unknown items, bad bodies, staff without a Guide role refused. Withdrawal: not searched, not cited, the version moved on, the reason redacted, a second withdrawal refused, an evaluator refused, bad reasons refused; registering again brings it back. The tables' new constraints and the service account's grants |
| guide-ai configuration tests | `GUIDE_PUBLIC_URLS` (origins only; required outside dev and test), `GUIDE_DPOP_REQUIRED_CLIENTS` |
| guide-ai full suite | 198 / 198 on pgvector 0.8.7; the retrieval test's withdrawal now records who, when and why |
| Realm checks | The three realm files conform; the staff realm's 68 negative controls rejected (10 new) |
| Realm test with a real Keycloak 26.8.1 (`infra/tests/keycloak-realms/run.sh`, part `login`) | Both realms import; after the policy the live staff realm conforms with the Guide client's key pinned (69 negative controls); all checks passed |

## 7. Part 2: the Workspace's pages

Built in the pull request stacked on part 1 (branch `claude/phase-10-wp8b-pages`).

- **Sign-in.** The Workspace (`APP_MODE=workspace` with `GUIDE_URL`) signs the officer in to `civora-guide-web`
  (`GUIDE_CLIENT_ID`) from their Keycloak session, without asking (`prompt=none`). The client has its own callback
  (`/auth/guide/callback`), its pending-login cookie reaches only that path, and its tokens are bound to a new DPoP key.
  The callback refuses an ID token for anyone but the person of the Workspace session. The Guide tokens stay in the
  server's session beside the core's: guide-ai never sees a core token, and the core never sees a Guide token. The
  browser holds neither and never calls guide-ai.
- **Sign-in loops.** A silent attempt that fails becomes one ordinary sign-in. If that fails too, the page shows its
  notice and a link to sign in, and does not try again on its own. Without this rule, a Keycloak session of another
  account would send the browser round in a loop.
- **Calls.** `lib/guide-admin.ts` calls `/v1/admin/...` only. A path that a URL parser would rewrite (dot segments,
  encoded dots or slashes, a double slash) is refused before anything is sent. It refreshes the token when due. A 401
  drops the Guide token and the officer signs in again; a 403 is guide-ai's answer and is shown as such. Every answer
  is checked against guide-ai's views before it is shown, and an answer out of shape counts as guide-ai being out of
  reach.
- **Pages** under `/<lang>/workspace/guide`, in Arabic (right to left), French and English, with a link in the
  Workspace's navigation:
  - corpus and gateway: the sources (editors only; index again, withdraw with a reason of 3 to 300 characters), the
    model routes and whether a model is loaded, the operator's switches, the use of the last two days;
  - evaluation runs: the latest first; a form to start one (evaluators only: sets, languages, questions per language);
    one run with its sets and their status, its figures per language and pooled, the red team and the gates. On draft
    sets every page says the figures are estimates, never acceptance;
  - the review queue: filter by review and rating, 20 at a time with a link to older ones; the question as stored,
    with counts of what the redactor removed; the answer's record; "reviewed" for both roles, "corrected" for editors
    only, with an optional note that guide-ai redacts.
  Each action is offered only to the role guide-ai allows it to; guide-ai checks again in any case. An officer without
  a Guide role, or of another organisation than the cell operator, sees no console.
- **Tests.** Unit tests (`apps/web/lib/guide-admin.test.ts`): configuration, the client's sign-in, the call with its
  DPoP proof and refresh, refused paths, each parser against guide-ai's views. The realm test's `guide` part
  (`PARTS=guide infra/tests/keycloak-realms/run.sh`, and a half of its own in the nightly run) runs the whole journey
  with a real Keycloak 26.8.1, guide-ai on pgvector 0.8.7 with the 26 drafts and no model, and the Workspace's
  production build:
  - four synthetic staff accounts (an editor, an evaluator, an officer without a Guide role, an editor of another
    organisation);
  - re-index, withdraw (a short reason refused by the server) and restore a source;
  - a run followed to its end;
  - reviews and corrections, with a phone number redacted from a staff note;
  - axe-core on every page in the three languages.
  After the journey, the synthetic phone number given in a question, a comment and a note is searched for in both of
  guide-ai's databases (full dumps), its log and the Workspace's log.

## 8. Still needs people

- A review of part 2's pages, their wording in the three languages (PROPOSED, not yet read by native speakers, Q10-3)
  and their accessibility by people who use assistive technology; axe-core finds only part of what fails.

- The roles' scope and who holds them: the founder (with the operator).
- A security review of the new client and of guide-ai's token checks before any exposure.
- The review queue shows redacted questions; counsel decides how long they stay and who may read them (Q10-1).
