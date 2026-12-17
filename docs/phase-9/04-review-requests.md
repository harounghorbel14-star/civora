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

### 1.5 Week 2: what more is kept (Q9-6)

Week 2 ([05](05-claim-changes-and-notifications.md)) adds three stores. Each period is a PROPOSED engineering default or not yet set.

| Data | What it holds | Kept, as built | Question |
|---|---|---|---|
| Changes CIVORA saw (`integrations.status_change`) | For a followed claim: each new status or action, its date at the fund, amount, how CIVORA learned it, when | Append-only; hidden from the application once the claim is no longer followed; **no end date** (as PV-6) | How long may this history be kept, and must it go when the person stops following the claim? |
| Notification outbox (`integrations.outbox`) | One row per message to send: the claim's reference, status, amount, the holder's and recipient's internal ids | **No end date yet** after it is sent | May sent rows be deleted at once, or must they be kept as a record that the person was told? |
| Fund callback event ids (`integrations.callback_event`) | The fund's event id, when received, how many claims it changed. No person, reference or status | **30 days** (PV-10), then deleted | Is 30 days proportionate? |

### 1.6 Telling the agent (Q9-9, PV-11)

When an agent followed a claim for a principal under a mandate, week 2 tells the agent too of each change (in the inbox
and by e-mail, never by SMS), as long as the mandate still covers reading claims. The text says "a claim you follow for
someone" and gives the claim reference; it does not name the principal. The check that the mandate still covers it is
not written in the mandate's log (an agent's own reads and follows are, week 1). We ask:

1. May CIVORA tell the agent of the principal's claim changes on its own initiative, or only when the agent looks?
2. Must each such message be recorded in the principal's mandate log, so the principal sees that their agent was told?
3. Is the claim reference in an e-mail or an SMS to the holder acceptable, or should these messages carry no reference
   (the person then opens CIVORA to see which claim)?

### 1.7 What we ask back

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

### 2.3 Texts added in week 2: the claim pages

On the pages `/benefits` and `/benefits/{id}` ([05](05-claim-changes-and-notifications.md) §6), in `apps/web/lib/messages-benefits.ts` (75 texts per
language, every one to review). The words that decide the rest, which we ask about first:

| Key | English (source) | French (draft) | Arabic (draft) | Question for the reviewer |
|---|---|---|---|---|
| `nav.benefits`, `claims.title` | Benefit claims; Your claims at social funds | Dossiers de prestations ; Vos dossiers auprès des caisses sociales | ملفات المنح؛ ملفاتك لدى الصناديق الاجتماعية | Would a person say «ملف» (file) for a reimbursement or benefit claim at CNAM or CNSS, or «مطلب», «طلب استرجاع»? Is «caisses sociales» the usual French? |
| `claims.follow.check` | Check code | Code de contrôle | رمز التحقق | The second value the fund gives with the reference. Is there a usual name? |
| `claims.status.*` | Received; Under review; Action needed; Approved; Paid; Rejected | Reçu ; En cours d’examen ; Action requise ; Accepté ; Payé ; Refusé | تمّ الاستلام؛ قيد الدراسة؛ مطلوب إجراء؛ تمّت الموافقة؛ تمّ الدفع؛ مرفوض | The words a fund would use for each status (PROPOSED list, PV-2). «مرفوض» may read as harsh: would «لم يُقبل» be better? |
| `claims.action.*` | The fund needs a missing document; Contact the fund; Confirm your bank details with the fund | La caisse demande un document manquant ; Contactez la caisse ; Confirmez vos coordonnées bancaires auprès de la caisse | يطلب الصندوق وثيقة ناقصة؛ اتصل بالصندوق؛ أكّد بياناتك البنكية لدى الصندوق | Clear to a person over 70? «البيانات البنكية» or «المعطيات البنكية» (common in Tunisia)? |
| `claims.followedBy.*` | the insured person; an agent under a mandate | l’assuré ; un mandataire | المؤمَّن له؛ وكيل بموجب توكيل | «المؤمَّن له» or «المضمون الاجتماعي»? Same question as week 1 on «توكيل» / «وكالة» |
| `claims.source.*` | when the claim was followed; when the claim was looked at; scheduled check; message from the fund | au début du suivi ; lors d’une consultation du dossier ; vérification programmée ; message de la caisse | عند بدء المتابعة؛ عند الاطلاع على الملف؛ سؤال دوري للصندوق؛ رسالة من الصندوق | Understandable as the answer to "how did CIVORA learn this"? |

### 2.4 Texts added in week 2: the notifications

Ten templates (migration `1767830460000_notifications-claims.sql`), each in the inbox and by e-mail (the e-mail subject
adds " — {reference}"); `claim.action-needed`, `claim.paid` and `claim.rejected` also by SMS with the same body, so at
most 300 characters. `{reference}`, `{date}` and `{amount}` are filled in by CIVORA. Shown as subject — body:

| Template (channels) | English (source) | French (draft) | Arabic (draft) |
|---|---|---|---|
| `claim.under-review` (email, in-app) | Your claim is being reviewed — Your claim {reference} is being reviewed by the fund since {date}. Follow it in your CIVORA space. (Prototype: synthetic data.) | Votre dossier est en cours d’examen — Votre dossier {reference} est en cours d’examen par la caisse depuis le {date}. Suivez-le dans votre espace CIVORA. (Prototype : données fictives.) | ملفك قيد الدراسة — ملفك رقم {reference} قيد الدراسة لدى الصندوق منذ {date}. تابعه في فضائك على CIVORA. (نموذج تجريبي: بيانات وهمية.) |
| `claim.action-needed` (email, in-app, sms) | The fund needs something from you — The fund needs something from you for your claim {reference} (since {date}). See what to do in your CIVORA space. (Prototype: synthetic data.) | La caisse attend une action de votre part — La caisse attend une action de votre part pour votre dossier {reference} (depuis le {date}). Voyez quoi faire dans votre espace CIVORA. (Prototype : données fictives.) | الصندوق ينتظر منك إجراءً — ينتظر الصندوق منك إجراءً بخصوص ملفك رقم {reference} (منذ {date}). اطّلع على ما يجب فعله في فضائك على CIVORA. (نموذج تجريبي: بيانات وهمية.) |
| `claim.approved` (email, in-app) | Your claim was approved — Your claim {reference} was approved on {date}: {amount}. The fund will pay it. (Prototype: synthetic data.) | Votre dossier est accepté — Votre dossier {reference} a été accepté le {date} : {amount}. La caisse va procéder au paiement. (Prototype : données fictives.) | قُبل ملفك — قُبل ملفك رقم {reference} يوم {date}: {amount}. سيتولّى الصندوق الدفع. (نموذج تجريبي: بيانات وهمية.) |
| `claim.paid` (email, in-app, sms) | Your claim was paid — The fund paid your claim {reference} on {date}: {amount}. (Prototype: synthetic data.) | Votre dossier est payé — La caisse a payé votre dossier {reference} le {date} : {amount}. (Prototype : données fictives.) | دُفع مبلغ ملفك — دفع الصندوق مبلغ ملفك رقم {reference} يوم {date}: {amount}. (نموذج تجريبي: بيانات وهمية.) |
| `claim.rejected` (email, in-app, sms) | Your claim was not accepted — The fund did not accept your claim {reference} ({date}). Contact the fund to know why and what you can do. (Prototype: synthetic data.) | Votre dossier n’a pas été accepté — La caisse n’a pas accepté votre dossier {reference} ({date}). Contactez la caisse pour en connaître la raison et vos recours. (Prototype : données fictives.) | لم يُقبل ملفك — لم يقبل الصندوق ملفك رقم {reference} ({date}). اتصل بالصندوق لمعرفة السبب وما يمكنك فعله. (نموذج تجريبي: بيانات وهمية.) |
| `claim.agent-under-review` (email, in-app) | A claim you follow for someone: being reviewed — The claim {reference}, which you follow for the person who gave you a mandate, is being reviewed ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.) | Un dossier que vous suivez pour une autre personne : en cours d’examen — Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, est en cours d’examen ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.) | ملف تتابعه نيابةً عن شخص: قيد الدراسة — الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، قيد الدراسة ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.) |
| `claim.agent-action-needed` (email, in-app) | A claim you follow for someone: action needed — The claim {reference}, which you follow for the person who gave you a mandate, needs an action ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.) | Un dossier que vous suivez pour une autre personne : action attendue — Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, attend une action ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.) | ملف تتابعه نيابةً عن شخص: ينتظر إجراءً — الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، ينتظر إجراءً ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.) |
| `claim.agent-approved` (email, in-app) | A claim you follow for someone: approved — The claim {reference}, which you follow for the person who gave you a mandate, was approved: {amount} ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.) | Un dossier que vous suivez pour une autre personne : accepté — Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, a été accepté : {amount} ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.) | ملف تتابعه نيابةً عن شخص: قُبل — الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، قُبل: {amount} ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.) |
| `claim.agent-paid` (email, in-app) | A claim you follow for someone: paid — The claim {reference}, which you follow for the person who gave you a mandate, was paid: {amount} ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.) | Un dossier que vous suivez pour une autre personne : payé — Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, a été payé : {amount} ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.) | ملف تتابعه نيابةً عن شخص: دُفع مبلغه — الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، دُفع مبلغه: {amount} ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.) |
| `claim.agent-rejected` (email, in-app) | A claim you follow for someone: not accepted — The claim {reference}, which you follow for the person who gave you a mandate, was not accepted ({date}). See it in CIVORA while acting on their behalf. (Prototype: synthetic data.) | Un dossier que vous suivez pour une autre personne : non accepté — Le dossier {reference}, que vous suivez pour la personne qui vous a donné un mandat, n’a pas été accepté ({date}). Consultez-le dans CIVORA en agissant pour elle. (Prototype : données fictives.) | ملف تتابعه نيابةً عن شخص: لم يُقبل — الملف رقم {reference}، الذي تتابعه نيابةً عن الشخص الذي منحك توكيلًا، لم يُقبل ({date}). اطّلع عليه في CIVORA عند التصرّف نيابةً عنه. (نموذج تجريبي: بيانات وهمية.) |

Questions for the reviewer: is each message clear on a phone's lock screen (the SMS)? Is «(نموذج تجريبي: بيانات وهمية.)»
the right way to say that this is a prototype with synthetic data? For the agent's messages (`claim.agent-*`), is it
clear that the claim is someone else's, without naming them?

### 2.5 What we ask back

The reviewer's corrected text per row, with their name or role and the date, recorded in
[03](03-registers-and-acceptance-record.md) §4. The code is changed only after that answer.
