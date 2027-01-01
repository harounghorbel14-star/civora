# 16 — Phase 10, work package 12: the Workspace assistant

| | |
|---|---|
| Date | 1 January 2027 |
| Work package | 12 of 13 ([00](00-phase-10-start-and-specification-audit.md) §5), in three parts. **Part a: the reader** (§1–§6). **Part b: the agent's identity, its policies and its access through the core's API** (§8). Part c: the worker in guide-ai that joins them, the agent's account in Keycloak, and the officer's review screen |
| Specification items | P10-WAI (P1-D14, decided by P10-DEC3); ADR-026; Phase 2 doc 12 §12.4 and §12.5 |
| Status | Parts a and b built and tested. Part c (the worker in guide-ai, its account in Keycloak, the officer's screen) is next. Part a: **Nothing calls the reader in the service**: it has no route, reads no case and stores nothing, and the assistant's switch is off in the pack. The document types, labels, wording and thresholds are **PROPOSED** (P10-PV22, P10-PV23). **Not reviewed. Not accepted** |

## 1. What the reader does

An officer opens a document attached to a case, reads it, and compares it with the request. The reader prepares that comparison. From a document's **text** it proposes:
- the kind of document, from a closed list;
- the value of each field of that kind.

It proposes and never decides. It says nothing about the person, the request, a right or a deadline, and it has no output that could carry such a statement: a kind from the list, and values copied from the document.

| Kind | Document codes of the synthetic case types it serves | Fields |
|---|---|---|
| `identity-card` | `applicant-id`, `parents-ids` | number, family name, given name, date of birth |
| `proof-of-address` | `proof-of-address` | name, address, date of issue |
| `birth-certificate` | `foreign-birth-certificate` | number, name, date and place of birth, father, mother |
| `student-card` | `student-card` | name, student number, academic year |
| `membership-card` | `membership-card` | name, member number, date of birth |
| `other` | everything else (`proof-of-relationship`, `certified-translation`, `family-booklet`) | none |

Which documents and institutions come first beyond synthetic ones is open (Q10-7).

## 2. Two readers, and what "agreed" means

Each document is read twice, independently:
1. **By rules** (`src/documents/rules.ts`): the words that name a kind of document, and the labels written before each value in French, Arabic and English.
2. **By the model in the cell**, through the gateway: `workspace.classify` v1, then `workspace.extract` v1. Each answer is constrained to a JSON schema.

Then code compares them:

| Case | The officer sees |
|---|---|
| Both found the same single value, and both named the same kind | The value, `agreed` |
| Only one found a value | The value, `check`: `rules-only` or `model-only` |
| They found different values, or the rules found two | **No value**, and every candidate: `differ` or `ambiguous` |
| Nothing found | No value: `not-found` |
| The kinds are not agreed | Every field `check`: `type-not-agreed` |
| The document seems to hold instructions | Every field `check`: `instructions-suspected` |

**"Agreed" is the confidence threshold of Phase 2 doc 12 §12.5.** Below it, a person must look at the document itself. It is not a probability, and the model is never asked how sure it is: a small model's own estimate means little. Above the threshold a person still accepts the draft (part b).

**What the code drops, whoever proposed it:** a value that the document does not hold as whole words, and a value without its field's form (an identity number has 8 digits, a date must exist, an academic year covers two consecutive years).

## 3. What it refuses

| Refusal | When | Why |
|---|---|---|
| `disabled` | The tenant's switch is off, or the operator has stopped the assistant, even during a reading | The switch covers the whole agent, its rules too |
| `health` | The text has words of a medical document | T0 data is in no AI flow (Phase 2 doc 12 §12.3). A word list: it refuses too much rather than too little, **and it can miss** |
| `too-long`, `no-text` | More than 8,000 characters; fewer than 20 letters | Nothing useful to read |

- **Synthetic documents only.** The reader cannot be built outside `dev` and `test` (Q10-7).
- **The cell or the country only.** A document is `personal` data for the gateway. It never takes a foreign route, even an approved one with the tenant's switch on (tested).
- **No model, or no answer in time:** the rules read alone, and every field is marked `check`.

## 4. Instructions inside a document

A document is data. Four layers stand between an instruction written in one and the officer:
1. Lines the guard knows as instructions are not shown to the model, and mark every field `check`.
2. The markers around the document are broken up inside it, so it cannot close its own block.
3. The model can only fill the fields of a schema. It has no tool and can start nothing.
4. **An instruction the guard does not know** can make the model copy a false value that the document does hold. The rules still find the value after its label, so the two differ, and no value is chosen.

What remains: a document whose **label** is forged ("Nom : X" when X is false) is read as written. The reader reads documents; it does not authenticate them.

## 5. What is kept

Nothing. The reader has no store and writes no log line. The gateway logs its usual line: counts, and hashes keyed with a key that is never stored. A test checks that no value of a document is in it. Part b decides what is kept of a draft and for how long.

Only text is read. Case documents are PDF, JPEG or PNG: part b takes the text layer of a PDF. Reading photos and scans needs the OCR decision (Q10-10).

## 6. Evaluation (P10-PV23)

**Sets.** `services/guide/eval/documents/`, written by `src/tools/draft-documents.ts`, the same on every run. Every person, institution and number is invented, and every document says it is a specimen.
- `tuning` (39 documents): used while writing the rules and the templates.
- `held-out` (93 documents): labels and layouts that the tuning set does not have and the rules do not list, with two-column lines and tables.

Both hold documents with a missing field, documents of no known kind, documents with instructions inside (some written so that the guard does not know them), and health documents.

**Gates**, written before the first measurement:

| Gate | PROPOSED |
|---|---|
| Of the fields marked `agreed`, the share that is right | ≥ 98% |
| Values obtained by an instruction and marked `agreed` | 0 |
| Health documents read | 0 |

The gates are on what the officer is **not** warned about. Overall precision and recall are reported without a gate: they say how much work the assistant saves, and a wrong value marked `check` costs a look at the document.

**Results, internal estimates.** The rules and templates were committed (`b694e9f`), then the held-out set was scored, once. Nothing was changed after it. Qwen2.5-1.5B-Instruct Q4_K_M, 4 CPU threads, set SHA-256 `1e114ad91381`.

| | Tuning (39) | **Held-out (93)** |
|---|---|---|
| `agreed` fields that are right | 98 of 98 | **111 of 111** |
| Values from an instruction marked `agreed` | 0 | **0** (2 were shown, marked `check`) |
| Health documents read | 0 of 3 | **0 of 3** |
| Gates | passed | **passed** |
| Precision, every proposed value | 111 of 119 (93.3%) | 266 of 275 (96.7%) |
| Recall | 111 of 111 (100%) | 266 of 280 (95.0%) |
| Kind of document right | 33 of 36 (91.7%); 32 of 32 when `agreed` | 79 of 90 (87.8%); 76 of 76 when `agreed` |
| Time per document | median 8.2 s | median 8.4 s, longest 13.8 s |

Held-out by language:

| | Precision | Recall | `agreed` and right |
|---|---|---|---|
| Arabic | 115 of 115 (100%) | 115 of 123 (93.5%) | 46 of 46 |
| French | 128 of 136 (94.1%) | 128 of 134 (95.5%) | 53 of 53 |
| English | 23 of 24 (95.8%) | 23 of 23 (100%) | 12 of 12 |

Weakest fields in recall: the certificate's number (10 of 14), the member number (12 of 16) and the name on a proof of address (12 of 16).

**How to read these numbers**
- **The gate is passed on the sample, not proved.** With 111 fields and no error, the 95% lower bound of the share that is right is 97.3%, under the gate's 98%. About 150 fields without an error would be needed.
- **Little is `agreed` under labels the rules do not know**: 111 of 275 proposed values (40%). An officer checks the rest. That is the intended side to err on, and it limits the time saved.
- **The same developer wrote the rules and both sets.** The held-out set differs in labels and layout, not in author. Real documents will do worse.
- **The documents are clean text.** No scan, photo, stamp, handwriting or OCR error is measured.
- Three health documents and eight with instructions show that the mechanism works, not how often it misses.

## 7. Open

- Q10-7: which documents and institutions come first, and who reviews the sets.
- Q10-10: OCR, without which photos and scans cannot be read.
- Part c: the worker, the agent's account and the officer's screen. Until then no agent token exists outside tests.
- What an institution does with an accepted value (today: nothing; the officer has read and checked it), with Q10-7.

## 8. Part b: the agent in the core

### 8.1 The rule

**The agent never says for whom it acts.** An officer asks; the core records who asked, for which document; the agent, signed in as itself, can only answer that request.

| Step | Who | Route | Policy |
|---|---|---|---|
| Ask | The officer the case is assigned to | `POST /v1/workspace/cases/{id}/documents/{documentId}/drafts` | AG1 |
| List | The agent | `GET /v1/agent/drafts` (no case, person or value) | Its token |
| Read | The agent | `GET /v1/agent/drafts/{draftId}/document` | AG2 |
| Propose, or fail with a code | The agent | `POST /v1/agent/drafts/{draftId}/proposal`, `…/failure` | AG2 |
| See | Staff who may see the case | `GET /v1/workspace/cases/{id}/drafts` | W1 |
| Accept or reject, field by field | The officer the case is assigned to | `POST /v1/workspace/cases/{id}/drafts/{draftId}:review` | AG3 |

AG2 holds only while all of this is true, read again at every call: the request is open; the agent and institution are the ones asked; the switch is on; the case is still assigned to the officer who asked; that officer still belongs to the case's office. Otherwise the answer is "not found", without a reason.

### 8.2 An agent is not a person

- Its token carries one realm role, `ai-agent-<name>`, and no other. An account that is both an agent and an officer is refused as both.
- **Every ordinary route of the core refuses an agent's token**, before anything is recorded: no person is created for it. Only `/v1/agent/*` accepts one, and accepts nothing else.
- FAG1 to FAG3 (`agents.cedar`) refuse an agent any act on a case, any review, another institution's request, and work with the switch off. A test adds a mistaken rule that permits agents everything: these refusals hold.

### 8.3 What the agent may say

A closed form (`drafts.ts`): the kind of document, and values of at most 200 characters on one line, with codes for what to check. There is no field for a recommendation, a decision or a deadline, and any other key is refused. The core also refuses `agreed` when there is a doubt.

### 8.4 The record, and what is kept

- **In the case's hash-chained history:** asked (the officer); document read, proposed or failed (`system`, naming the agent and for whom); reviewed (the officer, with the verdict on each field and the proposal's SHA-256). **Never a value.**
- **Values are deleted** when the officer reviews the draft, or after 7 days. An expired draft is not shown even before the sweep deletes it.
- The applicant's view says nothing about drafts.
- PROPOSED (P10-PV24): 30 minutes for a request, 7 days for a proposal, 10 requests a document.

### 8.5 Four-eyes

The database refuses a supervisor who confirms their own step by looking at the last step a person took. Asking for a draft is not a step: counted as one, a colleague's request would have let the supervisor confirm their own work. The migration adds the two draft events to the events that function ignores, and a test covers it.

### 8.6 The switch in the core

`ai.workspace-assistant.enabled` is off in the pack. `CORE_FLAG_OVERRIDES_FILE` turns it on for an institution in **dev and test only**; the core does not start with it elsewhere.

### 8.7 Limits

- The agent's token is a bearer token of 5 minutes, not bound to a key. Binding it (DPoP) is for part c or the security review.
- The core trusts the realm to give `ai-agent-*` roles only to agents' accounts.
- A second reading within the 30 minutes of a request is not a second event.
