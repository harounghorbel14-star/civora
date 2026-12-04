# apps/workspace — CIVORA Workspace staff console (pointer)

| | |
|---|---|
| Original roadmap | Workspace created in **Phase 2** (O-D4). Built in **Phase 6** (Workspace v1). Workspace RF requirements FR-60–FR-66 (PRD 1.1) land here and in `services/core/src/modules/cases` |
| Design reference | [design/prototype/workspace-rf.html](../../design/prototype/workspace-rf.html) (Phase 1 prototype, synthetic data) |
| Stack (D7) | Next.js + React, TypeScript; `@civora/i18n` |

## Where Workspace v1 lives

Phase 6 weeks 7–8 built Workspace v1 as a **deployment mode of the web app**: [`apps/web`](../web) with
`APP_MODE=workspace`. The decision and its reasons are in [docs/phase-6/07](../../docs/phase-6/07-workspace-dashboards-and-citizen-requests.md) §2.
In short, the staff console reuses the backend-for-frontend that was already reviewed: tokens stay on the server, every
call to the core carries a DPoP proof, the client authenticates with `private_key_jwt` and PAR, and the same strict
Content Security Policy applies. Each deployment still has its own origin, realm, client, key and session cookie.

This folder holds no code. It is kept so that the roadmap's path (O-D4) still points somewhere.

## What is not here yet

The **Workspace RF** requirements FR-60–FR-66 (bank complaints under BCT Circular 2022-08: the case type with its
out-of-scope reasons, the 15-working-day ceiling, the Annex 1 data set, the internal-control chapter, the audit pack,
the ROGS760 statement) are **not built**. The Phase 6 engine could carry them as a case type in a country pack, but the
rule pack, the data set and the regulatory exports do not exist. They stay open with P1-D3 (the first product), which
the Phase 1 day-90 gate decides.
