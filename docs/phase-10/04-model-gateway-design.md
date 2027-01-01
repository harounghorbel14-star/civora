# 04 — Phase 10, work package 4: the model gateway

| | |
|---|---|
| Date | 30 December 2026 |
| Work package | 4 of 13 ([00](00-phase-10-start-and-specification-audit.md) §5). Stacked on work package 3 ([03](03-retrieval-design.md)) |
| Specification items | P10-D3 and P10-A3 (gateway, location policy, quotas, cost accounting, pinned models and templates, logs without personal data), P10-SEC5 (no personal data abroad), the ADR-026 kill switch; part of P10-SEC3 (limits at the service) and P10-SEC4 (metadata-only logs) |
| Status | Built and tested with the **scripted test model**. **No real model runs yet**: the Tunisian pack has no model route, and the llama.cpp runtime comes with the pinned model files (work package 7). Every number and the template's wording are **PROPOSED**. **Not reviewed. Not accepted** |

## 1. What it is

Every model call of every agent goes through one object, `Gateway` (`services/guide/src/gateway/`). For each call it checks, in order:

1. **The agent's switch for the tenant.** The switch is `ai.<agent>.enabled`; a switch that cannot be read counts as off.
2. **The location policy.** It looks at the data in the prompt and returns the routes allowed, nearest first.
3. **A loaded model.** It takes the first allowed route whose model is loaded.
4. **The tenant's quota.** Requests per minute and tokens per day.
5. **A place at the model.** A few calls run at a time, a few more wait, and the rest are refused at once.
6. **A deadline.** It also stops when the caller cancels.
7. **The answer's shape.** A text answer must not be empty, an embedding must have the stated size and only finite numbers, and token counts must be sensible.

Then it counts the usage and writes one log line. **What the model says is not the gateway's concern:** citations, forbidden topics, refusal and the disclaimer are the guardrails of work package 5. Those guardrails check the output in code and do not rely on the model obeying the prompt.

A refusal is a `GatewayRefused` that carries a reason. The reasons are `disabled`, `forbidden-data`, `redaction-missing`, `no-route`, `runtime-unavailable`, `quota`, `busy`, `timeout` and `model-error`. The Guide API (work package 5) turns each refusal into an honest "I cannot answer now" plus the official links, never into a guess.

## 2. Routes come from the country pack

The country pack now has an optional `ai.routes` list (schema `country-pack.schema.json`, type `ModelRoute`). Each route gives:

| Field | Meaning |
|---|---|
| `task` | `generate` or `embed` |
| `location` | `cell` (the CIVORA cell itself), `in-country` (another host in the country) or `foreign` |
| `runtime` | `llama-cpp` only. The scripted test model cannot be named in a pack |
| `model` | The model's name, the file (`*.gguf`, with no path), its **SHA-256**, its licence, its card, and `proposed` or `accepted` |
| `settings` | Context size, maximum tokens, temperature, seed, and the dimensions for an embedding model |
| `approval` | Who approved a foreign route, when, and the reference |

**Checks the pack loader makes** (`checkAi` in `packages/country-packs/src/index.ts`). A pack that fails one does not load, so no service can start on it:

| Rule | Source |
|---|---|
| A foreign route needs a recorded approval, in any pack | D10; ADR-010 ("only if the contracting institution approves") |
| A pilot or production pack takes only models whose licence was accepted | Q10-8 |
| In a pilot or production pack, every `ai.<agent>.enabled` is off by default. A tenant turns its agent on | ADR-026 ("locked off by default in pilot packs") |
| An embedding route states its dimensions; route ids are unique; no unknown field (for example, no URL of an outside service) | Schema |

**The Tunisian pack:**
- `ai.routes` is `[]`: there is no model route yet (work package 7 adds the pinned files), and **no foreign route at all** (P10-SEC5, tested).
- `ai.guide.enabled` is on: it is a synthetic development pack, and outside dev and test the corpus serves nothing anyway (P10-DEC2).
- `ai.guide.foreign-routes` is off. `ai.workspace-assistant.enabled` is off. It stays off with work package 12, part a ([16](16-workspace-assistant-design.md)): a tenant's override turns it on.
- The pack's digest changed (`a7cfecf9…`); its version is unchanged, as with the case types in Phase 6.

## 3. The location policy

`policy.ts`, from Phase 2 doc 12 §12.3. The caller states what the prompt carries:

| Data class | What | Routes allowed |
|---|---|---|
| `corpus` | Public content only, no one's words (indexing the T3 corpus) | Cell, then in-country. Foreign only with the tenant's `ai.<agent>.foreign-routes` on **and** a recorded approval |
| `query` | A person's question | **Only after redaction** (`redaction.applied`), **even for an embedding model** (otherwise `redaction-missing`). Foreign only if the redactor **found nothing**, the flag is on and the route is approved |
| `personal` | Personal data, such as a Workspace document | Cell or in-country, **never foreign** |
| `health` | T0 health data | **None**, whatever the pack says (`forbidden-data`) |

The redactor itself (P10-SEC2) is work package 5. The gateway takes its report: whether it ran, and how many of each kind it replaced.

## 4. The switches (kill switch)

- The pack gives each flag's default.
- A tenant's overrides come from a file the operator controls (`GUIDE_FLAG_OVERRIDES_FILE`, JSON `{ tenant: { flag: value } }`). The file may set only `ai.*` flags, only flags the pack declares, and only with the pack's type. It is evaluated with OpenFeature through `@civora/feature-flags`, like the core's flags.
- Turning a tenant's agent off takes a change to that file and a restart. Turning it off **without** a restart, from the admin console, is work package 9. It was built in part b ([11](11-operator-stop-design.md)): a stop for one tenant or the whole cell, held in the guide store, read by every replica within about 2 s. It only turns an agent off.

## 5. Limits, queue and usage (PROPOSED, P10-PV7)

| Limit | Value | Why |
|---|---|---|
| Requests per tenant per minute | 60 | |
| Tokens per tenant per day | 200,000 | Cost accounting in tokens: a CPU model has no price per call |
| Calls at the model at once | 2 | A small model on CPU serves only a few calls at a time |
| Calls waiting | 8, for at most 15 s | Beyond that, `busy` at once: no pile-up |
| Deadline per call | 60 s | |

- **Usage** is counted per day, tenant, route and task: calls, refusals, tokens in and out, time. Refusals made before any route was chosen are counted too, under route `-`.
- The counts live **in the process's memory**. Each replica counts its own, and a restart resets them. Keeping them is a job for the guide store (work package 5) or the metrics of work package 8.

## 6. Prompt templates (versioned configuration)

- Templates are files under `services/guide/templates/`, named `<id>.v<version>.json`.
- They are loaded once at start. A template whose name, version, placeholders or declared variables disagree stops the start.
- Each call records the template's id, version and **SHA-256**. With the model file's SHA-256 and the settings (temperature 0, a fixed seed), this pins what answered (P10-DEC1).
- **Values are data** (P10-SEC1). The answer template puts the question and the passages between markers (`[[QUESTION]]`, `[[PASSAGES]]`). Any marker inside a value is broken up (`[[` becomes `[ [`), so a passage or a question cannot close its block and pass as instructions (tested).
- **`guide.answer` v1** (P10-PV8, PROPOSED) says the assistant:
  - is software, not a civil servant, and does not speak for any institution;
  - answers only from the passages and cites each fact by passage id;
  - says "I do not know" and points to the office when the passages do not answer;
  - never decides eligibility or promises an outcome;
  - never asks for an identity number.
  
  Counsel and the content team review this wording. The checks are in code (work package 5).

## 7. The log (no personal data)

One JSON line per call, `msg: "model gateway"`:
- request id, tenant, agent, task, data class, outcome, refusal reason;
- route, location, the model's SHA-256, the template id and version;
- the redactor's **counts** by kind, tokens, time;
- **keyed hashes** of the prompt and of the output: HMAC-SHA-256 with a key that is random per process and never stored. Equal texts can be matched (repeats, floods), but a hash cannot be reversed by trying likely questions.

**No text**: the question, the passages and the answer are not in it (tested with a question that holds a synthetic identity number and phone number).

## 8. The scripted test model

`ScriptedModel` replies from a script (if the prompt contains X, reply Y). Unit and contract tests use it.
- It refuses to be built outside `CIVORA_ENV=test`.
- A pack cannot name it: the schema knows only `llama-cpp`.
- It measures nothing about a real model. The real model's behaviour is measured by evaluation runs (work packages 6 and 7).

## 9. Wiring

- `main.ts` loads the pack (`COUNTRY_PACK`, default `tn`; `COUNTRY_PACKS_DIR` in dev and test only, as in the core) and the overrides. It builds the gateway with **no adapter**: there is no runtime until work package 7, so every model call is refused as `runtime-unavailable`.
- When an embedding model is loaded, the corpus pipeline embeds passages through the gateway as `corpus` data under the operator's tenant.
- Embedding a question waits for the redactor (work package 5).
- `GET /v1/admin/gateway` is for the operator's `guide-evaluator` or `guide-editor`. It returns the routes (with whether each model is loaded), the templates and their digests, the limits, the operator's switches and the usage of the last two days.
- guide-ai may now import `@civora/country-packs` and `@civora/feature-flags` (module-boundary rule 6). Both are read-only here.

## 10. Evidence

| Check | Result |
|---|---|
| Pack tests (`packages/country-packs`), 5 of them new: the Tunisian pack has no foreign route, a foreign route without approval is refused, only pinned models, no scripted runtime and no unknown field, and a pilot pack has its switches off and only accepted licences | 26 / 26 |
| Gateway unit tests: the policy matrix, per-tenant switches from the real pack with an override, a switch that cannot be read, nearest loaded route, the log holds no text, quotas per tenant and per day, concurrency and queue, a wait that is too long, the deadline, the caller's cancellation, a failing model, answers out of shape, embeddings by data class and size, scripted model in tests only, templates | 18 / 18 |
| Whole guide suite, with the gateway route (401, 403, 405, 200) | 67 / 67, twice on `pgvector/pgvector:0.8.7-pg16` (the CI image) and once on 0.6.0 |
| Feature-flag tests | 2 / 2 |
| `pnpm arch:check`, cryptographic inventory (4 new uses: HMAC-SHA-256 and its key, template digests, request ids) | Pass |

None of this is acceptance.

## 11. Not done here

| What | Where |
|---|---|
| The llama.cpp runtime, the pinned model files, their checksum check at load, and their licences | Work package 7 (needs access to the model files; Q10-8) |
| The redactor, the Guide API, the guardrails on the output, and keeping usage | Work package 5 |
| An operator stop without a restart; usage in the admin console | Work package 9 (the stop: part b, [11](11-operator-stop-design.md)) |
| Usage as metrics, and alerts | Work package 8 |
| Limits at the edge gateway (APISIX) for `/v1/guide/*`, which needs a route there (Q10-4) | Work package 8, with the founder's approval |
