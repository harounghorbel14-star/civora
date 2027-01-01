# 15 — Hand-off to a person: the call centre's console (work package 11, part a; 10b)

| | |
|---|---|
| Written | 1 January 2027 |
| Status | Built and tested on synthetic conversations and the 26 drafts: in guide-ai's tests on PostgreSQL, in the web app's tests, in Chromium, and against the real staff realm for the agent's side (§9). **Deployed nowhere.** The person's routes are **not opened on the edge gateway** (Q10-4). The limits, the wording and the year the steps are kept are **PROPOSED** (P10-PV20, P10-PV21). Who answers, when, and how fast is **not decided** (Q10-11). **Not reviewed. Not acceptance**: Phase 10 is NOT accepted, and 10a is NOT accepted ([01](01-registers-and-acceptance-record.md) §5) |
| Specification | P10-D11: "10b hand-off to human agents (call-centre console). The person asks for a human; an agent in the Workspace sees the redacted conversation and answers; every hand-off and answer is logged." P10-F4: "10b adds hand-off to a human". The roadmap's work package 11 ([00](00-phase-10-start-and-specification-audit.md) §5): "10b: voice pilot behind a flag; hand-off console". The voice pilot is part b, and waits for Q10-6 |

## 1. What part a builds

- **"Talk to a person", from the Guide.** The Guide page links to `/{lang}/guide/handoff`, in Arabic, French and
  English, for anyone. After at least one question, a person may ask for a person, with a note if they wish. The page
  says what the agent will see (the conversation as stored, personal data removed) and asks the person to agree to it.
  The page then shows where the request is: waiting, taken, answered or withdrawn. It shows the answer when it comes.
- **The queue, in the Workspace.** A new section of the Guide console, `/{lang}/workspace/guide/handoffs`, for the
  cell operator's staff with the new role `guide-agent` only. An agent sees the open requests, oldest first. They open
  one to read the conversation and the note, take it, and answer it in writing or give it back.
- **Everything is logged.** Each request, each reading, each take, give-back, answer and withdrawal is a step with
  its time and who did it. A step holds no text (§5).

No account is needed. guide-ai knows a person only by the conversation's secret, as for a question ([05](05-guide-api-design.md) §6).
A signed-in person with their history on also finds the answer in their history ([13](13-opt-in-history-design.md)).

## 2. A hand-off, step by step

1. The person asks the Guide at least one question. A conversation with no question cannot be handed off (409).
2. On the hand-off page, the person may write a note (up to 500 characters) and must tick that they agree. The web app
   sends `{ui_language, note?}` with the conversation's secret, from its HttpOnly cookie.
3. guide-ai redacts the note like a question (P10-SEC2, [05](05-guide-api-design.md) §3.1), stores the hand-off as
   **waiting**, and logs the step `requested` by `person`. One hand-off per conversation: a second request is a 409.
4. An agent opens the queue and then the hand-off. guide-ai logs `viewed` by that agent, each time.
5. The agent takes it. It is now **claimed**, by that agent alone: another agent cannot take it, answer it or give it
   back (409). The agent who took it may give it back to the queue (`released`).
6. The agent answers in writing (up to 2,000 characters). The answer goes to the person as written, so guide-ai checks
   it with the notice redactor ([14](14-notice-explanation-design.md) §3). If it holds what looks like personal data
   (a phone number, an identity number, a name after a civility, an address), guide-ai refuses it with a 422 and says
   which kinds. It never changes the answer silently. The agent rewrites it, pointing to the office in the directory.
7. The answer closes the hand-off: **answered**. Nothing about it changes after that (a database trigger).
8. The person comes back to the page, or to their history, and reads the answer. The page says it is information from
   an agent, not a decision on their case.
9. Until it is answered, the person may withdraw it: **withdrawn**, also final.

## 3. The store

Two tables in `guide_store`, in the migration `1768176000000_guide-handoff.sql`:

| Table | What it holds |
|---|---|
| `handoff` | One row per conversation at most (`conversation_id` unique, deleted with the conversation). The state; the page's language; the note, redacted (1 to 600 characters stored); when it was asked. The agent's subject (`staff:<subject>`) and time when taken; the answer, who answered and when; when withdrawn |
| `handoff_event` | The steps: `requested`, `claimed`, `released`, `viewed`, `answered`, `withdrawn`; when; by `person` or `staff:<subject>`; when the step may be deleted. **No text** |

The database holds the rules, not only the code:

- A check on the state: a waiting hand-off has no agent and no answer; a claimed one has an agent and no answer; an
  answered one has an agent, an answer, the same agent as answerer, and an answer after the take; a withdrawn one has
  its time. Each term of the check is written so that a missing value fails it (a comparison with `NULL` would pass).
- The trigger `handoff_final` refuses any change to an answered or withdrawn hand-off, and any change to what the
  person asked (the note, the language, when, which conversation).
- A step's actor is `person` for `requested` and `withdrawn`, and an agent for the others.
- guide-ai's account may read and add steps, and delete only those whose time has passed (row-level security).

## 4. Who sees what

| Who | Sees |
|---|---|
| The person | Their own hand-off, through the conversation's secret: its state, when it was asked, answered or withdrawn, and the answer. Not the agent's identity |
| An agent (`guide-agent`, the operator's tenant) | The queue; a hand-off's conversation as stored (the questions redacted, the Guide's answers and refusals), the note (redacted), its steps. Whether it is taken, and whether by them: "you" or "an agent", never another agent's subject |
| An editor or an evaluator | No hand-off: guide-ai refuses them (403), and the console does not offer the section |
| An agent | Nothing else of the Guide: the corpus, the runs and the review queue refuse them. The Workspace's link to the console takes them to the queue |

The role `guide-agent` is added to the staff realm (`infra/keycloak/realms/civora-staff.json`). guide-ai checks the
role and the operator's tenant on every call ([09](09-guide-console-design.md) §5). An agent signs in to the console's
own client, as editors do, with a bound token (DPoP).

## 5. What is kept, and how long (PROPOSED, P10-PV20)

| What | How long |
|---|---|
| The hand-off (the note, the answer, who took and answered it) | As long as its conversation: 30 days, or 90 days in a signed-in person's history. It is deleted with the conversation: at expiry, when the person deletes the conversation or turns their history off |
| Its steps (no text) | 365 days, even after the conversation is gone, so that who read and who answered stays known. Deleted by the purge guide-ai already runs every hour |
| The log line `guide handoff` | The step and the redactor's counts for a note; no text, no id |
| The counter `civora_guide_handoffs_total{action}` | `requested`, `claimed`, `released`, `answered`, `withdrawn` |

## 6. The routes

The person's routes, with the conversation's secret (`Authorization: Bearer <token>`), as for a question:

| Route | Body | Answer |
|---|---|---|
| `POST /v1/guide/conversations/{id}/handoff` | `{ui_language, note?}`; note 1 to 500 characters | 201, the hand-off; 409 if there is one, or no question yet |
| `GET /v1/guide/conversations/{id}/handoff` | none | 200, the hand-off; 404 `no such hand-off` if none was asked |
| `POST /v1/guide/conversations/{id}/handoff:withdraw` | `{}` | 200; 409 if answered or withdrawn |

The person sees `{handoff_id, state, ui_language, requested_at, answered_at, withdrawn_at, answer}`.

The agent's routes, with a staff token of the role `guide-agent`:

| Route | Body | Answer |
|---|---|---|
| `GET /v1/admin/handoffs?state=&after=` | none | The counts by state; up to 50 hand-offs, oldest first (open, the default: waiting or taken); the next page |
| `GET /v1/admin/handoffs/{id}` | none | The hand-off, its steps, its conversation's messages as stored. Logs `viewed` |
| `POST /v1/admin/handoffs/{id}:claim` | `{}` | 200; 409 if taken by another agent, answered or withdrawn |
| `POST /v1/admin/handoffs/{id}:release` | `{}` | 200; 409 if not taken by this agent |
| `POST /v1/admin/handoffs/{id}:answer` | `{text}`, 1 to 2,000 characters | 200, answered; 422 if it looks like personal data; 409 if not taken by this agent |

**Limit:** 20 requests per client in 10 minutes, for the person's three routes together (P10-PV20). **Not on the edge
gateway** (Q10-4). The operator's stop ([11](11-operator-stop-design.md)) stops models, not people: a hand-off still
works while the Guide is stopped.

## 7. The pages (PROPOSED wording, P10-PV21)

- **The person's page**, `/{lang}/guide/handoff`, a server page: it works without scripts. With no conversation, it
  says to ask the Guide first. With one, it shows the privacy note (what the agent sees), the note field, the agreement
  and the button. Then the state, the time, the answer with a note that it is information and not a decision, and the
  way to withdraw or to start a new conversation.
- **The queue**, `/{lang}/workspace/guide/handoffs`: a filter by state, the counts, one card per hand-off (when, state,
  language, how many exchanges, taken by you or by an agent, the first question).
- **One hand-off**, `/{lang}/workspace/guide/handoffs/{id}`: the note, the conversation, the buttons that its state
  allows (take; answer and give back, for the agent who took it), the answer once given, its steps.
- **The history**: a conversation with a hand-off shows it, with its answer.

## 8. Settings

None. The hand-off uses guide-ai's guide store and the staff realm it already has. A cell with no guide store answers
404 on these routes.

## 9. Evidence

| Check | Result |
|---|---|
| guide-ai on PostgreSQL (`src/handoff.db.test.ts`): the request's rules (no question, one per conversation, a note redacted); the roles (an editor, an evaluator and another tenant refused, no token 401); the take is exclusive; an answer with a phone number refused (422); the steps by who; give back and withdraw; the history shows the answer; history off deletes the hand-off and keeps the steps, whose columns hold no text; the database's rules (the check, the trigger, the actor); the purge of old steps; the counter; route names | 7 / 7; the whole suite 246 / 246 with the database |
| The web app's tests (`lib/guide-handoff.test.ts`): the note, the answer, the person's view and its states, the queue, one hand-off, the filter, the history with a hand-off, the notices and titles in three languages | 194 / 194 (the whole suite) |
| Chromium (`infra/tests/guide-web/guide-web.cjs`, §4c): in each language, a hand-off asked from the Guide page and its answer read on the same page; the identity number in the note not stored; without scripts, asked and withdrawn; axe-core (WCAG 2.2 A and AA) on each page | 93 / 93 (18 new) |
| The staff realm (`infra/tests/keycloak-realms/guide-console.cjs`), against Keycloak 26.8.1: an agent with a security key lands on the queue from the Workspace's link, reads the hand-off (the phone number in the note removed), takes it, has an answer with a phone number refused, answers; each page shown logged as a reading; the person reads the answer; the editor has no queue and no hand-off section; the agent has no review queue; axe-core on the agent's pages in three languages; the phone number of the note and of the refused answer in neither of guide-ai's databases (full dumps) nor its log nor the Workspace's. The static check found the role's description over Keycloak's 255 characters before the import (fixed) | The `guide` part: 87 checks, all passing (12 new); staff realm 69 negative controls rejected |

Only synthetic conversations and the 26 drafts were used. No real person's data.

## 10. What is not done

- **Nobody is told** that a hand-off is waiting or answered. An agent looks at the queue; a person comes back to the
  page. Notifying a signed-in person would go through the core's notifications (Q10-11).
- **No service hours, no response target, no waiting time shown.** These need the operator's call centre (Q10-11).
- **An answer cannot give a phone number or an office's address**, since the check refuses them. The agent points to
  the directory. Whether official contacts should be allowed in answers, and how, is for the founder (Q10-11).
- **A hand-off stays taken if its agent never answers** (S10-14, [17](17-phase-10-review-and-acceptance-checklist.md) §1): only
  that agent can give it back. To be settled with Q10-11.
- **No assignment, no priority, no transfer between agents** beyond giving a hand-off back.
- **Voice** is part b, and waits for Q10-6.

## 11. Still needs people

- **Q10-11**: who answers (the operator's call centre, or the institutions), their hours, a response target, telling
  signed-in people, and official contacts in answers.
- **Counsel (Q10-1)**: agents read conversations (redacted); the steps keep staff subjects for a year (P10-PV20); the
  privacy note on the person's page (P10-PV21).
- **Native speakers (Q10-3)**: the pages' wording in Arabic, French and English.
- **The founder and the operator**: who holds `guide-agent`.
- **An independent reviewer**: the routes and the role before any exposure; the answer check's limits (it misses what
  the notice redactor misses, [14](14-notice-explanation-design.md) §3).
- **People who use assistive technology**: the pages; axe-core finds only part of what fails.
