# 01 — Proposal of a pilot to private universities (E-01): draft for the founder

| | |
|---|---|
| Date | 14 Dec 2026 |
| What this is | A draft letter that the founder can adapt and send to private universities, for entry E-01 "Private university diplomas (VC issuance)" of the [integration status register](../phase-0/integration-status-register.md). Desk work that every option of P9-DEC1 allows ([00](00-phase-9-start-and-specification-audit.md) §2.2) |
| Status | **Draft. Nothing has been sent, and no university has been contacted.** E-01 stays NOT STARTED until the founder sends a letter; then it moves to IN NEGOTIATION, with the date and the letter as evidence. The French text needs a native speaker's review before it is sent |
| Not claimed | This record names no university and says nothing about any university's programmes, accreditation, systems or interest. The questions below are what CIVORA needs to learn, not facts about a university |

## 1. What CIVORA needs to learn from a university

| # | Question | Why ([00](00-phase-9-start-and-specification-audit.md)) |
|---|---|---|
| 1 | Would the university take part in a pilot, and who would be the contact? | P9-DEP (E-01), P9-RISK |
| 2 | Under which rules does it issue diplomas and attestations, and can it share those texts? Which body accredits it? | Q9-2 |
| 3 | What does a diploma contain (fields, languages), and what should an employer be able to see? | P9-F5, Q9-4 |
| 4 | Who at the university issues and signs diplomas today? Who would issue and revoke them in the portal, and should a batch need a second person's approval? | P9-SEC2, Q9-3 |
| 5 | Would the university hold its own signing key, or let CIVORA's HSM hold a key for it alone? Who from the university would attend the key ceremony? | Q9-3, Q4-2 |
| 6 | In which system are diplomas managed today, and in what format could a list of graduates be exported? How many diplomas does a session produce? | P9-F4, P9-AC1 |
| 7 | Are some students under 18 when they receive a document from the university (for example an attestation of enrolment)? | P9-SEC1, Q9-1 |
| 8 | How long must a diploma stay verifiable, and how is a diploma withdrawn today (error, fraud)? | Q9-6, revocation |
| 9 | Would employers that the university works with try the verification page? | P9-D4 |

## 2. Draft letter (French; to adapt per university)

Placeholders are in angle brackets. The founder signs in their own name and capacity; the letter does not speak for a
university or a ministry, and none has agreed to anything yet.

> Objet : proposition de pilote — diplômes électroniques vérifiables
>
> Madame, Monsieur,
>
> CIVORA est une plateforme numérique en cours de développement, destinée à faciliter les démarches administratives
> des citoyens. Nous développons un service de diplômes électroniques vérifiables : l'établissement délivrerait ses
> diplômes sous forme électronique, signés par lui ; le diplômé les conserverait dans un portefeuille numérique ; un
> employeur pourrait en vérifier l'authenticité par un lien ou un code QR.
>
> Ce service est aujourd'hui testé avec des données fictives uniquement. Nous souhaiterions le présenter à votre
> établissement et étudier avec vous la possibilité d'un pilote. Nous vous serions reconnaissants de nous indiquer :
>
> 1. si votre établissement serait intéressé par un pilote, et la personne à contacter ;
> 2. le contenu d'un diplôme ou d'une attestation délivrés par votre établissement, et les textes qui les encadrent ;
> 3. le système dans lequel vos diplômes sont gérés aujourd'hui, et le format sous lequel une liste de diplômés
>    pourrait en être extraite ;
> 4. les personnes habilitées à délivrer et à signer les diplômes au sein de votre établissement.
>
> Aucune donnée réelle d'étudiant ne serait traitée avant un accord écrit et l'avis juridique nécessaire.
>
> Nous restons à votre disposition pour une réunion de présentation.
>
> Veuillez agréer, Madame, Monsieur, l'expression de nos salutations distinguées.
>
> <Nom>, <qualité>, CIVORA — <adresse électronique de contact> — <date>

## 3. After sending

1. The founder records the date sent and the contact route in entry E-01 (IN NEGOTIATION).
2. Each answer is kept as a document with its date and filed as the source of the register entry.
3. With an agreement, E-01 gets its agreement reference. A pilot with real diplomas also needs counsel's answers on the
   legal value of an electronic diploma (Q9-2) and, if any student is a minor, on minors (Q9-1). Production stays
   refused until the entry is AUTHORIZED with an agreement reference (ADR-028).
