# 04 — Patient screens, the clinic demo app and telemedicine scheduling (Phase 7, weeks 7 and 8)

| | |
|---|---|
| Specification items | P7-D5 (patient side), P7-D6 clinic demo app, P7-A3, P7-F4 telemedicine scheduling, ADR-014 (accessibility, right to left); condition P7-C8 |
| Data | **Synthetic only** (decision P7-DEC1). Every health screen says it is a prototype on synthetic data and not a health service (P7-RISK) |
| Commits | `4cb1a31` Keycloak health clients; `0b1a4c7` patient pages and clinic app; `92b492e` telemedicine scheduling; week 9 fix: a withdrawn consent ends the clinic's access at once ([05](05-journeys-and-fhir-conformance.md) §6) |
| Status | Built and tested. **Not accepted** |

## 1. Keycloak clients for health (P7-A3, P7-C8)

| Realm | Client | Rules |
|---|---|---|
| civora-citizens | `civora-health-web` | Confidential, `private_key_jwt` (ES256), PAR, DPoP-bound tokens, PKCE. Audience `civora-health` **only**: its tokens are useless at the core, and the core's tokens are useless at the bridge |
| civora-staff | `civora-clinic` | The same rules, plus the `tenant_id` and `practitioner_id` claims. Roles `clinician` and `health-supervisor`. The `practitioner_id` attribute (`^PR-[0-9]{8}$`) is set by administrators only |

`check-realm-security.py` knows the client kind "health": a health client must have the `civora-health` audience and must
not get `civora-core`; no other client may get `civora-health`; clinic tokens need tenant and licence. 18 new negative
controls: seven per realm for the health clients, and four in the staff realm for the licence number (the message of
commit `4cb1a31` says 12; the live run counts 18). `apply-realm-policy.py --health-client-jwks` pins each health client's public key (a deployment setting).

## 2. The patient's pages in the citizen web app (P7-D5)

Shown only when the deployment has a health bridge (`HEALTH_URL`). In Arabic, French and English, right to left in Arabic.

| Page | What the patient does |
|---|---|
| `/[lang]/health` | Links the account to a synthetic record (dev and test only). Gives a consent to a named clinician for chosen kinds of record and a period; the bridge asks for a recent sign-in first (step-up link). Sees **the code to give the clinician once**, never in a URL. Sees consents with their status and withdraws one (step-up). Reads the notices (an access, an emergency access, its review). Sees each emergency access with **who, when, the justification and the review** |
| `/[lang]/health/access-log` | Every access and refusal: when, who (name and licence number), what, which kind of record and how many, why, the outcome; whether the hash chain verifies |

**The health sign-in.** The web app holds two sets of tokens: the core's (`civora-web`) and the bridge's
(`civora-health-web`), each bound to its own DPoP key and never sent to the other service (P7-C8). The health tokens are
obtained silently from the Keycloak session (`prompt=none`); a step-up uses `prompt=login`. The callback checks that the
ID token names the person of the session. Under a mandate (acting for someone else) the pages say health is not
available, and the bridge refuses it (Q7-8).

## 3. The clinic demo app (P7-D6)

The same web app deployed with `APP_MODE=clinic`: the staff realm, client `civora-clinic`, its own key, **no address of
the core** (`CORE_URL` is refused by the configuration; every core call fails before the network; the proxy answers 404
outside the clinic's pages and sign-in).

| Page | Who | What |
|---|---|---|
| `/[lang]/clinic` | Clinicians | Ask for access with the patient's code and read the kinds of record the consent names, through the FHIR proxy with the scoped token (kept server-side, DPoP-bound); or open an **emergency access** with a synthetic national id and a justification and read the emergency dataset. Each view fetches the records again and keeps nothing. When the consent is withdrawn or the access ends, the next view says so |
| `/[lang]/clinic/supervision` | The supervising authority | Emergency accesses to review (with the justification, overdue ones marked), the review form (justified, or not justified with a note), notices and anomalies, and the check of the access log's hash chain and signed checkpoints (P7-C5). The bridge decides who is a supervisor |

## 4. Telemedicine scheduling (P7-F4; Q7-7)

Scheduling only, on the Phase 6 appointments engine. **No video platform, no link to join, no clinical content and no
health data in the core.**

| Part | What changed |
|---|---|
| Database | Migration `1766620800000_appointments-remote.sql`: `office_calendar.mode` and `appointment.mode` (`in-person` by default, or `remote`). An appointment takes its mode from the calendar at booking (a trigger, never the caller) and keeps it when the calendar changes or the appointment moves; nobody changes it afterwards. `set_calendar` takes and checks the mode. The migration rolls down and up again |
| Numbering | Dated one day after PR #36's `1766534400000_iam-recovery-limits.sql`, so the order is the same whichever pull request merges first |
| Notifications | The outbox claim carries the mode; a remote appointment booked, moved or cancelled has its own wording in AR/FR/EN (in-app, e-mail, SMS) saying the office explains how to join and the person need not travel. New template keys only (templates are append-only) |
| API and web | The mode on the calendar, the offices list, bookable times, the applicant's and staff views, the citizen's list and the office's day; OpenAPI regenerated; the booking page, the appointment page (what "remote" means), the citizen's list and the Workspace day show it |

What the core stores for a teleconsultation is what it stores for any appointment: the office, the time, the mode. It
says nothing about health. A video vendor, if chosen later, is a separate decision (Q7-7).

## 5. Tests

| Suite | What it shows |
|---|---|
| Web unit tests (82) | Health client configuration, the bridge's answers checked before display, notices allow-listed, clinic mode without the core, `fhirCall` (expired, refused, and since week 9 a withdrawn consent or an ended emergency access ends the access), appointment modes, message catalogues with the same keys and placeholders in the three languages |
| Core: `appointments.db.test.ts`, `appointments.e2e.test.ts` | The mode checked, set from the calendar, kept on calendar change and on move, refused to the application and the owner; a teleconsultation office end to end |
| Core: notifications | Planner keys for remote appointments; the e-mail of a remote booking end to end, with no link in it |
| Realm conformance | The 18 negative controls of §1 |
| Chromium journeys | Week 9: [05](05-journeys-and-fhir-conformance.md) |

## 6. Limits

- The patient's screens are in the web app; the mobile app (P3-A2) does not exist yet.
- The wording of the consent screen has not had a native-speaker or counsel review (DPIA measure for DR-7).
- No health privacy notice text yet (DPIA B7, "Information"): drafted for counsel's review later.
