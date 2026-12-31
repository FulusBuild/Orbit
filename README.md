# ORBIT

**Your digital life. Your context. Your control.**

ORBIT is a user-controlled personal context platform. It helps people collect and organise useful information from their digital lives, then carry that context into compatible applications. Think of it like an SD card for personal context: the context belongs to the person, not to any one AI app. The current V1 builds the trusted context store and management experience; portable application connections are the long-term direction.

## What ORBIT does

- Import pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports.
- Suggest useful memories with links back to their source passages.
- Let people create memories themselves and confirm, edit or reject AI suggestions.
- Search memories using PostgreSQL full-text search.
- Export confirmed memories as Markdown or JSON.
- Delete memories, imports, sources, exports and accounts through explicit user controls.

ORBIT is designed for everyday users. People should not need to understand prompts, models, tags or knowledge-management systems to use it.

## Long-term vision: portable personal context

ORBIT's long-term purpose is to act as a portable container for a person's digital context. A user should be able to connect ORBIT to a compatible AI or productivity application, grant access to the context relevant to a task, work with it, and revoke that access. Applications should not become the owners or exclusive stores of the person's context. The future integration model must be interoperable, permissioned, auditable and designed to disclose exactly what context is shared. See [the portable context vision](docs/PORTABLE_CONTEXT_VISION.md).

This is a product direction, not a claim that application connectors, an API standard, OAuth or MCP are implemented today. V1 remains focused on creating, reviewing, managing, searching and exporting reliable context.

## Product and AI direction

Automated extraction uses an existing hosted AI provider through an ORBIT-owned, provider-neutral server-side adapter. ORBIT stores the user's memories in its own PostgreSQL database; the AI provider is used for processing, not as the memory store. Provider credentials remain server-side, external processing requires user disclosure and consent, and usage/cost limits guard the service.

We are not building or training an ORBIT-owned mini model for the current product. The local-model benchmark in `benchmarks/extraction/` is parked optional research, not a V1 milestone or release gate. Manual memory creation remains available when AI processing is unavailable.

## Current technical shape

- Web: Next.js and TypeScript.
- API: Fastify and TypeScript.
- Authentication: Better Auth with a dedicated PostgreSQL schema and SMTP email delivery.
- Data: PostgreSQL 17 with owner-scoped row-level security.
- Background work: pg-boss and a separately runnable worker.
- Files: private local storage adapter for development; production object-storage integration remains outstanding.
- Search: PostgreSQL full-text search and `pg_trgm` duplicate suggestions.

The app is a modular monolith, not a collection of microservices.

## Development status

ORBIT is actively under development. The production worker code path is wired to a private, bearer-authenticated parser service and fails closed when the service is not configured; development and tests may still use the local parser child. CI builds the dedicated non-root container, verifies its effective cgroup v2 limits, and exercises CPU throttling, PID exhaustion and memory OOM in disposable copies of the same image. It also verifies in-flight parser cancellation removes the request directory and that the active parser service and worker-side client remain healthy after the pressure probes. Worker-restart cleanup, bounded worker behavior when the parser fails under resource pressure, and the complete worker-to-real-sandbox success/timeout/unavailable lifecycle remain open. The latest branch-head CI run, #426, passed the full verification workflow, including provider retry, duplicate-delivery and in-flight cancellation/deletion regressions, account-deletion storage-failure recovery and duplicate-worker claim fencing. Backup-restore deletion reconciliation, an approved backup-retention policy, production object storage and first-use usability research remain open. A hosted AI provider has not been selected or configured.

The latest confirmed successful full CI run is ORBIT CI #426 on 31 December 2026 at branch head `1fd4c8e1100055b824363aecb8095a68cc4062d8` ([run](https://github.com/FulusBuild/Orbit/actions/runs/52936721316)). Its single `verify` job passed on a fresh disposable PostgreSQL 17 database. It passed migrations, RLS/grant and role checks, pooled tenant-context isolation, Better Auth schema verification, pg-boss migration/provisioning/runtime permissions, shared DB/AI/storage tests, API upload validation, authentication and two-user lifecycle E2E, isolated parser image/runtime and in-flight child-cancellation checks, effective cgroup and CPU/PID/memory-pressure probes, post-pressure parser/worker-client recovery, worker parser tests, and API/worker/web builds. CI #426 does not validate a separately deployed environment or implement the still-open backup/restore ledger. See [the task and verification record](docs/TASKS.md), [the parser sandbox contract](docs/PARSER_SANDBOX.md) and [development setup](docs/DEVELOPMENT.md). Do not treat this branch as production-ready.

## Getting started

Requirements: Node.js 22.16 or later, npm 10 or later, and PostgreSQL 17.

1. Install dependencies from the repository root:

   ```sh
   npm ci
   ```

2. Start a fresh, disposable PostgreSQL 17 database. Docker users can start the included service with:

   ```sh
   docker compose up -d
   ```

3. Copy `.env.example` to `.env`, configure the separate database roles and credentials, then apply the numbered migrations:

   ```sh
   DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/orbit npm run db
   ```

4. Complete the restricted Better Auth and pg-boss schema/queue setup, configure the web environment and start the API, worker and web app using the instructions in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

Do not use a production database for local setup or tests.

## Read in this order

1. [AGENTS.md](AGENTS.md): engineering rules and security boundaries.
2. [docs/DECISIONS.md](docs/DECISIONS.md): current binding technical decisions.
3. [docs/PRODUCT.md](docs/PRODUCT.md): product behavior and V1 scope.
4. [docs/PRODUCT_EXPERIENCE.md](docs/PRODUCT_EXPERIENCE.md): user journeys and interface principles.
5. [docs/PORTABLE_CONTEXT_VISION.md](docs/PORTABLE_CONTEXT_VISION.md): long-term portability and interoperability vision.
6. [docs/PORTABLE_CONTEXT_FORMAT.md](docs/PORTABLE_CONTEXT_FORMAT.md): versioned JSON exchange contract and compatibility rules.
7. [docs/CONNECT_PERMISSION_MODEL.md](docs/CONNECT_PERMISSION_MODEL.md): future connector permission and security design.
8. [docs/TASKS.md](docs/TASKS.md): delivery status, verification and remaining work.
9. [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): local setup and commands.
10. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): V1 architecture and long-term portable-context constraints.
