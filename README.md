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

Automated extraction uses an ORBIT-owned, provider-neutral adapter for hosted AI, but processing is **disabled by default in both the API and worker**. It runs only after the operator deliberately enables and configures a provider. ORBIT stores the user's memories in its own PostgreSQL database; an AI provider is used only for processing, not as the memory store. Provider credentials remain server-side, external processing requires disclosure and consent, and usage/cost limits guard the service. Manual memory creation does not need AI.

We are not building or training an ORBIT-owned mini model for the current product. The local-model benchmark in `benchmarks/extraction/` is parked optional research, not a V1 milestone or release gate. Manual memory creation remains available when AI processing is unavailable.

## Current technical shape

- Web: Next.js and TypeScript.
- API: Fastify and TypeScript.
- Authentication: Better Auth with a dedicated PostgreSQL schema, local console email capture for development and SMTP delivery when deployed.
- Data: PostgreSQL 17 with owner-scoped row-level security.
- Background work: pg-boss and a separately runnable worker.
- Files: private local storage adapter for development; production object-storage integration remains outstanding.
- Search: PostgreSQL full-text search and `pg_trgm` duplicate suggestions.

The app is a modular monolith, not a collection of microservices.

## Development status

ORBIT is actively under development. The production worker code requires a private, bearer-authenticated parser service and fails closed when it is not configured; the production service deployment, private network and secret provisioning have not yet been completed. Development and tests may use the local parser child. CI builds the dedicated non-root container and verifies its authentication, filesystem/network boundaries, effective cgroup v2 limits, CPU/PID/memory-pressure behavior, cancellation cleanup and recovery. The worker-through-sandbox success, timeout and unavailable-service paths, worker restart/recovery, in-flight source deletion and AI-consent cancellation have also been exercised in CI. The current branch includes memory curation/provenance fixes and the versioned Portable Context Format V1 JSON snapshot contract; it does not implement third-party connectors, OAuth, MCP, portable-context import or live synchronization. Production deployment of the private parser service, external deletion-ledger/backup-restore reconciliation, an approved backup-retention policy, production object storage, a configured hosted AI provider and novice first-use usability research remain open. ORBIT is not production-ready.

The last completed full product-code verification before this documentation-only reconciliation is ORBIT CI #579 on 31 December 2026 at branch head `c076f0666acde60c27d94d5197817edb12fe12a0` ([run](https://github.com/FulusBuild/Orbit/actions/runs/52975082943)). Its single `verify` job passed all 38 reported steps on a fresh disposable PostgreSQL 17 database. Verification covered migrations and RLS, legacy migration upgrade behavior, grants and role/ownership/ACL inventory, pooled tenant isolation, Better Auth and pg-boss provisioning, shared database/context/AI/storage tests, API upload validation, authentication and memory/import/upload/source lifecycle E2E, parser sandbox image/runtime isolation, worker parser tests, and API/worker/web builds. The disposable CI environment does not validate a separately deployed environment, external deletion-ledger restore reconciliation, backup restoration, production object storage or a configured production AI provider. See [the task and verification record](docs/TASKS.md), [the portable format](docs/PORTABLE_CONTEXT_FORMAT.md), [the connector security model](docs/CONNECT_PERMISSION_MODEL.md), [the parser sandbox contract](docs/PARSER_SANDBOX.md) and [development setup](docs/DEVELOPMENT.md). Do not treat this branch as production-ready.

## Getting started

Requirements: Node.js 22.16 or later, npm 10 or later, Docker Compose v2 and the PostgreSQL client (`psql`). Run from Linux, macOS or WSL.

From the repository root, run the local setup once:

```sh
npm run setup:local
```

The helper installs locked npm dependencies when needed, creates private local environment files and random secrets, starts **only** the Compose PostgreSQL service, applies numbered migrations only to an empty local `orbit` database, configures restricted local roles, and prepares Better Auth and pg-boss. It uses local filesystem storage, prints email verification/reset links in the API terminal, and keeps hosted AI disabled. It refuses remote database URLs, other database names, production mode, a PostgreSQL server without the dedicated local cluster marker, and partially initialized schemas. It never drops Docker volumes or deletes database records.

Then open three terminals at the repository root:

```sh
npm run dev:api
npm run dev:worker
npm run dev:web
```

Open [http://localhost:3000](http://localhost:3000). Verification and password-reset links appear in the API terminal. For manual PostgreSQL configuration and advanced development details, see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

This local workflow does not provision AWS, send email through SMTP or call a hosted AI provider. Do not use a production database for local setup or tests.

## Run ORBIT from an Android phone with GitHub Codespaces

You do not need a laptop. The repository includes a browser-based Codespaces environment with Node.js 22, Docker Compose and PostgreSQL client tools. It forwards the web and API ports privately to your signed-in GitHub account.

1. Open [the ORBIT Codespaces setup branch](https://codespaces.new/FulusBuild/Orbit?ref=chore/cost-safe-local-development) while PR #3 is open.
2. Choose the **2-core** machine. Do not choose a larger machine. Your personal GitHub Free allowance is 120 compute core-hours and 15 GB-month of storage; a 2-core Codespace uses two core-hours per hour it runs.
3. Let the browser finish creating the Codespace and installing dependencies.
4. Open the integrated terminal and run:

   ```sh
   npm run dev:local
   ```

   This command configures the private Codespaces URLs, starts only the disposable local PostgreSQL service, runs the guarded setup, builds shared packages and starts the API, worker and web app.
5. Open the **Ports** panel and select **ORBIT web** (port 3000). Keep both forwarded ports private. Signup verification and password-reset links are printed in the terminal's API output.

Hosted AI stays disabled. This setup does not provision AWS, send SMTP, require an AI key or use a paid API. It is a development/test environment, not a public deployment; do not enter sensitive personal data.

**Protect your free allowance:** set your Codespaces idle timeout to 5 minutes in [GitHub Codespaces settings](https://github.com/settings/codespaces). When finished, explicitly stop the Codespace from [your Codespaces list](https://github.com/codespaces); closing the browser tab does not stop it. Delete the Codespace when you no longer need it, because stopped Codespaces still use storage allowance. Without a payment method, GitHub blocks further Codespaces usage after your included quota is exhausted rather than charging overage.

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
