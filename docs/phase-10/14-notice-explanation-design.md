# 14 — Explaining an official notice, with local redaction (work package 10, part b; 10b)

| | |
|---|---|
| Written | 31 December 2026 |
| Status | The pasted-text path is built and tested on synthetic notices and the 26 drafts. It is tested in guide-ai's tests on PostgreSQL, in the web app's tests, in Chromium, and against the real citizens realm for a kept notice (§10). **Deployed nowhere.** The route is **not opened on the edge gateway** (Q10-4). The redactor's word lists are **PROPOSED** (P10-PV18), and so are the template's and the page's wording (P10-PV19) and the limit of 10 notices (P10-PV10). **Photos are not read**: that needs a decision on the OCR engine (Q10-10, §9). **Not reviewed. Not acceptance**: Phase 10 is NOT accepted, and 10a is NOT accepted ([01](01-registers-and-acceptance-record.md) §5) |
| Specification | P10-D9: "10b explanation of official notices with local PII redaction. A person pastes or photographs a notice; personal data is removed **in the cell** before any model sees the text; the explanation cites the procedure. No notice is stored unless the person opts in." The roadmap's work package 10 ([00](00-phase-10-start-and-specification-audit.md) §5): "10b: opt-in history; explanation of notices with local redaction". Part a, the history, is [13](13-opt-in-history-design.md) |

## 1. What part b builds

- **A page where a person pastes the text of a notice.** The page is `/{lang}/guide/notice`, in Arabic, French and
  English, for anyone. It shows four things (§8):
  - the text the Guide read, with the personal details replaced;
  - the sentences of the notice that ask something, set a deadline or an amount, cite a text, or give a decision. They
    are quoted, never reworded;
  - an explanation of the procedure the notice is about, from that procedure's official passages, with its sources;
  - the procedure's card.
- **A notice redactor that runs in guide-ai, inside the cell, before anything else reads the notice** (§3). Retrieval,
  the model gateway, the model, the logs, the metrics and the store only ever see the redacted text.
- **One route**, `POST /v1/guide/notices:explain` (§7). It stores nothing. The only exception is a signed-in person
  who asks to keep the notice and has the history on: then the notice and its explanation go into that person's
  history, which the database itself enforces (§6).
- **The history shows kept notices** as their own kind ([13](13-opt-in-history-design.md)).

Photos are not built (§9).

## 2. A notice, step by step

1. The person pastes the text in the web app. The web app checks it is 20 to 6,000 characters and sends it to
   guide-ai inside the cell, as it does for a question ([08](08-guide-in-the-apps-design.md) §3). The browser never
   calls guide-ai.
2. guide-ai runs the **notice redactor** (§3) and then the question redactor
   ([05](05-guide-api-design.md) §3.1). From here on, nothing sees the notice as it was pasted.
3. It quotes the **points**: the sentences of the redacted notice that ask, set a deadline or an amount, cite a text, or
   decide (§4).
4. It applies the **guards** to the redacted text, the same as for a question ([05](05-guide-api-design.md) §3.2–3.3):
   - instructions written in the notice are dropped before retrieval and before the model;
   - injection markers are broken up;
   - a notice on a topic the Guide does not answer gets the refusal for that topic.
5. **Retrieval** runs on the redacted text with its placeholders removed. It finds the procedure the notice is about.
   Below the confidence threshold (0.3, P10-PV9), the Guide says it does not know which procedure the notice is about
   and sends the person to the institution that wrote it (`NOTICE_UNKNOWN`). It gives the procedures that came closest.
6. **The explanation** comes from that procedure's passages (§5). The model, if there is one, gets the template
   `guide.notice` v1. The model's explanation is checked like an answer. Without a model, or when the explanation fails
   the check, the passages are quoted.
7. guide-ai returns what the page shows (§7). It keeps the notice only if a signed-in person asked and their history is
   on (§6).

## 3. The notice redactor (P10-D9; PROPOSED word lists, P10-PV18)

`services/guide/src/guard/notice-redact.ts`. The question redactor ([05](05-guide-api-design.md) §3.1) removes
identifiers: identity, passport, tax, card and bank numbers, phone numbers, e-mail addresses, dates of birth. A notice
also carries the person's **name, address and file references**, written in the institution's layout. The notice
redactor removes those first, then hands the rest to the question redactor.

**What it removes**, each replaced by a word in brackets (`[name]`, `[address]`, `[reference]`, `[place-of-birth]`,
and the question redactor's own):

- **Labelled fields** ("label: value"), in French and Arabic, with or without a dot before the colon:
  - name: nom, prénom, assuré, contribuable, الاسم واللقب, المستفيد, …;
  - address: adresse, domicile, العنوان;
  - file and reference numbers: réf, référence, matricule, n° dossier, identifiant, عدد الملف, المرجع, المعرف, …;
  - identity card, passport, date and place of birth, phone, e-mail, bank account (RIB, IBAN), tax number.

  The value runs to the end of the line, or to the next label on the same line.
- **A name after a form of address**: M., Mme, Mlle, Monsieur, Madame, Mr, Mrs, Ms, Miss, السيد, السيدة, الآنسة,
  المواطن, and others. The redactor takes up to five words.
  - In Latin script, the words must start with a capital, and the first word must not be a title. So "Monsieur le
    Directeur" stays.
  - In Arabic, the name stops at words that end a name (المحترم, عدد, بتاريخ, في, من, …). The first word may not start
    with ال.
  - Connecting words (ben, bin, el, بن, بنت, épouse) count only between name words.
- **A date of birth written with its month name** ("né le 3 mars 1985", "born on …", "المولود في …"), and **the town
  after it**.
- **Addresses**:
  - a street ("14, rue de l'Essai", avenue, boulevard, impasse, cité, résidence, immeuble, نهج, شارع, زنقة, حي, …) with
    its words and an optional ", 2080 Ariana";
  - a line that is only a postal code and a town;
  - the place after "demeurant à", "domicilié à", "residing at", "القاطن ب", and similar phrases;
  - the place after "né à" or "المولود ب".
- The person's own private-use characters are turned into spaces, so a pasted character cannot pass for one of the
  redactor's markers.

**What it keeps**, because the explanation needs it, set aside before the rest runs and put back after:

- **legal references**: loi, décret, arrêté, circulaire, ordonnance, code, law, decree, القانون, الأمر, المرسوم,
  القرار, المنشور, followed by n° or عدد and a number, and the year; articles and الفصل. Otherwise "décret n° 2004-1438"
  reads as a phone number;
- **amounts with their currency** (dinars, DT, TND, د.ت, مليم, €);
- **dates written in digits**, except after a birth word;
- **deadlines** ("15 jours", "30 يوما", "2 months").

Digits are made ASCII first (Arabic-Indic digits included), so "٩٩٠٠٠٤١٨" is removed like "99000418".

**Time (S10-12).** A rule for street addresses could share a run of spaces among three places, so its time grew with the
cube of the run's length: one digit followed by spaces, 3,000 characters in all, took 3.7 s, and a full notice would
have held the whole service for about 30 s. Runs of three or more spaces are now made two before any rule, and the rule
no longer has the choice. Every token the rules know, followed by every filler, at 6,000 characters: 45 ms at worst.

**Its limits.** The redactor works from patterns, not from a list of people. Here is what it misses:

- a name written without a form of address or a label;
- a name in lower case;
- an address that does not start with a street word;
- a number in a layout it does not know.

So the page says so and shows the text the Guide read, and the person can check it. The word lists were written from
general knowledge to build with. They need native speakers (Q10-3) and a set of real notice layouts with their
personal details removed, which the founder would have to supply under a legal basis (Q10-1). No real notice was used.

## 4. The points: the notice's own words, quoted

The Guide never restates a notice's deadlines, amounts or decisions in its own words. A model that copies "15 jours" as
"15 mois" would do harm. So code picks the sentences of the redacted notice, and the page shows them as they are:

- **request**: veuillez, prière de, fournir, يرجى, الحضور, please, …;
- **deadline**: délai, avant le, au plus tard, أجل, في غضون, within, …;
- **amount**: a number with a currency, or montant, frais, amende, مبلغ, خطية, fee, fine;
- **reference**: loi, décret, article, القانون, الفصل, …;
- **decision**: accepté, rejeté, irrecevable, رفض, قبول, approved, rejected, ….

A sentence needs at least four words that are not placeholders. A sentence such as "Nom : [name]" is not a point. The
page shows at most six points of 400 characters each. The page says the Guide does not reword them, and that the person
should read them in the notice itself.

## 5. The explanation (PROPOSED template, P10-PV19)

- **The model sees only the points**, after instructions are dropped, cut to 1,200 characters. Without points, it sees
  the start of the redacted notice. It also sees the procedure's passages: its overview, and the sections the notice's
  words ask about. The context is 4,096 tokens, and the notice is data, not instructions.
- **The template `guide.notice` v1** (`services/guide/templates/guide.notice.v1.json`) asks for the same cited JSON
  lines as `guide.answer` v2 ([07](07-model-runtime-design.md) §5.1). It also says:
  - never guess what a placeholder stood for;
  - do not repeat the notice's deadlines, amounts or decisions;
  - never judge a decision or say whether the person is eligible;
  - never ask for an identifier.
- **The same output check as an answer** ([05](05-guide-api-design.md) §4.2): every line names a passage it is
  supported by, and every number in a line is in its passage. A line that repeats the notice's "30 days", which no
  passage gives, fails the check. The test has such a case. Then the passages are quoted (`guide.quote`), as they are
  without a model.
- **The operator's stop** ([11](11-operator-stop-design.md)) reaches the notices too. The explainer calls the gateway as
  the agent `guide`, so a stopped Guide quotes the passages and calls no model. A test covers this.
- **The language** is the notice's. An English notice is explained from the French text, and the page says so, as for
  a question.

## 6. What is kept

- **By default, nothing.** guide-ai writes no row. Its log line for a notice carries counts only: the outcome, the
  refusal, the mode, the language, how many of each kind of detail were removed, the number of points, whether an
  injection was suspected, the gateway's refusal, the check's failures, the confidence, and whether the notice was kept.
  The gateway's request log keeps keyed hashes and metadata, never the text ([04](04-model-gateway-design.md)). The
  metric `civora_guide_notices_total{result, kept}` counts the explanations.
- **Kept only when a signed-in person asks, and their history is on** ([13](13-opt-in-history-design.md)). The page
  sends `keep` only with the person's Guide token (DPoP-bound). guide-ai checks the token before reading the notice; a
  token that fails is refused, never ignored. It then stores, in one transaction:
  - a new conversation owned by that person;
  - a message of kind `notice`: the redacted text (up to 6,000 characters) and the explanation.

  Both expire after the history's 90 days (P10-PV17). With the history off, nothing is kept, and the answer says so
  (`not_kept: "history-off"`).
- **The database enforces it** (migration `1768089600000_guide-notice.sql`):
  - a notice can be written only into a conversation that has an owner;
  - a conversation that holds a notice cannot lose its owner;
  - a question is still at most 1,200 characters, and a notice at most 6,000.

  Turning the history off, or deleting the conversation, deletes the notice, as for any kept conversation.

## 7. The route

`POST /v1/guide/notices:explain`, body `{"text": "…", "keep": false}`:

- `text`: 1 to 6,000 characters. The body is at most 40 KiB.
- `keep`: optional. With `true`, the request needs a signed-in person's DPoP-bound token from the Guide's client in the
  citizens realm. Without one, the answer is 401.
- **Limit**: 10 notices per client in 10 minutes (PROPOSED, P10-PV10). Each notice is a long retrieval and a model
  call. The person routes keep their own limit ([13](13-opt-in-history-design.md) §5).
- **Errors**: 400, 401, 405, 413 and 429, as RFC 9457 problem details. The notice is never echoed.
- **The answer** (200, `no-store`):
  - `outcome` and `refusal`, `mode` (generated or extractive), `language` and `ui_language`;
  - `redacted_notice` and `points` (`text`, `kinds`);
  - the explanation's `text` with `citations` and their `source_urls`;
  - `procedure` and `suggestions` (cards), `confidence`, `draft`;
  - `notices`: personal data removed; kept or not kept; the draft label; French only for English;
  - `disclaimer`;
  - `kept`, `conversation_id`, and `not_kept`.
- Like every `/v1/guide/*` route, it is **not opened on the edge gateway** without the founder (Q10-4).

## 8. The page (PROPOSED wording, P10-PV19)

`apps/web/app/[lang]/guide/notice/`. It is reached from a link on the Guide's page.

- **The form**:
  - a text area of 6,000 characters;
  - a note that personal details are removed in CIVORA's own servers, that the person should check the text the Guide
    read, and that nothing is kept unless they ask;
  - for a signed-in person only, a "keep in my history" box. A person who is signed out gets a sign-in link instead.
  - With the box ticked but the Guide not connected, nothing is sent, and the page offers to connect the Guide.
- **The result**:
  - the text the Guide read, with a hint on the words in brackets;
  - the points with their kinds;
  - the explanation with numbered citations linked to its passages and their official sources;
  - the line that only the institution that sent the notice can answer about the person's own situation, with the way
    to its offices;
  - the procedure's card with the draft label, and guide-ai's notices and disclaimer.

  Each block of guide-ai's text is marked with its language and direction.
- **The pasted text is never sent back to the browser** after an explanation. It is sent back only on an error, so the
  person can correct it. The form is emptied.
- **The page works without scripts**: the form posts, and the explanation comes back on the page.
- **The history** marks a kept notice ("Notice explained"), and reads it back read-only.

## 9. Photos: not built (Q10-10)

P10-D9 says "pastes or photographs". Reading a photo needs an OCR engine. The OCR sees the image **before** any
redaction, with the person's name, address and numbers in it. So it has to run where the redactor runs: in the cell, or
on the person's device. It must never run in an outside service. That makes the engine a founder decision:

- **in the cell**: an open-source engine for Arabic and French, for example Tesseract (Apache-2.0) with its `ara` and
  `fra` models, in guide-ai's image or as a sidecar. It needs CPU, memory, the image's size, and a check of its accuracy
  on Arabic notices;
- **on the device**: the browser or the app reads the text and the person pastes it. Nothing leaves the device before
  the redactor, but the quality depends on the device;
- **an outside service** would send unredacted personal data out of the cell. It conflicts with P10-D9, and is not
  proposed.

Until the founder decides, the page says photos cannot be read yet, and asks the person to copy the text.

## 10. Evidence

- **guide-ai's tests, with PostgreSQL required** (`CIVORA_GUIDE_DB_TESTS=required`): 239 tests, all pass (221 before
  10b part b). Among them:
  - `notice.test.ts`, 9 tests: the redactor on synthetic notices in French, Arabic and English; labelled fields;
    birth dates and towns; legal references, amounts and deadlines kept; Arabic-Indic digits; the points in French and
    Arabic.
  - `notice.db.test.ts`, 9 tests:
    - a French notice explained by the scripted model from cited passages. The prompt holds no personal detail, the log
      holds counts only, the metrics count the notice, and nothing is stored;
    - an Arabic notice whose explanation restates the notice's deadline. The check fails it, and the passages are
      quoted;
    - a notice the corpus does not cover gets `NOTICE_UNKNOWN`;
    - injection markers are broken up and instructions dropped;
    - the route's validation and limit;
    - `keep` without a token, with the history off, and with a bad token;
    - a notice kept in one person's history, which another person cannot read, then deleted, and removed when the
      history is turned off;
    - the database refusing an anonymous notice and an owner set to null;
    - the operator's stop.
- **The web app's tests**: 187, all pass (181 before). They cover:
  - the pasted text's checks;
  - the explanation's parser, which drops unknown kinds, `javascript:` links and malformed answers;
  - the history's notice kind and its 6,000-character limit;
  - the page's title and texts in the three catalogues, with the same keys and placeholders.
- **In Chromium** (`infra/tests/guide-web/guide-web.cjs`): 75 checks, all pass (51 before), 24 of them the notices. These checks
  ran in Arabic, French and English, against guide-ai with the 26 drafts and no model:
  - the notice page is reached from the Guide's page, in its language and direction;
  - a person who is signed out is offered no "keep";
  - the synthetic notice is explained, and the text the Guide read holds none of its personal details;
  - the page's HTML holds none of them either, and the form is emptied;
  - the French and Arabic notices find their procedures and quote the notice's deadline;
  - guide-ai stored nothing;
  - the page works without scripts;
  - axe-core finds no WCAG 2.2 A or AA violation on any of the Guide's pages.
- **Against the real citizens realm** (`PARTS=guide`, `guide-history.cjs`). A signed-in citizen with the history on:
  - keeps an Arabic notice that holds the run's synthetic phone number;
  - finds it listed as a notice, and reads it back without the number or the name.

  The other citizen, with the history off, asks to keep a notice: nothing is kept, and the page says so. After the run,
  neither of guide-ai's databases nor its log nor the web app's log holds the number. The realm test's `guide` part
  passes 75 checks (70 before), 5 of them the notices.

## 11. What is not done

- **Photos** (§9): Q10-10.
- **No real notice was used.** The redactor's lists are untested against real layouts (§3).
- **The explanation does not read the person's own case.** It explains the procedure. It never says whether the
  notice's decision is right, what the person should answer, or what will happen. Only the institution can.
- **No export** of a kept notice, as for the history ([13](13-opt-in-history-design.md) §9).
- **Not opened on the edge** (Q10-4).

## 12. Still needs people

| Item | Who |
|---|---|
| The redactor's word lists (P10-PV18): forms of address, labels, street words, the words that end an Arabic name, in Arabic, Tunisian Arabic and French; a set of real notice layouts with their personal details removed, to test them | Native speakers (Q10-3); the founder for the layouts, under a legal basis (Q10-1) |
| Whether a redacted notice is still personal data when a person keeps it, and the page's privacy note | Counsel (Q10-1) |
| The template's and the page's wording (P10-PV19), and the line that only the institution can answer | Counsel and the content team (Q10-5); native speakers (Q10-3) |
| The OCR engine for photos, and where it runs (Q10-10) | The founder |
| The limit of 10 notices per client in 10 minutes (P10-PV10) | The founder, with the edge route (Q10-4) |
| The redactor and the route, before any exposure | An independent security reviewer |
