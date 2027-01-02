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

Set a unique `AUTH_SECRET` of at least 32 characters, `AUTH_BASE_URL` and `WEB_ORIGIN`. Never use the administrator or migration URL as an application runtime credential.

### SMTP and local authentication

SMTP is optional when `NODE_ENV=development` or `NODE_ENV=test`. To run locally without a mail provider, leave `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM` unset. `SMTP_PORT` defaults to 587 and `SMTP_SECURE` defaults to false. A partial SMTP configuration is rejected rather than treated as working.

The API can start and existing verified users can sign in without SMTP. Until all required SMTP values are configured, the API returns an explicit `503 AUTH_EMAIL_UNAVAILABLE` for email-dependent account creation, verification-email and password-recovery requests, without checking whether the submitted address belongs to an account. It does not automatically verify accounts or pretend that a message was sent.

Production startup requires all four SMTP values. Configure them from an actual SMTP relay; ORBIT does not select a provider or generate credentials. When a configured relay fails, verification delivery fails explicitly. Password-reset responses remain generic to prevent account enumeration, while a safe server log records that delivery failed without logging the address, message content or SMTP credentials.

The API's `/v1/public-config` response includes `authEmailDelivery.available` so clients can distinguish configured email delivery from the local no-SMTP state.

The API and worker use the same `ORBIT_STORAGE_DIR` for private source files and generated exports. Keep it outside public/static web directories and on persistent storage.

The browser uses same-origin `/api/auth` and `/v1` routes. `apps/web/next.config.ts` proxies these routes to `http://127.0.0.1:4000` during local development. Do not set `NEXT_PUBLIC_API_URL`: it bypasses the same-origin proxy and can make the browser contact a different API origin. This local target assumes the web and API processes share a host; a separate-container deployment needs an internal API hostname rather than loopback.

## 6. Hosted AI configuration

Hosted AI is disabled by default in both the API and worker. The root `.env.example` also sets `AI_PROCESSING_ENABLED=false`. Do not enable hosted processing until a provider has been selected and its current terms and pricing have been reviewed and approved.

Before enabling it, configure the following together in the root `.env`:
- `AI_PROCESSING_ENABLED=true` as an explicit operator decision.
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
- `GET /v1/public-config`: SMTP availability and safe public AI provider name, terms and availability only.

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
npm run test:api
npm run build:storage
npm run build:api
# Requires the disposable migrated PostgreSQL database and test environment described below.
node scripts/auth-e2e.mjs
npm run build:worker
npm run build:web
```

API unit tests include SMTP configuration validation for development/test and production, missing SMTP sender behavior, safe SMTP failure handling and email-dependent auth route gating. The Better Auth/API E2E harness runs by CI after `npm run build:api`; it requires `NODE_ENV=test`, the disposable administrator `DATABASE_URL`, restricted `APP_DATABASE_URL` and `AUTH_DATABASE_URL`, the test `AUTH_SECRET` and origins, and a local SMTP capture server. It starts the capture server and built API itself. It exercises signup, verification, login/logout, password recovery, session expiry/revocation, rate limits and two-user memory-route ownership. Never run it against production.

Database tests require migrations and restricted role grants to have been applied first.

## 10. Verification status and release gates

The most recent full verification is **ORBIT CI #810** on PR #9, completed on 2 January 2027 for integrated code `1f492d0dc898c1b720037964ef327772d384249d` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53242394701)). All 47 workflow steps passed, including Terraform validation, numbered migrations and RLS tests, the legacy-upgrade regression, restricted Better Auth and pg-boss provisioning, restore-only role/grant checks, pooled tenant isolation, database/context/AI/storage tests, local S3 integration against two SeaweedFS services, a complete PostgreSQL + S3-compatible restore rehearsal, API/worker builds, parser sandbox isolation, the full auth/memory/import/account-deletion lifecycle E2E, worker parser tests and the web production build. The tested code was merged to `main` as `4eaa7703aebaa4368bcb87e71aad7ede40a10d33`.

These results are evidence from disposable CI databases and local S3-compatible services only. They do not prove live AWS IAM/KMS/Object Lock conformance, independent security-account isolation, a production backup restore, or effective runtime security in an actual deployment. Still outstanding before beta/production: private parser HTTPS/mTLS deployment; private production object storage and separate deletion ledger; approved retention/RPO/RTO policy; live pre-deletion backup restore rehearsal; actual deployment database security inventory; hosted AI provider/pricing/privacy/spending approvals; and first-use validation with non-technical users.

Still outstanding before beta/production:
- **Parser deployment:** deploy the isolated parser service on a private network, provision its bearer credential, require HTTPS/mTLS, and verify the effective filesystem/network/cgroup controls in the actual runtime. The image, worker adapter and CI lifecycle tests are implemented, but the production service is not deployed.
- **Deletion and restore safety:** implement the independent append-only deletion ledger, ledger-to-job reconciliation and fenced restore replay defined in [the account-deletion restore contract](ACCOUNT_DELETION_RESTORE.md), then test restore from pre-deletion backups and publish an approved backup-retention policy. Online deletion, purge-failure retry and duplicate-worker fencing have automated coverage; that is not backup/restore verification.
- **Production storage:** replace the development local-file adapter with private production object storage and verify owner-only access, object-version deletion and lifecycle recovery.
- **Hosted AI operations:** select and approve a provider; verify its current privacy, retention and pricing terms; configure the endpoint, provider identity, model token rates and global daily spend cap before enabling hosted processing. Until then hosted processing must remain disabled.
- **First-use validation:** conduct the moderated study in [the usability research plan](USABILITY_RESEARCH_PLAN.md) with people unfamiliar with ORBIT, including mobile and low-bandwidth evaluation. The API acceptance journey is automated, but there has been no browser-based novice usability study.

The default branch is `main`. Additional feature work may exist on separate branches or draft pull requests; verify the target branch and merge status before treating it as part of the default branch. Do not describe ORBIT as production-ready.
