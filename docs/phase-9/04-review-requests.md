# 04 — Phase 9 review requests: counsel, and native speakers of Arabic and French

| | |
|---|---|
| Date | 17 December 2026 |
| State | **Drafts, not sent.** The founder sends them and chooses the reviewers. No answer has been received; nothing in the code or the records may be described as reviewed until the reviewer's written answer is recorded in [03](03-registers-and-acceptance-record.md) §4 |
| Data | Everything described here runs on synthetic data and a SIMULATED fund. No real person's data has been processed |
| Why now | The founder asked for legal review of the retention and anti-abuse requirements, and native-speaker review of the Arabic and French texts, while Phase 9 is built (17 December 2026) |

## 1. Request to counsel

### 1.1 What CIVORA is building

A person (or an agent they have chosen, under a mandate they gave in CIVORA) can follow the status of a claim at a social
fund: they enter the fund, the claim reference and a check value the fund gave them, and CIVORA asks the fund for the
claim's status and keeps a copy so the person can see the history. No fund is connected; a simulated fund stands in
(register S-01 to S-03, NOT STARTED). The design is in [02](02-claim-status-design.md). We ask for advice before any
real claim is followed. We have not verified which Tunisian provisions apply, and we do not assume any.

### 1.2 Retention (Q9-6)

What CIVORA stores today, on synthetic data. Each period below is either a PROPOSED engineering default or not yet set.

| Data | What it holds | Kept, as built | Question |
|---|---|---|---|
| Followed claim (`integrations.status_subscription`) | Holder, the agent and mandate when an agent followed it, fund, claim reference, the fund's handle, status, steps with dates, amount, the action the fund asks for, last check, last error | Until the person stops following it; then **kept, hidden from the application, with no end date** (PV-6) | How long may a followed claim, and an ended one, be kept? Must it be deleted, or may it be kept in a minimised form? |
| Follow attempts (`integrations.follow_attempt`) | Who tried, when, and the outcome (found, not found, unavailable). Never the reference or the check value | **24 hours** (PV-3), then deleted | Is 24 hours proportionate for preventing the guessing of check values? |
| Mandate use log (`iam.mandate_event`) | That an agent read or followed the principal's claims, when | As every mandate event: no end date yet | How long must the principal's record of an agent's actions be kept, and for whom? |
| Integration log | One line per call to the fund: port, provider, mode, operation, purpose, outcome, time. Never the reference, the check value, the handle or a status | The platform's log retention | Does the purpose and legal-basis field on each line meet the record-keeping duty, once a real agreement exists? |
| The check value | Never stored; compared by the fund only | — | — |

### 1.3 Anti-abuse (Q9-8, PV-3, PV-7)

1. **Check value.** A claim reference alone is not proof that the person is the claimant: references are printed and
   shared. We require a second value from the fund (PV-1). Is requiring it, and refusing to say whether the reference
   or the check was wrong, appropriate?
2. **Limits.** Ten attempts that find no claim per person per hour, then a wait of an hour; twenty followed claims per
   person (PV-3, PV-4). Are limits of this kind acceptable, and must the person be told why they are refused?
3. **J3's "anti-abuse check (70+ principal)".** The journey names a check when the principal is over 70. CIVORA keeps
   no date of birth and cannot know anyone's age. Which of these may or must CIVORA do: (a) no age-based rule, and the
   same protections for every principal (every use of a mandate shown to the principal; revocation at any time;
   counter-assisted creation); (b) ask the principal's age at a counter when a mandate is created; (c) another check
   you would advise? Is a check based on age itself lawful or appropriate?
4. **Agent's reads.** An agent's reading of a principal's claims is shown to the principal once per ten minutes, every
   follow each time (PV-5). Is that enough to meet the principal's right to know who acted for them?

### 1.4 Minors and the parental mandate (Q9-1)

As in [00](00-phase-9-start-and-specification-audit.md) §4: what must be in place before a minor's personal data is
processed, and before a parent or guardian acts for a minor; up to what age; with what proof of the parent–child link
or of guardianship; what a minor may see or do alone. Week 4 builds a parental mandate on synthetic data with
PROPOSED DEFAULTS (PV-8): legal bases parental, guardianship and voluntary; set at a counter after a staff member checks
a document; ending at the age of majority; as little stored about the minor as possible. Which provisions apply, and
what would you change?

### 1.5 What we ask back

A written answer per question, naming the provisions relied on, which we will record word for word in
[03](03-registers-and-acceptance-record.md) §4 and act on. Until then, every value above stays PROPOSED and no real
claim, claimant or minor is processed.

## 2. Request to native speakers (Arabic, French)

### 2.1 How to review

Each text is a draft written by the engineering team, not by a native speaker. For each row: is it correct, natural and
clear to a person of over 70 using a public service in Tunisia? Is it the term a social fund or a ministry would use?
Please give your version where you would change it. Arabic is reviewed first: Hédi, the principal in J3, reads Arabic.
The texts live in `apps/web/lib/messages.ts`.

### 2.2 Texts added or first used in Phase 9 (week 1)

| Key | Where it is shown | English (source) | French (draft) | Arabic (draft) | Question for the reviewer |
|---|---|---|---|---|---|
| `mandates.event.used` | A principal's mandate history, before what the agent did ("The agent used the mandate: view benefits") | The agent used the mandate: | Le mandataire a utilisé le mandat : | استعمل الوكيل التوكيل: | Is «التوكيل» the right word for a mandate given in CIVORA, or «الوكالة»? |
| `scope.benefits` | Offering or describing a mandate: "view benefits", "submit benefits" | benefits | les prestations | المنح | «المنح» reads as "grants". Would a Tunisian social fund say «الخدمات», «المنافع», «الجرايات» or another word for claims and reimbursements? |
| `scope.read` + `scope.benefits` | A mandate's scope | view benefits | consulter les prestations | الاطلاع على المنح | Natural word order? |
| `scope.submit` + `scope.benefits` | A mandate's scope, offered in Phase 9 | submit benefits | déposer les prestations | تقديم المنح | The action is "follow a claim for the person". Is «déposer» / «تقديم» understandable, or should the scope read "follow claims" / «متابعة المطالب»? |

Later weeks add the claim pages, the timeline and the notifications; their texts are appended here by the pull request
that adds them, and the review is asked for again.

### 2.3 What we ask back

The reviewer's corrected text per row, with their name or role and the date, recorded in
[03](03-registers-and-acceptance-record.md) §4. The code is changed only after that answer.
