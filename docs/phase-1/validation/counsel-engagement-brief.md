# Counsel Engagement Brief (Tunisian Law)

| | |
|---|---|
| Purpose | One document for engaging qualified Tunisian counsel: the consolidated questions in priority tiers, the documents to send, the deliverables expected, a ready-to-send request for proposal and a comparison grid |
| Evidence items | E-02 (regulatory interpretation), E-12 (design-partner agreement), E-14 (Citizen Data Charter); founder decisions P1-D11, P1-D3 |
| Status | **Ready to send. The engagement itself needs the founder.** No firm has been contacted. **Nothing here is legal advice** |
| Updated | 5 Dec 2026: **Tier H (health)** added. Phase 7 is built on synthetic data and cannot be accepted until counsel answers H1 and H2 (decision P7-DEC1, [phase-7/00](../../phase-7/00-phase-7-start-and-specification-audit.md) §2.2). C7 moved to H2; Q1(d) was in no tier before |

## 1. Questions in priority order

The questions come from Phase 0 §11.10 (Q1–Q12), Phase 1 [21](../21-risks-and-regulatory-requirements.md) §21.4 (Q13–Q18), the [BCT verification](bct-regulatory-verification.md) (Q-06–Q-13), the [Arabic terminology check](arabic-legal-terminology.md) (Q-L1) and the [legal verification matrix](legal-regulatory-verification-matrix.md). Where questions overlap, the earlier ID is kept and the later one cross-referenced.

### Tier A — before the first interview or usability test (target: within 1 week)

| # | Question | Why it is urgent | Source |
|---|---|---|---|
| A1 | **Q-L1.** How do Law 2004-63 Art. 7 (prior declaration), Art. 27 (express and written consent) and Art. 31 (information at least one month before processing) apply to short professional interviews and usability tests run by a founder **before incorporation**? Who is the controller? Is a one-month notice needed? | Could delay all field evidence (E-01, E-03–E-06, E-09, E-10) | Arabic terminology §5; legal matrix 4.5a |
| A2 | Review and approve the **participant information notice and written consent form** (FR/AR) | Needed for every session | [outreach kit](outreach-kit.md) §4–5; [usability kit](usability-testing-kit.md) §6; [recruitment kit](government-research-recruitment-kit.md) §6 |
| A3 | May research data be stored on a cloud service located outside Tunisia (e.g. email or document storage)? If not, what is acceptable? | Art. 52 transfer authorisation | Legal matrix 7.1 |
| A4 | **The INPDP is publicly reported as not operating** (Oct 2026) [P][S198], and its website was unreachable on 18 Nov 2026. How can declarations (Art. 7) and authorisations (Art. 15, 52, 63) be made or evidenced? What is the legal position of processing while the authority is inactive? | Affects every INPDP filing (CIVORA's own and customers') | Legal matrix 4.1; [charter review pack](charter-review-pack.md) §1 |

### Tier B — before any design-partner agreement is signed (target: within 3–4 weeks)

| # | Question | Source |
|---|---|---|
| B1 | **Law 2016-48 Art. 81:** is a SaaS complaint platform an "externalisation" requiring the bank to inform the BCT before signing? Does a **sandbox** trial on synthetic data fall outside it? Does an on-premises licence avoid it? Obtain and summarise **Circular 2006-01** | Q13, Q-08; legal matrix 2.1–2.2 |
| B2 | **Law 2016-48 Art. 61:** does banking professional secrecy apply directly to a provider's staff? What lawful basis covers provider support access? | Q16; legal matrix 2.6 |
| B3 | **Law 2004-63 Art. 22:** how do the nationality, residency and no-criminal-record conditions apply to a processor's employees, contractors and its cloud provider's staff? Can exemptions be obtained? | Legal matrix 4.5; risk R36 |
| B4 | **Art. 50–52:** does remote administrative access from abroad, or use of foreign SaaS tools (email, monitoring), count as a transfer requiring INPDP authorisation? | Q2; legal matrix 7.1 |
| B5 | Review the **design-partner agreement v0.2** and the package (proposal, data rules, confidentiality, security questionnaire, evaluation form). Template questions 1–10 | E-12; [agreement v0.2](../supporting/design-partner-agreement-template.md); [package](design-partner-package.md) |
| B6 | Anonymisation standard accepted by the INPDP for "properly authorised test data" | Q18 |
| B7 | **Retention** period for complaint records ("délais légaux", Annex 1 of Circular 2022-08) | Q15, Q-06 |
| B8 | May the 15-working-day period be **suspended** while the institution awaits customer information? | Q-07 |
| B9 | Which language version prevails where the FR and AR texts of Circular 2022-08 differ: Art. 8 "jours ouvrables" vs "يوم عمل مصرفي"; Art. 10 direction of the annual report? | Q-12, Q-13 |
| B10 | Any amendment to Circular 2022-08? Exact entry-into-force date of Circular 2026-10? Do non-resident banks and investment banks file ROGS760? | Q-10, Q-11 |
| B11 | **Company formation:** form (SARL / SA / SUARL), capital, Startup Act label, foreign-investor and FX implications, holding structure | Phase 0 Q10; legal matrix 1.1–1.3 |
| B12 | **IP:** assignment clauses for employees and contractors (Law 94-36); ownership of software; open-source licence policy | Legal matrix 11.1, 11.3 |
| B13 | **INPDP declaration** for CIVORA's own processing (research, prospects, staff): review the prepared draft | [INPDP declaration draft](inpdp-declaration-draft.md) |

### Tier H — health: before Phase 7 can be accepted, and before any real health data (added 5 Dec 2026)

| # | Question | Source |
|---|---|---|
| H1 | **Q1(d).** Which declarations or authorisations must the controller and CIVORA (as processor) file for **consent-based health access**: a patient lets a named clinic see part of their record, held by an authorised source? Who is the controller? Law 2004-63 Art. 7, 15 and 62–65 | Phase 0 §11.10 Q1(d); legal matrix 5.2; [phase-7/00](../../phase-7/00-phase-7-start-and-specification-audit.md) Q7-1 |
| H2 | **Q9.** Medical-secrecy implications for a **technical intermediary that never views clinical content** (the encrypted health bridge). Does Art. 63 (health data processed only by physicians or persons bound by professional secrecy) reach CIVORA's staff and its hosting provider's staff? | Phase 0 Q9 (was C7); legal matrix 5.2 |
| H3 | **Emergency access without consent ("break-glass")**: on what basis may a clinician see an emergency summary (vital interests, Art. 14?), and what must the notice to the patient, the review and the record contain? | [phase-7/00](../../phase-7/00-phase-7-start-and-specification-audit.md) Q7-6; threat T-49 |
| H4 | **Retention** of consents, access logs and break-glass records | Q7-9 |
| H5 | **Minors and representatives**: who may consent for a child; may a mandate (acting for another person) cover health data? | Q7-8 |
| H6 | Review the **DPIA template** and its health pre-fill | [phase-7/02](../../phase-7/02-dpia-template.md) |

### Tier C — before Phase 13 pilots (can be scheduled later)

| # | Question | Source |
|---|---|---|
| C1 | Is CIVORA, as a SaaS operator, subject to the **mandatory annual security audit** (Decree-law 2023-17 Art. 6–8), CERT membership and incident notification? From when? | Legal matrix 8.1–8.2 |
| C2 | Do public-procurement rules (Decree 2014-1039, TUNEPS) apply to **state-owned banks'** IT purchases? Thresholds? (STB ran consultation CD 23/2026 in 2026) | Legal matrix 3.2; [competitor scan](competitor-desk-scan.md) §1 |
| C3 | Public procurement routes for an innovative start-up: start-up measure, negotiated contracts, donor rules, PPP | Q8 |
| C4 | Circular 5/2026 scope; G-Cloud requirement for suppliers to public bodies | Q3, Q4 |
| C5 | Mobile ID for private relying parties; legal effect of TunTrust e-signatures; Law 2000-83 reform | Q5, Q6 |
| C6 | Circular 2025-06 remote onboarding and outsourcing (if Identity partnerships proceed) | Q7 |
| C7 | Moved to Tier H (H2) on 5 Dec 2026 | Q9 |
| C8 | Decree-law 2022-54 duties as a "service provider" | Q11 |
| C9 | Public archives law and case-record retention (Government Workspace) | Q12 |
| C10 | Complaint rules for insurers (CGA Regulation 01/2023) and telecoms (expansion editions) | Q17 |
| C11 | **Citizen Data Charter** review (E-14) | [charter review pack](charter-review-pack.md) |
| C12 | Standard SaaS / licence terms for banks: liability caps, governing law, arbitration, penalties | Legal matrix 11.4 |

## 2. Documents to send (as attachments or a shared folder)

| Tier | Documents |
|---|---|
| A | [outreach-kit.md](outreach-kit.md) §4–5; [usability-testing-kit.md](usability-testing-kit.md) §6; [government-research-recruitment-kit.md](government-research-recruitment-kit.md) §6; [arabic-legal-terminology.md](arabic-legal-terminology.md) §5 |
| B | [legal-regulatory-verification-matrix.md](legal-regulatory-verification-matrix.md); [bct-regulatory-verification.md](bct-regulatory-verification.md); [design-partner-agreement-template.md (v0.2)](../supporting/design-partner-agreement-template.md); [design-partner-package.md](design-partner-package.md); [inpdp-declaration-draft.md](inpdp-declaration-draft.md); [12 PRD](../12-product-requirements-document.md) §12.4 and §12.10 |
| H | [phase-7/00](../../phase-7/00-phase-7-start-and-specification-audit.md) §1–4 (the Phase 7 specification, J6 and its open questions); [phase-7/02](../../phase-7/02-dpia-template.md) (DPIA template); [legal-regulatory-verification-matrix.md](legal-regulatory-verification-matrix.md) rows 5.1–5.2 |
| C | [charter-review-pack.md](charter-review-pack.md); Phase 0 [§11](../../phase-0/11-legal-regulatory-analysis.md) |

**Before sending:**
- Export the Markdown files to PDF, or share read-only links.
- Do not send anything containing personal data. The repository holds none.

## 3. Deliverables to request

1. **Tier A memo**: a short memo with yes/no answers and the conditions that apply, plus approved FR/AR consent and notice texts.
2. **Tier B memo**: a risk rating (low / medium / high) for each question, plus a redline of the agreement v0.2 and a confirmed INPDP filing plan.
3. **Tier H memo**: answers to H1–H5 with the filings needed and their order, and comments on the DPIA template. Needed before Phase 7 can be accepted.
4. **Tier C memo**: later, at a separate fee.
5. A **conflict check** before engagement. Large firms often act for banks, possibly including target institutions.

## 4. Request for proposal (ready to send, in French)

> **Objet :** Demande de proposition d'honoraires — conseil juridique (protection des données, réglementation bancaire, contrats) pour une start-up technologique
>
> Maître,
>
> [Société / fondateur], projet de jeune entreprise technologique tunisienne en cours de constitution, développe un logiciel de gestion des réclamations destiné aux banques et établissements financiers (circulaire BCT n°2022-08), ainsi que des outils numériques pour les services publics et un prototype de passerelle d'accès aux données de santé, réalisé uniquement sur données fictives. Aucune activité commerciale n'a encore débuté.
>
> Nous souhaitons recevoir votre proposition pour quatre lots :
> - **Lot A (sous 1 semaine)** : régime de la loi organique n°2004-63 (art. 7, 27, 31) applicable à des entretiens de recherche et tests d'utilisabilité, et validation de formulaires de consentement FR/AR.
> - **Lot B (sous 3 à 4 semaines)** :
>   - externalisation bancaire (loi n°2016-48, art. 81 ; circulaire 2006-01) ;
>   - secret professionnel (art. 61) ;
>   - conditions applicables aux sous-traitants et transferts (loi 2004-63, art. 22 et 50 à 52) ;
>   - revue d'un modèle de convention de partenariat de conception ;
>   - durée de conservation ;
>   - constitution de la société ;
>   - clauses de propriété intellectuelle ;
>   - déclaration INPDP.
> - **Lot D (santé ; avant la recette d'un prototype réalisé uniquement sur données fictives)** :
>   - déclarations et autorisations INPDP pour un accès aux données de santé fondé sur le consentement du patient (loi organique n°2004-63, art. 7, 15 et 62 à 65) ;
>   - secret médical applicable à un intermédiaire technique qui ne consulte jamais le contenu clinique ;
>   - accès d'urgence sans consentement (« bris de glace ») : fondement, information du patient et contrôle ;
>   - durées de conservation des consentements et des journaux d'accès ; consentement pour les mineurs ;
>   - revue d'un modèle d'analyse d'impact relative à la protection des données (AIPD).
> - **Lot C (ultérieurement)** : cybersécurité (décret-loi 2023-17), marchés publics, signature électronique, revue d'une charte de protection des données.
>
> Un dossier documentaire (matrice de vérification juridique, liste de questions numérotées, projets de documents) vous sera transmis après signature d'un engagement de confidentialité et vérification de l'absence de conflit d'intérêts.
>
> Merci de nous indiquer : vos honoraires (forfait par lot de préférence), les avocats intervenants et leur expérience en droit bancaire, en protection des données et, pour le lot D, en droit de la santé, vos délais, et toute situation de conflit d'intérêts avec des établissements bancaires tunisiens.
>
> Avec nos remerciements,
> [Prénom Nom] — [Téléphone] — [E-mail]

## 5. Candidate firms (from public directories; not contacted; no endorsement)

| Firm | Public basis | Source |
|---|---|---|
| Ferchiou & associés | Listed Tier 1, Banking and finance (Legal 500 Tunisia) | [P][S194] |
| Gide Loyrette Nouel (Tunis office) | Listed Tier 1, Banking and finance (Legal 500 EMEA Tunisia 2026) | [P][S194] |
| Global Lawyers North Africa (with Gide) | Listed Tier 2, Banking and finance; profile lists IP/TMT | [P][S194] |
| Meziou Elleuch | Firm profile lists data protection among its practices (self-described) | [P][S194] |
| Bennani & Associés | Listed Tier 1, Commercial, corporate and M&A (company formation) | [P][S194] |

**Selection advice:**
- Request ≥ 2 proposals.
- Compare them in [../data/quote-comparison.csv](../data/quote-comparison.csv) (category "legal").
- Weigh banking-regulation **and** data-protection experience, Arabic drafting, fixed fees and conflicts.
- Budget assumption in the MVP cost: legal 30–60k TND [A] ([13](../13-mvp-scope-and-specification.md) §13.8).
