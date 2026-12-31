# ORBIT

**Your digital life. Your context. Your control.**

ORBIT is a personal digital memory platform. It helps people bring in useful information from documents and conversations, review what matters, find it later and export it in formats they control.

## What ORBIT does

- Import pasted text, TXT, Markdown, text-based PDF, DOCX and JSON conversation exports.
- Suggest useful memories with links back to their source passages.
- Let people create memories themselves and confirm, edit or reject AI suggestions.
- Search memories using PostgreSQL full-text search.
- Export confirmed memories as Markdown or JSON.
- Delete memories, imports, sources, exports and accounts through explicit user controls.

ORBIT is designed for everyday users. People should not need to understand prompts, models, tags or knowledge-management systems to use it.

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

ORBIT is actively under development. The full disposable-CI suite now covers authentication, two-user memory ownership, import/upload validation and idempotency, source-purge recovery after worker restart, user-managed conflict reviews, confirmed-only exports and the core account-deletion path. The parser still runs as a restricted child process, not a full OS/container security boundary. Worker retry/provider/cancellation races, backup-restore deletion reconciliation, production object storage and first-use usability research remain open. A hosted AI provider has not been selected or configured.

The latest confirmed successful full CI run is ORBIT CI #353 on 31 December 2026 at commit `2ad4f5007a2e2656feb08b30b8bacabcb077064e`. It validates a disposable PostgreSQL 17 CI database only, not a separately deployed environment. See [the task and verification record](docs/TASKS.md) and [development setup](docs/DEVELOPMENT.md) for exact coverage and remaining release gates. Do not treat this branch as production-ready.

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
5. [docs/TASKS.md](docs/TASKS.md): delivery status, verification and remaining work.
6. [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): local setup and commands.
7. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): legacy architecture baseline; current decisions and product documents take precedence.
