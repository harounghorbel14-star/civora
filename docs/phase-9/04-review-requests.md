# 04 — Phase 9 review requests: counsel, and native speakers of Arabic and French

| | |
|---|---|
| Date | 17 December 2026; week 3's requests added on 18 December 2026 (§1.7, §2.5, §2.6); week 4's the same day (§1.8, §2.7, §2.8); week 5's the same day (§1.10, §2.10); week 6's the same day (§1.11, §2.11) |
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

### 1.7 Week 3: a mandate set up at a counter (Q9-8, Q9-6; PV-7, PV-13 to PV-15)

Week 3 builds the first step of J3, "a mandate granted at a counter" ([06](06-counter-mandate-and-j3.md) §2). An agent
of an institution, signed in with a security key, checks the principal's identity document in person, finds the
principal's account by its e-mail address, and prepares a mandate in the principal's name; the person the principal
chose accepts it in the app with a one-time code printed for the principal. The principal is told at once by SMS and
e-mail. In place of J3's "anti-abuse check (70+ principal)", the same step applies to everyone: the agent must state
that they spoke with the person alone, and that the person said in their own words what the other person may do (PV-7).
We ask:

1. Is a mandate prepared at a counter in the principal's name, with the principal present and their identity document
   checked, a valid way for the principal to give it? Must the principal sign something (on paper or on a device)?
2. Are the two statements of PV-7 an appropriate safeguard against a relative or caller pressuring the principal? Should
   anything more be done, and for whom (for example, a waiting time before the mandate applies, or a second agent)?
3. Every attempt is kept 400 days (PV-14) with the institution, the agent, the document type and a keyed digest of the
   document number, never the number or the names. Is that period right, and is the digest enough to answer a later
   complaint?
4. Limits: an agent 20 attempts an hour; a principal 3 mandates prepared at a counter in 30 days (PV-13). Acceptable?
5. The principal is told by SMS and e-mail at once (PV-15), without the code or the document number. Is that enough, or
   must the principal be told on paper at the counter too?

### 1.8 Week 4: mandates for a minor, and revocation at a counter (Q9-1, Q9-6, Q9-8; PV-8, PV-16 to PV-20)

Week 4 builds §1.4's parental mandate on synthetic data ([07](07-minor-mandate-and-counter-revocation.md) §2). A parent or
guardian comes to a counter with their identity document and a document naming them as the minor's parent (a birth
certificate) or guardian (a court decision). An agent checks both, and states that they checked the link document. The
core compares the parent's document with their account, and records a mandate in which the minor is the principal and
the parent the agent: active at once, ending at the minor's majority. About the minor, CIVORA keeps only a keyed
digest of the minor's document number and the date of majority; the date of birth is used once and not kept. Week 4
also lets a principal revoke their mandates at a counter with their identity document ([07](07-minor-mandate-and-counter-revocation.md) §3).
We ask:

1. Which provisions govern a parent or guardian acting for a minor in an online public service, and what proof is
   required? Is a birth certificate (parental) or a court decision (guardianship), checked by an agent at a counter, enough?
2. The age of majority is set at 18 (PV-16). Please confirm the age and its source, and say whether any act (for
   example, emancipation by marriage or by a court) changes it for this purpose.
3. Two holders at most per minor (PV-17), each told when the other is recorded (PV-19). Is that right when parents are
   separated, when one has lost parental authority, or when a guardian replaces them? Who may end a minor's mandate
   before majority, and with what document? (Not built: [07](07-minor-mandate-and-counter-revocation.md) §2.4.)
4. Is the minimum kept about the minor (PV-18: a keyed digest of the document number and the date of majority, no
   name, no date of birth) lawful and sufficient, including to answer a later complaint? How long may it be kept after
   majority (Q9-6)?
5. What may a minor see or do alone, and from what age, if anything?
6. Revocation at a counter (PV-20): the principal shows their identity document; one mandate or all; the principal is
   told at once by SMS and e-mail. Is that a valid way to revoke? Must the principal sign anything?

### 1.10 Week 5: a university as an issuer of diplomas (Q9-2, Q9-3, Q9-6; PV-21 to PV-24)

Week 5 adds a SIMULATED university to the wallet as an issuer of diplomas ([08](08-education-issuer.md)). Its signing
key is made at a witnessed key ceremony, as for Phase 4's demo issuers, and its key is published with the ceremony's
date and number of witnesses. The database refuses any accreditation reference and any issuer that is not marked
SIMULATED until these questions are answered. A diploma carries nine claims (§4 of [08](08-education-issuer.md)), each
of which the holder may show or withhold, and is valid ten years. A diploma is issued only from a batch prepared by one
member of the university's staff and approved by another (week 6); a person cannot ask for one. No real university,
student or diploma is involved. We ask:

1. What legal value may a diploma issued as a verifiable credential have in Tunisia, beside the paper diploma? Which
   texts govern the form of a university diploma, and must anything else appear on it (for example the decree of
   accreditation, the signatory's function, the year of the session)? (PV-23)
2. Who accredits a private university to award national diplomas, and who should keep the list of issuers that an
   employer is told to trust (Q9-2)? May CIVORA keep that list, and on what basis?
3. Inside a university, who may issue and who may revoke a diploma (Q9-3)? Is a second person's approval of each batch
   (PV-21) right, and should revocation need two people as well?
4. Should a diploma expire (PV-24: ten years), or must it stay verifiable for life? If for life, what must CIVORA keep,
   and for how long, after a university leaves the platform or closes (Q9-6)?
5. The diploma carries the holder's names and date of birth. Is that the minimum, given that the holder may withhold
   any claim when showing it? Should it carry a national identity number? (Week 5 refuses one.)
6. Revocation of a diploma: on which grounds (fraud, an error in the diploma, a court decision), and must the holder be
   told, heard first, or able to appeal?

### 1.11 Week 6: diplomas issued in bulk, collection codes, revocation (Q9-2, Q9-3, Q9-6; PV-25 to PV-28)

Week 6 lets the SIMULATED university issue diplomas in bulk ([09](09-diploma-batches.md)). One member of staff sends a
file of up to 2,000 diplomas. Another approves it with a fresh sign-in, and each diploma is then signed with the
university's key. The approver receives, once, one collection code per diploma (100 random bits); CIVORA keeps only a
digest of each code. The graduate signs in and enters the code, and the diploma is in their wallet. The university's
staff can suspend, reinstate or revoke a diploma, with a reason, and a verifier sees the change in the signed status
list. No real university, graduate or diploma is involved. We ask:

1. **What is kept, and for how long (Q9-6).** CIVORA keeps each diploma's claims (names, date of birth, degree, number,
   honours) beside the signed diploma, so the university's staff see what they sent and the graduate's wallet lists
   it. It also keeps an append-only log of who sent, approved, revoked and collected each diploma, and the digest of
   each code. How long may each be kept: after collection, after a revocation, after the university leaves the
   platform? Must the claims be removed once the graduate holds the signed diploma?
2. **A rejected file.** When a file is rejected, its diplomas are deleted; only the count, the decision, the reason and
   who decided are kept. Is that enough as a record, or must the rows be kept for a time?
3. **Collection codes (PV-26).** The approving member of staff receives every code of the file and gives them to the
   graduates. Is it acceptable that one person holds all the codes, or must each graduate receive theirs by another
   route (which needs their contact details)? May the university send codes by e-mail or SMS?
4. **Wrong codes (PV-27).** After 10 wrong codes in 24 hours, a person cannot collect a diploma for a day. Failures are
   kept 24 hours per person. Is this proportionate? Must the person be told why?
5. **A diploma not bound to a key (PV-25).** A diploma is signed before the graduate has a wallet, so it is not bound
   to the graduate's key: whoever holds the file can show it. Week 7 plans a copy bound to a key. Is an unbound
   diploma acceptable while a paper diploma exists, and should a verifier be told which kind it was shown?
6. **Reasons (PV-28).** Suspension: under review. Reinstatement: review cleared. Revocation: issued in error, data
   changed, fraud; final. Are these the right grounds (see also §1.10 question 6)? May "fraud" be recorded without a
   decision of a court or the university's council?

### 1.12 What we ask back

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

### 2.5 Texts added in week 3: the counter page, the principal's messages, the mandate log

The Workspace page `/workspace/counter-mandate` (19 texts per language in `apps/web/lib/messages-cases.ts`, keys
`nav.counterMandate`, `ws.counterMandate.*`, `ws.notice.counterMandate*`); the principal's SMS and e-mail (in
`services/core/src/modules/identity-access/counter-mandate.ts`, `NOTICE`); the event in the principal's mandate log
(`mandates.event.created-at-counter` in `apps/web/lib/messages.ts`). The words that decide the rest:

| Key | English (source) | French (draft) | Arabic (draft) | Question for the reviewer |
|---|---|---|---|---|
| `nav.counterMandate` | Mandate at the counter | Mandat au guichet | توكيل في الشبّاك | «الشبّاك» or «المكتب», «نقطة الاستقبال»? |
| `ws.counterMandate.seenAlone` | I spoke with the person alone, without the person who will act for them. | J’ai parlé avec la personne seule, sans la personne qui agira pour elle. | تحدّثت مع الشخص وحده، دون الشخص الذي سيتصرّف نيابة عنه. | A statement an agent signs: is it clear and natural? |
| `ws.counterMandate.readBack` | The person said in their own words what the other person may do, and it matches what I ticked. | La personne a dit avec ses mots ce que l’autre personne pourra faire, et cela correspond à ce que j’ai coché. | قال الشخص بكلماته ما يمكن للشخص الآخر القيام به، وهو مطابق لما اخترته. | Same question |
| `ws.notice.counterMandateNoMatch` | No match: no mandate was set up. … only the national identity card can be used. | Pas de correspondance : aucun mandat n’a été préparé. … | لا تطابق: لم يُعدّ أي توكيل. … | Clear to an agent at a busy counter? |
| `NOTICE.sms` | CIVORA: a mandate was set up in your name at a counter on {date}. If you did not ask for it, revoke it in the app and contact support. | CIVORA : un mandat a été préparé à votre nom à un guichet le {date}. Si vous ne l’avez pas demandé, révoquez-le dans l’application et contactez l’assistance. | CIVORA: تمّ يوم {date} إعداد توكيل باسمك لدى شبّاك. إن لم تطلبه، ألغِه من التطبيق واتصل بالدعم. | Read first: the reader may be over 70. Is «ألغِه» the word a person would use for cancelling a power of attorney? |
| `NOTICE.subject` | A mandate was set up in your name on CIVORA | Un mandat a été préparé à votre nom sur CIVORA | تمّ إعداد توكيل باسمك في CIVORA | Same question as week 1 on «توكيل» / «وكالة» |
| `mandates.event.created-at-counter` | Set up at a counter, after your identity document was checked | Préparé à un guichet, après vérification de votre pièce d’identité | أُعِدّ لدى شبّاك بعد التثبّت من وثيقة هويتك | — |

### 2.6 Texts added in week 3: two attestation case types (synthetic)

In `packages/country-packs/tn/case-types/CT-TN-SOC-AFFILIATION-ATTESTATION.json` and
`CT-TN-EDU-ENROLMENT-ATTESTATION.json` ([06](06-counter-mandate-and-j3.md) §3): titles, form labels, document names,
rejection reasons and purposes, in Arabic, French and English.

| Text | French (draft) | Arabic (draft) | Question for the reviewer |
|---|---|---|---|
| Title (fund) | Attestation d'affiliation à une caisse sociale (exemple synthétique) | شهادة انخراط في صندوق اجتماعي (مثال اصطناعي) | Is «شهادة انخراط» the usual name at CNSS and CNRPS? |
| Title (university) | Attestation d'inscription universitaire (exemple synthétique) | شهادة ترسيم جامعي (مثال اصطناعي) | «شهادة ترسيم» or «شهادة تسجيل»? |
| `memberNumber` | Numéro d'affilié | المعرّف لدى الصندوق | The number a fund gives its members: «رقم الانخراط», «المعرّف الوحيد»? |
| `programme` | Filière | الشعبة | Usual in Tunisian universities? |
| `purpose` | Motif de la demande | الغرض من الشهادة | — |

### 2.7 Texts added in week 4: the two counter pages and the mandate page

The Workspace pages `/workspace/minor-mandate` and `/workspace/counter-revocation` (35 texts per language in
`apps/web/lib/messages-cases.ts`, keys `nav.minorMandate`, `nav.counterRevocation`, `ws.minorMandate.*`,
`ws.counterRevocation.*`, `ws.notice.minorMandate*`, `ws.notice.counterRevocation*`); on the citizen's mandates page,
the basis and the two new events (`mandates.basis.*`, `mandates.event.granted-at-counter`,
`mandates.event.revoked-at-counter` in `apps/web/lib/messages.ts`). The words that decide the rest:

| Key | English (source) | French (draft) | Arabic (draft) | Question for the reviewer |
|---|---|---|---|---|
| `nav.minorMandate` | Mandate for a minor | Mandat pour un mineur | توكيل عن قاصر | Is «توكيل» right at all for a parent, who acts by law rather than by a mandate given? «نيابة قانونية»? |
| `ws.minorMandate.parental` | Parental (birth certificate) | Parental (extrait de naissance) | أبوي (مضمون ولادة) | «مضمون ولادة» is the Tunisian document's name? |
| `ws.minorMandate.guardianship` | Guardianship (court decision) | Tutelle (décision de justice) | ولاية (حكم قضائي) | **The Arabic uses three different words for guardian**: «ولاية» here, «وليّ» in `mandates.basis.guardianship` and the messages, «وليًّا أو وصيًّا» in `linkChecked`. Which word does Tunisian law use for a guardian named by a court («مقدّم»?, «وصيّ»?), and which for parental authority («ولاية»)? We will use one word throughout |
| `ws.minorMandate.linkChecked` | I checked the document that names this person as the minor's parent or guardian. | J’ai vérifié le document qui désigne cette personne comme parent ou tuteur du mineur. | تثبّتُّ من الوثيقة التي تذكر هذا الشخص وليًّا أو وصيًّا على القاصر. | A statement an agent signs: clear and natural? See the row above |
| `ws.notice.minorMandateExists` | This person already holds a mandate for this minor. Nothing was changed. | Cette personne détient déjà un mandat pour ce mineur. Rien n’a été modifié. | لهذا الشخص توكيل عن هذا القاصر من قبل. لم يتغيّر شيء. | — |
| `nav.counterRevocation` | Revoke at the counter | Révoquer au guichet | إلغاء في الشبّاك | Same question as week 3 on «الشبّاك» |
| `ws.counterRevocation.all` | Every mandate the person gave that is still open | Tous les mandats encore ouverts que la personne a donnés | كل التوكيلات التي أعطاها الشخص وما زالت مفتوحة | «مفتوحة» natural for a mandate still in force? «سارية»? |
| `mandates.basis.parental` | Parental mandate for a minor: it ends when they come of age | Mandat parental pour un mineur : il prend fin à sa majorité | توكيل أبوي عن قاصر: ينتهي ببلوغه سنّ الرشد | «سنّ الرشد» the usual term? |
| `mandates.event.granted-at-counter` | Recorded at a counter for a minor, after the documents were checked | Enregistré à un guichet pour un mineur, après vérification des documents | سُجّل لدى شبّاك عن قاصر بعد التثبّت من الوثائق | — |
| `mandates.event.revoked-at-counter` | Revoked at a counter, after your identity document was checked | Révoqué à un guichet, après vérification de votre pièce d’identité | أُلغي لدى شبّاك بعد التثبّت من وثيقة هويتك | — |

### 2.8 Texts added in week 4: the messages

In `services/core/src/modules/identity-access/minor-mandate.ts` (`NOTICE`: to the parent, by SMS and e-mail; to another
holder for the same minor, by e-mail) and `counter-revocation.ts` (`NOTICE`: to the principal, by SMS and e-mail). None
names the minor or carries a document number. Week 3's message to the principal now also offers revocation "at a counter
with your identity document" (`counter-mandate.ts`).

| Message | English (source) | Question for the reviewer |
|---|---|---|
| Parent, SMS | CIVORA: a {basis} for a minor was recorded in your name at a counter on {date}, until {ends}. If you did not ask for it, contact support. | Read first: short, and clear to a parent who did not expect it? |
| Parent, e-mail | On {date}, at a counter and after your identity document and a document showing your role were checked, a {basis} was recorded in your name. You may act for the minor for: {scopes} until they come of age on {ends} (mandate {id}). … | «وثيقة تثبت صفتك» / «un document établissant votre qualité»: natural? |
| Other holder, e-mail | On {date}, at a counter, a {basis} was recorded for another person, for the minor you act for (your mandate ends on {ends}). If this is a mistake, contact support. | It must not alarm, and must not name the other person: does it read that way? |
| Principal, revocation SMS | CIVORA: {count} of your mandates were revoked at a counter on {date}. If you did not ask for it, contact support. | «أُلغي» / «révoqué» for a mandate ended by its giver: the right word? |
| Principal, revocation e-mail | On {date}, at a counter and after your identity document was checked, {count} mandate(s) you gave were revoked (numbers: {ids}). No one can act for you under them any more. … | French plural forms «mandat(s) … révoqué(s)»: acceptable, or write singular and plural texts? |
| Week 3 principal e-mail (changed) | … You can revoke the mandate at any time in the app (Mandates) or at a counter with your identity document. … | — |

### 2.10 Texts added in week 5: the diploma (synthetic)

The diploma credential type's name, in the migration `1768089600000_wallet-education-issuer.sql`
(`wallet.register_diploma_type`); it is shown in the wallet and in the issuer's published profile. The levels and
honours are codes in week 5 (`wallet/education.ts`); weeks 6 and 7 show them to people, so we ask now which words to use.
"(synthetic)" marks every Phase 9 test document; week 2 used «اصطناعية» for it.

| Text | Arabic (draft) | French (draft) | English (source) | Question for the reviewer |
|---|---|---|---|---|
| The diploma type | شهادة جامعية (اصطناعية) | Diplôme universitaire (synthétique) | University diploma (synthetic) | «شهادة جامعية»: the usual name? Is «اصطناعية» understood as "for testing, not real"? |
| Level `licence` | الإجازة | Licence | Bachelor's degree (licence) | The names used on Tunisian diplomas? |
| Level `master` | الماجستير | Mastère | Master's degree (mastère) | «Mastère» or «Master»? «الماجستير» or «الماستر»? |
| Level `ingenieur` | شهادة مهندس | Diplôme national d'ingénieur | Engineering degree | — |
| Level `doctorat` | الدكتوراه | Doctorat | Doctorate | — |
| Honours `passable`, `assez-bien`, `bien`, `tres-bien` | مقبول، قريب من الحسن، حسن، حسن جدّا | Passable, Assez bien, Bien, Très bien | Pass, Fairly good, Good, Very good | The words printed on Tunisian diplomas, in each language? |

### 2.11 Texts added in week 6: the issuer portal and the diplomas in the wallet

The university staff's pages in the Workspace (the issuer, the files of diplomas sent, one file with its diplomas,
sending a file), the "Diplomas" section of the citizen's wallet, and their notices, in
`apps/web/lib/messages-diplomas.ts` ([09](09-diploma-batches.md)). `{name}`, `{rows}`, `{max}` and the other words in
braces are filled in by the app and stay as they are. The levels' and honours' words are asked about in §2.10. Every
text is a draft by the engineering team. A university office's own words are what we want: the staff who send and
approve the files are its readers, and graduates read the wallet's texts.

| Key | Arabic (draft) | French (draft) | English (source) | Question for the reviewer |
|---|---|---|---|---|
| `nav.issuer` | الشهادات | Diplômes | Diplomas | — |
| `dipl.title` | شهادات جامعتكم | Diplômes de votre université | Diplomas of your university | — |
| `dipl.simulated` | جامعة محاكاة: الشهادات اصطناعية ولا تثبت شيئا عن شخص حقيقي. | Université simulée : les diplômes sont synthétiques et ne prouvent rien sur une personne réelle. | Simulated university: the diplomas are synthetic and prove nothing about a real person. | Is it clear that nothing here is a real diploma? |
| `dipl.notAllowed` | هذه الصفحة مخصّصة لموظفي جامعة تُصدر الشهادات (أعوان الشهادات والمصادقون عليها). | Cette page est réservée au personnel d’une université qui délivre des diplômes (agents et approbateurs des diplômes). | This page is for the staff of a university that issues diplomas (diploma officers and approvers). | — |
| `dipl.issuer` | الجهة المُصدِرة: {name} | Émetteur : {name} | Issuer: {name} | — |
| `dipl.intro` | يرسل عون الشهادات ملفا بالشهادات. ثم يتثبّت منه موظف آخر ويصادق عليه: عندها فقط تُوقَّع كل شهادة بمفتاح الجامعة ويُنشأ رمز استلام لكل متخرّج. | Un agent des diplômes envoie un fichier de diplômes. Un autre membre du personnel le vérifie et l’approuve : c’est seulement alors que chaque diplôme est signé avec la clé de l’université et qu’un code de retrait est créé pour chaque diplômé. | A diploma officer sends a file of diplomas. Another member of staff checks and approves it: only then is each diploma signed with the university’s key, and a collection code made for each graduate. | — |
| `dipl.may.prepare` | يمكنكم إرسال ملفات الشهادات. | Vous pouvez envoyer des fichiers de diplômes. | You may send files of diplomas. | — |
| `dipl.may.approve` | يمكنكم المصادقة على ملف أرسله موظف آخر أو رفضه (لا ملفكم أبدا). | Vous pouvez approuver ou rejeter un fichier envoyé par un autre membre du personnel (jamais le vôtre). | You may approve or reject a file another member of staff sent (never your own). | — |
| `dipl.may.revoke` | يمكنكم تعليق شهادة أو إعادة تفعيلها أو إلغاؤها. | Vous pouvez suspendre, rétablir ou révoquer un diplôme. | You may suspend, reinstate or revoke a diploma. | — |
| `dipl.new.link` | إرسال ملف شهادات | Envoyer un fichier de diplômes | Send a file of diplomas | — |
| `dipl.list.title` | الملفات المرسلة | Fichiers envoyés | Files sent | A batch of diplomas is called a "file" (ملف / fichier) throughout. Is it better said as «دفعة» / «lot» than «ملف» / «fichier» for a university office? |
| `dipl.list.empty` | لم يُرسل أي ملف بعد. | Aucun fichier n’a encore été envoyé. | No file has been sent yet. | — |
| `dipl.list.caption` | ملفات الشهادات، الأحدث أولا | Fichiers de diplômes, du plus récent au plus ancien | Files of diplomas, newest first | — |
| `dipl.col.sent` | تاريخ الإرسال | Envoyé le | Sent | — |
| `dipl.col.status` | الحالة | État | Status | — |
| `dipl.col.rows` | الشهادات | Diplômes | Diplomas | — |
| `dipl.col.collected` | المستلَمة / الصادرة | Retirés / délivrés | Collected / issued | — |
| `dipl.col.revoked` | الملغاة | Révoqués | Revoked | — |
| `dipl.col.open` | الملف | Fichier | File | — |
| `dipl.batch.prepared` | في انتظار المصادقة | En attente d’approbation | Waiting for approval | — |
| `dipl.batch.approved` | التوقيع جارٍ | Signature en cours | Being signed | — |
| `dipl.batch.issued` | صادر | Délivré | Issued | — |
| `dipl.batch.rejected` | مرفوض | Rejeté | Rejected | — |
| `dipl.open` | فتح الملف ({rows} شهادة) | Ouvrir le fichier ({rows} diplômes) | Open the file ({rows} diplomas) | — |
| `dipl.back` | العودة إلى الشهادات | Retour aux diplômes | Back to the diplomas | — |
| `dipl.new.title` | إرسال ملف شهادات | Envoyer un fichier de diplômes | Send a file of diplomas | — |
| `dipl.new.notAllowed` | إرسال الملفات مخصّص لأعوان الشهادات بالجامعة. | L’envoi d’un fichier est réservé aux agents des diplômes de l’université. | Sending a file is for the university’s diploma officers. | — |
| `dipl.new.intro` | ملف CSV، سطر لكل شهادة، {max} سطرا على الأكثر. يُفحص كل سطر؛ وإن كان في أحدها خلل لا يُحفظ شيء وتُعرض الأخطاء هنا. | Un fichier CSV, une ligne par diplôme, {max} lignes au plus. Chaque ligne est vérifiée ; si l’une pose problème, rien n’est conservé et les problèmes sont listés ici. | A CSV file, one line per diploma, at most {max} lines. Every line is checked; if one has a problem, nothing is kept and the problems are listed here. | — |
| `dipl.new.columns` | أعمدة الملف | Les colonnes du fichier | The columns of the file | — |
| `dipl.new.optional` | اختياري | facultative | optional | — |
| `dipl.new.template` | تنزيل النموذج | Télécharger le modèle | Download the template | — |
| `dipl.new.file` | الملف (CSV) | Fichier (CSV) | File (CSV) | — |
| `dipl.new.hint` | إعادة إرسال الملف نفسه من هذه الصفحة لا تُنشئ دفعة ثانية. | Renvoyer le même fichier depuis cette page ne crée pas un second lot. | Sending the same file again from this page does not make a second batch. | — |
| `dipl.new.submit` | إرسال للمصادقة | Envoyer pour approbation | Send for approval | — |
| `dipl.problems.count` | {total} سطرا لا يمكن توقيعها. لم يُحفظ شيء: صحّحوا الملف وأعيدوا إرساله. | {total} lignes ne peuvent pas être signées. Rien n’a été conservé : corrigez le fichier et renvoyez-le. | {total} lines cannot be signed. Nothing was kept: correct the file and send it again. | — |
| `dipl.problems.row` | السطر {row}: | Ligne {row} : | Line {row}: | — |
| `dipl.problems.more` | تُعرض أول {shown} أسطر فيها أخطاء فقط. | Seules les {shown} premières lignes en erreur sont listées. | Only the first {shown} lines with problems are listed. | — |
| `dipl.problems.duplicates` | أرقام الشهادات هذه وردت مرتين في الملف، أو سبق أن أصدرتها الجامعة: | Ces numéros de diplôme figurent deux fois dans le fichier, ou l’université les a déjà délivrés : | These diploma numbers are in the file twice, or the university has already issued them: | — |
| `dipl.columns.unknown` | أعمدة ليست من بيانات الشهادة: | Colonnes qui ne font pas partie d’un diplôme : | Columns that are not part of a diploma: | — |
| `dipl.columns.missing` | أعمدة ناقصة: | Colonnes manquantes : | Missing columns: | — |
| `dipl.batch.title` | ملف الشهادات | Fichier de diplômes | File of diplomas | — |
| `dipl.codes.ready` | {count} رمز استلام جاهزة. سلّموا كل متخرّج رمزه الخاص. | {count} codes de retrait sont prêts. Remettez à chaque diplômé son propre code. | {count} collection codes are ready. Give each graduate their own code. | — |
| `dipl.codes.download` | تنزيل الرموز (CSV) | Télécharger les codes (CSV) | Download the codes (CSV) | — |
| `dipl.codes.once` | لا يمكن تنزيل الرموز إلا مرة واحدة: CIVORA لا تحتفظ بها. إن ضاعت، يمكن لمصادق أن يستبدل رموز الشهادات التي لم تُستلم بعد. | Les codes ne peuvent être téléchargés qu’une fois : CIVORA ne les conserve pas. S’ils sont perdus, un approbateur peut remplacer les codes des diplômes pas encore retirés. | The codes can be downloaded once: CIVORA does not keep them. If they are lost, an approver can replace the codes of the diplomas not yet collected. | Clear that the file can be downloaded only once? |
| `dipl.codes.replaceHint` | ضاعت رموز قبل أن تصل إلى المتخرّجين؟ استبدلوا رموز الشهادات التي لم تُستلم بعد؛ وتتوقف الرموز القديمة عن العمل. | Des codes perdus avant d’arriver aux diplômés ? Remplacez les codes des diplômes pas encore retirés ; les anciens codes ne fonctionnent plus. | Codes lost before they reached the graduates? Replace the codes of the diplomas not yet collected; the old codes stop working. | — |
| `dipl.codes.replaceAll` | استبدال الرموز غير المستعملة | Remplacer les codes non utilisés | Replace the codes not yet used | — |
| `dipl.issuedAt` | تاريخ الإصدار | Délivré le | Issued | — |
| `dipl.decide.title` | قراركم | Votre décision | Your decision | — |
| `dipl.decide.intro` | تثبّتوا من الأسطر أدناه. المصادقة توقّع كل شهادة بمفتاح الجامعة؛ والشهادة الموقّعة لا يمكن بعد ذلك إلا إلغاؤها. | Vérifiez les lignes ci-dessous. L’approbation signe chaque diplôme avec la clé de l’université ; un diplôme signé ne peut ensuite qu’être révoqué. | Check the lines below. Approving signs every diploma with the university’s key; a signed diploma can then only be revoked. | — |
| `dipl.stepUpHint` | سيُطلب منكم تأكيد هويتكم من جديد. | Il vous sera demandé de confirmer à nouveau votre identité. | You will be asked to confirm your identity again. | — |
| `dipl.decide.approve` | المصادقة على {rows} شهادة وتوقيعها | Approuver et signer {rows} diplômes | Approve and sign {rows} diplomas | — |
| `dipl.decide.reason` | سبب الرفض | Motif du rejet | Reason for rejecting | — |
| `dipl.decide.reject` | رفض الملف | Rejeter le fichier | Reject the file | — |
| `dipl.reject.errors-in-rows` | أخطاء في الأسطر | Erreurs dans les lignes | Errors in the lines | — |
| `dipl.reject.not-ours` | ليسوا من متخرّجينا | Pas nos diplômés | Not our graduates | — |
| `dipl.reject.sent-twice` | أُرسل مرتين | Envoyé deux fois | Sent twice | — |
| `dipl.reject.other` | سبب آخر | Autre motif | Another reason | — |
| `dipl.rows.caption` | شهادات هذا الملف | Les diplômes de ce fichier | The diplomas of this file | — |
| `dipl.rows.number` | رقم الشهادة | Numéro du diplôme | Diploma number | — |
| `dipl.rows.name` | المتخرّج | Diplômé | Graduate | — |
| `dipl.rows.degree` | الشهادة | Diplôme | Degree | — |
| `dipl.rows.actions` | الإجراءات | Actions | Actions | — |
| `dipl.rows.collected` | مستلَمة | retiré | collected | — |
| `dipl.status.prepared` | غير موقّعة | Non signé | Not signed | — |
| `dipl.status.signing` | التوقيع جارٍ | Signature en cours | Being signed | — |
| `dipl.status.valid` | صالحة | Valide | Valid | — |
| `dipl.status.suspended` | معلّقة | Suspendu | Suspended | — |
| `dipl.status.revoked` | ملغاة | Révoqué | Revoked | — |
| `dipl.action.suspend` | تعليق للتثبّت | Suspendre pour vérification | Suspend for a review | «تعليق» / «Suspendre»: understood as temporary? |
| `dipl.action.reinstate` | إعادة التفعيل | Rétablir | Reinstate | — |
| `dipl.action.reason` | سبب الإلغاء | Motif de la révocation | Reason for revoking | — |
| `dipl.action.revoke` | إلغاء | Révoquer | Revoke | «سحب» or «إلغاء» for revoking a diploma? «Retirer» or «Révoquer»? |
| `dipl.action.newCode` | رمز استلام جديد | Nouveau code de retrait | New collection code | — |
| `dipl.revoke.issued-in-error` | صدرت عن خطأ | Délivré par erreur | Issued in error | — |
| `dipl.revoke.data-changed` | تغيّرت بياناتها | Ses informations ont changé | Its details changed | — |
| `dipl.revoke.fraud` | تحيّل | Fraude | Fraud | Is this word right on a page a university officer reads, and not an accusation in itself? |
| `dipl.wallet.title` | الشهادات | Diplômes | Diplomas | — |
| `dipl.wallet.intro` | تسلّمكم جامعتكم رمز استلام لشهادتكم. أدخلوه هنا: فتصبح الشهادة التي وقّعتها جامعتكم في محفظتكم. | Votre université vous remet un code de retrait pour votre diplôme. Saisissez-le ici : le diplôme signé par votre université est alors dans votre portefeuille. | Your university gives you a collection code for your diploma. Enter it here: the diploma signed by your university is then in your wallet. | — |
| `dipl.wallet.code` | رمز الاستلام | Code de retrait | Collection code | The usual word for a one-time code that a graduate types: «رمز الاستلام» / «code de retrait»? |
| `dipl.wallet.collect` | استلام شهادتي | Retirer mon diplôme | Collect my diploma | — |
| `dipl.wallet.none` | لا توجد شهادة بعد. | Aucun diplôme pour le moment. | No diploma yet. | — |
| `dipl.wallet.issuer` | أصدرتها {issuer} بتاريخ {date}. | Délivré par {issuer} le {date}. | Issued by {issuer} on {date}. | — |
| `dipl.wallet.simulated` | (جامعة محاكاة: ليست شهادة حقيقية.) | (Université simulée : ce n’est pas un vrai diplôme.) | (Simulated university: not a real diploma.) | — |
| `dipl.notice.sent` | أُرسل الملف. يجب أن يصادق عليه موظف آخر قبل توقيع أي شيء. | Le fichier a été envoyé. Un autre membre du personnel doit l’approuver avant toute signature. | The file was sent. Another member of staff must approve it before anything is signed. | — |
| `dipl.notice.same` | سبق إرسال هذا الملف: إنها الدفعة نفسها. | Ce fichier avait déjà été envoyé : c’est le même lot. | This file had already been sent: it is the same batch. | — |
| `dipl.notice.keyReused` | أُرسل ملف مختلف من الصفحة نفسها. افتحوا صفحة الإرسال من جديد. | Un autre fichier a été envoyé depuis la même page. Rouvrez la page d’envoi. | A different file was sent from the same page. Open the sending page again. | — |
| `dipl.notice.problems` | بعض الأسطر لا يمكن توقيعها. لم يُحفظ شيء. | Certaines lignes ne peuvent pas être signées. Rien n’a été conservé. | Some lines cannot be signed. Nothing was kept. | — |
| `dipl.notice.duplicates` | بعض أرقام الشهادات مكرّرة أو سبق إصدارها. لم يُحفظ شيء. | Certains numéros de diplôme sont répétés ou déjà délivrés. Rien n’a été conservé. | Some diploma numbers are repeated or already issued. Nothing was kept. | — |
| `dipl.notice.tooMany` | في الملف أسطر أكثر من اللازم. | Le fichier a trop de lignes. | The file has too many lines. | — |
| `dipl.notice.fileMissing` | اختاروا ملف CSV فيه شهادة واحدة على الأقل. | Choisissez un fichier CSV contenant au moins un diplôme. | Choose a CSV file with at least one diploma. | — |
| `dipl.notice.fileTooLarge` | حجم الملف يتجاوز 1 ميغابايت. | Le fichier dépasse 1 Mo. | The file is larger than 1 MB. | — |
| `dipl.notice.fileUnreadable` | تعذّرت قراءة الملف بصيغة CSV. | Le fichier ne peut pas être lu comme un CSV. | The file cannot be read as CSV. | — |
| `dipl.notice.fileColumns` | أعمدة الملف غير مطابقة. انظروا أدناه. | Les colonnes du fichier ne conviennent pas. Voir ci-dessous. | The columns of the file do not fit. See below. | — |
| `dipl.notice.approved` | تمّت المصادقة: وُقّعت كل الشهادات. نزّلوا رموز الاستلام الآن. | Approuvé : chaque diplôme est signé. Téléchargez maintenant les codes de retrait. | Approved: every diploma is signed. Download the collection codes now. | — |
| `dipl.notice.rejected` | رُفض الملف. لم تُحفظ أسطره. | Le fichier a été rejeté. Ses lignes n’ont pas été conservées. | The file was rejected. Its lines were not kept. | — |
| `dipl.notice.codesReplaced` | رموز استلام جديدة جاهزة. الرموز القديمة لم تعد تعمل. | De nouveaux codes de retrait sont prêts. Les anciens ne fonctionnent plus. | New collection codes are ready. The old ones no longer work. | — |
| `dipl.notice.revoked` | أُلغيت الشهادة. يراها المتحقّقون كذلك من الآن. | Le diplôme est révoqué. Les vérificateurs le voient dès maintenant. | The diploma is revoked. Verifiers see it from now on. | — |
| `dipl.notice.suspended` | عُلّقت الشهادة. | Le diplôme est suspendu. | The diploma is suspended. | — |
| `dipl.notice.reinstated` | عادت الشهادة صالحة. | Le diplôme est de nouveau valide. | The diploma is valid again. | — |
| `dipl.notice.conflict` | لم يتغيّر شيء: سبق اتخاذ هذا القرار. | Rien n’a changé : c’était déjà décidé. | Nothing changed: this was already decided. | — |
| `dipl.notice.invalid` | الطلب غير صالح. | La demande n’était pas valide. | The request was not valid. | — |
| `dipl.notice.notAllowed` | لا يمكنكم القيام بذلك (يصادق على الملف شخص غير الذي أرسله). | Vous ne pouvez pas faire cela (un fichier est approuvé par une autre personne que celle qui l’a envoyé). | You may not do this (a file is approved by someone other than the person who sent it). | — |
| `dipl.notice.unavailable` | الخدمة غير متاحة حاليا. أعيدوا المحاولة لاحقا. | Le service n’est pas disponible pour le moment. Réessayez plus tard. | The service is not available right now. Try again later. | — |
| `dipl.notice.collected` | شهادتكم في محفظتكم. | Votre diplôme est dans votre portefeuille. | Your diploma is in your wallet. | — |
| `dipl.notice.alreadyYours` | هذه الشهادة في محفظتكم من قبل. | Ce diplôme est déjà dans votre portefeuille. | This diploma is already in your wallet. | — |
| `dipl.notice.wrongCode` | لا توجد شهادة بهذا الرمز. تثبّتوا منه أو اتصلوا بجامعتكم. | Aucun diplôme n’a ce code. Vérifiez-le ou adressez-vous à votre université. | No diploma has this code. Check it, or ask your university. | — |
| `dipl.notice.tooManyCodes` | رموز خاطئة كثيرة. أعيدوا المحاولة غدا أو اتصلوا بجامعتكم. | Trop de codes erronés. Réessayez demain ou adressez-vous à votre université. | Too many wrong codes. Try again tomorrow, or ask your university. | Clear that it is a wait of a day, not a block for ever? |

### 2.12 What we ask back

The reviewer's corrected text per row, with their name or role and the date, recorded in
[03](03-registers-and-acceptance-record.md) §4. The code is changed only after that answer.
