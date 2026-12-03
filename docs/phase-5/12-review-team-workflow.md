# 12 — The four-eyes review team: roles, workflow, legal verification

| | |
|---|---|
| Since | 3 Dec 2026 |
| Items | P5-D2 (editorial back office, four-eyes), P5-SEC1 (editorial RBAC, attributable changes), P5-AC1/AC2 (publication) |
| Rule | **No procedure is approved, and so none is published, without a human review and a legal verification by someone who is not its author.** The database enforces it (§4). Nothing has been approved or published so far |
| Waiting for | The founder to name the team (B-03) |

## 1. Why a team, and its smallest workable size

Every curated procedure is a **draft** until two different people have handled it: an editor writes it and an approver
checks it and signs it. The approver's checks include a **legal verification**: that the texts it rests on are still
in force. The drafts in `content/tn/curation/` come from official pages and texts read on given dates. Several come
from documents that are years old (doc 09). Some facts were left out because the French and Arabic versions disagree.
A reviewer has to confirm what the draft says before a citizen relies on it.

| Role | Keycloak role (staff realm) | Can | Cannot | Smallest team |
|---|---|---|---|---|
| Editor | `catalogue-editor` | register sources and offices, write drafts, submit them for review, decide readers' error reports | approve or publish | 2 people |
| Approver | `catalogue-approver` (usually with `catalogue-editor`) | request changes, approve with the attestation (§3), publish an approved version | approve a version they wrote (refused by the database, even if they hold both roles) | 2 people, **at least one with legal training** (a jurist or a lawyer) |
| Auditor (operator) | an editor or approver of the operator's institution | read the editorial record (`GET /v1/admin/services/audit`) | change anything | the operator's internal control |

The smallest team is **two editors and two approvers**. With fewer, one absence stops the work: an approver cannot
approve their own drafts. All are staff of the cell operator's institution. Each is invited through the staff realm's
invitation flow (Phase 3, W3-2) and signs in with a security key (FIDO2). The editors' screens are the web app in
editor mode (doc 07).

## 2. The workflow

```
editor: draft ──submit──▶ in review ──approver: request changes (comment)──▶ draft
                              │
                              └──approver (not the author): attestation + QA passes + signature ──▶ approved ──publish──▶ published
```

1. **Draft.** The editor writes the procedure. Each step, document, condition and fee cites its sources. The curated
   drafts are loaded with `load-curation.ts`; they arrive in this state.
2. **Submit.** The database checks that the draft is complete.
3. **Review.** An approver who is not the author opens the version, its content QA (`…/qa`) and its sources. They
   compare each part with its source (§3), then either request changes with a comment, or approve.
4. **Approve.** All four conditions must hold:
   - the attestation;
   - no blocking QA finding (Q01–Q08);
   - the four-eyes rule;
   - the signature of the exact content with the cell's content key in the HSM.
5. **Publish.** An approver publishes the approved version. The previous one is superseded, and the history is kept.
6. **Re-verify.** A published procedure is re-verified at least every 90 days (P5-AC2, Q09). A new version goes through
   the same steps.

## 3. What the approver attests, and how to check it

On the approve form, the approver ticks three statements and writes what they verified (10 to 2,000 characters).

| Statement | How to check it | What blocks |
|---|---|---|
| **Sources checked:** each step, document, condition and fee matches the source it cites | Open each cited source at its address. Compare the French and Arabic versions when both exist. Check that a fact found in only one version cites only that version (doc 10 §2) | A part not found in its source. A source that has changed since it was read (start a new version). An unresolved French/Arabic disagreement |
| **Legal basis in force:** the texts the procedure rests on have not been repealed or amended since the source was read | Note the texts the source names (law, decree, order, finance law for fees). Check the JORT for amendments or repeal (iort.gov.tn, legislation.tn). For a fee, check the finance law in force | A text repealed or amended in a way the draft does not reflect (as happened with two Justice guides, doc 09 §3.2). A text that cannot be checked |
| **Review findings confirmed:** the findings the content QA leaves to people | Q09 freshness (90 days), Q10 non-`.tn` addresses, Q11 contact details or links in the text, Q12 length. The QA route lists them for the version | A finding that is not justified |

**The note.** Write what was verified, with dates:

> Sources relues le 12/01/2027 (fin-tva-fr, fin-tva-ar). Base légale : décret n° … (JORT n° …, p. …), vérifié en vigueur le 12/01/2027 sur legislation.tn ; frais : loi de finances 2027, art. …. Constats Q10 : aucun.

**What stays out of an approval.** Each curated procedure carries a `missing` list in its curation file (doc 09):
- An entry starting **"Actualité"** (the source document is dated) must be resolved first. Either the institution
  confirms the document is current, or the procedure is re-checked against a current source.
- So must an entry about the **legal basis**.
- A fact listed as **left out** (disagreement, out-of-date amount) stays out until it is resolved. It is then added in
  a new version.

## 4. How the system enforces it (tested)

| Rule | Where | Test |
|---|---|---|
| The author cannot approve, even holding the approver role | `catalogue.approve` in the database (four-eyes on the person) | `catalogue.db.test.ts`; `catalogue.e2e.test.ts` (403); the editors' journey in Chromium |
| No approval without the attestation: the three statements `true`, a note of 10 to 2,000 characters, nothing else | `catalogue.approve(…, p_attestation)` (migration `1765756800000`); the five-argument function is dropped, so no code path approves around it; the API checks the same shape first (400) | `catalogue.db.test.ts` (missing, a statement false, short note, extra key); `catalogue.e2e.test.ts` (400 for each); the journey fills it |
| No approval with a blocking QA finding | `CatalogueService.approve` | `catalogue.e2e.test.ts` |
| No publication without approval | `catalogue.publish` accepts only an approved version | `catalogue.db.test.ts`; `catalogue.e2e.test.ts` (409 for a version in review) |
| The approved content is signed; altered content fails | HSM signature, verified by readers and the integrity monitor | `catalogue.e2e.test.ts`, `integrity.test.ts` |
| Every decision is attributable, with the attestation | `catalogue.editorial_review` (append-only); `editorial_audit` returns `{ attestation }` with each approval | `catalogue.db.test.ts`, `catalogue.e2e.test.ts` |

## 5. Service levels (proposed defaults, revisable by the founder)

- A version in review is reviewed within **10 working days**.
- A published procedure is re-verified at least every **90 days** (P5-AC2). The worklist shows it.
- A reader's error report is decided within **10 working days** (accepted, then corrected in a new version; or rejected with a note).

## 6. What the founder needs to decide (B-03)

1. Name the two editors and the two approvers, at least one approver with legal training. They are staff of the cell
   operator's institution.
2. Confirm the service levels above, or set others.
3. Decide who answers questions to the institutions (doc 11). The access-to-information requests are filed in the
   founder's or the company's own name, never in an institution's.
