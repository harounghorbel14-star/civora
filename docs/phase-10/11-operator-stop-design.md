# 11 — The operator's stop without a restart (work package 9, part b)

| | |
|---|---|
| Written | 30 December 2026 |
| Status | Built and tested on synthetic data and the 26 drafts, in guide-ai's tests on PostgreSQL, in the web app's tests, and through the Workspace's console in Chromium with real staff logins. **Deployed nowhere.** Who may stop and who may resume, the refresh interval and how long the history is kept are **PROPOSED** (P10-PV15). **Not acceptance**: Phase 10 is NOT accepted ([01](01-registers-and-acceptance-record.md) §5) |
| Specification | ADR-026 and Phase 2 doc 12 §12.4: "a kill switch per tenant and per agent (`ai.<agent>.enabled`)". [04](04-model-gateway-design.md) §4: "Turning it off **without** a restart, from the admin console, is work package 9." Work package 9 is split in three ([10](10-deployment-design.md)): part a deploys the Guide, part b (this record) is the stop, and part c is the security self-review and the 10a checklist |

## 1. What part b builds

- **A stop held in the guide store** (`guide_store.agent_stop`), read by every replica of guide-ai. It holds across
  replicas and restarts, and is not a file to edit or a process to restart (§3).
- **The gateway refuses a stopped agent's model calls, and aborts those in progress** (§2).
- **Two admin routes**, `POST /v1/admin/agents/{agent}:stop` and `:resume`, and the stops and their history in
  `GET /v1/admin/gateway` (§5).
- **A history of every stop and resume** (`guide_store.agent_stop_event`): who, when, why. The service's own account
  cannot rewrite it (§6).
- **The console**: the stop, the resume, the stops in force and the history, on the Guide console's gateway page in the
  Workspace, in Arabic, French and English (§7).

## 2. What a stop does

- **It only turns an agent off.** An agent's calls run when its switch is on (the country pack's default and the
  operator's overrides file, [04](04-model-gateway-design.md) §4) **and** it is not stopped. A stop never turns on an
  agent the pack or the file has off. Resuming lifts the stop and returns to what they say.
- **Its scope is one tenant, or the whole cell** (`*`). A stop for the whole cell and a stop for one tenant are
  separate. Resuming the whole cell does not lift a tenant's own stop.
- **A stopped agent's model calls are refused** as `disabled` ("stopped by the cell operator"). This is the same
  refusal as a switch that is off. Every replica also aborts the calls in progress that the stop covers, for that
  agent and that tenant, or for every tenant.
- **The public Guide keeps answering.** A refused model call makes the Guide quote the official passages, as when no
  model is loaded ([05](05-guide-api-design.md)). The answer is still cited. The stored record says why
  (`gateway_refusal = disabled`). Retrieval keeps BM25 and loses only the query's vectors.
- **What it is not:**
  - It is not a way to close the public routes. That belongs to the edge gateway, which has no route to the Guide
    (Q10-4).
  - It is not a standing setting. The pack and the overrides file are where an agent's switch is kept; a stop is for
    a stop now.
  - It does not change the corpus, the evaluation runs' records, or the guide store's other data.

## 3. Across replicas and restarts

- **Where it is kept.** The stops live in the guide store, the T2 database guide-ai alone uses
  ([05](05-guide-api-design.md), [10](10-deployment-design.md) §3). Every replica reads them there.
- **How fast it acts.**
  - On the replica that made the stop, it acts at once: new calls are refused and its own calls in progress are aborted.
  - Each replica checks a copy of the stops that is at most **2 s** old (PROPOSED P10-PV15), and refreshes it on that
    interval even when no call comes. Every other replica therefore refuses new calls, and aborts its calls in
    progress, within about 2 s.
  - Measured in the tests with a 100 ms interval: a call in progress on the other replica was aborted within the
    test's bound of 1 s.
- **Fail closed.** While the stops cannot be read (the guide store is down, or a read fails), every agent counts as
  stopped: new model calls are refused, and the Guide quotes. A replica that has not yet read them counts every agent
  as stopped too. guide-ai is not ready without the guide store in any case.
- **A failed read alone does not abort the calls in progress.** A short outage of the store would otherwise cut every
  answer being written. Those calls end at their deadline (60 s, P10-PV7), or as soon as a stop is read. After a failed
  read, the next good read treats every stop it finds as new: the calls in progress that those stops cover are aborted.
- **On restart** the stops are read again from the store, so a stop survives a restart and a new replica.

## 4. Who may stop, and who may resume (PROPOSED, P10-PV15)

| Action | Who | Why |
|---|---|---|
| Stop an agent | `guide-editor` or `guide-evaluator`, of the cell operator's tenant | Stopping is the safe direction: anyone who looks after the Guide may pull the brake |
| Resume it | `guide-editor` only | Starting the model again is the decision that needs the editor |

- Both need a staff token of the operator's tenant, bound to its key (DPoP) when it comes from the console, as the
  other admin routes do ([09](09-guide-console-design.md) §2).
- A reason of 3 to 300 characters is required. It is **redacted** like a staff note before it is stored or shown
  (P10-SEC2). The stop records who made it as `staff:<subject>`, the staff realm's subject.
- The roles' scope and who holds them are already the founder's and the operator's to decide
  ([01](01-registers-and-acceptance-record.md) §4). This table adds to that decision.

## 5. The API

| Route | Body | Answers |
|---|---|---|
| `POST /v1/admin/agents/{agent}:stop` | `{reason, tenant?}`; no `tenant` means the whole cell | 200 `{stopped: true, stop}`; 409 already stopped there; 400 a bad body or tenant id; 403 not a Guide role of the operator's tenant; 404 an unknown agent |
| `POST /v1/admin/agents/{agent}:resume` | `{reason, tenant?}` | 200 `{stopped: false, agent, tenant}`; 409 no such stop; 400; 403 (evaluators too); 404 |
| `GET /v1/admin/gateway` | | adds, for the operator's tenant, `switches[agent].stopped` and `.runs` (on and not stopped); `stops`, the stops in force; `stop_history`, the latest 20 stops and resumes. When they cannot be read, `stops` and `stop_history` are `null` rather than empty, and the console says so |

- `{agent}` is `guide` or `workspace-assistant`, the agents the gateway knows. Workspace AI does not exist yet (work
  package 12); its stop is in place for it.
- guide-ai logs each stop and resume at the `warn` level with the agent and the scope (`cell` or `tenant`). It never
  logs the reason or the tenant's id, as with every log it writes (P10-SEC4).

## 6. The store

| Table | What | The service's account may |
|---|---|---|
| `guide_store.agent_stop` | One row per stop in force: agent, tenant or `*`, when, by whom, why. Resuming deletes it | read, add, delete |
| `guide_store.agent_stop_event` | Every stop and resume: agent, scope, action, when, by whom, why; its expiry | read and add. Delete **only once it has expired**, under a row policy. Never update |

- The constraints know the two agents, and a scope of `*` or a tenant's id. A stop and its event are written in one
  transaction.
- The history is kept a year (PROPOSED P10-PV15), then purged hourly with the guide store's other expired data. It
  holds staff subjects and their reasons, redacted. Whether a year is right is a question for counsel, with the rest
  of the store (Q10-1).

## 7. The console

The gateway page of the Guide console ([09](09-guide-console-design.md)) shows:

- **the switches**, with two columns added: stopped by the operator, and whether model calls run;
- **the stops in force**: the agent, its scope (the whole cell, or an organisation's id), since when, by whom, why.
  Editors see a resume form on each;
- **a stop form for each agent**: a reason, and an organisation id. Leave the id empty to stop the agent for the whole
  cell;
- **the history**: the latest stops and resumes, newest first;
- **a warning when the stops cannot be read**, which tells the reader that guide-ai counts every agent as stopped.

As elsewhere in the console:

- The browser never calls guide-ai. The Workspace's server does, with the staff member's bound token.
- guide-ai decides who may do what. The page offers the resume to editors only, as guide-ai allows.
- The forms are server actions, post/redirect/get, with a notice for each outcome in three languages.

## 8. What was checked

| Check | Result |
|---|---|
| guide-ai's tests on PostgreSQL 16 with pgvector 0.8.7 | 207 / 207, three runs in a row. Among them: two replicas on one store, a stop on one aborting the other's calls in progress, for the whole cell and for one tenant; another tenant's call left running; fail closed while the store cannot be read, and recovery; the history newest first; the account refused when it updates or truncates the history, or deletes events before they expire; the purge; the routes, their roles, their bodies, the redacted reason; the public Guide quoting while stopped and answering with the model again once resumed |
| The web app's tests | 171 / 171; typecheck and production build pass |
| The Guide console journey in Chromium (staff realm of Keycloak 26.8.1, guide-ai on pgvector, the Workspace) | ALL CHECKS PASSED, 48 checks in 236 s, 11 of them new: 10 for the stop and the public Guide while stopped, and the phone-number search below. The first local run failed one check, the history read before the page had reloaded after the resume. That was the test's fault: it now waits for the resume's notice. The journey: the evaluator stops the Guide in Arabic; a reason carrying a phone number is redacted; an organisation id that is not one is refused; the evaluator is offered no resume; the public Guide still answers by quoting; the editor resumes in French, then stops and resumes Workspace AI for another organisation only; the history keeps all four. The phone number is then searched for in full dumps of both of guide-ai's databases and in the logs, and is not found. axe-core: no WCAG 2.2 A/AA violation, the page with a stop in force included |

## 9. What is not done

- **Deployed nowhere.** A stop has only ever acted in tests and in the dev cell.
- **No alert on a stop.** A stop is logged and shown in the console. Metrics and alerts are work package 8's, and none
  exists yet for the Guide.
- **The history is not in the core's audit chain.** It is in the guide store, apart from the core by design (P10-A2).
  Whether an operator needs the two in one place is open.
- **Workspace AI's stop is wired but tested only at the gateway**, because the agent does not exist yet (work package 12).

## 10. Still needs people

- Who may stop and who may resume, the 2 s interval and the year of history: PROPOSED (P10-PV15). The founder and the
  operator decide them, with the Guide roles' scope.
- Whether a year of the history, staff subjects and reasons included, is right: counsel (Q10-1).
- An independent review of the stop with the rest of the admin routes, before any exposure.
