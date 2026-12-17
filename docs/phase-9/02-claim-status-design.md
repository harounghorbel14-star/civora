# Phase 9 — Week 1 design record: claim statuses from social funds

| Field | Value |
|---|---|
| Phase | 9, Social Security and Education ([start record](00-phase-9-start-and-specification-audit.md)) |
| Week | 1 of 8 (§5 of the start record): P9-O1, P9-D1, P9-A1, P9-DB1, P9-API1, and the mandate-aware read of P9-F3 |
| Status | **Built on synthetic data against a SIMULATED fund. Not accepted.** Nothing here is a connection to a fund |
| Decision P9-DEC1 | **Still open** (start record §2.2). Weeks 1 to 4 are the same under options (a), (b) and (c), so this week does not decide it |
| Funds | S-01 CNAM, S-02 CNSS, S-03 CNRPS: NOT STARTED, class 3 ([register](../phase-0/integration-status-register.md)). Simulated mode only |
| Values marked PROPOSED | Need the founder's answer (Q9-5 for the claim reference, holder check and statuses; Q9-6 for retention); they are defaults to build with, not decisions |

## 1. What was built

| Item | Where |
|---|---|
| `StatusFeed` port, inbound (P9-A1) | `services/core/src/modules/integrations/ports/status-feed.ts` |
| SIMULATED fund adapter and its mode rule | `.../adapters/status-feed/simulated-fund/simulated-fund.adapter.ts` |
| Contract tests every adapter must pass | `.../adapters/status-feed/status-feed.contract.ts` (run for the simulated fund in `simulated-fund.adapter.test.ts`) |
| `integrations.status_subscription` and follow attempts (P9-DB1) | migration `1767744000000_integrations-status-subscription.sql` |
| Agent's use of a mandate recorded in its log (P9-F3) | migration `1767657600000_iam-mandate-use.sql`; `MANDATE_AUTHORITY` in identity-access's public API |
| `GET`, `POST /v1/benefits/claims`, `DELETE /v1/benefits/claims/{id}` (P9-API1) | `.../integrations/benefits/*`, Nest module `benefits.module.ts` |
| Web: the mandate log shows an agent's use ("The agent used the mandate: read benefits") in ar, fr, en; `benefits:submit` offered when giving a mandate | `apps/web/app/[lang]/mandates/page.tsx`, `lib/messages.ts` |

The claim pages for citizens and agents, the timeline, "action needed", the text message to the holder and journey J3 are weeks 2 and 3.

## 2. The port

### 2.1 Direction and name

The start record (P9-A1) found that Phase 2 doc 11 §11.2 gave `StatusFeed` the outbound direction, which nothing built. The specification governs: `StatusFeed` is **inbound**, statuses from a fund into CIVORA. CIVORA shows what the fund reports and decides nothing about a claim.

### 2.2 Operations

| Operation | Input | Answer | Errors |
|---|---|---|---|
| `follow` | fund code, claim reference, holder check, correlation id | an opaque **handle** and the claim's state | `ClaimNotFound`, `StatusFeedUnavailable` |
| `status` | fund code, handle, correlation id | the claim's state | `ClaimNotFound` (the fund no longer knows it), `StatusFeedUnavailable` |

- **Holder check (PROPOSED, Q9-5).** A reference alone is not proof that the person is the claim's holder: references can be printed on paper, guessed or shared. So the person also gives a value the fund gave the insured person with the reference. Which value a real fund can offer is not known (it could be a code on the claim receipt, or a check through the national eID once I-01 exists). The fund checks it; **CIVORA never stores it** and never logs it. The fund's answer is a handle, which CIVORA keeps and uses afterwards.
- **No enumeration.** An unknown reference, a wrong holder check and an unknown fund are the same `ClaimNotFound`, with the same message, and the API answers the same 404.
- **State.** A status from a PROPOSED list (`received`, `under-review`, `action-needed`, `approved`, `paid`, `rejected`), the time of the status, the steps so far (oldest first), an amount in the currency's smallest unit (millimes for TND) when approved or paid, and, for `action-needed`, what the fund asks (`missing-document`, `contact-fund`, `confirm-bank-details`; PROPOSED).
- **Integration log.** One line per call (port, provider, mode, operation, purpose "benefit claim status (P9-D1)", legal-basis reference "SIMULATED: no agreement (register S-01 NOT STARTED)", outcome, latency). Never the reference, the holder check or the handle; a test checks it.

### 2.3 Contract tests

Every adapter, in every mode, must pass `statusFeedContract` with a harness that drives the fund's side: following a claim answers a valid state and a handle that does not carry the holder check; a wrong check, an unknown reference, an unknown fund, an empty or injected reference are all `ClaimNotFound` with one message; an altered handle is `ClaimNotFound`; the fund's changes are reported and a forgotten claim becomes `ClaimNotFound`; a fund that does not answer is `StatusFeedUnavailable`, never `ClaimNotFound`.

### 2.4 The SIMULATED fund (P9-D1)

- Fund code `sim-fund`; provider `simulated-fund`; register entry S-01, class 3, so `assertModeAllowed` allows the simulated mode only (ADR-028).
- Any reference `SIM-` followed by eight capitals or digits is a claim. Its holder check (six digits) and its path come from an HMAC of the reference under `STATUS_FEED_SIM_SECRET` (at least 32 bytes). Its dates are counted from the day it was first followed (the *anchor day*), which the handle carries under the same kind of MAC (`SIM-XXXXXXXX.<day>.<mac>`): received 3 to 60 days before that day, each later step 2 to 10 days after the one before, and a step appears once its date has passed. So a handle always tells the same story, and every path has ended within 28 days of its anchor day. A handle whose day or MAC was changed, or whose day is later than the fund's today or more than about ten years old, is an unknown claim. Paths: received → under review → approved → paid; → action needed; → rejected; or still under review.
- *Corrected on 17 December 2026:* the first version counted the dates from the current day, so a claim's story moved with the calendar and a test asserting that every path ends within 90 days failed in CI when it drew a claim still under way (PR #60's first run). The anchor day fixes both; the tests now use a fixed secret, fixed references and a fixed clock, so they do not rest on chance.
- Tests set a claim's state or make the fund unavailable through the harness.
- `holderCheck(reference)` gives the value the simulated fund "printed"; the demo and the tests use it. A real fund gives it to the person.

### 2.5 Mode: refused in pilot and production

`STATUS_FEED_MODE` is `off` (the default) or `simulated`; any other value stops the start-up. `simulated` stops the start-up in a `pilot` or `prod` cell (`CIVORA_ENV`), as `PAYMENTS_MODE` does since Phase 8's self-review finding S8-2: the simulated fund reports statuses of claims nobody made. Allowed in `dev`, `test` and `staging`. Unit test: `status feed mode` in `simulated-fund.adapter.test.ts`.

## 3. Followed claims: `integrations.status_subscription` (P9-DB1)

The integrations module's first schema (ADR-001: its own schema, no access to another module's tables).

### 3.1 Rows and row security

| Column | Meaning |
|---|---|
| `person_id` | The claim's holder (an iam person, by reference, never joined) |
| `created_by`, `mandate_id` | Who started following it, and the mandate when an agent did. A check ties them: no mandate exactly when the holder did it |
| `fund`, `provider`, `mode` | Where the statuses come from; `mode` says `simulated` |
| `claim_reference`, `handle` | The reference the person gave, and the fund's handle. **No holder check column** (a test checks the column names) |
| `status`, `status_at`, `history`, `amount`, `currency`, `action` | The last state the fund gave |
| `checked_at`, `last_error` | When the fund last answered, and why it did not the last time (`not-found`, `unavailable`) |
| `ended_at`, `ended_by` | Following stopped |

- One active subscription per holder, fund and reference (a unique partial index); following it again refreshes it (200).
- Row security: a row is visible when its holder is `coalesce(app.integrations_principal, app.person_id)` and it has not ended. The application role has `SELECT` only; every write goes through SECURITY DEFINER functions (`begin_follow`, `end_follow`, `follow_claim`, `record_status`, `unfollow_claim`).
- `app.integrations_principal` is set by the API only after the mandate check of §4; `follow_claim` refuses a principal without a mandate id, a mandate id without a principal, and a principal equal to the caller. The database cannot itself check the mandate (it lives in `iam`, another module's schema); this is the same trust the core already places in `app.person_id`, and §4's check runs in `iam` before.

### 3.2 Limits (PROPOSED)

| Limit | Value | Why |
|---|---|---|
| Follow attempts that find no claim, per actor | **10 per hour**; the eleventh gets 429 with `Retry-After: 3600` | The simulated holder check has six digits. Without a limit it could be guessed. An attempt counts while it is pending, so parallel requests cannot pass the limit together; an attempt the fund did not answer does not count; attempts are kept 24 hours |
| Claims followed at once, per holder | **20**; the 21st gets 409 `too-many-claims` | Each list asks the fund about each claim |

Both are PROPOSED until the founder answers; a real fund's holder check may allow other values.

### 3.3 Retention

Not decided: how long statuses and subscriptions are kept is Q9-6. Ended subscriptions stay in the table, invisible to the application role, until a retention rule exists.

## 4. Mandate-aware access (P9-F3)

Phase 3 built voluntary mandates with scopes; no module yet served a principal's records to an agent. Week 1 makes benefits the first:

1. The agent calls the API with `?mandate=<id>`.
2. identity-access's `MANDATE_AUTHORITY.actFor(agent, mandate, action)` loads the mandate as the agent, decides with the Cedar policies (ADR-006; the mandate is active, the caller is its agent, a scope of the domain at the action's level or above), then calls `iam.record_mandate_use`, which checks the same in the database and writes the use into the mandate's log.
3. Only then does the integrations module act for the principal (§3.1).

| Action | Needs |
|---|---|
| Read the principal's claims (`GET`) | `benefits:read` (or `submit`, `manage`) |
| Follow or stop following a claim for them (`POST`, `DELETE`) | `benefits:submit` (or `manage`) |

- **The log the principal sees (P3-AC3).** `iam.mandate_event` now also accepts `<domain>:<level>` (e.g. `benefits:read`). Every submit is logged; a read by the same agent under the same mandate is logged **once per ten minutes** (PROPOSED), so the principal's log stays readable when the agent opens the page several times. The web app shows these as "The agent used the mandate: read benefits" in the person's language.
- A revoked, expired or not yet valid mandate, a mandate of another domain, a mandate where the caller is the principal, an unknown mandate: 403, and nothing is logged.
- Staff tokens are refused (403): claims are followed by the insured person, or their agent.

The "acting on behalf of" banner is the web app's (P3-F6) and comes with the claim pages (week 2). The anti-abuse step for principals over 70 in J3 is Q9-8 and stays a PROPOSED design until answered.

## 5. API (P9-API1)

**Decision on P9-API1 (week 1):** the `integrations` module serves `/v1/benefits/claims`; it owns the port, its adapters and the followed claims. **No new bounded context; ADR-001 is unchanged.** The routes are in a Nest module of their own (`BenefitsModule`) inside the integrations bounded context, because they need identity-access's mandate authority and identity-access already imports `IntegrationsModule`.

| Route | Result |
|---|---|
| `GET /v1/benefits/claims[?mandate=]` | The followed claims, each asked of the fund again. When the fund does not answer, the last status it gave with `stale: true` and `staleReason`. 503 when the cell has no status feed |
| `POST /v1/benefits/claims[?mandate=]` `{fund, claimReference, holderCheck}` | 201 new; 200 already followed; 400 malformed; 404 no such claim or wrong check (one answer); 409 at 20 claims; 429 after 10 not found in an hour; 503 fund unavailable |
| `DELETE /v1/benefits/claims/{id}[?mandate=]` | 204; 404 when not the caller's (or the principal's) |

Every answer says `simulated: true` while the fund is simulated, and `followedBy` (`holder` or `agent`).

## 6. Tests

| Suite | What it shows | Result (local, Postgres 16) |
|---|---|---|
| `simulated-fund.adapter.test.ts` | Contract (5 tests); the same story from any fund with the same secret; dates counted from the anchor day, steps appearing as their dates pass and every path ended 90 days on (fixed secret, references and clock); a changed or future-dated handle refused; secrets; the integration log carries no reference, check or handle; mode rule in every environment | 12/12 |
| `status-subscription.db.test.ts` | Row security for holder, agent and stranger; no direct writes; the agent's row names agent and mandate; attempt limit and parallel safety; unavailable fund not counted; 20-claim limit; `record_status` checks; `record_mandate_use` scope, state, dates and the ten-minute read rule; the event constraint | 11/11 |
| `benefits.e2e.test.ts` | The API on the real application as the least-privilege role: holder follows (201/200); 404 for wrong check and unknown fund alike; 400s; 429; staff 403; agent with read reads and is refused submit; agent with submit follows and stops following; each use in the principal's log; wrong, revoked, unknown and other-domain mandates 403; stale status when the fund is down, fresh when it answers | 8/8 |
| Whole core suite with the database | No regression. One existing test (`fraud.db.test.ts`, the down migration) assumed its migration was the newest; it now counts the later ones | First run: 473 pass, 1 fail (that test), 2 skipped. **Re-run in full on 17 December 2026 after both fixes below: 478 tests, 476 pass, 0 fail, 2 skipped** (S3 and ClamAV, which need services not present locally) |
| Web unit tests, type check | Labels in three languages | 115/115 |

**PR #60's first CI run (17 December 2026), and what was done.**

| Finding | Cause | Classification | Fix |
|---|---|---|---|
| `SIMULATED fund` test failed: "every path has ended 90 days on" | The simulated fund counted a claim's dates from the current day (§2.4) | **This PR** | Dates counted from the anchor day in the handle; tests on a fixed secret, references and clock |
| The pull-request build job stopped reporting after the benefits e2e file and was cancelled about 17 minutes later | Two test files ran `ALTER ROLE civora_core_app` at the same moment; PostgreSQL failed one with "tuple concurrently updated" (in the job's database log); that file's `before()` hook threw with its admin connection open, so its process never exited. Reproduced locally (3 runs in 6 with the payments database tests alongside) | **Existing race** in the test harness, the one [PR #54](https://github.com/harounghorbel14-star/civora/pull/54) fixes for the older files (open, awaiting review). This PR's two new test files made it more likely, being two more files that did the same | The two new files use PR #54's `ensureAppRole` (serialised by an advisory lock; closes its connection on failure), copied byte for byte so the two pull requests merge in either order, and their `after()` closes its connection whatever happens. The older files keep the race until PR #54 is merged |
| `third-party image medplum` failed | CVE-2026-136270 in the image's libc6 (HIGH); fails on `main` too | **Inherited: S7-14**, not this PR | None here; a human assessment is needed |

## 7. Open items

| Item | Owner | Blocks |
|---|---|---|
| Q9-5: which fund first, its claim reference, what holder check it can offer, its statuses and channel (X-01 or direct) | Founder, funds | A real adapter; the PROPOSED vocabulary |
| Q9-6: retention of statuses and subscriptions | Counsel | A retention rule |
| Q9-8: J3's anti-abuse step | Founder, counsel | Week 3's PROPOSED design |
| The PROPOSED limits (§3.2) and the ten-minute read rule (§4) | Founder | Their final values |
| Arabic and French labels of the new log entry | Native-speaker review | Publication of the wording |
| P9-DEC1 | Founder | Weeks 5 to 7 (education) |

Nothing here is acceptance. Phase 9 is accepted only by the founder against the start record's criteria, on evidence.
