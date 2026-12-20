# 06 — Week 6: notifications, the outbox relay, status within a minute

| | |
|---|---|
| Date | 4 Dec 2026 |
| Scope | Week 6 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)): P6-D5, P6-F8, P6-DB8, P6-DB9, P6-A3, and the timed check for P6-AC3 |
| Result | **Built and tested on synthetic data.** P6-AC3 was **measured**, not accepted. In the end-to-end test a citizen sees a status change on the case at once, and in the inbox, by e-mail and by SMS in under 2 s (§5), against a limit of 60 s. The measurement uses simulated channels and a mail catcher in the test. It says nothing about real e-mail or SMS providers, which no one has chosen (Q6-4). Formal acceptance is for the week 10 checklist and the founder's sign-off |
| Data | Synthetic only (ADR-025): synthetic people, addresses ending in `.invalid` and numbers `+2160…` |
| Needs review | The texts of the 63 templates (§2), written here and not yet checked by native speakers or by an institution. Which events send an SMS (§2). One departure from ADR-008 (no queue) and the relay's database role (§6) |

## 1. What week 6 covers

| Spec item | What exists now | Evidence |
|---|---|---|
| P6-A3 outbox events | The `cases` and `appointments` modules each hand out the events in their outbox through a small port (`OutboxSource`). A claim takes a lease of 30 s and skips rows another relay holds. The relay marks events published only after the messages they lead to are recorded. An event whose lease runs out unpublished is claimed again | DB tests |
| P6-DB8 `notifications.message` | One row per message and channel. A row holds the template key and references (case or appointment id, reference, dates), never the text, an address or a number. The text is written at the moment it is read or sent. `UNIQUE(source, source_event_id, channel)` makes the consumer idempotent | DB tests |
| P6-DB9 `notifications.template` | Versioned templates by key, channel (`in-app`, `email`, `sms`) and language (`ar`, `fr`, `en`). Rows are append-only: a change is a new version. An SMS has no subject and at most 300 characters | DB and unit tests |
| P6-F8 SMS, e-mail, push (simulated) | **In-app** stands in for push: there is no mobile app yet (task carried from Phase 3). **E-mail** goes through the simulated SMTP adapter from Phase 3, which accepts `.invalid` addresses only. **SMS** goes through the simulated SMS adapter, which accepts synthetic numbers only and only when the cell turns it on (`MESSAGING_SMS=simulated`) | e2e tests |
| P6-D5 notifications | A citizen's inbox in the three languages, with read marks and, for each message, how the other channels went. An inbox of alerts for an office's supervisors in the Workspace when a case goes past its deadline | e2e tests; contract check |
| P6-AC3 | Timed in the end-to-end test (§5) | e2e test |

## 2. How it works, and why

**Two steps: a relay and a dispatcher.** Both run in the core process every 2 s by default (`NOTIFY_INTERVAL_MS`: 250 to 60 000, or `off`). Only one run is active at a time in a process. Several processes can run at once because claims skip rows held by another.
1. *The relay* claims up to 200 events from each module's outbox and works out which messages each one means. It records those messages, then marks the events published.
   - In-app messages are recorded as `sent`, because recording them is delivering them.
   - E-mail and SMS messages are recorded as `pending`.
   - If recording fails, nothing is marked published and the events come back after their lease.
   - One module's outbox failing does not stop the other.
2. *The dispatcher* claims up to 100 pending messages with a 60 s lease. For each one it:
   - looks up the person's address and language at the moment of sending;
   - writes the text in that language from the latest template version;
   - sends it, and records the language and template version it used.

**Events carry references; the relay adds what the message needs.** The outbox rows of weeks 1 to 5 hold ids and statuses. The claim functions (`cases.claim_outbox`, `appointments.claim_outbox`) are `SECURITY DEFINER` and add:
- for a case: the applicant, the reference, and the previous public status, taken from the case's earlier outbox rows;
- for an appointment: the reference, the office's name, the time zone, and who acted (the citizen or staff).

The application role cannot read either outbox table. It can only call these functions.

**Which changes notify whom, and how.**

| Event | Who | In-app | E-mail | SMS |
|---|---|---|---|---|
| A case's public status becomes received or in analysis | The applicant | ✓ | ✓ | — |
| A case's public status becomes "information requested" or "decided" | The applicant | ✓ | ✓ | ✓ |
| A document of the case is refused | The applicant | ✓ | ✓ | — |
| An appointment is booked, or moved or cancelled by the citizen | The citizen | ✓ | ✓ | — |
| An appointment is moved or cancelled by the office | The citizen | ✓ | ✓ | ✓ |
| A case goes past its deadline | The office's supervisors | ✓ (Workspace) | — | — |

Internal steps that keep the public status do not send anything: assignment, a second review, a document added, attendance. That way a citizen hears only what they can see on the status page.
- SMS goes only where the citizen must act, or where the office changed something the citizen arranged. An SMS costs money and interrupts.
- A channel that the cell does not have is recorded as `skipped` with the reason, so the gap shows in the inbox and in the data. It is not silently dropped.

**Addresses and numbers are not copied.** The dispatcher asks the identity module for the person's e-mail address, language and phone number when it sends.
- A number is used only if Keycloak marks it verified (`phone_number_verified`). Otherwise the SMS is `skipped` ("no verified phone number").
- An e-mail to a person with no address is `skipped` too ("no e-mail address"), and so is any message to a person with no citizen account.
- The language is the person's Keycloak locale (`ar`, `fr` or `en`), and Arabic when it is none of these.

**Retries.**
- A send that fails for a reason that may pass is retried after 30 s, then 60 s, 120 s and so on, up to 6 attempts. After that the message is `failed`.
- A failure that cannot pass is `failed` at once. Examples: an address that is not synthetic, or an SMS that is too long.
- The error is recorded with the message, without the address.
- A message the provider accepted is never retried. If recording it as sent fails, the record is tried once more; if that fails too, the failure is logged (`sent-not-recorded`). The message stays claimed until its 60 s lease ends, and only then can it be claimed and sent again. Delivery is therefore at least once: a person gets a message twice only if the database fails between the send and its record. (Until the review of PR #35, a failed record put the message back to be retried: [10 §2](10-security-review-readiness-and-acceptance.md), CR-5.)

**The overdue alert names the deadline's last day.** A deadline is local midnight at the end of its last day ([04 §2](04-deadlines-and-escalation.md)). The alert gives the date of the instant before it ("8 December", not "9 December").

**Templates.** There are 63, version 1: 9 keys, in three languages, with in-app and e-mail texts for each and SMS texts for the four SMS events.
- An SMS template holds at most 300 characters, which leaves room for the values within the adapter's 320.
- Placeholders are `{reference}`, `{office}`, `{date}` and `{time}`, in the cell's time zone. Times use a 24-hour clock in every language.
- Values are inserted as plain text. A value that looks like a placeholder stays as it is.
- The messages hold no links. Sending links by SMS or e-mail trains people to follow them, which phishing exploits. The texts point to "your space" instead.

## 3. Who may read what

| Who | What |
|---|---|
| A citizen | Their own messages, through `GET /v1/me/notifications`. Row-level security keeps them to rows whose `person_id` is theirs and which have no tenant. They can mark their own messages read. A message that is not theirs answers `404`, not `403`, so ids reveal nothing |
| An office's supervisor | The alerts of the offices they supervise, through `GET /v1/workspace/notifications`. This needs the `supervisor` realm role. The supervised units come from the staff directory, and row-level security checks both the tenant and the unit |
| A handler, an institution's administrator, another citizen | Nothing of the above (`403`) |
| The application role | Reads messages under the rules above. It cannot insert, change or delete a message except through the functions (`record_messages`, `claim_due`, `mark_sent`, `mark_unsent`, `mark_read`). It cannot change a template, and it cannot read the outbox tables |

## 4. The API

| Method and path | Who | Answer |
|---|---|---|
| `GET /v1/me/notifications?lang=ar\|fr\|en&limit=1..200` | Citizens | `{ unread, items: [{ id, occurredAt, at, about: { kind, id }, event, title, text, read, delivery }] }`. `delivery` gives the state of the e-mail and SMS for the same event: `pending`, `sent`, `skipped` or `failed` |
| `POST /v1/me/notifications/{id}/read` | Citizens | `204`; `404` if the message is not theirs |
| `GET /v1/workspace/notifications?lang=…` | Supervisors | The alerts of their offices |

All three are in the OpenAPI contract (96 paths, 109 operations; the contract check passes).

## 5. Tests and the P6-AC3 measurement

| Suite | Tests | What it covers |
|---|---|---|
| `planner.test.ts` (unit) | 8 | Which events notify whom, and on which channels. Skipped channels. The latest template version. Placeholders, languages and time zone. A value never read as a placeholder |
| `notifications.db.test.ts` (PostgreSQL) | 4 | Two relays side by side hand each event over once. Enrichment. A lease that runs out is claimed again. A failing consumer publishes nothing. A repeated event adds nothing. The dispatcher sends in French, skips missing addresses and unverified numbers, retries after 30 s, and stops after permanent failures and the maximum number of attempts. Row-level security on messages, alerts and templates; no direct writes |
| `notifications.e2e.test.ts` (the core over HTTP, PostgreSQL, an SMTP mail catcher, a stand-in for the Keycloak admin API) | 5 | P6-AC3 timed. The inbox in the language asked for, read marks, `401`/`403`/`404`. An Arabic-speaking citizen with no verified number gets e-mail in Arabic and the SMS shown as skipped. Appointments, including an SMS when the office cancels and none for one's own booking. An overdue alert seen by the supervisor and refused to a handler, a citizen and an administrator |
| Full core suite | 297 / 297 | Everything, with HSM, S3 and ClamAV tests required |

The suite runs with tokens signed the way Keycloak signs them, not against a running Keycloak.

**P6-AC3, measured.** The time is counted from just before the request that changes the status to when the citizen's side has the change:
- on the case view and in the inbox, polled every 100 ms (so the figure is an upper bound);
- e-mail and SMS, when they reach the mail catcher.

The timer ran at its default, 2 s. The test fails if any value reaches 60 s.

| Run | On the case | In-app | E-mail | SMS | In-app after "decided" |
|---|---|---|---|---|---|
| e2e suite alone | 33 ms | 1 907 ms | 1 839 ms | 1 845 ms | 1 829 ms |
| Full suite, run 1 | 100 ms | 1 637 ms | 1 590 ms | 1 598 ms | 1 858 ms |
| Full suite, run 2 | 48 ms | 1 934 ms | 1 852 ms | 1 858 ms | 1 810 ms |

What this does and does not show:
- The case view changes in the same transaction as the status, so it is immediate. The other channels wait for the next run of the timer. With the default of 2 s they take about 2 s.
- If a relay process dies while holding events, they come back after the 30 s lease, still inside a minute.
- **An e-mail or SMS whose first send fails is not inside a minute.** The first retry comes 30 s later and the second 60 s after that. The in-app message is not affected.
- A real provider's delay is not measured: none has been chosen (Q6-4). It would add to the e-mail and SMS figures.
- The figures come from one machine with no load. Week 10's load test is where they are measured under load.

**A failure found after the commit, and fixed.** On commit 9947b8d, three CI jobs failed that had passed on week 5: the PostgreSQL HA role (2 and 3 nodes) and the staging rehearsal. All three check that the same core process survives a database leader crash. It did not.
- The cause: the relay runs every 2 s, so its pool always holds an idle connection. When the server ends that connection, `pg` raises an `error` event on the pool. Nothing listened for it, and Node ends a process on an unhandled `error` event.
- Before week 6 the same gap existed in every module's pool except the identity one and the health probe. It only showed once a timer kept a connection idle.
- Reproduced locally: the core was started on PostgreSQL and its connections were ended with `pg_terminate_backend`. On 9947b8d the process exits with "Unhandled 'error' event … terminating connection due to administrator command". With the fix, it stays up and `/health` reports the database up.
- The fix: every module's pool now comes from `common/pg-pool.ts`, which logs the lost connection. The pool drops that connection and the next query opens a new one.
- `pg-pool.db.test.ts` ends an idle connection the same way and checks that the process carries on. It fails when the listener is removed.
- The HA jobs are re-checked on the commit that carries the fix (see the week 7–8 record).

## 6. What is not done, and limits

- **ADR-008 says the relay publishes to BullMQ. It does not.** The relay and the only consumer (this module) run in the same process. The database lease and the consumer's unique key give the same at-least-once delivery with idempotent handling, without a queue. A queue is needed when a consumer runs in another process. To be reviewed as an amendment to ADR-008.
- **The relay runs as the application role, not a role of its own.** The claim functions are the only way it reaches the outboxes. A separate role would narrow this further. Left for the week 10 security review.
- **Office alerts are guarded by row-level security and the `supervisor` role, with no Cedar rule.** Cases use Cedar for office rules (ADR-006). Adding the alert to the Cedar schema is left for the Workspace in weeks 7–8.
- **Push is the in-app inbox.** No mobile app exists yet (Phase 3 task W6-3), so no push provider is used.
- **Simulated channels only** (M-01/M-02, class 3). There is no real SMTP or SMS provider and no delivery receipts.
- **At-least-once means a crash can send an e-mail or SMS twice.** This happens if a process dies after the provider accepts a message and before it is marked sent. Providers' idempotency keys would close this; the simulated ones have none.
- **The template texts need review** by native speakers of Arabic and French, and by an institution for tone and legal wording. They are version 1 and marked as drafts in this record.
- **No reminders before an appointment, no preferences, no opt-out, no quiet hours.** Every citizen gets in-app and e-mail, and SMS for the events in §2.
- **Staff get no e-mail.** Office alerts are in the Workspace only.
- **A person acting under a mandate is not notified.** Only the applicant is. Notifying an agent depends on the mandate's scope (Phase 3), which is not decided here.
- **Messages are written in the language of the moment.** The inbox renders in the language asked for. E-mail and SMS use the person's language when they are sent. An old message shown later uses the latest template version.
- **The outbox is never pruned.** The previous public status of a case is read from earlier outbox rows. Pruning would need that status kept elsewhere first.
- **No retention period is set for messages.** As with case documents (Q6-5), nothing is deleted while the period is unset.

## 7. Configuration

| Variable | Effect |
|---|---|
| `NOTIFY_INTERVAL_MS` | How often the relay and dispatcher run: 250 to 60 000 ms, default 2 000. `off` turns them off |
| `MESSAGING_SMTP_HOST`, `MESSAGING_SMTP_PORT` | The simulated SMTP adapter's mail catcher (dev and test only). With no host set, e-mail and SMS messages are both recorded as `skipped` |
| `MESSAGING_SMS=simulated` | Turns on the simulated SMS adapter, which delivers to the same mail catcher. Otherwise SMS messages are recorded as `skipped` |
| `KEYCLOAK_INTERNAL_URL`, `KEYCLOAK_PROVISIONER_SECRET` | Used to look up a person's address, language and verified number when sending |
