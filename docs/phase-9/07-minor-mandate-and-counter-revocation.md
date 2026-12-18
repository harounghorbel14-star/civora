# 07 — Phase 9 week 4 design record: a mandate for a minor, revocation at a counter

| Field | Value |
|---|---|
| Phase | 9, Social Security and Education ([start record](00-phase-9-start-and-specification-audit.md)) |
| Week | 4 of 8: P9-SEC1 "minors' data protections (parental mandate)", with PROPOSED DEFAULTS until counsel answers Q9-1; revocation at a counter, which J3 names ("he can revoke the mandate at the counter") |
| Status | **Built on synthetic data. Not accepted.** No minor's real data is processed; no fund or university is connected (S-01 to S-03, E-01 NOT STARTED) |
| Decision P9-DEC1 | Taken on 18 Dec 2026: option (a), build all of Phase 9 on a simulated university and simulated funds ([03](03-registers-and-acceptance-record.md) §3.1) |
| Values marked PROPOSED | PV-8 (now detailed), PV-16 to PV-20 (§6). Defaults to build with, **not decisions**; listed in [03](03-registers-and-acceptance-record.md) §3.2 |
| Texts | Drafts by the engineering team, not reviewed by native speakers; review requested in [04](04-review-requests.md) §2.7 and §2.8 (not sent) |
| Counsel | Questions in [04](04-review-requests.md) §1.8 (not sent). Until answered, no real minor's data may be processed |

## 1. What was built

| Item | Where |
|---|---|
| A mandate's legal basis: `voluntary` (as before), `parental`, `guardianship` | migration `1768003200000_iam-minor-mandate.sql` (`iam.mandate.legal_basis`, constraints `mandate_legal_basis`, `mandate_duration`, `mandate_minor_active`) |
| The minor, kept to the minimum (PV-18) | table `iam.minor`: the minor's person id, a keyed digest of the minor's document number, the date of majority. Row security, no policy, no grant |
| A mandate for a minor, recorded at a counter | `iam.counter_grant_minor_mandate`; `identity-access/minor-mandate.ts`; `POST /v1/workspace/minor-mandates` (`MinorMandateController`) |
| Revocation at a counter | `iam.counter_revoke_mandates`; `identity-access/counter-revocation.ts`; `POST /v1/workspace/counter-revocations` (`CounterRevocationController`) |
| Events in the mandate log | `granted-at-counter` (a minor's mandate; the parent or guardian is the actor), `revoked-at-counter` (the principal is the actor) |
| The counter record | `iam.counter_mandate` gains `kind` (`voluntary`, `parental`, `guardianship`, `revocation`), `link_checked`, `revoked_count` and the outcomes `granted`, `exists`, `revoked`, `nothing-open` |
| The Workspace pages | `apps/web/app/[lang]/workspace/minor-mandate/`, `workspace/counter-revocation/` (server actions `mandateForMinor`, `revokeAtCounter`); texts in `lib/messages-cases.ts` |
| The citizen's mandates page | the basis shown for a minor's mandate (`mandates.basis.*`); the two new events (`apps/web/lib/messages.ts`) |
| Week 3's message to the principal | now offers revocation "in the app or at a counter with your identity document" (it could not before: [06](06-counter-mandate-and-j3.md) §2.4) |
| J3 in Chromium | steps 5 and 6 added to `infra/tests/keycloak-realms/j3.cjs` (§4) |
| A Phase 3 finding, fixed | §5 |

## 2. A mandate for a minor (P9-SEC1, Q9-1, PV-8)

### 2.1 Why, and what is not decided

The specification asks for "minors' data protections (parental mandate)". Phase 3's mandate is voluntary: an adult
principal proposes it and the agent accepts it. A minor cannot do either, and has no account (Phase 3 creates accounts
for adults through the national eID or registration). What the law requires before a parent or guardian acts for a
minor in an online public service, up to what age, with what proof, and what a minor may do alone, is **Q9-1, open with
counsel**. Everything below is a PROPOSED DEFAULT to build and test with, on synthetic data only; none of it is policy.

### 2.2 How it works (PROPOSED)

1. A parent or guardian comes to a counter with their identity document and a document naming them as the minor's
   parent (a birth certificate) or guardian (a court decision). An agent of an institution with the realm role
   `mandate-agent`, signed in recently with their security key, opens "Mandate for a minor".
2. The agent types, as at week 3, the e-mail address of the parent's account and the parent's document (type, number,
   names); then the basis (parental or guardianship), the number and date of birth on the minor's document, what the
   parent may do (the same list as at week 3; never identity or mandates), and ticks "I checked the document that names
   this person as the minor's parent or guardian". The tick is required by the API and by the database.
3. The core compares the parent's document with the parent's account exactly as at week 3 (Phase 6 doc 08): the
   national ID number's keyed digest decides when the account is linked to the national eID, and only the national
   identity card is accepted; otherwise the names decide. The officer may not be the parent.
4. The minor is found, or created, by the keyed digest of the minor's document number (`iam.minor`). A minor is a
   person with **no account, no name, no date of birth and no contact**: only that digest and the date of majority
   (PV-18). The date of birth typed at the counter is used once, to compute the majority, and is not kept anywhere.
5. The mandate is recorded with the minor as principal and the parent or guardian as agent, **active at once** (a minor
   accepts nothing; there is no code), ending at the start of the day of majority, Tunis time (PV-16). The log's first
   event is `granted-at-counter`, with the parent as the actor.
6. The parent is told at once by SMS (verified number) and e-mail, in their language. Anyone who already holds a
   parental or guardianship mandate for the same minor is told by e-mail, without the new holder's name (PV-19).

### 2.3 Rules (PROPOSED)

| Rule | Value | Enforced by |
|---|---|---|
| Who may be a minor | Majority not yet reached: 18 years (PV-16); a date of birth in the future or an adult is refused | API (400), database function (22023) |
| Holders per minor | At most two active parental or guardianship mandates (one per parent, PV-17); a third is "limited" | Database function |
| The same parent twice | "Already exists"; nothing changes | Database function |
| The same document with another date of birth | "No match"; the existing minor is not changed | Database function |
| End | The day of majority; a voluntary mandate keeps its 366-day limit; a minor's mandate at most 18 years and a day | Constraint `mandate_duration` |
| Status | A minor's mandate is never `proposed` and has no code | Constraint `mandate_minor_active` |
| Scopes | The counter list (no identity, no mandates) | API and database |
| The link document | Must be stated as checked | API and database (`counter_mandate_granted`) |
| Officer | Active staff of the institution named, with `mandate-agent`; 20 counter attempts an hour, of every kind (PV-13) | API (403) and database (42501, limit) |
| Records | The counter row keeps the kind, the officer, the institution, the parent's document type and keyed digest, whether the link was checked, the outcome; never a number or a name. Kept 400 days (PV-14) | Database function |

### 2.4 What the parent can do, and what is not built

The parent sees the mandate on their mandates page, as the agent, with its basis ("Parental mandate for a minor: it
ends when they come of age"). They may act for the minor at once, within its scopes, as any agent may, and every use is
in the mandate's log (P3-AC3). They may renounce it in the app as any agent may.

Not built, and why:

| Gap | Why | Owner |
|---|---|---|
| Ending a minor's mandate before majority by an authority (a court withdraws parental authority, a guardian is replaced) | Needs Q9-1's answer on who may ask and with what document | Counsel, founder |
| Emancipation or other changes of capacity before 18 | Same | Counsel |
| What a minor may see or do alone, and a minor's own account | Same; Phase 3 creates adult accounts only | Counsel, founder |
| Checking the link document against a civil registry | No registry is connected (synthetic only); the officer's check is recorded instead | Founder (a registry agreement) |
| The minor's data in other modules (a claim, a diploma) | No module holds a minor's data yet; P9-SEC1 must be answered before any does | Counsel (Q9-1) |

## 3. Revocation at a counter

J3: "He can revoke the mandate at the counter or by phone". Week 3 built revocation in the app only, and its messages
said so. This week builds the counter way; by phone is still not planned (no voice or phone channel exists).

1. The principal comes to a counter with their identity document. An agent with `mandate-agent`, signed in recently,
   opens "Revoke at the counter", types the e-mail address of the principal's account and the document, and chooses
   "the mandate with this number" (the number the principal gives) or "every mandate the person gave that is still
   open". The API refuses neither and both (400).
2. The core compares the document with the account as at week 3. On a match it revokes the mandate given, or every
   proposed or active mandate in which the person is the principal, and records `revoked-at-counter` in each log, with
   **the principal as the actor** (the officer is in the counter record, not in the principal's log).
3. The principal is told at once by SMS (verified number) and e-mail, in their language, with the numbers revoked
   (PV-20). The officer sees "revoked" and how many, "nothing open", "no match" or "limit reached". "No match" and "no
   account for this address" answer the same (no account enumeration).

A mandate not yet accepted can be revoked this way; that needed the fix of §5. A minor's mandate cannot be revoked at a
counter by the minor (who has no account); ending it early is the open item of §2.4.

## 4. J3 in Chromium, steps 5 and 6

`j3.cjs` keeps week 3's four steps and adds:

| Step | What the test does |
|---|---|
| 5. Revocation at a counter | A second mandate is set up at the counter for Hédi (not accepted). He revokes it at the counter: first with other names ("no match", nothing revoked), then with his card and its names ("revoked", 1). His SMS (simulated) and e-mail arrive. Asking to revoke all then finds nothing open. His mandates page shows the second mandate revoked, with `created-at-counter` and `revoked-at-counter` in its log |
| 6. A guardianship mandate | At the counter, Hédi is recorded as guardian of a synthetic grandchild (synthetic document number, a date of birth ten years ago, the court decision ticked as checked): granted at once, guardianship; his SMS and e-mail arrive. The same child and guardian again: "already exists". His mandates page shows it active, as the agent, with its basis |

axe-core (WCAG 2.2 A and AA) runs on both new Workspace pages and on his mandates page with the minor's mandate.
`run.sh` now checks every document number typed during J3 (Hédi's and the child's) against the core's full database
dump and the logs, and Hédi's family name as before.

## 5. Finding: a mandate not yet accepted could not be revoked (Phase 3)

Phase 3's table `iam.mandate` had the check `(status = 'proposed') = (agent_id IS NULL)`. Revoking a proposed mandate
sets its status to `revoked` while its agent is still unknown, which that check refused: the principal's "Revoke"
on a mandate nobody had accepted failed in the database. Week 4's database test found it (revoking at a counter a
mandate prepared at a counter but not yet accepted).

The check is replaced by `mandate_agent_by_status`: a proposed mandate has no agent, an active one has one, and a
revoked or expired one may have either. A test proves a principal can now revoke a proposed mandate in the app, and
that an active one still needs its agent. The finding is recorded in [03](03-registers-and-acceptance-record.md) §1
(P9-SEC1) for the founder's attention: it changes a Phase 3 rule, though it only allows what the product already
offered. The migration's down step restores the old check, and refuses while any revoked mandate has no agent.

## 6. PROPOSED values introduced this week

| Id | Value | Decided by |
|---|---|---|
| PV-8 (detailed) | Bases `parental` (birth certificate) and `guardianship` (court decision), besides `voluntary`; recorded only at a counter after an agent checks the parent's identity document and the link document; active at once; ends at majority; minimum data on the minor | Counsel (Q9-1) |
| PV-16 | Majority at 18 years; a date of birth on 29 February comes of age on 1 March in a common year | Counsel (Q9-1) |
| PV-17 | At most two active parental or guardianship mandates per minor | Counsel (Q9-1), founder |
| PV-18 | About the minor, CIVORA keeps a keyed digest of the document number and the date of majority, nothing else | Counsel (Q9-1, Q9-6) |
| PV-19 | The parent told by SMS and e-mail; other holders for the same minor told by e-mail, without the new holder's name | Counsel (Q9-1), founder |
| PV-20 | Revocation at a counter: one mandate by its number or every open one; the principal told by SMS and e-mail; the attempt kept like a counter mandate (PV-13, PV-14) | Founder, counsel (Q9-8) |

## 7. Security and privacy notes

| Threat | Control |
|---|---|
| Someone claims to be a parent | The parent's own document is compared with their account; the link document must be stated as checked; the officer and institution are recorded; at most two holders per minor; any existing holder is told at once |
| A dishonest officer | As at week 3: every attempt recorded with the officer and the institution; 20 an hour of every kind; the parent or principal told at once |
| A minor's data collected | No name, no date of birth, no contact, no account: a keyed digest with its own label (`minor-document`, never comparable with an adult's document digest) and the date of majority. The application cannot read `iam.minor` or the counter record (tested) |
| Linking a minor across institutions | The digest is keyed with the cell's identity key and is never returned by the API |
| Revocation by someone else | The principal's document is compared with the account; "no match" reveals nothing; the principal is told at once |
| A revoked mandate still used | Revocation ends the mandate in the database; the agent's next use is refused as in Phase 3 (the J3 test checks the daughter loses access after revocation) |

## 8. Tests

| Test | What it proves |
|---|---|
| `minor-mandate.test.ts` (10) | Majority at 18, 29 February, Tunis's date; validation names every problem; the minor kept as a digest and the date of majority, the date of birth not passed on; the parent told by SMS and e-mail in their language, the other holder by e-mail only, nobody told the minor's name or number; every message fits in one long SMS (300 characters), in three languages, for both bases; a failed SMS leaves the e-mail; other outcomes tell nobody; revocation: one or all, never neither or both; the principal told with the numbers; nothing identifying in the logs; only `mandate-agent` staff; 400 and 503 at the API |
| `minor-mandate.db.test.ts` (12) | A matching parent gets an active mandate ending at majority, the minor a person with no account, name or birth date; the parent acts at once, the minor cannot be acted as, the mandate cannot be accepted; the second parent finds the same minor; "exists", "limited" (two), "not-matched" (other birth date); linked parents need the national card; refusals (no link check, an adult, too far a date, another basis, another institution's officer); a voluntary mandate keeps 366 days; the application can read neither table; revocation at a counter of one then all, by the principal; the §5 finding; the officer limit counts every kind; going below week 4 is refused while any of it exists |
| `apps/web/lib/counter-mandate.test.ts` (3) | Week 4's texts exist in the three languages with the same placeholders |
| `j3.cjs` (Chromium) | §4 |
| Migrations | Up, down, up again on PostgreSQL 16 |

## 9. Open items

| Item | Who | Blocks |
|---|---|---|
| Q9-1: all of §2 (age, proof, holders, minimum data, who is told, what a minor may do) | Counsel | PV-8, PV-16 to PV-19; any real minor's data |
| Ending a minor's mandate early; emancipation | Counsel, founder | §2.4 |
| Revocation by phone (J3) | Founder: no phone channel exists | J3 step 3 in full |
| Native-speaker review of the two pages, the three messages and the basis words | Reviewers | [04](04-review-requests.md) §2.7, §2.8 |
| The §5 finding: the founder to note the change to a Phase 3 rule | Founder | — |
