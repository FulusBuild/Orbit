# ORBIT development setup

This guide describes the current development branch. It is not a statement that the system has passed production security review. ORBIT is still under active development.

## Implemented vertical slices

The web application includes Better Auth sign-up/sign-in/password recovery screens, a welcome page, manual memory creation, memory search and editing, individual and bulk candidate review, source-passage inspection, pasted-text imports, import history, confirmed-memory Markdown/JSON exports and basic account settings.

The API is a Fastify service. It derives the owner ID from a verified Better Auth session and routes user-data work through the shared transaction-local RLS helper.

The worker handles hosted AI extraction and private context export/purge queues. The hosted AI adapter validates structured output, checks provenance against the supplied source-passage IDs, requires provider token-usage reporting and applies operator-configured pricing and a global daily spend ceiling.

## Not implemented yet

File uploads and parsers (TXT, Markdown, PDF, DOCX and JSON conversation exports) are not implemented. The current extraction endpoint accepts pasted text only. There is no sandboxed parser process yet.

Full account deletion, durable source-file deletion, backup/restore deletion reconciliation and a production object-storage adapter are not implemented. The local private storage adapter currently stores generated exports only.

## 1. Runtime requirements

Use Node.js 22.16 or later and npm 10 or later. PostgreSQL 17 is required. Docker is optional if PostgreSQL is installed another way.

Install workspace dependencies from the repository root:

```sh
npm install
```

Direct workspace dependency versions are pinned. A committed npm lockfile and full reproducible dependency install still need to be verified.

## 2. Create a disposable PostgreSQL database

Create an empty database named `orbit`. Apply all numbered migrations and the RLS test script with a database administrator connection:

```sh
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@127.0.0.1:5432/orbit npm run db
```

The command applies every `db/migrations/*.sql` file in numeric filename order, then runs `db/tests/rls.sql`. Use a disposable database until the migrations have been exercised and reviewed.

## 3. Provision restricted runtime roles

The migrations create these roles without login:

- `orbit_api`: Fastify application-data queries.
- `orbit_worker`: background processing, source extraction and export jobs.
- `orbit_auth`: Better Auth runtime access to the `authn` schema.
- `orbit_queue`: pg-boss runtime access only.
- `orbit_migrator`: controlled Better Auth and pg-boss schema migrations.
- `orbit_owner`: owns application tables and remains NOLOGIN.

Use a database administrator connection to enable LOGIN and set unique passwords for the API, worker, auth, queue and migration roles. Do not give runtime roles SUPERUSER, BYPASSRLS, CREATEDB, CREATEROLE, schema ownership or migration rights. Keep `orbit_owner` NOLOGIN.

The migration scripts require:

```sh
npm run auth:migrate
npm run queue:migrate
npm run queue:provision
```

The auth and queue schema migrations use the dedicated `orbit_migrator` identity. The queue migration temporarily receives database CREATE permission to create its schema, then the script revokes it and applies the runtime grants.

## 4. Configure environment

Copy `.env.example` to `.env` and `apps/web/.env.example` to `apps/web/.env.local`.

Use separate connection strings:

- `APP_DATABASE_URL` as `orbit_api`.
- `AUTH_DATABASE_URL` as `orbit_auth`.
- `WORKER_DATABASE_URL` as `orbit_worker`.
- `QUEUE_DATABASE_URL` as `orbit_queue`.
- `AUTH_MIGRATION_URL` and `QUEUE_MIGRATION_URL` as `orbit_migrator`.
- `DATABASE_URL` only for the controlled migration scripts.

Set a unique random `AUTH_SECRET` with at least 32 characters, the browser/API origins and working SMTP relay details. Never use the administrator or migration connection string as an application runtime credential.

The API and worker use the same `ORBIT_STORAGE_DIR` path for generated exports. Keep this directory outside all public web/static directories and on persistent storage.

## 5. Configure hosted AI deliberately

AI processing remains disabled until all required provider settings are supplied. The provider must implement the OpenAI Chat Completions JSON-object contract.

Configure these together in the root `.env`:

- `AI_API_BASE_URL`, `AI_API_KEY`, `AI_MODEL`.
- `AI_PROVIDER_NAME`, `AI_PROVIDER_PRIVACY_URL`, `AI_PROVIDER_DATA_TERMS_URL`.
- `AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS` and `AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS`.
- `AI_GLOBAL_MAX_DAILY_COST_MICROUSD`.

The token price values must match the currently contracted model's published billing rates. They are integer micro-USD per one million tokens. One US dollar equals 1,000,000 micro-USD. ORBIT estimates the maximum possible request cost using the configured maximum output tokens, reserves that amount before the provider call and reconciles it against provider-reported usage after the call. Missing token-usage data is treated as an invalid provider response; ORBIT keeps the conservative reservation rather than assuming the request was free.

The global daily request, input-token and cost ceilings are separate controls. `AI_PROCESSING_ENABLED=false` is the operator kill switch. The `circuit_open` flag in `orbit.ai_global_usage` is a database-controlled emergency pause. Both API and worker check the service-wide state.

Do not expose `AI_API_KEY` to the browser or commit it. ORBIT shows the provider name and policy links to users before they consent to send pasted text for extraction. No provider has been selected or configured in this repository.

## 6. Run the applications

Run these in separate terminals from the repository root:

```sh
npm run dev:api
npm run dev:worker
npm run dev:web
```

The API listens on `http://127.0.0.1:4000`; the web application listens on `http://localhost:3000`.

## 7. Current API surface

Authentication:
- `/api/auth/*`: Better Auth signup, login, verification and password recovery.
- `GET /v1/me`: authenticated user details.
- `GET /v1/public-config`: safe, public AI provider name/terms/availability only.

Memories:
- `GET /v1/memories?q=&status=&limit=`: owner-scoped search and listing with source provenance.
- `POST /v1/memories`: create a confirmed user-written memory.
- `PATCH /v1/memories/:id`: edit, confirm or reject.
- `POST /v1/memories/bulk`: confirm or reject up to 100 candidates.
- `DELETE /v1/memories/:id`: delete a memory and create its suppression tombstone.

Imports and sources:
- `POST /v1/imports/text`: paste text, explicit external-AI consent and idempotency key required.
- `GET /v1/imports` and `GET /v1/imports/:id`: import history and processing status.
- `DELETE /v1/imports/:id`: delete the import, source text and unsupported suggestions.
- `GET /v1/sources/:id/passages/:passageId`: inspect the original passage.
- `DELETE /v1/sources/:id`: delete a source and suggestions supported only by it.
- `DELETE /v1/ai-processing-consent`: revoke consent and cancel queued work.

Exports:
- `POST /v1/exports`: queue a confirmed-only Markdown or JSON export.
- `GET /v1/exports` and `GET /v1/exports/:id`: export history/status.
- `GET /v1/exports/:id/download`: authenticated private download.
- `DELETE /v1/exports/:id`: revoke and queue file purge.

## 8. Test and build commands

```sh
npm run test:db
npm run test:ai
npm run test:storage
npm run build:storage
npm run build:api
npm run build:worker
npm run build:web
```

The database security tests require PostgreSQL migrations and role grants to have been applied first. The GitHub Actions workflow also runs Better Auth schema checks and a least-privilege pg-boss runtime smoke test.

## Verification status

The repository contains the test suite and CI workflow, but the current editing environment has no PostgreSQL client/server or Docker executable. GitHub Actions runs observed during development were still queued. Do not describe the migrations, database isolation, TypeScript builds or end-to-end journey as passing until the relevant jobs actually complete and their logs have been reviewed.
