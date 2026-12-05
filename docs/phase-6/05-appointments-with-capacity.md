# 05 — Week 5: appointments with capacity

| | |
|---|---|
| Date | 4 Dec 2026 |
| Scope | Week 5 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)): P6-D4, P6-F7, P6-DB5 to P6-DB7, P6-API3. The plan's check for the week is capacity under concurrent bookings |
| Result | **Built and tested on synthetic data.** No Phase 6 acceptance criterion is claimed; appointments are not one. The tests show that concurrent bookings never take more places than a time has, through the database and through the API. They cannot show that an office's rules (opening hours, places, notice) are the right ones: no institution has given any (§6) |
| Data | Synthetic only (ADR-025): synthetic offices, people and hours. Public holidays are the TN pack's unverified v0 list |
| Needs review | Four defaults chosen here (§2): one upcoming appointment per person per office; staff give a reason to cancel; nothing is moved or cancelled once its time has come; a booked time that a new calendar drops stays booked and is left to the office |

## 1. What week 5 covers

| Spec item | What exists now | Evidence |
|---|---|---|
| P6-DB5 `appointments.office_calendar` | One calendar per office. It holds the opening hours by day of the week, slot length, places per slot, booking horizon, notice, a per-person limit and closed dates. The institution's administrator or the office's supervisor sets it. The cell's time zone and the pack's public holidays are added by the API; offices do not choose them | DB and e2e tests |
| P6-DB6 `appointments.slot` | Times generated from the calendar in the office's local time. Each has a number of places and a count of places taken. A CHECK keeps the count between 0 and the places | DB tests |
| P6-DB7 `appointments.appointment` | An appointment at a slot, by a citizen for themself, possibly for one of their open cases. States are `booked`, `cancelled`, `attended` and `no-show`. It has a reference people can read out (`XXXX-XXXX-XXXX`), a version, and an append-only history | DB and e2e tests |
| P6-F7 booking and rescheduling | Citizens book, move and cancel. The office's staff see the day, move or cancel with a reason, and record attendance once the time has come | DB and e2e tests |
| P6-API3 | `GET /v1/offices/{id}/slots`, `POST /v1/appointments`, `PATCH /v1/appointments/{id}`, `DELETE /v1/appointments/{id}`, in the OpenAPI contract (§4) | e2e tests; contract check |
| P6-D4 capacity | Concurrent bookings never take more places than a time has. Tested with 20 citizens at once for 3 places (database), and 8 at once for 1 place (API) | DB and e2e tests |
| ADR-001, ADR-008 | The `appointments` module has its own schema. It refers to a case by id and checks it only through the cases module's public API, never its tables. Every change writes an outbox entry in the same transaction | Module-boundary check; DB tests |

## 2. The rules, and why

**Capacity is kept by one conditional update.** Booking a place runs `UPDATE slot SET booked = booked + 1 WHERE id = … AND NOT closed AND booked < capacity AND starts_at >= now() + notice`.
- Two requests for the last place both try that update. The second waits on the row, then finds the slot full and is refused with `409`.
- No count is read first and written later, so there is no window in which two bookings can both see a free place.
- A CHECK on the table (`booked BETWEEN 0 AND capacity`) refuses any write that would overbook, whatever code made it.

**One person, one office, a limit.** A calendar sets how many upcoming appointments one person may hold at the office: 1 to 5, default 1.
- The count and the booking happen under a transaction lock for that person and office (`pg_advisory_xact_lock`). Five requests at once by the same person therefore give one appointment, not five; the others answer `429`.
- One person cannot hold two places at the same time (a unique index); that answers `409`.

**Moving takes the new place before giving up the old one**, in one transaction.
- A full time is refused and nothing changes: the person keeps the time they had.
- Both slots are locked in id order, so two people swapping times at once cannot deadlock. A test runs five swaps side by side.
- A move goes to another time of the same office only. Moving to another office means cancelling and booking again.

**Cancelling frees the place.**
- Cancelling an appointment that is already cancelled changes nothing and answers `204`; a retried request does no harm.
- Staff give a reason: `applicant-request`, `office-unavailable`, `duplicate` or `other`. A citizen's own cancellation is recorded as `applicant-request`.

**Time limits.**
- A booking or move needs the calendar's notice, 0 to 7 days (default 0).
- Nothing is moved or cancelled once its time has come.
- Attendance (`attended` or `no-show`) is recorded by staff only once the time has come.
- Changes use the version the caller read: a changed appointment or calendar answers `409`.

**A changed calendar keeps every booking.**
- When an office changes its calendar, its future slots are closed, then those the new calendar still has are reopened with the new number of places. The number never goes below the places already taken.
- A booked time that the new calendar no longer has stays booked and closed: it takes no new bookings. It still appears in the office's day, so the office can call the person and move or cancel the appointment with a reason. Nothing is moved or cancelled automatically.

**Slots are made in local time.** Opening hours are local times in the cell's time zone (`Africa/Tunis`). The database turns each local time into an instant for that day, so a change of UTC offset would be followed. Closed dates and public holidays have no slots. The horizon moves forward a day at a time: the first request for an office's times on a new day makes that day's slots.

**Who may act is checked twice.**
- The API asks Cedar (ADR-006): new rules WA1 to WA3 and the tenant isolation forbids FWA1 and FWA2.
- The SECURITY DEFINER functions check the caller again from the transaction's settings:
  - a citizen acts only on their own appointments;
  - staff act only on appointments of an office they work in;
  - only the administrator or the office's supervisor sets a calendar.
- Row-level security decides what each caller can read.

**Lock order** is always: calendar, then the person's lock, then the appointment, then slots. Every function that writes takes locks in that order.

## 3. Who may do what

| Who | Can |
|---|---|
| Anyone | List the offices taking appointments, with their hours and rules (`GET /v1/appointment-offices`). No personal data |
| A signed-in user | See an office's bookable times and the places left |
| A citizen | Book for themself, optionally for one of their open cases handled at that office. See, move and cancel their own appointments |
| An office's officer or supervisor | See the office's appointments on a day, with the applicant's person id. Move or cancel one with a reason. Record attendance |
| An office's member with no case role | See the office's appointments; cannot change them |
| The office's supervisor, or the institution's administrator | Set the office's calendar |
| Staff of another office or institution | Nothing: the appointment answers `404` |

The applicant's view has the office's name, the time, the state, whether it can still be changed, and the history (what, when, by whom: `applicant` or `staff`). The staff view adds the applicant's person id, the slot, and which staff member made each change.

## 4. The API

P6-API3, as specified:

| Endpoint | Does |
|---|---|
| `GET /v1/offices/{officeId}/slots?from=&days=` | Bookable times from a local day (default today), 1 to 31 days (default 7), each with the places left |
| `POST /v1/appointments` | Book: `slotId`, optional `caseId`. `409` when the time is full, `429` at the per-person limit |
| `PATCH /v1/appointments/{id}` | `expectedVersion` with either `slotId` (move) or `state` (`attended` or `no-show`, staff) |
| `DELETE /v1/appointments/{id}?reason=` | Cancel; `reason` is required for staff |

Added beyond P6-API3, because the features needed them:

| Endpoint | Why |
|---|---|
| `GET /v1/appointment-offices` | Citizens need to find an office before they can ask for its times |
| `GET /v1/appointments/{id}` | To show one appointment and its history |
| `GET /v1/me/appointments` | A citizen's appointments, the next first |
| `GET /v1/workspace/offices/{officeId}/appointments?date=` | The office's day, for its staff |
| `PUT /v1/workspace/offices/{officeId}/calendar` | Setting a calendar (P6-DB5 needs a way to write it) |

The OpenAPI contract was regenerated and checked: 93 paths, 106 operations.

## 5. Tests

| Suite | Tests | What it covers |
|---|---|---|
| `packages/policies` | 15 (1 new) | Cedar WA1 to WA3: 13 decisions (officer, supervisor, member without a role, another office, another institution), an unknown action, and a negative control showing that FWA1 is what refuses another institution |
| `appointments.db.test.ts` | 7 (new) | <ul><li>who may set a calendar; hours checked; slots in local time without closed days;</li><li>booking writes the history and the outbox; who can see it (row-level security);</li><li>**20 citizens at once for 3 places: exactly 3 bookings**, the others refused;</li><li>5 bookings at once by one person: 1 appointment;</li><li>moving: the new place taken, the old freed, a full time refused with nothing changed, 5 swaps side by side without deadlock;</li><li>cancelling once, staff reasons, nothing after its time, attendance only once the time has come;</li><li>a changed calendar keeps every booking; the history is append-only; the horizon moves forward</li></ul> |
| `appointments.e2e.test.ts` | 4 (new) | Through the API, with tokens signed the way Keycloak signs them (not a running Keycloak): <ul><li>calendar rules and the pack's holidays;</li><li>times, booking for one's own case (another person's case `404`, a closed case `409`), who sees it;</li><li>**8 citizens at once for 1 place: one `201`, seven `409`**;</li><li>moving, cancelling and attendance</li></ul> |

**Run locally:**
- Full core suite: **280 of 280 pass**, with S3 and ClamAV tests required.
- Also run: OpenAPI regenerated and checked; typecheck of every package; module boundaries (9 bounded contexts); pack verification.

## 6. What is not done, and limits

- **No institution's rules.** Opening hours, places per slot, notice and the per-person limit are examples in the tests. Each office sets its own; none has.
- **Holidays as the pack has them.** The TN pack's holiday list is unverified and ends on 1 January 2027. Holidays are copied into an office's closed dates when its calendar is saved. A corrected pack therefore reaches an office only when its calendar is saved again.
- **No messages yet.** Bookings, moves, cancellations and attendance write outbox entries. Nobody is notified, and no reminder is sent before an appointment, until week 6 reads the outbox.
- **Citizens book only for themselves.** Staff cannot book for someone at the counter, and an agent cannot book under a mandate. Counter-assisted work is week 9.
- **The institution's administrator does not see appointments.** They set calendars. Seeing an office's appointments needs a role in that office.
- **The database checks the office, Cedar checks the role.** The database lets staff of the office act on its appointments. That they hold an officer or supervisor role is checked by Cedar in the API, not again in the database.
- **The API checks that an office belongs to the institution** (it is one of the institution's organisation units) before a first calendar is saved. The database then keeps the office in that institution.
- **Times are visible to any signed-in user**, with the places left. That shows how busy an office is. It holds no personal data.
- **No manual closure of one time,** for example a counter closed for an afternoon. The office changes its calendar or adds a closed date.
- **Closed booked times are left to the office** (§2). Nothing tells the office about them yet, except its day view.
- **The role mapping is copied.** The mapping from staff roles to actor kinds is the same as in the cases module, copied rather than shared. If one changes, the other must change too.
- **One time zone per cell.** Offices take the cell's time zone. A cell spanning time zones is not handled.
