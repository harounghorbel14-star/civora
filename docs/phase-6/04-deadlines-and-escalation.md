# 04 — Week 4: deadlines, escalation, and the clock stopped while waiting for the applicant

| | |
|---|---|
| Date | 4 Dec 2026 |
| Scope | Week 4 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)): P6-F4, with P6-AC2 tested on a controlled clock |
| Result | **Built and tested on synthetic data.** No Phase 6 acceptance criterion is claimed. The tests show that escalations fire at the deadline, not before, and once per deadline. They cannot show that the deadlines are the right ones: every deadline in the pack is illustrative, and the holiday calendar is unverified (§6) |
| Data | Synthetic only (ADR-025). The deadlines are the case types' illustrative values (Q6-2). The calendar is the TN pack's unverified v0 list |
| Needs review | Three choices made here (§2): how days are counted, how a pause moves the deadline, and the limit on how far a deadline may move. All three need the institution's real rules |

## 1. What week 4 covers

| Spec item | What exists now | Evidence |
|---|---|---|
| P6-F4 SLA timers | When a case is opened, the API computes its deadline from the case type's `sla`. It uses the pack's calendar and the cell's time zone. The database records the deadline in the same transaction as the opening, and only then | `sla.test.ts`, DB and e2e tests |
| P6-F4 escalation | A sweep, every 60 seconds in each API instance, escalates every open case whose clock is running and whose deadline has passed. Each escalation writes a system event in the case's hash chain and a `case.sla-escalated` outbox entry. A deadline is escalated once. A later deadline, after a wait, can be escalated again | DB tests with a controlled clock; e2e test |
| P6-F5 correction loop, with the clock | While the case waits for the applicant, the clock is stopped: the case is neither overdue nor escalated. When the applicant answers, the deadline moves by the days of the wait, in the same transaction as the answer, with a system event recording the old and new deadlines | DB and e2e tests |
| P6-F3 queues | `GET /v1/workspace/queues` sorts by deadline (earliest first, cases with no deadline last) and has a new filter, `overdue`. Every queue row and every staff case view shows the deadline | e2e test |
| P6-SEC5 audit | Escalations and moved deadlines are events in the case's hash chain, by the `system` actor, with their data. The chain still verifies | DB and e2e tests |

## 2. The rules, and why

**The deadline** comes from the case type, for example 3 working days for the birth extract (illustrative).
- The day of submission is not counted.
- The case is due at the end of the last day: local midnight in the cell's time zone (`Africa/Tunis`).
- Working days skip the pack's weekend and holidays. Calendar days count every day.
- A case type with no deadline (`null`, because no value is known) has no clock. It is never overdue and never escalated.

Example, from the tests: submitted Thursday 3 December 2026 at 10:00 Tunis time, 3 working days.
- Friday, Monday and Tuesday are the three days.
- The case is due at midnight between Tuesday 8 and Wednesday 9 December, which is `2026-12-08T23:00Z`.
- A case submitted on 16 December crosses the 17 December holiday (in the unverified list), so it is due one day later.

**The clock stops** when a step sends the case to the applicant's queue, for example a request for correction. It starts again when a step takes the case out of that queue.
- The deadline then moves by the days the wait counts for.
- Those are the working days (or calendar days) after the day the wait started, up to and including the day it ended.
- A wait that starts and ends on the same day does not move the deadline. A wait from Friday afternoon to Monday morning moves it by one working day.
- Days are the unit, not hours. That matches how the deadline is set. It is not what every institution does (§6).

**The database checks what the API computes.** The API computes dates with the pack's calendar. The database cannot read the pack, so it checks the bounds:
- `cases.start_clock` sets a deadline once, on a case at version 1 that the caller opened in this transaction, between the submission and 400 days after it.
- `cases.extend_clock` moves a deadline only right after a step by the caller, in the same transaction, that closed a wait for the applicant.
  - The deadline only moves later.
  - It moves by at most twice the wait plus ten days. This allows for weekends and holidays inside the added days.
  - A wrong calendar cannot move a deadline months away; a bug in the API can still move it within that bound.
- Both functions are SECURITY DEFINER with a fixed `search_path`, like the rest of the schema. The application role cannot write the clock columns directly.

**The sweep is safe with several API instances.** `cases.escalate(now, limit)` locks the overdue cases it takes with `FOR UPDATE SKIP LOCKED`.
- A case that a step holds, or that another sweep holds, is left for the next run.
- Each case records the deadline it was escalated for, so a deadline is escalated once, whichever instance gets there first.
- A test runs two sweeps side by side with one case held by an upload in progress. It shows each case escalated exactly once, and the held one escalated after the upload ends.

**Four-eyes ignores system events.** The rule that "the validator is not the person who did the previous step" looks at the last step by a person. An escalation or moved deadline between two steps does not change who that was. A test covers this.

## 3. What staff see

The staff case view and each queue row have `sla`:

| Field | Meaning |
|---|---|
| `deadline`, `unit`, `basis` | From the case type, for example `3`, `working-days`, `illustrative-synthetic` |
| `calendarVerified` | `false` while any holiday in the pack is unverified. It is `false` for the TN pack today |
| `dueAt` | When the case is due |
| `pausedSince` | Set while the case waits for the applicant |
| `overdue` | The clock runs and the deadline has passed |
| `escalatedAt` | When the current deadline was escalated; `null` for a deadline not yet escalated |
| `metAt` | For a closed case: whether it closed by its deadline |

The history shows `sla-escalated` (deadline, check time, `to: supervisor`) and `sla-extended` (old and new deadlines, start and end of the wait).

**The applicant sees no deadline.** The deadlines are illustrative (Q6-2), and showing a citizen an invented promise would mislead them. The applicant's history also leaves out these system events.

## 4. Configuration

| Setting | Values |
|---|---|
| `SLA_SWEEP_SECONDS` | How often each API instance sweeps: 5 to 3600, default 60. `off` disables the sweep. The tests use `off` and run the sweep themselves at chosen times |

No other setting. The deadlines come from the case types and the calendar from the pack.

## 5. Tests

| Suite | Tests | What it covers |
|---|---|---|
| `sla.test.ts` | 4 (new) | Working days across a weekend and across a holiday. Calendar days across the end of the year. A Friday-to-Monday pause counts one day. The day Paris changes its UTC offset, as a check that local midnight is computed correctly when the offset changes |
| `cases.db.test.ts` | 27 (6 new), controlled clock | <ul><li>a deadline is set once, only by the opener, in bounds;</li><li>escalation at the deadline and not one second before, once;</li><li>the clock stops and resumes, and moves only in bounds;</li><li>escalated again after the deadline moves; never on a closed case;</li><li>four-eyes looks past system events;</li><li>two sweeps side by side with one case held by an upload</li></ul> |
| `cases.e2e.test.ts` | 11 (1 new) | Through the API: <ul><li>the deadline equals the one computed from the pack;</li><li>not shown to the applicant;</li><li>escalated at the deadline, once;</li><li>stopped while waiting for the applicant;</li><li>moved by a week's wait, with its event right after the answer;</li><li>the `overdue` filter;</li><li>escalated again for the new deadline, with two outbox entries;</li><li>the chain verifies;</li><li>closing late records `metAt: false`</li></ul> |

**Run locally:**
- Full core suite: **269 of 269 pass**, with S3 and ClamAV tests required.
- The migration's down path was run on a fresh database, then up again.
- Also run: OpenAPI regenerated and checked (86 paths, 97 operations); typecheck; module boundaries; pack verification.

## 6. What is not done, and limits

- **The deadlines are invented.** Every case type's `sla` is `illustrative-synthetic`. The institution's real deadlines, and whether they are legal or internal targets, are Q6-2.
- **The calendar is unverified, and short.** The TN pack's holidays are a v0 list of fixed dates and lunar estimates, all unverified, ending on 1 January 2027. After that date every weekday counts as a working day. The official annual list must replace it before any pilot. Staff see `calendarVerified: false`.
- **Escalation is a record, not yet a message.** An escalation writes an event and an outbox entry addressed to the supervisor. Nobody is notified until week 6, when the notifications module reads the outbox. The supervisors' dashboard is weeks 7–8.
- **One level of escalation.** There are no warnings before the deadline, no second level (for example, to the head of the office) and no per-office rules.
- **Days, not hours.** A wait counts in whole days. Some institutions count suspensions to the hour, or stop the clock for other reasons, such as waiting for another administration. Neither is built.
- **The API computes dates; the database only bounds them** (§2). A bug in the calendar code could set a wrong date within the bounds. The dates are covered by unit tests, not checked independently.
- **The sweep takes the time as a parameter.** That is what lets the tests use a controlled clock. The database does not refuse a time in the future, so code running as the application role could escalate cases early. It could not move or remove a deadline that way. A separate role for the sweep, or a check against the database clock outside tests, is not built.
- **Sweep timing.** An overdue case is escalated within one sweep interval of its deadline (60 seconds by default), provided an API instance is running. A case held by a long step waits for the next sweep.
- **No changes after the fact.** A supervisor cannot extend or waive a deadline by hand. Changing a case type's deadline does not change open cases: they keep the deadline set when they were opened (ADR-017).
