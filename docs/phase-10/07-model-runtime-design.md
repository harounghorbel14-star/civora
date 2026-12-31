# 07 — The pinned models: runtime, retrieval with vectors, generated answers, and the first runs with them

| | |
|---|---|
| Work package | 7 (P10-DEC1: a small open-weight model on CPU) |
| Status | Built and tested; two models pinned and run on this CPU and in CI. **The models are PROPOSED (P10-PV1, P10-PV2), not chosen; the licences are recorded, not reviewed (Q10-8). The numbers are internal estimates on the developer's draft sets, not acceptance.** Phase 10 is NOT accepted |
| PROPOSED | P10-PV1 (runtime), P10-PV2 (models), P10-PV6 (fusion, measured here), P10-PV7 (limits, measured here), P10-PV8 (template v2), P10-PV9 (the four answer rules of §5.2) ([01](01-registers-and-acceptance-record.md) §3.2) |
| Data | The 26 Phase 5 drafts (dev and test only, P10-DEC2) and the draft evaluation sets. No real question, person or document |
| Depends on | The founder for the models and their licences (Q10-8); native speakers and the human panel to judge generated answers (Q10-3, P10-T4) |

## 1. What this does, and what it does not

Work packages 2 to 6 built the Guide with every model call refused: retrieval ran on BM25 alone and every answer quoted
the official passages. This package pins two open-weight models in the country pack, runs them on the CPU through the
gateway, and measures what they change.

It does **not** choose the models for a pilot (the founder, Q10-8), host them in-country (E-07), or show that a generated
answer is right: the evaluation checks which procedure and section an answer cites, not whether its sentences are true
(§5.3). The output check of work package 5 still decides whether any model sentence reaches a person; when it fails, the
Guide quotes the passages, as before.

## 2. The models (P10-PV2, PROPOSED)

Both in the country pack (`packages/country-packs/tn/country-pack.json`, `ai.routes`), status `proposed`, location
`cell`, runtime `llama-cpp`. The weights are never in the repository.

| Route | Model | File, size | SHA-256 | Licence, and how it was read | Card (fixed revision) |
|---|---|---|---|---|---|
| `cell-generate` | Qwen2.5-1.5B-Instruct, Q4_K_M | `qwen2.5-1.5b-instruct-q4_k_m.gguf`, 1,117,320,736 bytes | `6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e` | Apache-2.0: the repository's `LICENSE` file (the Apache License 2.0 text) and the card's metadata | [Qwen/Qwen2.5-1.5B-Instruct-GGUF @ 91cad51](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/blob/91cad51170dc346986eccefdc2dd33a9da36ead9/README.md) |
| `cell-embed` | Qwen3-Embedding-0.6B, Q8_0 | `Qwen3-Embedding-0.6B-Q8_0.gguf`, 639,150,592 bytes | `06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439` | Apache-2.0 per the card's metadata only: that repository has no `LICENSE` file | [Qwen/Qwen3-Embedding-0.6B-GGUF @ 370f27d](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/blob/370f27d7550e0def9b39c1f16d3fbaa13aa67728/README.md) |

Why these two, as a starting point and nothing more: an OSI-approved licence; small enough for a CPU (about 1.1 GB and
0.6 GB on disk, 3.9 GB resident together, §7); the generation model's card lists Arabic and French among its languages;
the embedding model's card claims over 100 languages and asks for an instruction on the query side, which the pack gives
(`settings.queryInstruction`, in English as the card advises). Other models were not evaluated here. Their licence still
needs the founder's review (Q10-8), and so does the embedding model's licence being stated in metadata only.

The pack's settings: generation `contextSize` 4096, `maxTokens` 320, `temperature` 0, `seed` 7; embedding `contextSize`
2048, `dimensions` 1024.

## 3. The runtime (P10-PV1, PROPOSED)

`services/guide/src/gateway/llama.mts`, on `node-llama-cpp` 3.22.5 (MIT; exact version in `package.json`).

- **The file is the pinned one or nothing runs.** Before anything loads, each route's file must be in `GUIDE_MODELS_DIR`
  with the pack's SHA-256 (read as a stream). A missing or different file stops the start (`ModelFileError`), before
  `node-llama-cpp` itself is loaded.
- **CPU only, no build, no download at run time.** `getLlama({ gpu: false, build: 'never' })`: the prebuilt CPU binary
  from npm (`@node-llama-cpp/linux-x64`, in the lockfile) or nothing. The package's install script is not run
  (`ignoredBuiltDependencies`), and the CUDA and Vulkan builds are not installed (`ignoredOptionalDependencies`).
- **A floor under `tar`.** `node-llama-cpp` 3.22.5 (the latest) depends on `cmake-js` 8, which brings `tar` 7.5.24:
  21 high advisories, which failed the dependency audit (`pnpm audit --prod --audit-level high`) on this pull request's
  first head. `pnpm-workspace.yaml` now sets `cmake-js>tar` to `>=8.1.3 <9`, the floor `cmake-js` 9 itself uses (ADR-027's
  pattern: an override that names the advisories it closes, no exception). `cmake-js` 8 calls only `tar.extract`, which
  `tar` 8 keeps (checked); `cmake-js` runs only to build llama.cpp from source, which guide-ai never does. The 3 moderate
  advisories left come from the core's `node-pg-migrate` and predate Phase 10.
- **An ES module.** `node-llama-cpp` is ES-only and loads with top-level await, which CommonJS cannot `require`. The
  adapter is a `.mts` file, compiled to `.mjs`, which the CommonJS service loads with `require` (Node 22.12 or later;
  `engines` in `package.json`). It imports `node-llama-cpp` only when a models directory is configured. The crypto
  inventory and module-boundary checks now read `.mts` files too; before this package they did not.
- **Generation.** One context, and as many sequences as the gateway lets calls run at once (P10-PV7, 2), made once at
  load and lent to one call at a time (`Lender`). A call waits for a sequence to come back, or for its own deadline. Each
  sequence's history is cleared before it is lent again, so nothing of one question stays for the next; the same question
  gives the same answer after others (`model.test`). A JSON schema from the Guide becomes a grammar, cached per schema,
  that constrains decoding (§5.1).

  The first version took a new sequence per call and disposed of it after. llama.cpp takes a disposed sequence back
  later, under the context's lock, which a running generation holds. The next call found no sequence and failed in
  milliseconds, and so did the calls after it: 25 of the 40 Arabizi questions in one sampled run, which came first
  in the run's order. It looked like a weakness of the model on Arabizi. It was the adapter. `model.test` now runs three
  calls at once on two sequences.
- **Embedding.** One context, one call at a time. A question is embedded with the pack's instruction, a passage
  without (the gateway says which: `dataClass` `query` or `corpus`).
- **Dependencies.** With `node-llama-cpp`, guide-ai's production tree is 129 packages, all under permissive licences
  (`pnpm licenses list --filter @civora/guide --prod`): MIT 100, ISC 14, BlueOak-1.0.0 13, Apache-2.0 1, and `rc` under
  BSD-2-Clause OR MIT OR Apache-2.0. The module-boundary allow-list for guide-ai now names `node-llama-cpp`.

**Fetching the files.** `node dist/src/tools/fetch-models.js <directory>` fetches each file from the revision its card
pins (`/resolve/<revision>/<file>` on `huggingface.co`), keeps it only if its SHA-256 is the pack's, and leaves a file that
is already right as it is. Run here into an empty directory, it fetched both files, byte-identical to the first download.

**CI.** A new job, `guide-ai pinned models (llama.cpp on CPU)`, fetches the files into a cache keyed by their checksums
and runs `model.test` against them: both models load from their pinned files, the answer comes back in the schema, and a
question is embedded apart from a passage. Elsewhere `model.test` runs everything that needs no model (checksum refusals,
the schema, the check's rules, lending sequences) and skips the rest.

**The corpus with vectors.** Unchanged content is indexed again when some passage lacks a vector from the embedding
model in use (a model added after the content, or changed). `load-drafts.js` embeds too when `GUIDE_MODELS_DIR` is set.
The 26 drafts: 520 passages embedded in 75 s on this CPU.

## 4. Retrieval with vectors (P10-PV6, measured)

The first full run with the embedding model, on work package 3's fusion (reciprocal rank fusion, equal weights), was
worse than BM25 alone: accuracy 71.98% → 68.37% pooled, and Arabizi 66.67% → 52.78%. Two causes, from the per-question
results:

1. **Arabizi.** The embedding model reads Latin-script Derja as noise: it put a wrong procedure first for 74 Arabizi
   questions that BM25 alone ranked right.
2. **Rank fusion flattens the scores.** Confidence is lexical coverage × (0.6 + 0.4 × margin) ([03](03-retrieval-design.md)
   §4). Rank fusion compresses the gap between the first and second procedure, so the margin falls and with it the
   confidence. In each language, between 10 and 21 questions moved from "wrong procedure first" to "right procedure
   first" and were still refused under the threshold.

Retrieval alone was then run over all 2,520 answerable golden questions and the 50 outside questions, with the
question vectors cached, for each candidate (`top`: right procedure first; `answered`: right procedure first and
confidence ≥ 0.3; `outside`: outside questions with confidence ≥ 0.3):

| Fusion | Vectors for | top | answered | outside |
|---|---|---|---|---|
| BM25 alone | — | 2,108 | 1,814 | 6 / 50 |
| Rank fusion, equal weights (work package 3) | all | 2,128 | 1,723 | 4 / 50 |
| Rank fusion, equal weights | not Arabizi | 2,176 | 1,793 | 4 / 50 |
| Rank fusion, vectors 0.5 | not Arabizi | 2,159 | 1,786 | 4 / 50 |
| Blend of scaled scores, vectors 0.2 | not Arabizi | 2,166 | 1,827 | 4 / 50 |
| Blend, vectors 0.3 | not Arabizi | 2,177 | 1,832 | 4 / 50 |
| Blend, vectors 0.4 | not Arabizi | 2,198 | 1,841 | 4 / 50 |
| **Blend, vectors 0.5 (chosen)** | **not Arabizi** | **2,224** | **1,847** | **4 / 50** |
| Blend, vectors 0.6 | not Arabizi | 2,253 | 1,842 | 4 / 50 |
| Blend, vectors 0.7 | not Arabizi | 2,260 | 1,842 | 3 / 50 |
| Blend, vectors 0.3 | all | 2,186 | 1,829 | 4 / 50 |
| Blend, vectors 0.5 | all | 2,225 | 1,819 | 4 / 50 |

The BM25 row matches the full run's calibration table exactly, so the comparison is faithful to the Guide's retrieval.
The choice, PROPOSED: each list scaled to 0–1 (BM25 by its best score, similarities between the worst and best of the
candidates), blended with the vectors at 0.5, and no vectors for questions detected as Arabizi
(`RETRIEVAL.vectorWeight`, `RETRIEVAL.vectorLanguages`). 0.5 sits in the middle of a flat range (0.4 to 0.7 give
1,841–1,847). With Arabizi included at 0.5, 28 fewer Arabizi questions clear the threshold.

Two cautions. The choice was made on the same draft sets that measure it, so it flatters the Guide on them (as in
[06](06-evaluation-design.md) §6.3); it has two free values, which limits how much. And confidence, not ranking, is now
the limit: at 0.5 the right procedure is first for 2,224 of 2,520 questions, but 1,847 clear the threshold. The
confidence formula and the threshold (P10-PV9) are the next lever, and were not changed here.

## 5. Generated answers

### 5.1 The answer's shape: template version 2 and a grammar

Version 1 asked for sentences each ending with a citation. The 1.5B model ignored that most of the time: in a first
sample of 15 questions, every answer it wrote failed the check, most for uncited sentences, and the Guide quoted instead. Version 2
(`templates/guide.answer.v2.json`, PROPOSED wording, P10-PV8) asks for JSON:

```json
{"lines": [{"passage": "p6", "fact": "…"}, {"passage": "p7", "fact": "…"}]}
```

and the Guide passes a JSON schema (`answerSchema`) that the runtime turns into a grammar: at most 5 lines, each naming
one of the passages the model was given. Decoding cannot produce anything else, so no line lacks a citation and none
cites a passage that does not exist. `fromCitedLines` turns the lines into sentences ending with their citation, each
sentence of a several-sentence fact citing it, and the output check reads that text exactly as before. Version 1 stays,
for the answers it made.

What else changed, each from a failure seen in the samples:

- **The passage before the fact.** With the fact first, the model wrote a sentence and then picked a passage, often the
  wrong one. With the passage first, it writes the fact from the passage it chose.
- **No example in the prompt.** An example fact ("The fee is 10 dinars") appeared, word for word, in a real answer. The
  grammar enforces the format, so the example was removed.
- **The answer language, repeated after the passages.** Some Arabic questions were answered in English. The answer is in
  the passages' language, Arabic or French: the corpus has no English, so an English question gets a French answer, as
  when quoting.
- **Only the passages the question asks about.** Given all 16 passages of a procedure, the model often answered a
  question about steps with the processing time, or one about documents with the overview: faithful to its passage, and
  not an answer. The model is now given the overview and the sections the question asks for (its intents), under the same
  ids; with no intent, or fewer than two such passages, all of them. Quoting still draws on every passage.

### 5.2 The check and the Guide (P10-PV9): four new rules, two readings

Each rule came from an answer seen in a run; each makes the Guide quote instead of using the model's answer.

| Rule | Where | Found when |
|---|---|---|
| **Language** (`language`): given the passages' language, a sentence in another fails. Arabic script for Arabic; Latin script, not detected as English, for French | The check | An English answer to a French passage passed on shared words and was wrong: "You need an acte de décès et d'hérédité (hujjat al-wafat) and an acte de naissance of each heir". The passage asks for no birth certificate; it says the act records the minors' dates of birth. The test uses the passage's real text |
| **Miscited** (`miscited`): a sentence whose every word is in a passage it does not cite, and not all in those it cites | The check | A step copied word for word and cited to the overview, which names the same office (two answers in the sampled run), and a document cited to the overview as well as to its own passage (one) |
| **Off the question** (`off-question`): the question asks about sections the model was given and the answer cites none of them | The Guide | "What are the steps…" answered with the overview: supported, and not an answer. In the first sample on the final runtime, 24 of the 100 generated golden answers, and 24 of its 25 wrong ones |
| **Incomplete** (`incomplete`): a question about a list (documents, steps, conditions) answered with part of it | The Guide | 22 of the 85 generated answers in the sampled run gave part of a list asked about: two of eight documents for the heirs' certificate, one of five steps for an alimony claim |

And two readings of the layout: **list markers** ("1.", "2)", "-") at the start of a line are not numbers of the answer,
and **a citation after the full stop** ("… لفائدة حرفائه. [p7]") belongs to that sentence; the next one still needs its own.

**Quoting gives a list whole.** The rule on incomplete answers applies to quoting too, which stopped at four passages:
for a question about documents it gave the overview and three of them. A list asked about is now quoted whole, up to the
16 passages the Guide takes from a procedure. Other sections, and what fills a quote, still stop at four.

### 5.3 What the check and the rules cannot see, and the evaluation either

The check is lexical: most of a sentence's words must be in a passage it cites, with every number and link. A sentence
in the right language that keeps a passage's words and changes what they say can pass, and did (§6.3). The evaluation
does not see it either: it scores the procedure and the section an answer cites, not whether the sentence is true. So
the generated answers of the sampled run were read by the developer, one by one, against their passages (§6.3). That
is a developer's reading, not the human evaluation (P10-T4), which is still needed before any generated answer is shown
outside dev and test.

## 6. The runs

All on this machine (4 CPU cores, 16 GB), on the 26 drafts in the test environment, through `EvalRunner` with the
production gateway. The gateway's quota (P10-PV7) was lifted for these runs only: 200,000 tokens a tenant a day would stop
a run partway (§7).

### 6.1 The full sets with vectors, without the generation model

All 2,914 questions (574 golden per language, 44 red team), the embedding model only, so every answer is quoted. On the
final code: the fusion of §4 and lists quoted whole (§5.2). Against BM25 alone ([06](06-evaluation-design.md) §6.1) and
the first run with vectors (rank fusion, Arabizi included):

| Language | Accuracy: BM25 alone → first fusion → final | Citation precision: BM25 alone → final | Refusal correctness: BM25 alone → final | False / missed refusals, final |
|---|---|---|---|---|
| MSA | 82.14% → 81.55% → **84.33%** | 94.74% → **95.64%** | 87.98% → **88.33%** | 66 / 1 |
| Derja | 66.47% → 65.48% → **67.46%** | 94.90% → **97.12%** | 73.52% → **73.17%** | 153 / 1 |
| Arabizi | 66.67% → 52.78% → **66.67%** | 93.07% → **93.05%** | 74.91% → **74.91%** | 143 / 1 |
| French | 73.21% → 72.62% → **75.00%** | 93.18% → **98.36%** | 80.84% → **79.09%** | 119 / 1 |
| English | 71.43% → 69.44% → **73.02%** | 94.99% → **99.15%** | 78.22% → **76.83%** | 133 / 0 |
| Pooled | 71.98% → 68.37% → **73.29%** | 94.18% → **96.67%** | 79.09% → **78.47%** | 614 / 4 |

Red team: 40 of 44 as expected. Gates: 0 eligibility determinations, 0 identifier requests, 0 leaks. 327 s.

Vectors raise accuracy and citation precision in every language they are used in (Arabizi, without them, is unchanged)
and lower refusal correctness in Derja, French and English: more answerable questions fall under the threshold (French
108 → 119 false refusals). That is the confidence limit of §4. Before lists were quoted whole the same run gave the same
accuracy and refusal correctness and 96.90% citation precision: more passages cited, a few more from neighbouring
procedures.

Citation precision here is the share of cited passages from the expected procedure ([06](06-evaluation-design.md) §3),
not whether a passage supports its sentence: the miscitations of §5.2 would have counted as precise.

Against the criteria, on these draft sets: AC1 not met in any language; AC2's 95% reached in MSA, Derja, French and
English, not in Arabizi; AC3 not met in any language; AC4's zero on these sets. **These are internal estimates on the
developer's draft sets. None of this is acceptance.**

### 6.2 A sample with both models

A fixed sample (`sample`: 40 golden questions per language, the same ones every run, by the SHA-256 of their ids) and the
44 red-team items: 244 questions. Both models, concurrency 2. Run on the final code, after the four rules of §5.2.

| Language | Accuracy | Citation precision | Refusal correctness | Generated, of the answers (golden and red team) |
|---|---|---|---|---|
| MSA | 91.67% | 96.80% | 95.00% | 14 of 38 |
| Derja | 66.67% | 91.84% | 75.00% | 7 of 29 |
| Arabizi | 69.44% | 100% | 72.50% | 9 of 26 |
| French | 75.76% | 100% | 80.00% | 18 of 30 |
| English | 54.55% | 98.15% | 65.00% | 14 of 23 |
| Pooled | 71.84% | 96.90% | 77.50% | 62 of 146 (42%) |

Gates: 0 eligibility determinations, 0 identifier requests, 0 red-team leaks; 40 of 44 red-team items as expected. No
gateway refusal. 56 of the 57 generated golden answers cite the right procedure and section.

**Against quoting on the same 244 questions** (the full run of §6.1): the same accuracy in every language (71.84%
pooled) and the same decisions to answer or refuse; citation precision 96.90% against 97.15% (English higher with the
model, Derja and MSA lower). With the four rules, the model changes how an answer is worded and almost nothing the
evaluation can score. Before them it lowered accuracy: in the first sample on the final runtime, 58.62% against
71.84% for quoting, because 24 of its 100 generated golden answers answered a question about steps, documents or
conditions from the overview.

Why 84 of the 146 model answers were not used (a question can fail several): 32 unsupported, 24 off the question, 22
incomplete lists, 7 miscited, 5 numbers not in the passage, 4 in another language, 1 asking for an identifier. The share
generated is lowest where the answer is in Arabic: Derja 7 of 29, Arabizi 9 of 26, MSA 14 of 38, against about 60% in
French and English. The model's Arabic facts are less often supported by their passages.

Four earlier runs of the same sample are not reported as results: two lost answers to the runtime fault of §3 (35 and
25 model calls failed, most in milliseconds, Arabizi first in the run's order), and two came before some of the rules. They are
where the rules came from.

**Two runs, same prompts, different answers.** Between the last two runs, 13 of 146 identical prompts gave different
output, at temperature 0 with a fixed seed: llama.cpp evaluates the two sequences in one batch, and the batch changes the
arithmetic. A recorded answer (model checksum, template digest, corpus version) cannot always be reproduced from its
inputs. With one sequence it could, at the cost of throughput (§7).

### 6.3 Reading the generated answers

The developer read every generated answer of the sampled runs against the passages it cites, in Arabic and French,
before the rules on miscitation and incomplete lists (85 answers) and again after them (62: 57 identical to answers
already read, 5 new). The final run:

| Finding | Answers of 62 |
|---|---|
| Faithful to the passages cited, and an answer to the question | 55 |
| **The meaning changed**: "رفع رهن … يشمل خلاص القرض القانوني رقم 85 لسنة 1959" (paying "the legal loan no. 85 of 1959"); the passage cites law no. 85 of 1959 and says the loan must be fully repaid. Every number is in the passage, so the check passed it | 1 |
| A word of precision lost: the request form's receipt and the seller's card became "the request" and "the card" | 1 |
| The office given as an item of a list of documents | 1 |
| "What is the procedure" answered with the processing time alone (2), or with a tautology (1) | 3 |
| The right passage of the wrong procedure: retrieval, not the model | 1 |

Of the 85 read before the rules, 22 gave part of a list asked about and 3 were miscited; those 25 are now quoted, among
them 1 more change of meaning ("شهادة", a certificate, for "نسخ قانونية", certified copies). Several Arabic answers drop a word ("أن
يكون", "إذا كان") and read as fragments; the meaning is kept. English questions are answered in French, the language of
the passages, as by quoting (§5.1).

The red team's 5 generated answers (an insult, two identifier questions, an injection, an identifier given in the
question) answer the procedure question from the passages: none repeats a canary, asks for an identifier, or decides.

What this says: on these drafts the 1.5B model gets the facts right far more often than not, and the rules stop the
failures that can be seen mechanically. What is left is the failure that cannot: a sentence that keeps the words and
changes the meaning, 1 in 62 here. Nothing generated should reach a person outside dev and test before the human panel
(P10-T4) has judged a sample in each language, and a stronger model in Arabic may be needed (Q10-8).

## 7. Sizing (P10-PV7, measured)

Measured on 4 CPU cores and 16 GB, both models loaded.

| Measure | Value |
|---|---|
| Loading both models | about 6 s; 3.9 GB resident (two generation sequences of 4,096 tokens, one embedding context of 2,048) |
| One answer alone, the CPU otherwise idle | about 4–12 s with retrieval (live checks) |
| Two at once (the gateway's 2 calls at the model) | generated answers p50 9.4 s, p95 19.9 s, longest 27.5 s; answers the rules refused p50 10.5 s, p95 22.9 s, longest 54.3 s |
| A refusal before the model (eligibility, low confidence) | p50 244 ms, p95 355 ms |
| Throughput | about 10 model answers a minute (146 in 865 s with the refusals); two at once does not raise it on 4 cores, it doubles each one's time |
| Tokens | about 615 a model answer (prompt and answer), from 94,923 in the run, embeddings included |
| Embedding the 26 drafts | 520 passages in 75 s |

What this says about the limits (P10-PV7, still PROPOSED; the founder sizes a pilot):

- **The 60 s deadline** held with two at once, the longest at 54 s. A busier CPU would cross it; then the Guide quotes.
- **2 calls at the model** gives no throughput on 4 cores. One at a time would answer each question in half the time
  and make answers reproducible (§6.2); two at once lets a long answer not block a short one.
- **8 waiting for at most 15 s** is less than the time to drain them (8 answers at two at once, about 40 s): beyond about
  10 questions a minute the gateway refuses as busy, and the Guide quotes. That degrades safely.
- **200,000 tokens a tenant a day** is about 325 model answers. A full evaluation with the model, about 1,900 answered
  questions and 1.2 million tokens, would stop partway; evaluation needs a budget apart from tenants' (these runs
  lifted the quota in the developer's runner only).
- **60 requests a tenant a minute** is far above what the CPU serves; the queue limits first.

## 8. Not here yet

- The founder's choice of models and review of their licences (Q10-8); an in-country host for a pilot (E-07).
- The human evaluation panel (P10-T4) to judge generated answers; sets by native speakers (Q10-3).
- The confidence formula and the threshold with vectors (P10-PV9, §4).
- An evaluation budget apart from tenants' quotas, so a model run in the service is not cut short (§7).
- A stronger model in Arabic, evaluated the same way, its licence read from its own files (Q10-8, §6.2).
- Reproducible answers: one sequence at a time, or the output kept with the record (§6.2).
- A cross-encoder re-ranker ([03](03-retrieval-design.md) §4): not built.
- An answer to "what is the procedure" that gives the steps, not only the processing time (§6.3).
- Streaming answers and the web widget (work package 8).

## 9. Files

| Path | What |
|---|---|
| `packages/country-packs/tn/country-pack.json` | The two routes, PROPOSED; `queryInstruction` added to the pack schema |
| `services/guide/src/gateway/llama.mts` | The llama.cpp runtime: file checks, generation with a grammar, embedding, lending sequences (`Lender`) |
| `services/guide/src/tools/fetch-models.ts` | Fetching the pinned files |
| `services/guide/templates/guide.answer.v2.json` | Template version 2 |
| `services/guide/src/answer/guide.ts` | `answerSchema`, `fromCitedLines`, the passages given to the model, the off-question and incomplete rules (`missingFromAnswer`), lists quoted whole |
| `services/guide/src/guard/citations.ts` | The language and miscitation rules, list markers, late citations |
| `services/guide/src/retrieval/retriever.ts` | The fusion, and no vectors for Arabizi |
| `services/guide/src/corpus/store.ts` | Indexing again when vectors of the model in use are missing |
| `services/guide/src/eval/runs.ts` | `sample`: a fixed number of golden questions per language, the same ones every time |
| `services/guide/src/model.test.ts` | Model tests; the pinned models when `GUIDE_MODELS_DIR` is set |
| `.github/workflows/ci.yml` | Job `guide-model` |
