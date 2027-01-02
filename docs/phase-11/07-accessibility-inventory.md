# 07 — Accessibility: every screen, its automated result, and the audit pack

| | |
|---|---|
| Item | P11-D2, work package 6 |
| Code | `infra/tests/accessibility/` (the check and the list of screens), `scripts/check-accessibility.mjs`, the sign-in theme in `infra/keycloak/extensions/civora-sms` |
| State | Built. **The audit itself has not taken place**: it needs an accessibility expert and people who use assistive technology, and nobody is engaged (Q11-2). Nothing here says that CIVORA conforms to WCAG |
| Standard | WCAG 2.2, levels A and AA (ADR-014, a release gate) |

## 1. What is checked, and when

The automated check existed in eight copies, and about half of the web app's pages were never opened by one. There is now **one check** and **one list of screens**:

- The browser journeys check each screen as a person meets it: signed in, with data, after a refused form, with a notice.
- A journey fails when it leaves out one of its screens, in Arabic, French or English.
- CI fails when a page is added to the web app and not to the list.

| On every page checked | |
|---|---|
| axe-core 4.14.0, rules of WCAG 2.2 A and AA | Names, contrast, structure, target size |
| Language and direction | The page declares the language of its address; Arabic runs right to left (3.1.1) |
| 320 CSS px wide (400 % zoom) | No sideways scroll (1.4.10) |
| Controls drawn with a `<div>` | None: the keyboard does not press them (2.1.1) |
| **Once for each screen and language** | |
| Larger text spacing | Nothing is cut off (1.4.12) |
| **Once for each screen and app** | |
| Tab, from the top to the end | Every control is reached, the focus is visible, nothing traps it, the skip link comes first (2.1.1, 2.1.2, 2.4.1, 2.4.7) |
| The app's own "high contrast" and "x-large text" | Contrast and no sideways scroll |

The public directory has its own test, which opens every page it generates ([Phase 5](../phase-5/05-content-quality-links-and-accessibility.md) §3).

**What this cannot tell.** An automated check finds about a third of the problems. It cannot say whether a page makes sense read aloud, or whether the words are plain. That is §4, and it needs people.

## 2. The screens

<!-- inventory: written by scripts/check-accessibility.mjs --write -->
| Screen | Address | Where | Checked by |
|---|---|---|---|
| Home | `/[lang]` | citizen, workspace, editor, clinic, verifier | `web`, `workspace`, `editor`, `health`, `wallet` |
| An address that does not exist | `/[lang]/(not found)` | citizen, workspace, editor, verifier | `web` |
| The page shown when a page cannot be made | `/[lang]/(error)` | citizen, workspace, editor, clinic, verifier | `web` |
| Profile: language, text size, contrast, notifications | `/[lang]/profile` | citizen | `web` |
| Security: sessions, second factors, contact details | `/[lang]/security` | citizen, workspace, editor, verifier | `web`, `workspace`, `editor` |
| Link with the (simulated) electronic identity | `/[lang]/identity` | citizen | `web` |
| Mandates: give, accept, act, revoke | `/[lang]/mandates` | citizen | `web`, `j3` |
| Status of a request without an account | `/[lang]/status` | citizen | `web` |
| Account recovery | `/[lang]/recover` | citizen | `web` |
| Account recovery: confirm by phone | `/[lang]/recover/phone` | citizen | `web` |
| Search the services | `/[lang]/services/search` | citizen, workspace, editor, verifier | `web`, `editor` |
| Report an error in a procedure | `/[lang]/services/report` | citizen, workspace, editor, verifier | `web` |
| My requests | `/[lang]/requests` | citizen | `workspace` |
| New request | `/[lang]/requests/new` | citizen | `workspace` |
| One request | `/[lang]/requests/[id]` | citizen | `workspace` |
| My appointments | `/[lang]/appointments` | citizen | `workspace` |
| Book an appointment | `/[lang]/appointments/new` | citizen | `workspace` |
| One appointment | `/[lang]/appointments/[id]` | citizen | `workspace` |
| One payment | `/[lang]/payments/[id]` | citizen | `workspace` |
| My receipts | `/[lang]/receipts` | citizen | `workspace` |
| One receipt | `/[lang]/receipts/[id]` | citizen | `workspace` |
| Inbox | `/[lang]/notifications` | citizen | `workspace`, `j3` |
| My social security claims | `/[lang]/benefits` | citizen | `j3` |
| One claim | `/[lang]/benefits/[id]` | citizen | `j3` |
| Digital documents | `/[lang]/wallet` | citizen | `wallet`, `diplomas` |
| One diploma | `/[lang]/wallet/diplomas/[id]` | citizen | `diplomas` |
| Check a diploma by its link (public) | `/[lang]/verify/[token]` | citizen | `diplomas` |
| Check a diploma without a network (public) | `/[lang]/employer` | citizen | `diplomas` |
| The Guide | `/[lang]/guide` | citizen | `guide-web` |
| The Guide: a notice explained | `/[lang]/guide/notice` | citizen | `guide-web`, `guide-history` |
| The Guide: ask a person | `/[lang]/guide/handoff` | citizen | `guide-web` |
| The Guide: my history | `/[lang]/guide/history` | citizen | `guide-history` |
| The Guide: one conversation | `/[lang]/guide/history/[id]` | citizen | `guide-history` |
| Health: consents (synthetic data) | `/[lang]/health` | citizen | `health` |
| Health: who read my record | `/[lang]/health/access-log` | citizen | `health` |
| Health: draft privacy notice | `/[lang]/health/privacy` | citizen | `health` |
| Clinic: patient record (synthetic data) | `/[lang]/clinic` | clinic | `health` |
| Clinic: supervision of emergency access | `/[lang]/clinic/supervision` | clinic | `health` |
| Queue | `/[lang]/workspace` | workspace | `workspace` |
| One request, with the assistant's reading when it is on | `/[lang]/workspace/cases/[id]` | workspace | `workspace`, `assistant` |
| Dashboard | `/[lang]/workspace/dashboard` | workspace | `workspace` |
| Alerts | `/[lang]/workspace/alerts` | workspace | `workspace` |
| Office appointments | `/[lang]/workspace/appointments` | workspace | `workspace` |
| Account recovery at the counter | `/[lang]/workspace/recovery` | workspace | `workspace` |
| Reconciliation reports | `/[lang]/workspace/reconciliation` | workspace | `workspace` |
| One reconciliation report | `/[lang]/workspace/reconciliation/[id]` | workspace | `workspace` |
| Payment alerts | `/[lang]/workspace/payment-alerts` | workspace | `workspace` |
| Mandate at the counter | `/[lang]/workspace/counter-mandate` | workspace | `j3` |
| Guardianship mandate | `/[lang]/workspace/minor-mandate` | workspace | `j3` |
| Revocation at the counter | `/[lang]/workspace/counter-revocation` | workspace | `j3` |
| Diploma batches | `/[lang]/workspace/issuer` | workspace | `diplomas` |
| New diploma batch | `/[lang]/workspace/issuer/batches/new` | workspace | `diplomas` |
| One diploma batch | `/[lang]/workspace/issuer/batches/[id]` | workspace | `diplomas` |
| Guide console: sources | `/[lang]/workspace/guide` | workspace | `guide-console` |
| Guide console: review queue | `/[lang]/workspace/guide/feedback` | workspace | `guide-console` |
| Guide console: evaluation runs | `/[lang]/workspace/guide/runs` | workspace | `guide-console` |
| Guide console: one run | `/[lang]/workspace/guide/runs/[id]` | workspace | `guide-console` |
| Guide console: questions for a person | `/[lang]/workspace/guide/handoffs` | workspace | `guide-console` |
| Guide console: one question | `/[lang]/workspace/guide/handoffs/[id]` | workspace | `guide-console` |
| Directory editors: work in progress | `/[lang]/editor` | editor | `editor` |
| Directory editors: new procedure | `/[lang]/editor/new` | editor | `editor` |
| Directory editors: error reports | `/[lang]/editor/reports` | editor | `editor` |
| Directory editors: sources | `/[lang]/editor/sources` | editor | `editor` |
| Directory editors: one version | `/[lang]/editor/services/[id]/v/[v]` | editor | `editor` |
| Verifier: what to ask for | `/[lang]/verifier` | verifier | `wallet` |
| Verifier: one request | `/[lang]/verifier/requests/[id]` | verifier | `wallet` |
| The SIMULATED payment provider's page | `/sim-psp/pay/[ref]` | core | `workspace` |
| Sign in: address and password | `keycloak:login-login` | keycloak | `login`, `sms` |
| Sign in: code of the authenticator app | `keycloak:login-login-otp` | keycloak | `login` |
| Sign in: choose another way | `keycloak:login-select-authenticator` | keycloak | `login`, `sms` |
| Sign in: passkey or security key | `keycloak:login-webauthn-authenticate` | keycloak | `login` |
| Sign in: code by SMS | `keycloak:login-login-civora-sms` | keycloak | `sms` |
| Something the sign-in refuses (for example a way that is not for this account) | `keycloak:login-error` | keycloak | `sms` |
| Activation link opened; account ready | `keycloak:login-info` | keycloak | `login` |
| First sign-in: set up the authenticator app | `keycloak:login-login-config-totp` | keycloak | `login` |
| First sign-in: choose a password | `keycloak:login-login-update-password` | keycloak | `login` |
| First sign-in: register a passkey or security key | `keycloak:login-webauthn-register` | keycloak | `login` |
| Every generated page of the public services directory (home, category, procedure, version, search, notices) | `directory:*` | directory | `directory` |
<!-- end of the inventory -->

Not in the table, because there is nothing to open yet: the mobile app (`apps/mobile` holds no code). E-mails and SMS are plain text.

## 3. What the first complete run found

The run was made on 1 January 2027, on the pages as they were before this work. Level A and AA are those of WCAG.

| # | Found | Whom it stops | Rule | How it was found | State |
|---|---|---|---|---|---|
| A-1 | "Try another way" at sign-in: the choices were drawn boxes that **the keyboard could not press** (Keycloak's own page). The old test pressed them by script, which hid it | Keyboard and switch users, many blind people: no second way to sign in | 2.1.1, A | Reading the page | Fixed in the `civora` theme |
| A-2 | The page that sets up the authenticator app: its two fields had no name | Blind people, at the first use of the account | 4.1.2, A | axe | Fixed in the theme |
| A-3 | The code page: the field that shows the account had no name | Blind people | 4.1.2, A | axe | Fixed in the theme |
| A-4 | An account with two authenticator apps: only a mouse could choose which | Keyboard users | 2.1.1, A | Reading the page | Fixed in the theme: radio buttons |
| A-5 | The verifier's waiting page reloaded every 3 seconds, and lost what was being typed and the place in the page | Officers who type slowly or use a screen reader | 2.2.1, A; 2.2.2, A | Reading the page, then axe | Fixed: only the result changes, and it is announced |
| A-6 | The header was wider than the page at 320 px (up to 113 px), more with x-large text (up to 177 px): every page of the web app | People who zoom, people with a small phone | 1.4.10, AA | The 320 px check | Fixed: the header and the fields wrap. Two tables of the Workspace (dashboard, payment alerts) had the same fault, also fixed |
| A-7 | The code page scrolled sideways at 320 px, in French and English | The same | 1.4.10, AA | The 320 px check | Fixed in the theme |
| A-8 | When the core does not answer, the person saw Next.js's own error page, in English only and without a language | Everybody who does not read English | 3.1.1, A | Reading the code, then a test that stops the core | Fixed: the app's own page, in three languages, with "try again" |
| A-9 | An address that does not exist showed Next.js's own page, in English only and without a language | The same | 3.1.1, A | axe | Fixed: the app's own page, in the language of the address, or the visitor's when it has none |
| A-10 | Three pages for diplomas had only the general title of the Workspace | Screen-reader users with several tabs | 2.4.2, A | Reading the code | Fixed |

A-1 to A-5 would each have been a blocking issue for an audit. They were all on pages that no automated check opened, or that it opened with a mouse's help.

No exception was made and no rule was switched off: the bar is zero findings on every screen.
After the corrections, on 2 January 2027: 403 page checks in 13 browser journeys, nothing found.

## 4. Manual checklist

For a person, on a real device. One line per screen of §2 and per language where the line says so. **No line has been done yet.** Write the result, the date, the name, and the browser and reader with their versions.

| # | Check | With | Languages |
|---|---|---|---|
| M1 | Each journey below from start to end, **without looking at the screen** | TalkBack (Android), VoiceOver (iOS), NVDA (Windows) | Arabic, French |
| M2 | The same journeys with **the keyboard only**; then with a switch | Any browser | One is enough |
| M3 | Headings, lists, tables and regions are announced, in an order that makes sense | Screen reader | Arabic, French |
| M4 | A name, a reference or a source in the other script is read in its own language and direction | Screen reader | Arabic, French |
| M5 | After a form is refused: the reader says what is wrong, and where | Screen reader | Arabic, French |
| M6 | After something changes without a new page (the Guide's answer, the verifier's result): it is announced once, and the place in the page is kept | Screen reader | Arabic, French |
| M7 | Zoom at 200 % and 400 %; the phone's own largest text | Browser, phone | All three |
| M8 | Windows high contrast (forced colours); the sign-in pages in dark mode | Edge, Chrome | One is enough |
| M9 | Time limits: signing in, a code by SMS or e-mail, a verifier's request. Is there enough time, or a way to ask again? | A person who types slowly | One is enough |
| M10 | Texts are understood at first reading, by older people and people who read little | Five to eight people | Arabic, French |
| M11 | The codes of six digits can be pasted, and nothing asks to solve or remember something (3.3.8) | Any browser | One is enough |
| M12 | The assisted mode: an officer helps a blind person at the counter | The Workspace | Arabic, French |

Journeys for M1 and M2, the shortest list that touches every kind of screen:

1. Open the activation link, set up the second factor, sign in, sign out.
2. Lose the phone: recover the account.
3. Find a procedure, send a request with a document, answer a question from the officer, read the decision.
4. Pay a fee (simulated), find the receipt.
5. Book an appointment, move it, cancel it.
6. Give a mandate to a relative; act for somebody; end it.
7. Receive a document in the wallet, show it, and verify one as an institution.
8. Ask the Guide, open its sources, ask for a person.
9. Change the text size and the contrast.
10. As an officer: take a request, decide it. As a supervisor: read the dashboard.

## 5. Audit pack

What an auditor receives on the first day:

| Item | Where |
|---|---|
| Scope: every screen, with its address and app | §2 |
| Standard and level asked for | WCAG 2.2 A and AA; method [WCAG-EM](https://www.w3.org/TR/WCAG-EM/), sample to be chosen by the auditor from §2 |
| Automated results, screen by screen | Artifact `accessibility/*.json` of each nightly run; rules that axe could not decide are listed there as `toReview` |
| Known problems | §3 |
| A place to test, with synthetic people and data | **Missing**: a hosted staging cell (Q11-7). Until then, `infra/tests/keycloak-realms/run.sh` starts everything on one computer |
| Test accounts for each role | Made by the journeys; to be prepared on the staging cell |
| Questions to be answered in the report | Blocking issues first (the gate asks for none); for each, the screen, the rule, who is stopped, and how to see it |
| People | At least: a blind reader in Arabic, one in French, a keyboard-only user, a person with low vision, an older person ([research kit](../phase-1/supporting/user-research-kit.md)) |

**Quotation text**, ready to send once the founder names the firms (Q11-2): "Audit of a public-service web platform in Arabic, French and English against WCAG 2.2 A and AA, by the WCAG-EM method, with tests by people who use assistive technology in Arabic and in French. 78 screens in five web applications, the public directory and the sign-in pages, all on synthetic data. Report with the blocking issues first, and one re-test after corrections."

## 6. Limits

- Chromium only. Safari, Firefox and the phones' browsers are not tried.
- Nobody has used these pages with a screen reader yet.
- The sign-in theme holds four templates copied from Keycloak 26.8.1. A test stops the build when a new Keycloak changes the originals, so that the changes are carried over by hand.
- The clinic app answers an address that is not its own with an empty 404, by design ([Phase 7](../phase-7/00-phase-7-start-and-specification-audit.md), P7-C8): the browser shows its own page.
- The simulators' sign-in pages (electronic identity, two banks' identity providers) keep Keycloak's own theme. They are not part of the product, and the real ones will belong to others.
- An accessibility statement for the public, as a page, waits for the contact address (Q11-5).
