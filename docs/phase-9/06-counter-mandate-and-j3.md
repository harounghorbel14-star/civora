# 06 — Phase 9 week 3 design record: a mandate at a counter, journey J3, attestation case types

| Field | Value |
|---|---|
| Phase | 9, Social Security and Education ([start record](00-phase-9-start-and-specification-audit.md)) |
| Week | 3 of 8: J3 end to end in Chromium (P9-T1), with the mandate set up at a counter that J3 starts with, the PROPOSED anti-abuse step (PV-7, Q9-8), and attestation case types in the country pack (P9-DB3) |
| Status | **Built on synthetic data against a SIMULATED fund. Not accepted.** No fund or university is connected (S-01 to S-03, E-01 NOT STARTED) |
| Decision P9-DEC1 | **Taken on 18 Dec 2026: option (a)**, build all of Phase 9 now on a simulated university and simulated funds; E-01 gates the pilot ([03](03-registers-and-acceptance-record.md) §3.1). Weeks 5 to 7 may now start |
| Values marked PROPOSED | Defaults to build with, not decisions: PV-7 (designed this week), PV-13 to PV-15 (§7), listed in [03](03-registers-and-acceptance-record.md) §3.2 |
| Texts | Drafts by the engineering team, not reviewed by native speakers; review requested in [04](04-review-requests.md) §2.5 and §2.6 (not sent) |

## 1. What was built

| Item | Where |
|---|---|
| A mandate set up at a counter (J3 step 1, "granted at a counter") | migration `1767916800000_iam-counter-mandate.sql` (`iam.counter_mandate`, `iam.counter_create_mandate`, event `created-at-counter`); `identity-access/counter-mandate.ts`; `POST /v1/workspace/counter-mandates` (`counter-mandate.controller.ts`) |
| The PROPOSED anti-abuse step (PV-7, Q9-8) | Two statements by the officer, both required by the API and by the database (§2.3) |
| The principal told at once (PV-15) | `counterMandateNotice`: SMS to a verified number and e-mail, in the principal's language |
| Realm role `mandate-agent` | `infra/keycloak/realms/civora-staff.json` |
| The Workspace page | `apps/web/app/[lang]/workspace/counter-mandate/` (server action `mandateAtCounter`; `lib/counter-mandate.ts`; texts in `lib/messages-cases.ts`) |
| The event in the principal's log | `mandates.event.created-at-counter` in `apps/web/lib/messages.ts`; the API's description of mandate events |
| Attestation case types (P9-DB3) | `packages/country-packs/tn/case-types/CT-TN-SOC-AFFILIATION-ATTESTATION.json`, `CT-TN-EDU-ENROLMENT-ATTESTATION.json`; pack manifest |
| J3 in Chromium (P9-T1) | `infra/tests/keycloak-realms/j3.cjs`; part `j3` of `run.sh`; group "social security claims (J3)" in `nightly.yml` |

## 2. A mandate set up at a counter

### 2.1 Why

J3 begins: "Hédi's daughter receives a mandate, granted at a counter or digitally" (Phase 0 doc 07). Phase 3 built the
digital way: the principal proposes the mandate in the app and the person they chose accepts it with a one-time code.
Hédi, 74 in the journey, may not manage that alone. Phase 3 also named assisted use at a counter as a risk to manage
(P3-RISK). This week builds the counter way, on the same model: nothing new is given to the officer or to the agent.

### 2.2 How it works

1. Hédi comes to a counter of an institution with his identity card. An agent of that institution, with the realm role
   `mandate-agent` and a sign-in younger than the step-up limit (security key), opens "Mandate at the counter".
2. The agent types the e-mail address of Hédi's account, the document's type, number and names, ticks what Hédi says
   the person may do (the same list the app offers; never identity or mandates) and the end date (at most 366 days),
   and the two statements of §2.3.
3. The core finds the account by the address and compares, exactly as recovery at a counter does (Phase 6 doc 08):
   when the account is linked to the national eID, the keyed digest of the national ID number decides and only the
   national identity card is accepted; otherwise the names on the profile decide (case, accents, spaces and hyphens
   ignored). The officer may not be the principal.
4. On a match the core creates the mandate **as proposed, in Hédi's name**, exactly as if he had proposed it in the app,
   and records the event `created-at-counter` in its log with Hédi as the actor. The page shows the mandate's number
   and the one-time code once, to print for Hédi: he gives them to the person he chose, who accepts in the app.
5. "No match" and "no account for this address" give the same answer (no account enumeration); "limit reached" is the
   third answer. Nothing else is shown.

The officer never learns who the agent will be, and never becomes a party. The agent gets nothing until they accept
with the code, as for a mandate proposed in the app. Every later use is in the mandate's log, as before (P3-AC3).

### 2.3 The PROPOSED anti-abuse step (PV-7, Q9-8)

J3 names an "anti-abuse check (70+ principal)". The core knows no one's age (no date of birth is kept: Phase 3), so
an age-based rule cannot be applied without collecting more. The PROPOSED step is **the same for every principal**:

| Statement | Meaning |
|---|---|
| `seenAlone` | The officer spoke with the person alone, without the person who will act for them |
| `readBack` | The person said in their own words what the other person may do, and it matches what the officer ticked |

Both must be true. The API refuses the request without them (400, naming each), and the database function refuses too
(error 22023); a row recording a created mandate without both is impossible (a check constraint). Both are recorded
with the officer and the institution. They are a procedural safeguard against pressure by a relative or a caller; they
are not proof, and counsel is asked whether they are enough or whether more is needed for older or vulnerable people
([04](04-review-requests.md) §1.3, §1.7).

### 2.4 Telling the principal (PV-15)

At once, in the principal's language (Arabic, French or English), by:

- SMS, when the account has a verified number (simulated SMS in this cell; synthetic numbers only);
- e-mail, always.

The message says that a mandate was set up at a counter, what the person may do and until when (e-mail), that it
applies only once the chosen person accepts it with the code, not to give the code to anyone else, and how to revoke
it (in the app) and to contact support if they did not ask for it. They do not offer revocation at a counter, which
is not built yet (§4, §8). *Week 4 built it, and the e-mail now offers it too ([07](07-minor-mandate-and-counter-revocation.md) §3).* Neither message carries the code,
the document number or the names. A failed message is logged and never undoes the mandate; the page tells the officer
which messages went, so they can tell the person where to look.

### 2.5 Limits and records (PV-13, PV-14)

| Limit | Value (PROPOSED) |
|---|---|
| Attempts per officer | 20 an hour (any outcome) |
| Mandates set up at a counter per principal | 3 in 30 days |
| Mandates per principal per day (Phase 3, R-P3-15) | 30, as before (answered 429) |

Every attempt is a row of `iam.counter_mandate`: the institution, the officer, the document type, a keyed digest of the
number (HMAC with the cell's identity digest key), how it was compared, the person and the mandate when there was a
match, the outcome and the two statements. **No document number, no name, no e-mail address.** The table has row
security with no policy and no grant: only the function writes it, and the application cannot read it. Rows older than
400 days are removed by the function (PV-14, Q9-6). Going back below this migration is refused while any mandate was
set up at a counter (the log entries would lose their meaning).

### 2.6 The Workspace page

`/{lang}/workspace/counter-mandate`, in the Workspace deployment only, in Arabic (right to left), French and English.
The form lists the checks to do, says that the two statements are PROPOSED pending Q9-8, and posts to a server action;
nothing typed is kept by the web app or put in a URL. The one-time code is kept in the session for the next page only,
then removed (shown once; a reload no longer shows it). It has a print button through the browser.

## 3. Attestation case types (P9-DB3)

The specification asks for "`cases` templates for attestations". An attestation is a request an institution answers by
issuing a document, which is what a Phase 6 case type already describes (ADR-017: case types are configuration in the
country pack, checked like the others). Two synthetic ones are added:

| Code | Title | Intake | Documents |
|---|---|---|---|
| `CT-TN-SOC-AFFILIATION-ATTESTATION` | Attestation of affiliation to a social fund (synthetic example) | Full name, date of birth, member number, period (current, last 12 months, whole), purpose | Identity document (required), membership card |
| `CT-TN-EDU-ENROLMENT-ATTESTATION` | Attestation of university enrolment (synthetic example) | Full name, student number, academic year, programme, purpose | Identity document (required), student card |

Both: `synthetic-development-only`, no catalogue service (Phase 5, B-02), states submitted → in review → (correction
requested) → issued, rejected or withdrawn; an officer issues; illustrative deadlines (5 and 3 working days); retention
`null` until Q6-5. Their provenance says that no fund or university is connected. Under Phase 5's rule, a real
attestation shown to a citizen must come from a cited, approved procedure; these are not real and say so.

They are offered by an institution like any case type (Phase 6). The issued document is not yet a verifiable
credential: an attestation as a credential would use week 5's issuer profiles, and is not in this week.

## 4. J3 in Chromium (P9-T1)

`j3.cjs` drives the journey with real sign-ins (Keycloak 26.8.1, a virtual security key for the agent, an authenticator
app for the citizens), the core, the web app deployed for citizens and for the Workspace, the e-mail catcher and the
SIMULATED fund. Synthetic people only.

| J3 step (Phase 0 doc 07) | What the test does |
|---|---|
| 1. The daughter receives a mandate, granted at a counter, for reimbursements and appointments, 12 months | The counter agent sets it up for Hédi (Arabic): first with other names and with an unknown address (both "no match", nothing created), then with the document's names written differently (created). Scopes `benefits:read`, `benefits:submit`, `appointments:manage`; 365 days |
| (Hédi told) | His SMS (simulated) and e-mail arrive in Arabic; neither carries the code or the document number |
| The daughter accepts | In the citizen app (French), with the number and the code; she acts on his behalf (the banner) |
| 2. She sees reimbursement status | She follows Hédi's claim at the SIMULATED fund with the reference and check code he was given; the claim page shows its status and steps |
| "Action needed", the payment notice | The fund's signed callbacks: "action needed" (missing document), then "paid" with an amount. The claim page shows each |
| 2–3. Notifications | Hédi: SMS, e-mail and inbox in Arabic. His daughter: e-mail and inbox in French, without his name, never by SMS (PV-11, PV-12) |
| 4. "Performed by [daughter] on behalf of Hédi" in his log | His mandate's history shows `created-at-counter`, `accepted` and her uses (`benefits:…`) |
| 3. He can revoke | He revokes it in the app; she can no longer see his claims |

Also: axe-core (WCAG 2.2 A and AA) on each page (the counter page before and after, her claims and claim pages, both
inboxes, his mandates page), and no Content Security Policy violation. `run.sh` then checks that the document number
typed at the counter, and Hédi's family name, are in neither the core's database (full dump) nor the logs, and that the
attempts were recorded.

**What J3 asks that is not built**, and why:

| J3 says | Built | Gap |
|---|---|---|
| "She receives SMS notifications in Arabic" | She is told by inbox and e-mail, in her own language | PV-11/PV-12 send SMS to the holder only. Whether the agent may be told at all is Q9-9 |
| "Hédi receives simple voice … updates" | SMS and e-mail | No voice channel exists (Phase 0 lists voice as a later channel) |
| "He can revoke the mandate at the counter or by phone" | In the app; the counter mandate's messages tell him how | Revocation at a counter (an agent checks the document and revokes for the person) is planned for week 4, with the parental mandate's counter work; by phone is not planned (no voice channel). *Built in week 4 ([07](07-minor-mandate-and-counter-revocation.md) §3, J3 step 5)* |
| CNAM | The SIMULATED fund | S-01 NOT STARTED |

## 5. Security notes

| Threat | Control |
|---|---|
| A relative or caller pushes an older person to give a mandate | §2.3 statements (PROPOSED); the principal told at once by SMS and e-mail with how to revoke; the mandate needs the agent's acceptance; every use in the principal's log; 3 per principal in 30 days |
| A dishonest officer sets up mandates for people who did not come | Officer, institution and document digest recorded for every attempt; 20 attempts an hour; the principal is told at once; the officer cannot choose the agent (only the code holder can accept) |
| Account enumeration from the counter | "No match" is the same with or without an account |
| The code leaks | Shown once, never in a URL, a log or a message; only its digest is stored; it expires with the mandate's acceptance window as in Phase 3 |
| Documents and names kept | Never: a keyed digest only; checked by `run.sh` on the full database dump and the logs |
| Officer without the role, a citizen, another institution's officer | 403 at the API; the database function also refuses staff of another institution and non-staff (42501) |

## 6. Tests

| Test | What it proves |
|---|---|
| `counter-mandate.test.ts` (10) | Validation names every problem, both statements included; on a match the code is returned once and only its digest is stored; the principal is told in their language with nothing identifying in the log; every SMS fits in 300 characters in the three languages; a failed SMS leaves the e-mail and the mandate; e-mail only without a verified number; no match and no account answer the same; the daily quota is a 429; only staff with `mandate-agent`; 400, 429 and 503 at the API |
| `counter-mandate.db.test.ts` (9) | A linked principal's identity card creates a proposed mandate with the event `created-at-counter`; a passport, another card or the names are not enough for a linked account; names decide otherwise; both statements required, nothing kept without them; only active staff of the institution named; 3 per principal in 30 days; the daily quota; 20 attempts an hour per officer; the application can neither read nor write the record, which holds no number and no name |
| `apps/web/lib/counter-mandate.test.ts` (2) | Only the offered scopes pass (identity and mandates never); every text exists in the three languages |
| `packages/country-packs` `case-types.test.ts` (1 new, 21 in all) | The pack carries five synthetic case types; the attestations are synthetic, issued by an officer, nothing connected; the enrolment intake accepts a valid year and refuses another form |
| `j3.cjs` (Chromium) | §4 |
| Migrations | Up, down, up again on PostgreSQL 16 |
| Phase 6 and week 2 tests, adjusted | `cases.e2e.test.ts` lists the pack's five case types; `configuration.e2e.test.ts` compares with the real pack instead of a fixed count and gains synthetic samples for the new intake patterns, so Phase 6's AC1 test runs every transition of both attestations; `claim-changes.db.test.ts` goes down to below week 2 however many migrations follow it |

## 7. PROPOSED values introduced or designed this week

| Id | Value | Decided by |
|---|---|---|
| PV-7 | J3's anti-abuse step: the same for every principal (no age is known): the officer states they spoke with the person alone and heard them say what the agent may do; both recorded | Founder, counsel (Q9-8) |
| PV-13 | Counter mandates: an officer 20 attempts an hour; a principal 3 in 30 days | Founder |
| PV-14 | Counter-mandate attempts kept 400 days, then removed | Counsel (Q9-6) |
| PV-15 | The principal told at once of a counter mandate, by SMS (verified number) and e-mail, in their language | Founder |

## 8. Open items and limits

| Item | Who | Blocks |
|---|---|---|
| Q9-8: is the step of §2.3 enough, for whom, and is an age-based rule lawful and wanted? | Counsel, founder | PV-7 |
| Revocation at a counter, which J3 names | Engineering, week 4 (with the parental mandate's counter work). *Built in week 4: [07](07-minor-mandate-and-counter-revocation.md) §3* | J3 step 3 in full |
| Revocation by phone, which J3 also names | Founder: no voice or phone channel exists | J3 step 3 in full |
| The agent told by SMS, as J3 says | Founder, counsel (Q9-9) | PV-11, PV-12 |
| Native-speaker review of the counter page, the principal's notice and the attestation labels | Reviewers | [04](04-review-requests.md) §2.5, §2.6 |
| Attestations as verifiable credentials | Engineering | Week 5's issuer profiles |
| A real fund (Q9-5), a real university (E-01) | Founder | Any real claim or attestation |
