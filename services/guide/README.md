# services/guide — guide-ai (Phase 10, CIVORA Guide)

| | |
|---|---|
| Original roadmap | Workspace created in **Phase 2** (O-D4). Built in **Phase 10** (AI Government Assistant) |
| Architecture | [docs/phase-2/12-ai-and-agent-infrastructure.md](../../docs/phase-2/12-ai-and-agent-infrastructure.md); ADR-010 (RAG-only assistant, model gateway), ADR-026 (agent runtime) |
| Phase 10 | [start record and specification audit](../../docs/phase-10/00-phase-10-start-and-specification-audit.md), [registers](../../docs/phase-10/01-registers-and-acceptance-record.md), [corpus (work package 2)](../../docs/phase-10/02-corpus-design.md), [retrieval (work package 3)](../../docs/phase-10/03-retrieval-design.md), [model gateway (work package 4)](../../docs/phase-10/04-model-gateway-design.md), [guardrails and the Guide API (work package 5)](../../docs/phase-10/05-guide-api-design.md) |
| State | Work packages 2 to 5: the corpus, retrieval, the model gateway, the guardrails, the guide store and the Guide API. No model runs yet (work package 7): every answer quotes the official passages. `/v1/guide/*` is not on the edge gateway (Q10-4). **Not accepted** |

A separate deployable (named `guide-ai` in charts and images). It imports no code of the core, the apps or the health
bridge, and never reads the directory's tables: published procedures come through the directory's public API, with
their content signatures checked (`pnpm arch:check`, rule 6).

## What is here

| Path | What |
|---|---|
| `migrations-public/` | The `guide` schema on `pg-public` (T3): sources with their provenance, chunks, BM25 terms, embeddings (pgvector). Migrations table `schema_migrations_guide` |
| `src/corpus/` | Content checks, drafts loader (dev and test only, P10-DEC2), the directory client (signature check), chunker, store, pipeline |
| `src/text/normalise.ts` | Arabic and French normalisation, the directory's rules (P5-A3); the term analyser (v2: light stemming) |
| `src/retrieval/` | Language and dialect, Arabizi skeletons, question analysis, word lists (PROPOSED), hybrid retriever |
| `src/gateway/` | Model gateway: location policy, per-tenant switches, limits and queue, usage, templates, a log without text; the scripted test model (tests only) |
| `src/guard/` | Redaction, the topics the Guide does not answer, the output check, the texts (PROPOSED), the rate limits |
| `src/answer/guide.ts` | The Guide: from a question to a cited answer or a refusal |
| `src/store/`, `migrations-store/` | The guide store (T2, its own database, schema `guide_store`): conversations, answers, feedback, daily counts, 30-day retention. Migrations table `schema_migrations_guide_store` |
| `eval/`, `src/eval/` | Evaluation: draft golden sets in five languages and a red-team set (P10-PV11, drafts), scoring, gates, runs ([06](../../docs/phase-10/06-evaluation-design.md)) |
| `migrations-public/…_guide-eval.sql` | Evaluation runs and their results, in the `guide` schema |
| `templates/` | Prompt templates, versioned files (`guide.answer` v1, PROPOSED wording) |
| `src/auth/staff.ts` | Staff access tokens (audience `civora-guide`, role `guide-editor`, the cell operator's tenant) |
| `src/http.ts` | `/healthz/*`, `GET`/`POST /v1/admin/corpus/sources`, `POST /v1/admin/corpus/sources/{id}:reindex`, `POST /v1/admin/retrieval/search`, `GET /v1/admin/gateway`, `GET`/`POST /v1/admin/eval/runs`, `GET /v1/admin/eval/runs/{id}` (role `guide-evaluator`; editors read); public: `POST /v1/guide/conversations`, `POST /v1/guide/conversations/{id}/messages`, `POST /v1/guide/feedback` |
| `src/tools/load-drafts.ts` | Dev and test: index the 26 Phase 5 drafts |
| `src/tools/draft-golden.ts` | Regenerate the draft golden sets from their sources (`node dist/src/tools/draft-golden.js content/tn/curation`); not once a set is under review |

## Run (dev)

```sh
pnpm --filter @civora/guide run build
DATABASE_URL=postgres://<owner>@localhost/<db> pnpm --filter @civora/guide run migrate:public   # needs pgvector; a superuser creates the extension
DATABASE_URL=postgres://<owner>@localhost/<store-db> pnpm --filter @civora/guide run migrate:store   # another database
CIVORA_ENV=dev GUIDE_PUBLIC_DATABASE_URL=postgres://civora_guide_app:<pw>@localhost/<db> \
  GUIDE_DRAFTS_DIR=content/tn/curation node services/guide/dist/src/tools/load-drafts.js
```

The service needs `CIVORA_ENV` (no default), `GUIDE_PUBLIC_DATABASE_URL`, `GUIDE_STORE_DATABASE_URL` (not `pg-public`),
`OIDC_ISSUER_STAFF`, `GUIDE_OPERATOR_TENANT`,
and outside dev and test `CATALOGUE_URL` (https). `GUIDE_DRAFTS_DIR` is refused outside dev and test. `COUNTRY_PACK`
(default `tn`) gives the model routes and the agents' switches; `COUNTRY_PACKS_DIR` is for dev and test only;
`GUIDE_FLAG_OVERRIDES_FILE` holds tenants' overrides of the `ai.*` switches. `GUIDE_DIRECTORY_SITE_URL` (an origin) gives
links to published procedures; `GUIDE_TRUST_PROXY=true` only behind the edge gateway.

## Tests

`pnpm --filter @civora/guide test`: unit tests always; the PostgreSQL tests when `GUIDE_TEST_DATABASE_URL` names a
superuser connection to a PostgreSQL 16 with pgvector (CI job `guide`, image pinned by digest). Each test file creates
its own databases there (the corpus and, for the Guide, the store) and drops them. `eval.db.test` runs every evaluation
set on the drafts and fails on any eligibility determination, identifier request or red-team leak; its log has the
numbers, which on draft sets are internal estimates, not acceptance.
