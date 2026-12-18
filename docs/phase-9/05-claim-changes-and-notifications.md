# 05 — Phase 9 week 2 design record: claim changes, fund callbacks, scheduled read, notifications, claim pages

| Field | Value |
|---|---|
| Phase | 9, Social Security and Education ([start record](00-phase-9-start-and-specification-audit.md)) |
| Week | 2 of 8: the timeline of changes (P9-F1), notifications (P9-F2), the claim pages (P9-D2 in part) and the "acting on behalf of" view on them (P9-F3), on top of week 1 ([02](02-claim-status-design.md)) |
| Status | **Built on synthetic data against a SIMULATED fund. Not accepted.** No fund is connected (S-01 to S-03 NOT STARTED, class 3) |
| Decision P9-DEC1 | **Still open.** Weeks 1 to 4 are the same under options (a), (b) and (c); weeks 5 to 7 are not started |
| Values marked PROPOSED | Defaults to build with, not decisions. New this week: PV-9 to PV-12 (§8), listed in [03](03-registers-and-acceptance-record.md) §3.2 |
| Texts | Drafts by the engineering team, not reviewed by native speakers; review requested in [04](04-review-requests.md) §2.3 and §2.4 (not sent) |

## 1. What was built

| Item | Where |
|---|---|
| Changes CIVORA saw, append-only, with row security (P9-F1) | migration `1767830400000_integrations-claim-changes.sql`: `integrations.status_change`, `apply_state` |
| Integrations outbox (ADR-008) and its relay by notifications | same migration: `integrations.outbox`, `claim_outbox`, `outbox_published`; `CLAIM_OUTBOX` in integrations' public API |
| Signed callbacks from the fund | `ports/status-feed.ts` (`verifyCallback`, `CallbackRejected`); the simulated fund's signing; `benefits/status-feed-webhooks.controller.ts` |
| Scheduled read of followed claims | `claim_due_reads`, `record_read`; `BenefitsModule` timer (`claimReadSchedule`) |
| Notifications to the holder and the agent (P9-F2) | migration `1767830460000_notifications-claims.sql` (69 templates); `notifications/planner.ts` |
| `GET /v1/benefits/claims/{id}` with the changes | `benefits.controller.ts` (`getBenefitClaim`), `ClaimDetailDto` |
| Metrics, alerts and their tests | `benefits/claims.metrics.ts`; group `civora-claims` in `infra/k8s/monitoring/civora-infrastructure-alerts.yaml`; `tests/civora-claims-alerts.test.yaml` |
| Gateway route for callbacks | `infra/tests/api-gateway/routes.yaml` route `status-feed-webhooks`; check 11 in `run.sh` |
| Citizen pages (P9-D2 in part, P9-F3) | `apps/web/app/[lang]/benefits/` (list, follow, one claim, stop); `lib/benefits.ts`; `lib/messages-benefits.ts`; inbox link |

## 2. Changes CIVORA saw (P9-F1)

Week 1 showed each claim's steps as the fund gives them (`history`). Week 2 adds what CIVORA itself saw, and when:
`integrations.status_change`, one row per change, oldest first in `changes` of the detail answer.

| Column | Meaning |
|---|---|
| `status`, `status_at`, `action`, `amount`, `currency` | The fund's answer at that moment |
| `source` | How CIVORA learned it: `follow` (when the claim was followed), `refresh` (a person looked at it), `read` (the scheduled read), `callback` (the fund's signed callback) |
| `seen_at` | When CIVORA saw it |

Rules, all in `integrations.apply_state`, one function so every path applies them the same way:

1. A **change** is a different status, or the same status with a different action asked of the person (a second missing
   document is news). The same answer again changes nothing.
2. An answer **older** than what CIVORA holds (a late callback, a slow read) changes nothing; it is reported as `older`.
   The API applies the same rule: when the fund's answer to a look is older than what a callback stored, the page shows
   the stored, newer state (a defect the end-to-end tests found and that is fixed; §7).
3. The table is **append-only**: update, delete and truncate are refused for every role, the owner included (error 42501).
   The application role can read through row security only; it cannot write changes, apply a state directly or read the
   outbox. Writes go through `SECURITY DEFINER` functions that take the caller from the transaction's settings.
4. **Row security**: the holder reads the changes of claims they follow; an agent reads the principal's once the API has
   checked the mandate and set the principal for the transaction (the API is the trust boundary, as in week 1, [02](02-claim-status-design.md)
   §4). Nobody reads them once the claim is no longer followed; the rows are kept, as subscriptions are (PV-6, Q9-6).
5. Going back below week 2's migration is refused while any change or outbox row exists: nothing is lost by a rollback.

## 3. How CIVORA learns of a change

### 3.1 Signed callbacks from the fund

`POST /v1/webhooks/status-feed/{provider}` takes no user token: the fund signs. The simulated fund signs like the
payment provider of Phase 8 (`t=<unix seconds>,v1=<hex HMAC-SHA-256>` in `x-sim-fund-signature`), with a callback key
derived from its one configured secret (`STATUS_FEED_SIM_SECRET`, at least 32 bytes).

Checked in this order, and nothing is kept for a refused callback:

| Check | Refusal |
|---|---|
| The provider exists in this cell | 404 |
| The signature, compared in constant time | 401 |
| Signed within 300 seconds of now (either side) | 401 |
| At most 16 KiB, valid JSON, a well-formed event id (8 to 128 of `A-Z a-z 0-9 . _ : -`), a fund this provider serves, a state the port accepts | 400 |

Then the event id is recorded (`integrations.callback_event`, key provider and event id); **a repeated event id is
answered `duplicate-event` and applied nothing** (replay protection inside the window). Event ids are forgotten after
30 days (PV-10). The state is applied to every followed claim with that fund and handle (two accounts can follow the
same claim when both hold its reference and check code). A callback about a
claim nobody follows is answered 200 `applied` like any other, so the answer does not tell a caller which claims are
followed; the metric records it as `no-claim`. Any error while applying answers 503 so that the fund delivers it again.

At the gateway, the route is separate from the authenticated API: POST only, 16 KiB at most, 300 per minute per client
address. A real fund's published addresses become an IP restriction there; the simulated fund has none.

### 3.2 The scheduled read

A fund may never call back. Every `STATUS_FEED_READ_SECONDS` (default 900; 60 to 86400; `off` turns it off), each core
instance takes up to 50 claims that nobody has asked about for `STATUS_FEED_READ_AFTER_SECONDS` (default 21600, six hours;
PV-9), oldest check first, and asks the fund. Claims that are no longer followed, paid or rejected are not read. Instances
share the work through a 120-second lease taken with `FOR UPDATE SKIP LOCKED`, so two instances never ask about the
same claim at once. A fund that does not answer leaves the last status, marked stale, as in week 1; the read outcome
(`changed`, `unchanged`, `older`, `not-found`, `error`, `unavailable`) is counted.

### 3.3 A person's look

Listing the claims or opening one asks the fund again (week 1). From week 2 a new status seen this way is a change
(`refresh`) and is told like the others.

## 4. Notifications (P9-F2)

A change writes rows in `integrations.outbox` in the same transaction (ADR-008); the notifications relay reads them through
integrations' public API (`CLAIM_OUTBOX`; ADR-001 unchanged) and plans the messages. One outbox event per recipient, so a
message stays unique by event and channel.

| Who | When | Channels | Templates |
|---|---|---|---|
| The holder | Every change seen by `refresh`, `read` or `callback`; never on `follow` (they have just seen it) | In the inbox and by e-mail; also by SMS for `action-needed`, `paid` and `rejected` (PV-12) | `claim.<status>` |
| The agent who followed it for the holder | The same changes, **while their mandate still covers `benefits:read`**, checked at the time of the change (PV-11) | In the inbox and by e-mail; never by SMS | `claim.agent-<status>` |

Rules:

- `claim.received` is never sent. `under-review`, `approved` and the other statuses are sent when they are a change; an
  `action-needed` with a new action is sent again.
- The agent's text does not name the principal; the check of the mandate writes no entry in the mandate's log (only uses
  by the agent are logged, week 1). Whether an agent may be told without a log entry is PROPOSED (PV-11) and asked of
  counsel (Q9-9).
- A revoked or expired mandate stops the agent's messages at the next change; the e2e test revokes one and checks.
- Every text says it is a prototype with synthetic data. Templates are text with `{reference}`, `{date}`, `{time}` and
  `{amount}`; SMS bodies are at most 300 characters; the date is in the cell's time zone.

## 5. Metrics, alerts and runbook

Metrics (no person, claim or reference in any label):

| Metric | Labels |
|---|---|
| `civora_claim_callbacks_total` | `provider`, `outcome` (`applied`, `duplicate-event`, `no-claim`) |
| `civora_claim_callbacks_rejected_total` | `provider`, `reason` (`signature`, `stale`, `malformed`, `unknown-fund`, `unknown-provider`) |
| `civora_claim_reads_total` | `provider`, `outcome` (`changed`, `unchanged`, `older`, `not-found`, `error`, `unavailable`) |

Alerts (rule group `civora-claims`, tested with promtool, including a check that a broken rule fails its test):

**`CivoraClaimCallbackSignatureFailures`** (page): more than 5 callbacks failing the signature or time check for one
provider in 10 minutes.

1. Look at `civora_claim_callbacks_rejected_total` by `reason`. Mostly `stale`: the fund's clock or ours has drifted, or
   callbacks are being replayed late; check NTP on the core nodes before anything else. Mostly `signature`: forged
   callbacks, or the callback secret changed on one side only.
2. Look at the gateway's access log for the route `status-feed-webhooks`: the client addresses. Callbacks from addresses
   that are not the fund's are an attack: block them at the gateway and open a security incident (ADR-024).
3. If the secret is out of step, change it on both sides together and restart the core; nothing is lost meanwhile, since
   the scheduled read (§3.2) still finds changes, only later.
4. No real fund is connected: in the prototype, this alert means a test, a mistake in the harness or an attack.

**`CivoraClaimReadsUnavailable`** (ticket): for 15 minutes, more than half of the scheduled reads of the last hour found
the fund unavailable.

1. People see the last status the fund gave, marked "not up to date", and hear of no change: nothing is wrong in CIVORA's
   data. Check the fund's status page or contact (none for the simulated fund).
2. Check the integration log for `status-feed` errors and the core's egress to the fund.
3. If the fund is down for a long time, consider `STATUS_FEED_READ_SECONDS=off` to stop asking; turn it back on after.
   Callbacks, if the fund sends them, still apply.

## 6. Pages (P9-D2 in part; P9-F3)

| Page | What it shows |
|---|---|
| `/{lang}/benefits` | The claims followed, each with its status, since when, and when the fund was last asked; "not up to date" when stale; the form to follow a claim (fund, reference, check code; the code is sent once and not kept) |
| `/{lang}/benefits/{id}` | One claim: status, amount if any, what the fund asks of the person, the steps at the fund, the changes CIVORA saw with how it learned each, and stopping following |
| Inbox | A message about a claim links to its page |

- Every page says the fund is **simulated** and the claims synthetic (any answer without `simulated: false` reads as
  simulated), and that the statuses, limits and reading interval are **proposed**.
- **Acting on behalf of**: when the person acts under a mandate (the banner of Phase 3 is on every page), the pages ask for
  the principal's claims with `?mandate=`; the core checks the mandate covers `benefits:read` (pages) or `benefits:submit`
  (following and stopping) and logs the use. Without such a mandate the page says the mandate does not cover claims.
- Statuses, actions, sources and funds are shown only from allow-lists; anything else reads "status not recognised".
  Notices are named in the URL from an allow-list, never the core's text.
- In Arabic, French and English. **Not yet driven by a browser**: the Chromium journey J3 with an accessibility audit is
  week 3 (P9-T1).

## 7. Tests

| Test | What it proves |
|---|---|
| `claim-changes.db.test.ts` (9) | §2's rules: first state on follow tells nobody; a change is told to the holder and, when asked, the agent; same or older answer changes nothing, another action is a change; row security; append-only; the scheduled read's choice and lease; callbacks once per event id and forgotten after 30 days; the outbox relay; refused rollback |
| `benefits.e2e.test.ts` (6 new, 13 in all) | Through HTTP with the real database: the detail with changes and 404 for another person; a callback reaches the holder's and the agent's inboxes, a replay changes nothing, a revoked mandate stops the agent's messages; an older answer does not hide a callback's newer state; callbacks refused before they are read; the scheduled read tells the holder |
| `simulated-fund.adapter.test.ts`, contract (2 new) | The simulated fund's callbacks verify; tampered, stale, oversized and malformed ones are refused with the right reason |
| `planner.test.ts` (1 new) | Which statuses are told, to whom, on which channels |
| `apps/web/lib/benefits.test.ts` (10) | Defensive reading of the core's answers, allow-lists, notices, the mandate parameter, amounts in millimes, the cell's time zone; every key in three languages |
| Alerts | `promtool test rules` on `civora-claims-alerts.test.yaml` |
| Gateway | `run.sh` check 11: no token needed on the callback route; GET refused; 20,000 bytes refused with 413 |

Found and fixed while testing: the simulated fund picks a random starting status, so tests pin the state before following;
and the API showed the fund's older answer over a newer state from a callback (§2, rule 2).

## 8. PROPOSED values introduced this week

| Id | Value | Decided by |
|---|---|---|
| PV-9 | Scheduled read every 15 minutes, of claims not asked about for 6 hours; paid and rejected claims not read | Founder; a fund (Q9-5) |
| PV-10 | Callback event ids kept 30 days to refuse replays | Founder; counsel (Q9-6) |
| PV-11 | The agent who followed a claim is told of its changes while their mandate covers `benefits:read`, by inbox and e-mail, without an entry in the mandate's log; the text does not name the principal | Founder; counsel (Q9-9) |
| PV-12 | SMS to the holder only, for `action-needed`, `paid` and `rejected` | Founder |

## 9. Open items and limits

| Item | Who | Blocks |
|---|---|---|
| Q9-5: a real fund, its callback scheme and addresses, its statuses | Founder, funds | A real adapter; the gateway's IP restriction |
| Q9-6: retention of changes, outbox rows and callback event ids | Counsel | A retention rule (rows are kept until then) |
| Q9-9: may the agent be told of the principal's claim changes, and must that be logged? ([04](04-review-requests.md) §1.6) | Counsel | PV-11 |
| Native-speaker review of the claim texts and templates | Reviewers | [04](04-review-requests.md) §2.3, §2.4 |
| The agent's message does not say whose claim it is: an agent for several people opens it to find out | Founder | A design choice to revisit with Q9-9 |
| Chromium journey J3 and its accessibility audit | Engineering | Week 3 |
| P9-DEC1 | Founder | Weeks 5 to 7 |
