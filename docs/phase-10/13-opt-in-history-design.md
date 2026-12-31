# 13 — The opt-in history of a signed-in person (work package 10, part a; 10b)

| | |
|---|---|
| Written | 31 December 2026 |
| Status | Built and tested on synthetic people and questions and the 26 drafts: in guide-ai's tests on PostgreSQL, in the web app's tests, and through the citizen web app in Chromium against the real citizens realm (§8). **Deployed nowhere.** The `/v1/guide/*` routes, these included, are **not opened on the edge gateway** (Q10-4). How long the history is kept, what turning it off deletes, its limit and its wording are **PROPOSED** (P10-PV17). The lawful basis is counsel's (Q10-1). **Not reviewed. Not acceptance**: Phase 10 is NOT accepted, and 10a is NOT accepted ([01](01-registers-and-acceptance-record.md) §5) |
| Specification | P10-D8: "10b opt-in history: `guide.conversation`, only for a signed-in person who opts in, retention-limited, deletable by that person". P10-DB6: "`guide.conversation` (10b, opt-in, retention-limited)". The roadmap's work package 10 ([00](00-phase-10-start-and-specification-audit.md) §5): "10b: opt-in history; explanation of notices with local redaction". This record is part a, the history. Part b, the notices (P10-D9), is [14](14-notice-explanation-design.md) |

## 1. What part a builds

- **The history is off until the person turns it on.** A signed-in person can turn it on, see their conversations,
  read each one back, delete one, and turn the history off. Turning it off deletes everything it held (§4).
- **guide-ai knows a person only by a pairwise subject** from the Guide's own client in the citizens realm. That
  subject differs from the one the core and the relying parties see, and it cannot be joined with them without
  Keycloak's salt (§2).
- **The citizen web app holds the person's Guide token**, bound to its own DPoP key, next to the core's tokens in the
  server-side session. It asks for the token without asking the person again, and checks the token comes from the same
  Keycloak session (§3). The browser never calls guide-ai and holds no token.
- **guide-ai's person routes**, `/v1/guide/me…`. Each one checks the token, its proof and the owner on every request
  (§5).
- **The pages**: the history (`/{lang}/guide/history`), one conversation (`/{lang}/guide/history/{id}`), and a line on
  the Guide's page saying a conversation is kept. All are in Arabic, French and English (§6).

Anonymous use of the Guide does not change ([05](05-guide-api-design.md), [08](08-guide-in-the-apps-design.md)). A
person who is not signed in, or who has the history off, gets the 10a behaviour: 30 days, then aggregates only
(P10-PV3).

## 2. Who guide-ai knows: a pairwise subject

The Guide's client in the citizens realm, `civora-guide-web`, uses the same client id as the Guide console's client in
the staff realm ([09](09-guide-console-design.md)), but it is a separate client in a separate realm:

- **A pairwise subject** (`oidc-sha256-pairwise-sub-mapper`). The `sub` in the Guide's tokens is a hash of the
  person's Keycloak id with a salt that only Keycloak holds. The core, the relying parties and the health bridge never
  see that value, and guide-ai never sees theirs. So a leak of guide-ai's store cannot be joined with the core's
  records by subject.
- **The salt stays out of the core.** `apply-realm-policy.py --pairwise-out` exports the relying parties' salts for
  the core's `PAIRWISE_SECTORS_FILE` (Phase 4). It now exports **relying parties only**
  (`civora.client-kind = relying-party`), so the Guide's salt never reaches the core. The realm test checks the
  exported file is not empty and does not name `civora-guide-web`.
- **What the client may do**: confidential, `private_key_jwt` (ES256) with the web app's key, PAR required, PKCE
  S256, tokens bound to a DPoP key, the standard flow only. The audience `civora-guide` goes in the access token only.
  The client has no `tenant_id` claim: a citizen belongs to no tenant.
- **One host for its callbacks.** With a pairwise subject and no sector identifier URI, Keycloak refuses redirect URIs
  on more than one host. The deployment therefore replaces the realm file's placeholder
  (`https://app.civora-cell.invalid/auth/guide/callback`) with the web app's own callback; it does not add to it. The
  realm test checks that Keycloak refuses a second host.
- **A resource client `civora-guide`** in the citizens realm, as in the staff realm. Keycloak adds a client audience
  only when a client of that id exists in the realm. Without one it leaves the audience out silently, and guide-ai
  refuses every token. The live journey found this (§8): the first realm file had no such client, and the tokens
  carried `aud: account` only. guide-ai's unit tests could not see it, because they sign their own tokens.
- **The realm checker** (`check-realm-security.py`) requires all of this for the citizens profile. It has 11 new
  negative controls:
  - no pairwise mapper;
  - a tenant claim;
  - the core's audience;
  - no Guide audience;
  - a client secret;
  - no DPoP;
  - no PAR;
  - an unknown client id;
  - the citizen web app's own client carrying the Guide audience;
  - no `civora-guide` resource client;
  - no `civora-health` resource client.

  A new rule for every realm refuses an audience mapper that names no client of the realm. The staff profile has a
  control for its own `civora-guide` resource client.
- **What guide-ai accepts** (`src/auth/citizen.ts`): a token from the citizens realm's issuer, which must differ from
  the staff issuer; the audience `civora-guide`; `typ` DPoP with `cnf.jkt`; an `azp` in `GUIDE_CITIZEN_CLIENTS`
  (default `civora-guide-web`); no `tenant_id`; and a `sub` of 1 to 255 safe characters. Then it checks a DPoP proof
  for that request and key. A proof is used only once.

## 3. The web app: one sign-in, the same session

- **Connecting the Guide.** From the history page, "Connect the Guide" starts the Guide client's sign-in. This is the
  same flow the Workspace uses for the console (PAR, PKCE, a fresh DPoP key, `prompt=none`
  ([09](09-guide-console-design.md) §2)). The person is already signed in to the realm, so Keycloak does not ask
  again.
- **The same Keycloak session, not the same subject.** In the Workspace the console checks that the Guide token's
  subject is the session's subject. In the citizen app the subjects differ on purpose (§2), so the callback compares
  the `sid` of the Guide's ID token with the `sid` of the session's own ID token instead. Both must be present and
  equal. Otherwise the token is refused ("another account") and nothing is stored.
- **What the session holds.** The Guide's tokens and their DPoP key sit next to the core's, server-side
  ([08](08-guide-in-the-apps-design.md)). When guide-ai refuses the token, the web app drops it and the page offers to
  connect again. The core's tokens are untouched.
- **Which calls.** The web app sends the person's Guide token only to the history routes and to the start of a
  conversation (`guideHistoryCall`), never to the admin routes. A path that is not on that list is refused before any
  request, including a dot segment, an encoded slash or a query. A call never follows a redirect. It forwards the
  person's address so guide-ai's limits count per person.
- **A conversation started while signed in.** When the person has connected the Guide, the web app starts each new
  conversation with their token. guide-ai answers `in_history: true` only if their history is on. The web app keeps
  that in the conversation's cookie (a `.h` suffix) and the page says the conversation is kept, with a link to the
  history. The messages themselves still go through the conversation's own secret, as in 10a.

## 4. What is kept, how long, and what "off" deletes (PROPOSED, P10-PV17)

- **Off by default.** guide-ai keeps no row for a person until they turn the history on.
- **On.** A row in `guide_store.person` holds the subject, when the history was turned on, and when the row expires.
  A conversation started with the person's token while their history is on is owned by them, and it is kept **90
  days** (`HISTORY_DAYS`) instead of 30. Its messages and feedback expire with it. The row expires with the person's
  last conversation, or 90 days after the history was turned on.
- **What is kept is what 10a keeps**: the redacted question (identifiers, numbers, e-mail addresses and introduced
  names replaced, [05](05-guide-api-design.md) §3.1), the answer, the procedures and passages cited, and the outcome.
  Nothing else about the person.
- **Delete one.** The person deletes a conversation and its messages and feedback at once.
- **Off.** Turning it off asks for a confirmation (the page requires the box, and the server refuses without it). It
  then deletes the person row and, through `ON DELETE CASCADE`, every conversation it owns, with their messages and
  feedback. Nothing is kept "off", and nothing goes into the daily counts: those count only conversations that expire.
  A conversation started after that is anonymous.
- **Expiry.** The hourly purge ([05](05-guide-api-design.md) §5) also deletes expired person rows.
- **Why 90 days and "off deletes all".** These are the developer's choices to build with: long enough to find an
  answer again, short enough to hold little. Whether they are right, and whether a redacted question is personal data,
  are counsel's (Q10-1).

## 5. guide-ai's routes

Each route needs the person's Guide token (`authorization: DPoP …`) and a DPoP proof. A bad token or proof gives 401.
A cell that does not trust a citizens realm (no `OIDC_ISSUER_CITIZENS`) answers 404, "this cell keeps no history".

| Route | Answer |
|---|---|
| `GET /v1/guide/me` | `{history, since, retention_days}` |
| `POST /v1/guide/me/history:on` (body `{}`) | `{history: true, since, retention_days}` |
| `POST /v1/guide/me/history:off` (body `{}`) | `{history: false, deleted_conversations}` |
| `GET /v1/guide/me/conversations` | `{retention_days, conversations: [{conversation_id, created_at, expires_at, messages, first_question}]}`, newest first, at most 50 |
| `GET /v1/guide/me/conversations/{id}` | `{conversation, messages: [{message_id, position, question, outcome, refusal, answer, procedures, citations, draft, created_at}]}` |
| `DELETE /v1/guide/me/conversations/{id}` | 204 |
| `POST /v1/guide/conversations` with the token | as in 10a, plus `in_history` |

- **The owner is in every query.** Each read and delete filters on the owner's subject. A conversation someone else
  owns is "not found" (404), exactly like one that does not exist. The store has no row-level security for this. The
  owner filter is in the queries, and the tests prove it: they read and delete another person's conversation and get
  404. Removing the filter from either query makes those tests fail (§8).
- **The first question** in the list is its first 160 characters, as stored (redacted).
- **Limits (PROPOSED, P10-PV10).** 60 requests per person in 10 minutes on the person routes (`history` in the
  metrics), on top of the public limits per client.
- **Metrics.** Six route names (`me`, `history-on`, `history-off`, `history-list`, `history-read`, `history-delete`)
  from the fixed list. No subject or id ever becomes a label.

## 6. The pages

- **The history page** (`/{lang}/guide/history`) has several states:
  - not signed in: a sign-in link;
  - signed in without the Guide connected: "Connect the Guide";
  - connected: the state of the history. When it is off, a "Turn on" button. When it is on, the date it was turned on
    and the 90 days, the list of conversations, and "Turn off" with the confirmation.
- **A conversation** (`/{lang}/guide/history/{id}`) shows each exchange read-only: the question as stored (redacted),
  the answer or the refusal, the procedures, and the draft mark. It has a delete button and a link back. It cannot be
  continued: a new question starts a new conversation.
- **On the Guide's page**: a link to the history when signed in, and a line under an answer when the conversation is
  kept.
- **The web app checks what guide-ai answers** before a page shows it (`lib/guide-history.ts`). It checks UUIDs, dates,
  the outcome, procedure codes and lengths. Anything else is treated as "unavailable".
- **The wording** in three languages is PROPOSED (P10-PV17). Native speakers have not read it (Q10-3).

## 7. Settings

| Service | Setting | Meaning |
|---|---|---|
| guide-ai | `OIDC_ISSUER_CITIZENS` | The citizens realm's issuer; without it there is no history (404). It must differ from the staff issuer, and use https outside dev and test |
| guide-ai | `OIDC_JWKS_URL_CITIZENS` | Its keys, if not at the issuer's usual place |
| guide-ai | `GUIDE_CITIZEN_CLIENTS` | Clients whose tokens are accepted (default `civora-guide-web`) |
| web (citizen) | `GUIDE_URL`, `GUIDE_CLIENT_ID` | As for the Guide page; with them, the history pages and the Guide client's sign-in are on |
| realm | `civora-guide-web` in `civora-citizens.json` | §2; its public key from `apply-realm-policy.py --guide-client-jwks`: the citizen web app's own key, as for its health client. The dev cell (`dev-cell-up.sh`) and the realm test both pin it |
| chart | `identity.issuerCitizens` (`civora-guide`) | Sets `OIDC_ISSUER_CITIZENS`, and its keys from `identity.keycloakInternalUrl`. Empty: no history. https outside dev and test, and never the staff realm (both refused by the chart; `validate-manifests.sh` checks the refusals). Set in the local and staging values and in the dev cell |

## 8. What was checked

- **guide-ai, 221 tests on PostgreSQL 16 with pgvector**, all passing. The 8 new ones (`src/history.db.test.ts`)
  cover:
  - no citizens realm (404);
  - 14 kinds of bad token or proof (401), including a proof used twice;
  - off by default;
  - on: the conversation is kept 90 days, its first question is redacted, and another person cannot read or delete
    it;
  - delete one, then "off" deleting the rest with their messages and feedback;
  - expiry with a clock moved forward;
  - the database's constraints and grants;
  - the person limit (the 61st request is refused and counted).
- **Mutation controls**, each run separately and then restored:
  - reading without the owner filter: the cross-person test fails;
  - deleting without it: the cross-person and deletion tests fail;
  - `ON DELETE SET NULL` instead of `CASCADE`: the "off" test fails.
- **The web app**: 181 tests (10 new) and `next build`. The new tests cover:
  - which app gets the history;
  - the same-session check: equal, different or missing `sid`, and the Workspace's subject check;
  - the `sid` from the ID token;
  - the token, proof, address and no-redirect on each call;
  - the allowed paths, and the refused ones (admin, dot segments, encoded, queries);
  - a refused token dropped;
  - the checks on guide-ai's answers;
  - the `.h` cookie;
  - the texts and notices.
- **The realm checker**: citizens 61 negative controls rejected, staff 69, dev 10.
- **Through the citizen web app in Chromium**, against the real citizens realm (Keycloak 26.8.1), guide-ai on
  PostgreSQL with the 26 drafts and no model (`PARTS=guide`, `guide-history.cjs`). The realm test's `guide` part passes
  70 checks, 22 of them this journey:
  - two synthetic citizens sign in, connect the Guide without being asked again, and find the history off;
  - one turns it on and asks a question with a synthetic phone number in it. The conversation is listed without the
    number and reads back. The other citizen gets "not found" for it;
  - the first citizen deletes it, is refused "off" without the confirmation, turns it off with it, and the next
    conversation is not kept. The other citizen's history is untouched;
  - the browser never calls guide-ai and holds no token;
  - axe-core finds no WCAG 2.2 A or AA violation on the history pages in ar, fr and en;
  - after the run, neither guide-ai's databases nor its log nor the web app's log hold the phone number, and guide-ai's
    store holds no Keycloak account id.
- **The crypto inventory** lists the new verifier (ES256, PS256, RS256, verification only).
- **The chart**: `validate-manifests.sh` passes 95 checks. It refuses an http citizens issuer and the staff realm given
  as the citizens issuer.

## 9. What is not done

- **Part b, the notices** (P10-D9): built after this record, in [14](14-notice-explanation-design.md). A kept notice is
  a conversation of its own in the history, of kind `notice`. Photos need an OCR engine decision (Q10-10).
- **No export.** The person can read and delete, but cannot download their history. A right of access through the
  core's export (Phase 4) does not include guide-ai's store. That is a question for counsel (Q10-1) and the founder.
- **No continuation.** A kept conversation is read-only. Continuing one would mean handing its secret back to the
  browser.
- **The Workspace** keeps no history for staff. P10-D8 is for citizens.
- **Not opened on the edge**, like every `/v1/guide/*` route (Q10-4).

## 10. Still needs people

| Item | Who |
|---|---|
| The lawful basis for keeping a person's history; whether 90 days and "off deletes all" are right; whether a redacted question is personal data; the privacy wording on the page; access and export rights for guide-ai's store (P10-PV17) | Counsel (Q10-1) |
| The pages' wording in Arabic, French and English | Native speakers (Q10-3) |
| The Guide client in the citizens realm and its pairwise salt, the sid check, and the owner filter in place of row-level security | An independent security reviewer |
| Opening the routes on the edge gateway, with the other Guide routes | The founder (Q10-4) |
