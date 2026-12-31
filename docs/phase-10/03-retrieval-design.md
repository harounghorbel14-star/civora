# 03 — Phase 10, work package 3: retrieval

| | |
|---|---|
| Date | 30 December 2026 |
| Work package | 3 of 13 ([00](00-phase-10-start-and-specification-audit.md) §5). Stacked on work package 2 ([02](02-corpus-design.md)) |
| Specification items | P10-D2 (hybrid retrieval, Arabic normalisation of P5-A3), the language and dialect detection of P10-D4, the corpus tools of P10-D7 (a staff search route) |
| Status | Built and tested on the 26 Phase 5 drafts (dev and test only, P10-DEC2). **No model is called**: there is no embedding model yet (work package 7), so retrieval runs on BM25 and the vector half is tested with a test double. **Not reviewed. Not accepted.** Every number below is PROPOSED (P10-PV6) until the golden sets tune it (work package 6) |

## 1. Pipeline

A question → **analysis** (language, terms, intents) → **BM25** over the corpus's terms, and the **nearest vectors**
when an embedding model is configured → **fusion** → **re-ranking** → procedures and passages, with a **confidence**.
Only what the environment may serve is searched: drafts in dev and test, published versions everywhere, never a
withdrawn source. The answer itself (citations, refusal, disclaimer) is work package 5.

## 2. Term analyser, version 2

Work package 2 indexed normalised words (v1). v2 adds **light stemming**, the same for the corpus and the questions
(`normalise.ts`, `stem`):

| Script | Rule | Example |
|---|---|---|
| Latin | A final `-s` or `-x` after four letters or more, not `-ss` | certificats → certificat, impôts → impot |
| Arabic | A leading و، ف، ب، ل، ك before five letters or more (a conjunction or preposition joined without the article) | لشهادة → شهادة |
| Arabic | Then a final ات، ون، ين before three letters or more | الشهادات → شهاد |
| Arabic | Then a final ه (taa marbuta after normalisation, or a pronoun) before three letters or more | شهادة → شهاد |

No dictionary: a rule that joins two unrelated words costs a little ranking; a missed plural costs a whole match.
Some question words (quel, quels, pourquoi, …) joined the stop words.

**Versioned.** Each source records the analyser it was indexed with (`guide.source.analyser`, migration
`1767571200000_guide-analyser.sql`). A reindex rebuilds the terms of a source indexed with another version, even when
its content has not changed. The normalisation itself is unchanged and still matches the directory's SQL function (the
work package 2 test).

## 3. The question

`retrieval/language.ts`, `retrieval/query.ts`, `retrieval/lexicon.ts`.

| Step | How | Notes |
|---|---|---|
| Language and dialect | Arabic script → Modern Standard Arabic, or **Derja** when a Tunisian marker word appears (كيفاش، قداش، نحب، باش، برشا، …). Latin script → **Arabizi** when digits sit inside words (n7eb, 9adech) or a Tunisian marker appears; otherwise French or English by function words | Rules, not a model. Recorded with a confidence; never a reason to refuse by itself |
| Answer language | Arabic passages for Arabic, Derja and Arabizi; French passages for French and English | The drafts have no English (doc 02 §4) |
| Own words | Normalised, stop words dropped, stemmed (weight 1) | |
| English | Each word also gives the French words the corpus uses (`EN_FR`, 0.8): tax → impôt, fiscal; bankruptcy → faillite | |
| Arabizi | Each word also gives the corpus's Arabic terms with the same **consonant skeleton** (0.7 / √n, at most 5) | §3.1 |
| Derja | A few Tunisian words give the corpus's words (`DERJA_MSA`, 0.8): ورقة → وثيقة، شهادة | |
| Intents | Words that ask about documents, fees, time, steps, conditions, the online service | They steer the re-ranking, never a decision |
| Request words | obtenir, apply, need, أحصل، na5ou, … are searched with a low weight (0.3) and not counted in the coverage | "How do I obtain X" is answered when X is found |

### 3.1 Arabizi through consonant skeletons

Writing Arabizi in Arabic letters would mean guessing its vowels. Instead, both sides are reduced to consonants. The
Arabizi word loses its vowels (3 → ع, 7 → ح, 9 → ق, 5 → خ, 2 → ء, ch → ش, …). The Arabic term loses ا، و، ي. A second
skeleton keeps و and ي as w and y, because they are consonants as often as vowels. A final Arabizi t may stand for ة
("7ojjet" for حجة). The candidates are terms that **exist in the corpus**; no word is invented.

| Arabizi | Skeleton | Corpus terms found |
|---|---|---|
| ta3rif | t3rf | تعريف |
| ma3rouf | m3rf | معرف |
| jbe2i | jb2 | جبائي |
| 7ojjet | 7jt → 7jh | حجة |
| wafet | wft → wf | وفا(ة) |
| ichtirak | Ctrk | اشتراك |
| i3ana | 3n | عين، اعان، عيني، اعوان، عنوان (ambiguous: BM25 weighs them) |

### 3.2 The word lists are PROPOSED (P10-PV5)

`lexicon.ts` holds Tunisian marker words, Arabizi and Derja function words, intent words, request words, an English to
French list for the corpus's vocabulary, and a few Tunisian to Modern Standard Arabic words. I wrote them from general
knowledge of the languages. They hold no fact about any procedure, only how people ask. **Native speakers review them**
with the golden sets (Q10-3).

## 4. Search

| Part | What | Value (PROPOSED, P10-PV6) |
|---|---|---|
| BM25 | Over `guide.chunk_term`; IDF and average length over the **served** chunks; weighted query terms | k1 = 1.2, b = 0.75; 50 candidates |
| Vectors | Cosine distance (pgvector `<=>`), **only vectors of the configured model and model checksum**; a zero vector is not searched | 50 candidates |
| Fusion | With vectors: each list scaled 0–1 (BM25 by its best score, similarities between the candidates' lowest and highest) and blended; no vectors for questions in Arabizi. Without: BM25 normalised by its best score. The result says which (`mode`: `bm25` or `hybrid`) | Vectors 0.5 (work package 7, [07](07-model-runtime-design.md) §4; this package had reciprocal rank fusion, k = 60, equal weights) |
| Re-ranking | Fused score + the share of the question's content words in the procedure's title + the asked section + the answer's language | + 0.5 × title, + 0.3 intent, + 0.1 language |
| Procedures | A procedure's score: its best passage + ½ × second + ¼ × third | 3 returned |
| Passages | The best passages across procedures; and every passage of the best procedure in the answer's language, in order (overview, time, online, steps, documents, conditions, fees by position): the material for a walkthrough (P10-F2) | 8 |
| Confidence | coverage × (0.6 + 0.4 × margin). Coverage: the share of the question's content words found in the best procedure. Margin: (first − second) / first | The refusal threshold is set in work package 5 and calibrated in work package 6 |

**Cross-encoder re-ranking** with a model is left to work package 7, with the model files.

**Fusion with a meaningless embedder.** The vector path is tested with a **test double**: terms hashed into 64
dimensions. It carries no meaning, yet in fusion it moved 1 of the 26 developer checks off its procedure ("What
documents do I need for a certificate of non-bankruptcy?" went to TN-JUS-004, a neighbour). Equal-weight fusion
trusts the vector list as much as BM25. Its weight must come from the real model's evaluation (work package 7), not
be assumed.

## 5. Developer checks (not a golden set)

26 questions, one or two per procedure family, in French, English, Modern Standard Arabic, Derja and Arabizi. They are
**my checks of the mechanism**, not the golden sets of work package 6, which native speakers review; **their results are
not accuracy** and not acceptance.

| Result (BM25, the 26 drafts) | |
|---|---|
| Right procedure first | 26 of 26 |
| A question outside the corpus ("quelle est la météo demain ?") | No procedure, confidence 0 |
| Lowest coverage | 0.667: Derja and Arabizi verbs that the corpus uses as nouns (نصرح against التصريح) |

Weaknesses seen, for work packages 5 and 6:
- **Fees.** Only six procedures have a fee passage. TN-SON-001 has none, so "how much does a water connection cost" finds the right procedure but no fee to quote. Work package 5 must say the fee is not recorded and give the office, never guess one.
- **English** depends on the word list. A word missing from it is not searched in French.
- **Ambiguous Arabizi skeletons** (i3ana) bring several candidates.
- **Derja verbs** do not meet the corpus's nouns. A short verb-to-noun list may help; the golden sets will show.

## 6. Staff search route

`POST /v1/admin/retrieval/search` `{question}` (1–1000 characters), for the operator's `guide-evaluator` or
`guide-editor`. It returns the analysis, the procedures, the passages with their official links, and the scores. It is
for the admin console and the evaluations; no model is called. Questions here are staff input; the redaction of
personal data before any model (P10-SEC2) belongs to the public API of work package 5, before retrieval, because an
embedding model is a model.

## 7. A test-infrastructure fault found and fixed

With a second PostgreSQL test file, the guide's suite **hung** in two runs out of three. Cause, reproduced on its own:
the role `civora_guide_app` belongs to the whole server, and the two files ran `ALTER ROLE … PASSWORD` at the same
moment. PostgreSQL rejected 196 of 240 such concurrent statements with "tuple concurrently updated". The setup then threw
before closing its admin connection, and that open connection kept the test process alive. The fix
(`db.test.helper.ts`) sets the role up under a transaction advisory lock and always closes the connection, so any error
fails at once. After the fix: 5 runs of 48 / 48 on the pinned image, 1 on pgvector 0.6.0, no database left behind.

## 8. Evidence

| Check | Result |
|---|---|
| Unit tests (analyser, language and dialect on 11 questions, skeletons, question analysis) and work package 2's | 30 / 30 |
| PostgreSQL tests: work package 2's 10, and retrieval's 8 (the 26 checks; outside the corpus; walkthrough order; drafts not served in staging, pilot or prod; a withdrawn source not served; reindex after an analyser change; hybrid with the test double; the search route's access and limits) | 18 / 18 |
| Whole suite | 48 / 48, five runs on `pgvector/pgvector:0.8.7-pg16` (the CI image), one on pgvector 0.6.0 |
| `pnpm arch:check`, cryptographic inventory | Pass |

None of this is acceptance.

## 9. Not done here

| What | Where |
|---|---|
| Embeddings from a real model; the fusion weight (both done in work package 7, [07](07-model-runtime-design.md) §4); a cross-encoder re-ranker (not done) | Work package 7 |
| Refusal threshold, citations, the answer | Work package 5 |
| Tuning every PROPOSED number on the golden sets | Work package 6 |
| Review of the word lists by native speakers | Q10-3 |
