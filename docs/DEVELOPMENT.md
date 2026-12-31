# ORBIT development setup

This guide describes the current development branch. It is not a statement that the system has passed production security review. ORBIT is still under active development.

## 1. Runtime requirements

- Node.js 22.16 or later.
- npm 10 or later.
- PostgreSQL 17.
- Docker is optional if PostgreSQL is installed another way.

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

Set a unique `AUTH_SECRET` of at least 32 characters, `AUTH_BASE_URL`, `WEB_ORIGIN`, and working SMTP relay credentials. Never use the administrator or migration URL as an application runtime credential.

The API and worker use the same `ORBIT_STORAGE_DIR` for private source files and generated exports. Keep it outside public/static web directories and on persistent storage.

Set `NEXT_PUBLIC_API_URL=http://localhost:4000` in `apps/web/.env.local` for local web development.

## 6. Hosted AI configuration

No provider is selected or configured in the repository. Hosted extraction remains disabled until all provider settings are deliberately supplied.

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

The latest successful full GitHub Actions run is **ORBIT CI #426**, completed on 31 December 2026 for branch-head commit `1fd4c8e1100055b824363aecb8095a68cc4062d8`. See [the run](https://github.com/FulusBuild/Orbit/actions/runs/52936721316). Against a fresh disposable PostgreSQL 17 service, its single `verify` job passed migrations, RLS and grants, the database role/ownership/ACL inventory, pooled tenant-context isolation including account-deletion context reset, Better Auth schema verification, pg-boss migration/provisioning/permissions, shared database/AI/storage tests, upload validation, authentication and two-user memory/import/upload/source-purge/conflict/export/account-deletion E2E, parser image/runtime and in-flight child/temp-cleanup checks, effective live cgroup values, CPU/PID/memory-pressure probes and post-pressure parser/worker-client recovery, worker parser tests, and API/worker/web builds.

The E2E harness now applies 15-second request/database bounds and a 2-second health-check bound, with a 10-minute GitHub Actions step timeout. Those controls prevent a blocked request or database query from keeping CI alive indefinitely. They do not replace the separate worker retry and race tests below.

CI validates its disposable PostgreSQL database only. It does not prove that a separately deployed database has identical role memberships, ownership, grants, RLS policies or login attributes. Run the read-only security inventory against each real deployment before accepting user data or enabling hosted AI.

Still outstanding:
- **Parser lifecycle and pressure:** a dedicated non-root container, restricted network/filesystem configuration, cgroup limits and worker HTTP adapter are implemented and exercised in CI. CI verifies effective live cgroup settings, CPU throttling, PID exhaustion/cleanup and memory-cgroup OOM in disposable same-image containers; the active parser service and worker-side client remain healthy afterwards. In-flight child cancellation now also proves request-temp cleanup. Worker-restart cleanup, bounded worker behavior under a pressure-caused parser failure, and the complete worker-to-real-sandbox success/timeout/unavailable lifecycle remain open. See [the parser sandbox contract](PARSER_SANDBOX.md).
- **Worker lifecycle:** provider retry, duplicate delivery and cancellation after source/consent/account deletion are covered; abrupt worker-process death and restart with an outstanding provider request/claim, including durable backoff recovery, remain open.
- **Deletion/backup safety:** online account-deletion failure/retry and duplicate-worker claim fencing are covered in CI. The independent deletion ledger, ledger-to-job reconciliation, backup-restore replay tests and an approved/published backup-retention policy remain unimplemented release gates.
- **Production storage:** replace the development local-file adapter with private production object storage and verify owner-only access and deletion lifecycle.
- **First-use validation:** full first-use acceptance tests and usability evaluation with people unfamiliar with ORBIT, including mobile and low-bandwidth behavior, extraction quality, latency and cost.
- **Hosted AI operations:** select a provider and verify its current privacy, retention and pricing terms; configure the provider endpoint, identity, token prices and global daily spend cap before enabling hosted processing.

The branch is not merged into `main`, deployed or connected to production data. Do not describe ORBIT as production-ready.
