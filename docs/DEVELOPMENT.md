# ORBIT development setup

This guide describes the current development branch. It is not a statement that the system has passed production security review. ORBIT is still under active development.

## 1. Runtime requirements

- Node.js 22.16 or later.
- npm 10 or later.
- PostgreSQL 17.
- Docker Compose v2 and PostgreSQL client tools (`psql`) for the one-command local setup.
- Linux, macOS or WSL for the helper (the manual setup below can be adapted to a separately managed disposable PostgreSQL instance).

For the included local database, run `npm run setup:local` from the repository root. It creates `.env` and `apps/web/.env.local` with private file permissions, generates missing local secrets, installs dependencies when needed, starts only `docker compose up -d postgres`, and applies numbered migrations only to an empty local `orbit` database. It refuses remote database URLs, other database names, production mode, the wrong PostgreSQL cluster marker and partially initialized schemas. It does not remove Docker volumes or database records. Local setup uses filesystem storage, console auth email and `AI_PROCESSING_ENABLED=false`; it makes no AWS, SMTP or hosted AI calls.

After setup, open three separate terminals and run `npm run dev:api`, `npm run dev:worker` and `npm run dev:web`. Then open `http://localhost:3000`. Verification and password-reset links are printed in the API terminal. The manual steps below remain available for custom local PostgreSQL installations.

## 1.1 GitHub Codespaces from an Android phone

The repository includes a Codespaces development container for browser-based work without a laptop. It installs Node.js 22.16, Docker Compose and PostgreSQL client tools, and forwards ports 3000 and 4000 as private ports. It uses the repository's existing guarded local setup; no remote database is accepted.

While the Codespaces configuration is being reviewed in PR #3, create the environment from [the setup branch](https://codespaces.new/FulusBuild/Orbit?ref=chore/cost-safe-local-development). Choose a **2-core** machine. After the Codespace opens, run this once from the repository root:

```sh
npm run dev:local
```

The command chooses the correct local or Codespaces configuration, starts the disposable PostgreSQL service, builds shared packages and starts the API, worker and web app. Open the **Ports** panel and select the private **ORBIT web** port (3000). Verification and password-reset URLs appear in the API terminal output.

The web and API ports must remain private. Hosted AI stays disabled, email is captured in the terminal, storage remains local to the Codespace, and no AWS or paid API is provisioned.

For cost safety, choose the smallest 2-core machine, set a 5-minute idle timeout in [GitHub Codespaces settings](https://github.com/settings/codespaces), and explicitly stop the Codespace when you finish. Closing the browser tab does not stop it. Delete Codespaces you no longer need; stopped instances still consume storage allowance. A personal GitHub Free account includes 120 compute core-hours and 15 GB-month storage. If no payment method is on file, Codespaces is blocked after included usage is exhausted instead of billing overage.

Install workspace dependencies from the repository root:

```sh
npm ci
```

The root `package-lock.json` is committed, and CI uses `npm ci --no-audit --no-fund`.

## 2. Implemented product slices

The current branch contains:
- Next.js welcome and authentication screens, Better Auth email/password signup, sign-in, password reset and session integration.
- Manual memory creation, listing, full-text search, edit, confirm, reject and delete.
- Pasted-text and single-file imports for TXT, Markdown, text-based PDF, DOCX and JSON conversation exports.
- Private source storage, parser child, source passages, import history and progress states.
- Hosted-AI extraction adapter, structured-output/provenance validation, user consent, per-user limits, global usage controls and cost ceilings.
- Candidate review with source inspection and bulk confirm/reject.
- Confirmed-only Markdown/JSON exports, authenticated downloads and export purge flow.
- Password-confirmed account deletion queued for worker cleanup.
- Separate API and worker processes backed by PostgreSQL and pg-boss.

These are implementation statements, not claims that every flow has passed end-to-end verification.

## 3. Disposable database setup

Create a fresh database named `orbit`. Apply numbered migrations and the RLS test script with the administrator connection:

```sh
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/orbit npm run db
```

The command applies `db/migrations/*.sql` in numeric filename order and then runs `db/tests/rls.sql`. Do not use a production database for setup or tests.

## 4. Restricted PostgreSQL roles and schemas

The numbered migrations create the runtime roles without login. A database administrator must set unique LOGIN passwords for these runtime identities:

- `orbit_api`: API access to user-owned application data.
- `orbit_worker`: background work and owner-scoped processing.
- `orbit_auth`: Better Auth runtime access to the `authn` schema.
- `orbit_queue`: pg-boss runtime access only.
- `orbit_migrator`: controlled Better Auth and pg-boss schema migration.
- `orbit_owner`: owns application objects and remains NOLOGIN.

Do not give runtime roles SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE, schema ownership or migration rights. Keep `orbit_owner` NOLOGIN.

After setting the role credentials and configuring the root `.env`, run these steps with the corresponding restricted migration identity:

```sh
npm run auth:migrate
npm run queue:migrate
npm run queue:provision
```

The migration scripts use `orbit_migrator` and temporarily grant database-level CREATE only while the required schema migration runs, then revoke it. Inspect the scripts before adapting them to a database whose name is not `orbit`; the current cleanup commands explicitly reference that database name.

## 5. Environment configuration

Copy `.env.example` to the repository-root `.env` and `apps/web/.env.example` to `apps/web/.env.local`.

Configure separate connection strings:
- `DATABASE_URL`: administrator connection for numbered migrations and database setup only.
- `APP_DATABASE_URL`: `orbit_api` runtime connection.
- `AUTH_DATABASE_URL`: `orbit_auth` runtime connection.
- `WORKER_DATABASE_URL`: `orbit_worker` runtime connection.
- `QUEUE_DATABASE_URL`: `orbit_queue` runtime connection.
- `AUTH_MIGRATION_URL` and `QUEUE_MIGRATION_URL`: `orbit_migrator` connection for their named scripts.

Set a unique `AUTH_SECRET` of at least 32 characters, `AUTH_BASE_URL` and `WEB_ORIGIN`. In local development set `AUTH_EMAIL_MODE=console` and leave all `SMTP_*` values unset; verification and password-reset links are printed in the API terminal. For real outbound delivery, set `AUTH_EMAIL_MODE=smtp` and configure `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM`. Production requires SMTP. Never use the administrator or migration URL as an application runtime credential.

The API and worker use the same `ORBIT_STORAGE_DIR` for private source files and generated exports. Keep it outside public/static web directories and on persistent storage.

Set `NEXT_PUBLIC_API_URL=http://localhost:4000` in `apps/web/.env.local` for local web development.

## 6. Hosted AI configuration

No provider is selected or configured in the repository. Hosted extraction is disabled by default in both the API and worker and stays off until the operator explicitly sets `AI_PROCESSING_ENABLED=true` and supplies all provider settings. A provider configuration must include pricing and a global spend ceiling; zero token rates are permitted only for a provider plan that cannot incur charges. Verify quotas, billing controls and data-retention terms directly with the provider before enabling it.

Before enabling it, configure the following together in the root `.env`:
- `AI_API_BASE_URL`, `AI_API_KEY`, `AI_MODEL`.
- `AI_PROVIDER_NAME`, `AI_PROVIDER_PRIVACY_URL`, `AI_PROVIDER_DATA_TERMS_URL`.
- `AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS` and `AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS`.
- `AI_GLOBAL_MAX_DAILY_COST_MICROUSD`.

The provider must support the OpenAI Chat Completions JSON-object contract. Verify current pricing and data-retention terms directly with the selected provider before entering these values. The API key is server-side only and must never be committed or exposed to the browser. Users must see the provider disclosure before consenting to external processing.

There is no requirement to run a local model. Building or training an ORBIT-owned mini model is out of the current product scope. The files in `benchmarks/extraction/` are parked optional research, not a required milestone.

## 7. Run the applications

Run each process in a separate terminal from the repository root:

```sh
npm run dev:api
npm run dev:worker
npm run dev:web
```

The API listens on `http://127.0.0.1:4000`; the web application listens on `http://localhost:3000`.

## 8. Current API surface

Authentication:
- `/api/auth/*`: Better Auth signup, sign-in, email verification and password recovery.
- `GET /v1/me`: authenticated user details.
- `GET /v1/public-config`: safe public AI provider name, terms and availability only.

Memories:
- `GET /v1/memories?q=&status=&limit=`: owner-scoped search and listing with source provenance.
- `POST /v1/memories`: create a confirmed user-written memory.
- `PATCH /v1/memories/:id`: edit, confirm or reject.
- `POST /v1/memories/bulk`: confirm or reject up to 100 candidates.
- `DELETE /v1/memories/:id`: delete a memory and create its suppression tombstone.

Imports and sources:
- `POST /v1/imports/text`: paste text; explicit external-AI consent and idempotency key required.
- `POST /v1/imports/file`: upload one supported document; explicit consent and idempotency key required; 10 MiB maximum.
- `GET /v1/imports` and `GET /v1/imports/:id`: import history and processing status.
- `DELETE /v1/imports/:id`: delete an import and its associated source material/work.
- `GET /v1/sources/:id/passages/:passageId`: inspect a source passage.
- `DELETE /v1/sources/:id`: delete a source and suggestions supported only by it.
- `DELETE /v1/ai-processing-consent`: revoke consent and cancel queued work.
- Account deletion is initiated through Better Auth's password-confirmed delete-user flow and completed by a durable worker job.

Exports:
- `POST /v1/exports`: queue a confirmed-only Markdown or JSON export.
- `GET /v1/exports` and `GET /v1/exports/:id`: export history/status.
- `GET /v1/exports/:id/download`: authenticated private download.
- `DELETE /v1/exports/:id`: revoke and queue file purge.

## 9. Test and build commands

```sh
npm run test:db
npm run test:db:pool
npm run test:ai
npm run test:storage
npm run test:worker
npm run build:storage
npm run build:api
# Requires the disposable migrated PostgreSQL database and test environment described below.
node scripts/auth-e2e.mjs
npm run build:worker
npm run build:web
```

Database tests require migrations and restricted role grants to have been applied first. The Better Auth/API E2E harness is run by CI after `npm run build:api`; it requires `NODE_ENV=test`, the disposable administrator `DATABASE_URL`, restricted `APP_DATABASE_URL` and `AUTH_DATABASE_URL`, the test `AUTH_SECRET` and origins, and the SMTP variables. It starts a local SMTP capture server and the built API itself. It exercises signup, verification, login/logout, password recovery, session expiry/revocation, rate limits and two-user memory-route ownership. Never run it against production.

## 10. Verification status and release gates

The last completed full product-code verification before this documentation-only reconciliation is **ORBIT CI #579**, completed on 31 December 2026 for branch-head commit `c076f0666acde60c27d94d5197817edb12fe12a0` ([run](https://github.com/FulusBuild/Orbit/actions/runs/52975082943)). Its single `verify` job passed all 38 reported steps against a fresh disposable PostgreSQL 17 database. The run applied the numbered migrations and RLS tests, verified the legacy 001–017 to 018 upgrade, provisioned Better Auth and pg-boss with restricted identities, checked grants/role attributes/ownership/ACLs and pooled tenant isolation, ran the shared database/context/AI/storage tests, validated uploads, built the API/worker/web applications and parser sandbox, exercised parser sandbox runtime isolation, and passed the authentication, memory, import/upload, source and deletion lifecycle E2E suite.

The result is evidence about the disposable CI environment only. It does not prove that a separately deployed database has identical roles, memberships, ownership, grants, RLS policies or login attributes. Run the read-only security inventory against each deployment before accepting user data or enabling hosted AI. CI also does not provide an external deletion ledger, restore a backup, configure production object storage or conduct human usability research.

Still outstanding before beta/production:
- **Parser deployment:** deploy the isolated parser service on a private network, provision its bearer credential, require HTTPS/mTLS, and verify the effective filesystem/network/cgroup controls in the actual runtime. The image, worker adapter and CI lifecycle tests are implemented, but the production service is not deployed.
- **Deletion and restore safety:** implement the independent append-only deletion ledger, ledger-to-job reconciliation and fenced restore replay defined in [the account-deletion restore contract](ACCOUNT_DELETION_RESTORE.md), then test restore from pre-deletion backups and publish an approved backup-retention policy. Online deletion, purge-failure retry and duplicate-worker fencing have automated coverage; that is not backup/restore verification.
- **Production storage:** replace the development local-file adapter with private production object storage and verify owner-only access, object-version deletion and lifecycle recovery.
- **Hosted AI operations:** select and approve a provider; verify its current privacy, retention and pricing terms; configure the endpoint, provider identity, model token rates and global daily spend cap before enabling hosted processing. Until then hosted processing must remain disabled.
- **First-use validation:** conduct the moderated study in [the usability research plan](USABILITY_RESEARCH_PLAN.md) with people unfamiliar with ORBIT, including mobile and low-bandwidth evaluation. The API acceptance journey is automated, but there has been no browser-based novice usability study.

The V1 application has been integrated into `main`. ORBIT is not deployed or connected to production data, and the production release gates listed above remain open. Do not describe ORBIT as production-ready.
