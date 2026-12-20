# 08 — Week 9: journeys J1, J4, J7; case types as configuration (AC1); recovery at a counter

| | |
|---|---|
| Date | 4 Dec 2026 |
| Scope | Week 9 of the plan ([00 §4](00-phase-6-start-and-specification-audit.md)): P6-T2 (journeys J1, J4 and J7 end to end), P6-AC1 (three case types configured without code), and the Phase 3 carry-over R2 (account recovery at a counter, doc phase-3/12 §1). Evidence asked for: "the acceptance suite" |
| Result | **J7 runs end to end. J4 runs end to end for the part CIVORA may build without an authorisation: a consular request and a consular appointment against the synthetic institution. The Guide parts of J1 and J4, and all of J1's booking and tracking, are blocked:** there is no verified official text for the passport or the birth extract (Phase 5 evidence register, procedures 36 and 28), and booking or tracking at the Ministry of the Interior needs an authorised integration that does not exist (§2). **AC1 is shown by an automated test**: a fourth case type added as a data file only, and every transition of all four types taken through the API (§3). The test found a real defect, now fixed. **R2 is built and tested** (§4). Not an acceptance: the founder accepts (§8) |
| Data | Synthetic only (ADR-025): synthetic people with addresses ending in `.invalid`, synthetic offices, the three synthetic case types of the TN pack, and a fourth synthetic case type that lives only in the test |
| Needs review | The screen texts added this week in Arabic, French and English (§7). The R2 rules (§4): which documents an agent may accept, the limits, what the agent is told. They are proposed here and need the founder's decision and, before any pilot, counsel's (INPDP) |

## 1. What week 9 covers

| Spec item | What exists now | Evidence |
|---|---|---|
| P6-T2 J7 (an officer processes civil-status requests) | The queue with missing-document flags and deadlines; claim, review, a correction requested with a reason; the citizen notified within a minute and resubmitting; approval and closing; the office dashboard (backlog, processing time, outcomes and reasons); a supervisor's assignment and alerts page | Chromium journey `workspace.cjs` (§6) |
| P6-T2 J4 (birth extract in French and a consular appointment) | A consular transcription request in French at the synthetic institution's consular office, and an appointment there booked from the request; moved, seen by the consulate's agent, cancelled. **New this week: the appointment pages** (§5) | Journey (§6) |
| P6-T2 J1 (passport) | **Blocked** for the Guide, the checklist, booking and tracking (§2). Nothing is invented in their place | §2 |
| P6-AC1 | A fourth case type added as a JSON file, without code; every transition of all four types run end to end | `configuration.e2e.test.ts` (§3) |
| R2 (Phase 3 carry-over) | Recovery at a counter: an agent with the `recovery-agent` role, after a recent sign-in, checks an identity document in person | Unit, database and Chromium tests (§4) |

## 2. The journeys (P6-T2)

The journeys are those of [Phase 0 §7](../phase-0/07-citizen-user-journeys.md). Phase 6 runs them against the synthetic
institution, and as deep-links to official services wherever CIVORA is not authorised to take the request ([00 §1](00-phase-6-start-and-specification-audit.md)).

**J7: Nour processes civil-status requests.** Every step of the journey is in the Chromium journey, in Arabic, French and English.

| Step (Phase 0) | What the journey does | Result |
|---|---|---|
| Queue: new requests, missing-document flags, SLA timers | The officer finds the request in the queue with "documents complete" or the missing ones named, and its deadline | Passed |
| Verifies documents, requests corrections, citizen notified | The officer downloads the document through the backend (an attachment with a sandboxing policy); asks for a correction, which needs a reason; the message reaches the citizen's inbox within a minute, in their language; the citizen adds the document and resubmits | Passed |
| Approves; pick-up or e-delivery | The officer approves and closes. The citizen chose pick-up in the form (a field of the synthetic case type) | Passed. **Scheduling the pick-up** is not built: the citizen can book an appointment at the office, but staff cannot book one for them (§7) |
| Dashboard: backlog, processing time, rejection reasons | The supervisor reads the office's figures in each language; the officer sees their own and the office's, not each colleague's workload | Passed |

**J4: Yassine, a birth extract in French and a consular appointment.**

| Step (Phase 0) | Status |
|---|---|
| 1. The Guide explains e-Houwiya enrolment, the e-Bawaba birth-extract request, the remote translation service | **Blocked.** The Guide is not part of Phase 6. The directory has no published text for the birth extract: e-Bawaba's procedure is behind a sign-in and the municipalities' portal holds no procedure text (evidence register, procedure 28, status "source not reachable"). No text is written in its place |
| 2. Deep-links to the official services; no intermediation unless authorised | **Not shown.** A deep-link needs a verified official address in a published procedure, and there is none for these services yet (same cause) |
| 3. Consulate appointment booking and case tracking, if the consulate adopts the Workspace | **Runs against the synthetic institution.** Its consular office (area FR-75) takes appointments, one place an hour. In French, the citizen files a consular transcription request (a synthetic case type), opens it, and books a time from it. Another citizen is no longer offered that time; other times still are. The request and "my appointments" show the appointment. The citizen moves it; the consulate's agent sees it in the office's day in the Workspace, with a link to the request, and an officer of another office of the same institution does not. The booking and the move reach the citizen's inbox. The citizen cancels it, and the place is free again |

**J1: Amira renews her passport.**

| Step (Phase 0) | Status |
|---|---|
| Discover (the Guide), Prepare (checklist, reminder) | **Blocked.** The passport procedure has no verified text: the Ministry of the Interior's site sends an incomplete certificate chain, so it could not be read (evidence register, procedure 36). Verification is not bypassed, and nothing is drafted from memory or third-party sites. The Guide and the reminders are not part of Phase 6 |
| Book: deep-link to the official appointment service | **Blocked** on the same text: the address of the official service must come from a verified source |
| Track: only with an authorised integration | **Not built, by design.** No integration with the Ministry exists or is authorised. CIVORA does not take passport requests |

What would unblock J1 and the first two steps of J4: the official texts, read from Tunisia or in a browser ([Phase 5 doc 11](../phase-5/11-access-to-information-requests.md), requests R-05 and R-06); the content team's review and the four-eyes approval; then publication. The journey can then follow a published procedure to its official link. That is Phase 5's acceptance work, not code.

## 3. Case types are configuration, not code (P6-AC1)

**The claim.** An institution's case type (its states, transitions, who may take each, reasons, documents, deadline,
intake form and labels in three languages) is data in the country pack. Adding one needs no change to the core, the
policies or the web app.

**How the test shows it.** `configuration.e2e.test.ts` copies the TN pack to a temporary folder and adds a fourth case
type there, `CT-TN-SYN-PUBLIC-EVENT` (a synthetic permit for a public event: screening, a correction loop, a committee,
grant or refusal by a supervisor; 10 calendar days). It rebuilds the pack's integrity manifest and starts the core on that
folder (`COUNTRY_PACKS_DIR`). Then, for each of the four types the core serves:
- an intake missing a required answer, or with an undeclared one, is refused;
- every transition is taken from every state it leaves, through the API, by the actor the type names, on a fresh case
  each time (a plan found by search over the type's own graph);
- each step checks that the wrong actor is refused (403), that a missing reason is refused (400) and changes nothing,
  the staff view's state, the citizen's public status, that the clock stops exactly while the case waits for the
  applicant, that a final state closes the case, and that the history and its hash chain hold.

The test also scans the sources of the core, its policies and the web app: none names a case type (the OpenAPI example
aside). The real pack still has three types.

**Result:** 4 case types, 43 cases, 117 transitions taken (birth extract 10, residence 9, consular transcription 13,
public event 11), all passing.

**What `COUNTRY_PACKS_DIR` is.** A setting for development and tests only. The core refuses to start with it in
staging, pilot or production (`app-config.ts`, with a unit test). Those load the pack shipped in the image.

**The defect it found.** A case closed while it waited for the applicant (for example "closed, no response" after a
correction was asked) kept its clock stopped forever. Its deadline was not moved by the time waited, so the dashboard
counted it as late when it was not. Fixed in migration `1766448000000_cases-close-ends-wait.sql` and in
`cases.service.ts`. Closing now ends the wait, and the deadline moves by the time waited, as on a resubmission. A
regression test reproduces the case: it fails without the fix.

**What AC1 does not show.** The engine's vocabulary is fixed: states, transitions, actors (applicant, officer,
supervisor), reasons, documents, a deadline with an optional clock stop. A case type that needs something else needs
code: a payment step, a step by another institution, a signature, an appointment inside the workflow. No institution has
given a real case type yet (Q6-2), so the vocabulary has not been tested against one.

## 4. Recovery at a counter (R2, Phase 3 carry-over)

For a citizen who has lost every way to sign in and cannot use the national eID (R1). Phase 3 left it for the Workspace
(doc phase-3/12 §1).

| Rule | What is built |
|---|---|
| Who | Staff with the realm role `recovery-agent` (Keycloak, given by the cell operator), of an institution (the token's tenant), after a sign-in with their security key in the last few minutes (step-up, RFC 9470) |
| What the agent types | The e-mail address the person gives; the document type (national ID card or passport); its number; the names as written on it. Nothing typed is kept by the web app or put in a URL |
| What it is compared with | An account linked to the national eID: its linked ID number only (the same keyed digest). A passport or the names are then not enough. Otherwise the names on the profile, compared as a person reads them (case, accents, Arabic diacritics and hyphens ignored; scripts never mixed). Nothing to compare is no match |
| On a match | Every way to sign in is removed, every session ends, and a new activation link goes to the account's own address. The person must also hold that mailbox: e-mail alone or a document alone never recovers an account. A notice in their language says it was done at a counter, with the date |
| What the agent learns | "Recovered", "no match" or "limit reached". No match does not say whether an account exists |
| Limits | An agent: 10 attempts an hour. A person: 3 recoveries in 24 hours, at a counter and by eID together. Attempts at the same time are counted one after the other, so the limits hold under concurrency (both since the review of PR #35, [10 §2](10-security-review-readiness-and-acceptance.md)) |
| Audit | Every attempt: the agent, the institution, the document type, a keyed digest of the number, what it was compared with, the outcome. Never the number or the names. A match whose account Keycloak can no longer reset is recorded as `account-unavailable` and does not count towards the limit. Kept 400 days. The table has no grant: functions only |

**Tests.** 7 unit tests and 7 database tests (above, all passing in the core suite). The Chromium journey, in Arabic:
- a supervisor without the role is refused after the step-up;
- other names give "no match" with nothing changed, and so does an address with no account;
- the right document recovers the account: no credentials and no sessions left;
- the activation link and the notice arrive; the citizen sets up a new app and password, signs in, and finds their
  request unchanged;
- only the new credentials exist.

After the run, the CIN and the names are absent from a full dump of the core database and from the logs.

**A limit to know.** The citizen web app has no screen to enter one's names. An account not linked to the eID and
without names on its profile therefore never matches at a counter (the journey sets the names through Keycloak's admin
API). Recovery at a counter is thus effectively for eID-linked accounts until a profile-names screen exists, with its own
review (names are personal data, and a self-declared name is a weak anchor).

## 5. Appointment pages (new this week, for J4)

Week 5 built appointments in the API only ([05](05-appointments-with-capacity.md)); week 7–8's record listed "no
appointment pages" ([07 §6](07-workspace-dashboards-and-citizen-requests.md)). J4 needs them, so they are built now:

| Page | What it does |
|---|---|
| `/{lang}/appointments` | The citizen's appointments, the next first, with the office and the request; the offices that take appointments |
| `/{lang}/appointments/new?office=&case=` | Times of an office, seven days at a time, grouped by day (one fieldset per day). Only times with a free place are offered: the core does not return full ones, and a time taken meanwhile is refused ("slot taken"). Booking for a request comes from the request's page |
| `/{lang}/appointments/{id}` | When and where, the state and the history; while it can change, moving it to another time of the same office, or cancelling it |
| A request's page | If the office handling an open request takes appointments: a link to book there, or the booked appointment |
| The inbox | A message about an appointment links to it |
| `/{lang}/workspace/appointments?date=` | For staff: the appointments at their offices on a day, with the person's short id and a link to the request |

Times are shown in the office's time zone (the cell's, ADR-022), in the reader's language, with Latin digits, on a 24-hour clock. The core
still keeps the places and decides. A time taken in the meantime answers "taken" and nothing is booked.

**One change to the core.** The citizen's view of a request now includes where it was sent: the institution, the office
and the area. The office is needed to book there. It is public configuration, and the officer handling the request is
still not shown (tested in `cases.e2e.test.ts`).

## 6. Tests and results

| Test | Result |
|---|---|
| Core suite (unit, database, API; PostgreSQL, SoftHSM, SeaweedFS and ClamAV required) | 320 of 320 pass, including AC1 and R2 |
| Web app unit tests | 68 of 68 pass (6 new for the appointment helpers: local days, a 24-hour clock in every language, defensive reading, notices in every language) |
| `pnpm arch:check`, OpenAPI contract check, country pack verification | Pass |
| Chromium journey `workspace.cjs` (real Keycloak 26.8.1, core, web app, ClamAV, in ar, fr, en) | **134 of 134 checks pass** on the committed code (run of 4 Dec 2026, 286 s), with no WCAG 2.2 A/AA violation found by axe-core and no CSP violation on the request, appointment and Workspace pages, in every language. Earlier runs failed twice. The Workspace day page lost its date when sign-in was needed (fixed). The journey's check assumed full times are listed, while the core offers only free ones (check corrected, §5) |
| CI on GitHub | **23 of 23 checks pass** on commit `9d7564b` (4 Dec 2026), which carries weeks 9 and 10. They include the core suite, this journey on a runner with its own Keycloak, core and web app (5.6 min), the load test (doc 09) and the platform rehearsals. One job was re-run once. The Valkey chart test on k3s, which Phase 6 does not touch, stopped at its 25-minute limit; it had taken 1.5 min on the previous commit and passed in 1.4 min on the re-run |

## 7. What is not done, and limits

- **J1 and the Guide parts of J4 are blocked on evidence** (§2). Nothing replaces the missing official texts.
- **Staff cannot book, move or cancel for a citizen, or record attendance, from the Workspace.** The API allows staff to
  move and cancel (with a reason) and to record attendance once the time has come. The Workspace page only lists the
  day. So J7's "schedules pick-up" is not on a screen.
- **No reminder before an appointment.** The notifications module sends messages on booking, moving and cancelling, not
  before the time.
- **Appointments are not linked to a case type.** Any office with a calendar takes appointments, for any request it
  handles, or for none.
- **Offices are not tied to case types.** An office serves areas. The synthetic institution's consular office (FR-75)
  could therefore also receive a birth-extract request for that area. A real institution may need offices per service.
- **The staff page asks every office taking appointments, and shows those the core answers for.** That is one request
  per office in the cell. A list of the caller's own offices is to come with the staff directory.
- **The texts are drafts.** 94 new messages in each language (75 for appointments, 19 for recovery at a counter), written here, not yet read by native speakers or an
  institution, Arabic first. Appointment times are written on a 24-hour clock in every language, as the notifications
  already do; the cell's French locale (`fr-TN`) would otherwise write AM/PM. Other dates of the web app keep the
  locale's default; the language review decides for all of them.
- **R2:** the limit on profile names (§4); the role is given in Keycloak's console, with no screen; the rules need the
  founder's and counsel's decision.
- **Accessibility.** axe-core finds only part of the problems. The new pages have not been used with a screen reader or
  a keyboard alone; that is for the week 10 checklist and the pilot.

## 8. Not an acceptance

The tests above are evidence, not acceptance. P6-AC1 is shown by an automated test on synthetic case types; the founder
accepts it, and a real institution's case type is still to be configured (Q6-2). P6-T2 is met for J7 and for the
consular part of J4. It is not met for J1 or for the Guide and deep-link parts of J4, which are blocked on official
texts. R2 needs the decisions listed in §4 before any pilot. Week 10 gathers these into the acceptance checklist.
