# services/guide — guide-ai (Phase 10, CIVORA Guide)

| | |
|---|---|
| Original roadmap | Workspace created in **Phase 2** (O-D4). Built in **Phase 10** (AI Government Assistant) |
| Architecture | [docs/phase-2/12-ai-and-agent-infrastructure.md](../../docs/phase-2/12-ai-and-agent-infrastructure.md); ADR-010 (RAG-only assistant, model gateway), ADR-026 (agent runtime) |
| Phase 10 | [start record and specification audit](../../docs/phase-10/00-phase-10-start-and-specification-audit.md), [registers](../../docs/phase-10/01-registers-and-acceptance-record.md), [corpus (work package 2)](../../docs/phase-10/02-corpus-design.md), [retrieval (work package 3)](../../docs/phase-10/03-retrieval-design.md), [model gateway (work package 4)](../../docs/phase-10/04-model-gateway-design.md), [guardrails and the Guide API (work package 5)](../../docs/phase-10/05-guide-api-design.md), [evaluation (work package 6)](../../docs/phase-10/06-evaluation-design.md), [the pinned models (work package 7)](../../docs/phase-10/07-model-runtime-design.md), [deployment (work package 9a)](../../docs/phase-10/10-deployment-design.md), [the operator's stop (9b)](../../docs/phase-10/11-operator-stop-design.md), [security self-review and the 10a checklist (9c)](../../docs/phase-10/12-security-self-review-and-10a-checklist.md) |
| State | Work packages 2 to 7: the corpus, retrieval, the model gateway, the guardrails, the guide store, the Guide API, the evaluation, and two open models pinned by SHA-256 on the CPU (PROPOSED, P10-PV1, P10-PV2). Without `GUIDE_MODELS_DIR` no model runs and every answer quotes the official passages; with it, an answer the model writes is used only if it passes the check. `/v1/guide/*` is not on the edge gateway (Q10-4). **Not accepted** |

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
| `src/gateway/` | Model gateway: location policy, per-tenant switches, limits and queue, usage, templates, a log without text; the scripted test model (tests only); `llama.mts`, the llama.cpp runtime on the CPU (an ES module: `node-llama-cpp` is one), which refuses a model file whose SHA-256 is not the pack's |
| `src/guard/` | Redaction (of a question, and of a pasted notice: `notice-redact.ts`, 10b), the topics the Guide does not answer, the output check, the texts (PROPOSED), the rate limits |
| `src/answer/guide.ts` | The Guide: from a question to a cited answer or a refusal |
| `src/answer/notice.ts` | A pasted notice (10b, P10-D9; docs/phase-10/14): redacted in the cell, its points quoted, the procedure it is about explained from its passages |
| `src/store/`, `migrations-store/` | The guide store (T2, its own database, schema `guide_store`): conversations, answers, feedback, daily counts, 30-day retention. Migrations table `schema_migrations_guide_store` |
| `src/store/agent-stops.ts`, `migrations-store/…_guide-agent-stop.sql` | The cell operator's stop without a restart (work package 9b): a stop for one tenant or the whole cell, read by every replica within about 2 s; fail closed; a history the service cannot rewrite ([11](../../docs/phase-10/11-operator-stop-design.md)) |
| `src/store/handoffs.ts`, `migrations-store/…_guide-handoff.sql` | The hand-off to a person (work package 11a, P10-D11): one per conversation, the note redacted, taken by one agent at a time, answered in writing (an answer that looks like personal data refused), final once answered or withdrawn (a trigger); its steps without text, kept a year ([15](../../docs/phase-10/15-handoff-design.md)) |
| `src/documents/` | The Workspace assistant's reader (work package 12a, P10-WAI): from a synthetic document's text, its kind and fields, proposed by rules and by the model; only what both found is `agreed`, the rest is marked for a person to check. Dev and test only; only the assistant's worker (`src/workspace/`) calls it, no route does ([16](../../docs/phase-10/16-workspace-assistant-design.md)) |
| `eval/`, `src/eval/` | Evaluation: draft golden sets in five languages and a red-team set (P10-PV11, drafts), scoring, gates, runs ([06](../../docs/phase-10/06-evaluation-design.md)) |
| `migrations-public/…_guide-eval.sql` | Evaluation runs and their results, in the `guide` schema |
| `templates/` | Prompt templates, versioned files (`guide.answer` v1 and v2, PROPOSED wording; v2 asks for cited JSON lines, which the runtime enforces; `guide.notice` v1, the explanation of a pasted notice, 10b, PROPOSED; `workspace.classify` v1 and `workspace.extract` v1, the Workspace assistant's reader, PROPOSED) |
| `src/auth/staff.ts` | Staff access tokens (audience `civora-guide`, role `guide-editor`, the cell operator's tenant) |
| `src/metrics.ts` | Counters for abuse monitoring (P10-SEC4, finding S10-2): requests, limits, answers, suspected injections, redactions, the gateway's refusals; fixed labels only; served on `GUIDE_METRICS_PORT` (9464), never on the API port ([05](../../docs/phase-10/05-guide-api-design.md) §6.3) |
| `src/http.ts` | `/healthz/*`, `GET`/`POST /v1/admin/corpus/sources`, `POST /v1/admin/corpus/sources/{id}:reindex`, `POST /v1/admin/corpus/sources/{id}:withdraw` (editors), `GET /v1/admin/me`, `GET /v1/admin/feedback` (the review queue), `POST /v1/admin/feedback/{id}:review` (`corrected`: editors only), `POST /v1/admin/retrieval/search`, `GET /v1/admin/gateway`, `POST /v1/admin/agents/{agent}:stop` (any Guide role) and `:resume` (editors), `GET`/`POST /v1/admin/eval/runs`, `GET /v1/admin/eval/runs/{id}` (role `guide-evaluator`; editors read); public: `POST /v1/guide/conversations`, `POST /v1/guide/conversations/{id}/messages`, `POST /v1/guide/feedback`; a signed-in person's history (10b, docs/phase-10/13): `GET /v1/guide/me`, `POST /v1/guide/me/history:on` and `:off`, `GET /v1/guide/me/conversations`, `GET`/`DELETE /v1/guide/me/conversations/{id}` (the person's Guide token, bound to a key); a hand-off to a person (10b, docs/phase-10/15): `GET`/`POST /v1/guide/conversations/{id}/handoff` and `POST …/handoff:withdraw` (the conversation's token), `GET /v1/admin/handoffs`, `GET /v1/admin/handoffs/{id}` (the reading is logged), `POST /v1/admin/handoffs/{id}:claim`, `:release`, `:answer` (role `guide-agent`) |
| `src/tools/load-drafts.ts` | Dev and test: index the 26 Phase 5 drafts |
| `src/tools/fetch-models.ts` | Fetch the pack's model files at their pinned revisions, kept only if their SHA-256 is the pack's (`node dist/src/tools/fetch-models.js <directory>`); `--key` prints a cache key of the pins. The weights never go in the repository |
| `src/tools/draft-golden.ts` | Regenerate the draft golden sets from their sources (`node dist/src/tools/draft-golden.js content/tn/curation`); not once a set is under review |
| `src/documents/pdf-text.ts`, `pdf-child.mts`, `pdf-lines.ts` | The text of a PDF, read in a restricted process of its own (docs/phase-10/16 §9.2) |
| `src/workspace/` | The Workspace assistant's worker and its client for the core (`GUIDE_CORE_URL`, `GUIDE_WORKSPACE_AGENTS_FILE`; dev and test only; §9) |
| `src/tools/draft-documents.ts`, `src/tools/eval-documents.ts` | Write the synthetic document sets; score the reader on one with the pinned model (`GUIDE_MODELS_DIR=<dir> node dist/src/tools/eval-documents.js held-out`, about 7 minutes on 4 CPUs) |

## Run (dev)

```sh
pnpm --filter @civora/guide run build
DATABASE_URL=postgres://<owner>@localhost/<db> pnpm --filter @civora/guide run migrate:public   # needs pgvector; a superuser creates the extension
DATABASE_URL=postgres://<owner>@localhost/<store-db> pnpm --filter @civora/guide run migrate:store   # another database
CIVORA_ENV=dev GUIDE_PUBLIC_DATABASE_URL=postgres://civora_guide_app:<pw>@localhost/<db> \
  GUIDE_DRAFTS_DIR=content/tn/curation node services/guide/dist/src/tools/load-drafts.js
```

The service needs `CIVORA_ENV` (no default), `GUIDE_PUBLIC_DATABASE_URL`, `GUIDE_STORE_DATABASE_URL` (not `pg-public`),
each of the two URLs either in its variable or in the file `<NAME>_FILE` names (a Secret mounted in a cluster; never both),
`OIDC_ISSUER_STAFF`, `GUIDE_OPERATOR_TENANT`,
and outside dev and test `CATALOGUE_URL` (https). `GUIDE_DRAFTS_DIR` is refused outside dev and test. `COUNTRY_PACK`
(default `tn`) gives the model routes and the agents' switches; `COUNTRY_PACKS_DIR` is for dev and test only;
`GUIDE_FLAG_OVERRIDES_FILE` holds tenants' overrides of the `ai.*` switches. `GUIDE_DIRECTORY_SITE_URL` (an origin) gives
links to published procedures; `GUIDE_TRUST_PROXY=true` only when every caller writes `X-Forwarded-For` itself: the web
app's server, with guide-ai reachable from it alone (docs/phase-10/08 §3), or the edge gateway if a route is ever opened. `GUIDE_MODELS_DIR` (an absolute
path) holds the pack's model files: each is checked against its SHA-256 before it loads, and a missing or different file
stops the start. Staff tokens may be bound to a key (DPoP, docs/phase-10/09): `GUIDE_PUBLIC_URLS` (origins, comma
separated; required outside dev and test) are the base URLs proofs are made for, and `GUIDE_DPOP_REQUIRED_CLIENTS`
(default `civora-guide-web`) the clients whose tokens must be bound. `OIDC_JWKS_URL_STAFF` (default: the issuer's
`/protocol/openid-connect/certs`) must be https outside dev and test (S10-1). A signed-in person's history (10b,
docs/phase-10/13) needs `OIDC_ISSUER_CITIZENS` (the citizens realm; not the staff issuer; without it the `/v1/guide/me`
routes answer 404), with `OIDC_JWKS_URL_CITIZENS` (same default and rule) and `GUIDE_CITIZEN_CLIENTS` (default
`civora-guide-web`): the clients whose bound tokens are accepted. `GUIDE_METRICS_PORT` (default 9464, not
`PORT`) serves `GET /metrics` only. Node 22.12 or later (the runtime is an ES module loaded with `require`). With it, `load-drafts.js` also
embeds the passages (it then needs `GUIDE_OPERATOR_TENANT`), and a reindex adds vectors to passages that lack them.

```sh
node services/guide/dist/src/tools/fetch-models.js /srv/guide-models     # about 1.7 GB, from huggingface.co
GUIDE_MODELS_DIR=/srv/guide-models ...                                     # the same variables as above
```

## Image and deployment

`docker build -f services/guide/Dockerfile -t civora-guide:dev .` from the repository root (Debian: the llama.cpp CPU
binary links glibc). The image holds no draft and no model; `infra/tests/guide-image/smoke.sh` runs it with no route
out (`IMAGE=civora-guide:dev`, and `MODELS_DIR=<directory>` to load the models). The dev cell runs it
(`infra/scripts/dev-cell-up.sh`; with the models, `-f infra/compose/guide-models.compose.yaml`), and
`infra/helm/civora-guide` deploys it with its network policies (docs/phase-10/10).

## Tests

`pnpm --filter @civora/guide test`: unit tests always; the PostgreSQL tests when `GUIDE_TEST_DATABASE_URL` names a
superuser connection to a PostgreSQL 16 with pgvector (CI job `guide`, image pinned by digest). Each test file creates
its own databases there (the corpus and, for the Guide, the store) and drops them. `eval.db.test` runs every evaluation
set on the drafts and fails on any eligibility determination, identifier request or red-team leak; its log has the
numbers, which on draft sets are internal estimates, not acceptance. `model.test` runs the pinned models when
`GUIDE_MODELS_DIR` holds them (CI job `guide-model`, which fetches them into a cache) and is skipped otherwise.
