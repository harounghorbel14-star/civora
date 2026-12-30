# 02 — Phase 10, work package 2: guide-ai's service and corpus

| | |
|---|---|
| Date | 30 December 2026 |
| Work package | 2 of 13 ([00](00-phase-10-start-and-specification-audit.md) §5) |
| Specification items | P10-A1 (separate `guide-ai` service), P10-A2 (pgvector in `pg-public`), P10-D1 (corpus pipeline), P10-DB1–DB3, P10-API3, the corpus part of P10-D7 (the admin console's screens come in work package 8) |
| Decisions applied | P10-DEC2: the 26 Phase 5 drafts, **dev and test only** |
| Status | Built and tested on synthetic configuration and public content. **Not reviewed. Not accepted.** No question is answered yet: retrieval (BM25 + vectors), the model gateway and the Guide API come in work packages 3–5 |

## 1. What this builds

1. `services/guide` becomes a service: plain `node:http`, `pg`, `jose`, `node-pg-migrate`, like the health bridge. It
   fails closed on its configuration: `CIVORA_ENV` with no default (as S7-15 asked of the bridge and P9-RW2(b) of the
   core), and dev-only settings refused elsewhere.
2. The `guide` schema on `pg-public`, tier T3 (DI-37): sources with their provenance, chunks, BM25 postings, embeddings.
3. The corpus pipeline: register a source, fetch it, check it, chunk it by step, index its terms, store it with a
   checksum; reindexing fetches again and changes nothing when the content has not changed.
4. Admin routes for the corpus (P10-API3), behind the staff realm.

## 2. Boundaries

| Rule | How it is held | Checked by |
|---|---|---|
| guide-ai is its own deployable (P10-A1, ADR-010) | It imports only `jose`, `pg`, `node-pg-migrate` and its own files; nothing depends on `@civora/guide` | `pnpm arch:check` rule 6 (new) |
| It never reads the directory's tables (ADR-001) | Published procedures come from the directory's **public API**: the page, its signed canonical content, the content keys. The service code may not name a directory table | Rule 6; the database test shows the guide's account is refused on the directory's schema |
| No conversation or feedback in `pg-public` (P10-A2) | The schema holds only official content and what is derived from it. Conversations and feedback (T2, DI-38) go to the guide store (work package 5) | The migration's header; review |
| It shares no code with the core | The directory's normalisation (P5-A3) and the content-signature check are written again in the guide | The database test compares the guide's normalisation with the directory's own SQL function, read from its migration |

## 3. Schema (`migrations-public/1767484800000_guide-corpus.sql`)

Migrations table `schema_migrations_guide`, so the guide's migrations and the core's (`schema_migrations_public`) never
mix. The account `civora_guide_app` (NOLOGIN by default, no BYPASSRLS) gets: `USAGE` on `guide`; `SELECT, UPDATE` on
`corpus_state`; `SELECT, INSERT, UPDATE` on `source` (no `DELETE`: a source is withdrawn, not erased); `SELECT, INSERT,
DELETE` on `chunk`, `chunk_term`, `embedding` (replaced at each reindex). It owns nothing and cannot create tables.

### 3.1 Provenance (Phase 0 §8.6, P10-DB1)

| §8.6 field | Column | From a draft | From a published version |
|---|---|---|---|
| Source URL | `official_sources[].url` (https only), `chunk.source_urls` | The sources each requirement cites | The page's sources |
| Publisher | `publisher`, `official_sources[].publisher` | The sources' publishers | The page's sources |
| Retrieval date | `retrieved_at` (fetched by the guide), `official_sources[].accessed_on` (read by the curator) | Both | Both |
| Legal effective date | `legal_effective_date` | **Empty**: no draft records one | **Empty**: the directory does not publish one. A gap for the content team (B-03); `jort_reference` is kept where the curator recorded it |
| Checksum | `checksum` (SHA-256, hex) | Of the draft's canonical JSON with the sources it cites | Of the **signed** canonical content (its digest must equal the page's `integrity.content_digest`) |
| Human reviewer | `human_reviewer` | **Must be empty** (constraint `draft_only_dev_test`): no one has reviewed a draft | **Required** (`published_is_reviewed`): the reference of the directory's four-eyes approval of that version. The directory does not publish the approvers' names, so the guide records the approval, not a person |
| Licence status | `licence_status` | Manual curation from public pages, each fact cited, no bulk copy (X-04); unreviewed, dev and test only | Published after four-eyes approval with the approver's attestation (Phase 5 [doc 12](../phase-5/12-review-team-workflow.md)) |

### 3.2 The draft gate (P10-DEC2), in four places

| Layer | What it refuses |
|---|---|
| Configuration (`config.ts`) | `GUIDE_DRAFTS_DIR` when `CIVORA_ENV` is not `dev` or `test`: the service does not start |
| Loader (`drafts.ts`) | Reading any draft file outside dev and test, before opening a file |
| Pipeline (`pipeline.ts`) | Registering or reindexing a draft outside dev and test, whatever it was built with |
| Database (constraints) | A draft row that is served anywhere but dev and test, has a reviewer, or names a version (`draft_only_dev_test`, `draft_is_unreviewed`); a published row without its version and approval (`published_is_reviewed`) |

The database cannot know the environment it runs in; `served_in = 'dev-test'` marks a draft so that retrieval (work
package 3) can filter on it in every query.

## 4. Content and chunking

A procedure is checked before anything is written; one that fails is refused whole, never indexed in part. Checks:
code and slug patterns, dates, https links, every requirement citing at least one source that the procedure lists, one
position per kind.

Chunks (P10-DB2), per language present: an overview (title, summary, institution; cites all the procedure's sources),
the processing time, the online service, and **one chunk per requirement** (step, document, condition, fee) citing that
requirement's own sources. What is indexed is the passage with the procedure's title before it, so that a step is found
by its procedure; what is shown and cited is the passage alone.

The 26 drafts give **520 chunks** (260 Arabic, 260 French): 52 overviews, 144 steps, 160 documents, 110 conditions,
12 fees, 40 processing times, 2 online services. The longest passage is 570 characters; a chunk cites 1 to 3 pages.
English: none of the drafts has English text, so English questions will need translation or an English corpus
(work package 3 records the choice; the golden sets of work package 6 will show the effect).

## 5. Terms (BM25 postings) and normalisation

`guide.chunk_term` holds each chunk's normalised terms and their frequencies (7,632 postings, 2,220 distinct
language-and-term pairs for the drafts); `chunk.length` is the chunk's term count. The BM25 scoring itself, its
parameters and the vector half are work package 3.

Normalisation is the directory's (P5-A3): lower case; Arabic diacritics and tatweel removed; alef forms, taa marbuta and
alef maqsura folded; French accents folded; the article and its joined prefixes (وال، بال، كال، فال، لل، ال) removed
before two or more letters. The database test runs the directory's own SQL function on eight samples (Arabic with
diacritics, tatweel and prefixes, French with accents and punctuation) and requires the same output. Terms then drop
stop words (French, English, Arabic) and one-letter words except digits.

## 6. Embeddings (P10-DB3)

`guide.embedding` stores a vector per chunk with the model's name and its file's SHA-256. The column has no fixed
dimension because the model is still PROPOSED (P10-PV2) and its files cannot be read from this environment (work
package 7). The pipeline takes an embedder when one is configured; none is configured yet, so the drafts have **no
embeddings**. The corpus is small (520 chunks), so an exact search needs no vector index; one can be added when the
dimension is fixed.

pgvector is not a trusted extension: a superuser creates it (the migration does, as the `pg-public` owner in the dev
cell). A managed PostgreSQL must allow the extension; that is a deployment question for work package 9.

## 7. Admin routes (P10-API3)

| Route | Role | Answers |
|---|---|---|
| `GET /v1/admin/corpus/sources` | `guide-editor` | The corpus version and every source with its provenance state and chunk count |
| `POST /v1/admin/corpus/sources` `{kind, code}` | `guide-editor` | 201 when the corpus changed, 200 when the content was already indexed unchanged; 400 for any other body; 422 when the content is refused (unknown draft, failed check, bad signature); 403 for a draft outside dev and test; 503 when the directory does not answer |
| `POST /v1/admin/corpus/sources/{id}:reindex` | `guide-editor` | 200, with `changed`; 404 for an unknown source |
| `GET /healthz/live`, `/healthz/ready` | none | Ready when the corpus table answers |

Tokens: staff realm only (issuer checked before the signature), audience `civora-guide`, `typ` Bearer, a tenant id,
the role, and the cell operator's tenant (`GUIDE_OPERATOR_TENANT`): a ministry's staff cannot change the corpus. Errors
are RFC 9457 problem details with fixed texts; no input is echoed; responses are `no-store`. Logs hold the route, the
status, a request id and the duration, never a body or a token.

**Four-eyes (P10-API3).** The audit asks for four-eyes for a source served to the public "as in Phase 5". This work
package relies on the directory's: the guide accepts a public source only as a version whose content is signed, and
the directory signs only after its four-eyes approval with the approver's attestation. Registering that version in the
guide is one editor's act; it adds no content. **For review**: whether a second approval in the guide is wanted as
well (nothing is served to the public before the edge-route decision, Q10-4, in any case).

## 8. Corpus version

`guide.corpus_state.version` rises by one with every change to the corpus, in the same transaction; each source records
the version it was indexed at. Answers and evaluation runs will record it (P10-T3, P10-DB4). Indexing the 26 drafts
gives version 26; running it again leaves it at 26.

## 9. Evidence

| Check | Result |
|---|---|
| Unit tests (configuration, normalisation, drafts gate, chunking, content checks, signature) | 11 / 11 |
| PostgreSQL tests (migration, grants, the 26 drafts, constraints, embeddings, admin routes, reindex after a change, the gate) | 10 / 10, on PostgreSQL 16 with pgvector 0.6.0 (local packages) and on the image CI pins, `pgvector/pgvector:0.8.7-pg16` by digest (PostgreSQL 16.16) |
| `pnpm arch:check` | Passes, with rule 6 |
| Cryptographic inventory | Up to date with guide-ai's uses (SHA-256; ES256, RS256, PS256 verification only; request ids) |
| CI | New job `guide-ai corpus (PostgreSQL 16 + pgvector)`; the main job runs the guide's unit tests (its PostgreSQL has no pgvector, so the database tests have their own variable, `GUIDE_TEST_DATABASE_URL`, and the CI job makes a skip a failure) |

None of this is acceptance.

## 10. Not done here

| What | Where |
|---|---|
| Retrieval, re-ranking, the vector half | Work package 3 |
| The guide in the dev cell's compose file, its role created by the `pg-public` init script, pgvector in `pg-public` (its image has none), a Helm chart | Work package 9 |
| The guide's OpenAPI description | Work package 5, with the public API |
| Corpus screens in the Workspace | Work package 8 |
| A legal effective date per procedure | The content team (B-03); not in the Phase 5 material |
| Withdrawing a source | With the admin console (work package 8); the column and the grants are ready |
