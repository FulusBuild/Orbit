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

When deliberately configured, automated extraction uses a hosted AI provider through an ORBIT-owned, provider-neutral server-side adapter. A fresh local setup has no provider endpoint, key or model configured, so it makes no external model calls. ORBIT stores the user's memories in its own PostgreSQL database; an AI provider is used only for processing, not as the memory store. Provider credentials remain server-side, external processing requires user disclosure and consent, and usage/cost limits guard the service.

We are not building or training an ORBIT-owned mini model for the current product. The local-model benchmark in `benchmarks/extraction/` is parked optional research, not a V1 milestone or release gate. Manual memory creation remains available when AI processing is unavailable.

## Current technical shape

- Web: Next.js and TypeScript.
- API: Fastify and TypeScript.
- Authentication: Better Auth with a dedicated PostgreSQL schema, local console email capture for development and SMTP delivery when deployed.
- Data: PostgreSQL 17 with owner-scoped row-level security.
- Background work: pg-boss and a separately runnable worker.
- Files: private local filesystem storage by default for development/tests and an S3 production adapter with version-aware deletion; AWS buckets, KMS keys, IAM roles and deployment have not been provisioned.
- Search: PostgreSQL full-text search and `pg_trgm` duplicate suggestions.

The app is a modular monolith, not a collection of microservices.

## Development status

ORBIT is actively under development. The production worker code requires a private, bearer-authenticated parser service and fails closed when it is not configured; the production service deployment, private network and secret provisioning have not yet been completed. Development and tests may use the local parser child. CI builds the dedicated non-root container and verifies its authentication, filesystem/network boundaries, effective cgroup v2 limits, CPU/PID/memory-pressure behavior, cancellation cleanup and recovery. The worker-through-sandbox success, timeout and unavailable-service paths, worker restart/recovery, in-flight source deletion and AI-consent cancellation have also been exercised in CI. The current branch includes memory curation/provenance fixes and the versioned Portable Context Format V1 JSON snapshot contract; it does not implement third-party connectors, OAuth, MCP, portable-context import or live synchronization. Production deployment of the private parser service, live AWS S3/IAM/KMS validation, the separate-account Object Lock ledger bucket, fenced backup-restore runner and approved backup-retention policy, configured hosted AI provider and novice first-use usability research remain open. ORBIT is not production-ready.

The latest completed full 41-step verification was ORBIT CI #726 on 31 December 2026 at commit `f95db47464c02e76b8d78bb27966b259270ec8c6` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53045884366)); database/RLS/security checks, storage and package tests, parser sandbox verification, full lifecycle E2E with bounded teardown, worker parser-child tests, web build and CI resource cleanup all passed. ORBIT CI #729 passed all 41 workflow steps on code commit `16f9e0b2985ddce8dbd4f62efed377875dfd4705` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53046185361)), including the final restore-role `ListBucketVersions` scope and automated Terraform policy test, full lifecycle E2E and cleanup. CI runs on disposable infrastructure and does not prove production AWS configuration or backup-restore acceptance. CI runs on disposable infrastructure and does not prove production AWS configuration or backup-restore acceptance. Do not treat this branch as production-ready.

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
