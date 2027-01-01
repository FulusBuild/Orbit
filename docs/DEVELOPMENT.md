# ORBIT development setup

This guide describes the current development branch. It is not a statement that the system has passed production security review. ORBIT is still under active development.

## 1. Runtime requirements

- Node.js 22.16 or later.
- npm 10 or later.
- PostgreSQL 17.
- Docker Compose v2 for the one-command local setup (optional when using a separately managed disposable PostgreSQL instance).
- PostgreSQL client tools (`psql`).

For the included local database, run `npm run setup:local` from the repository root. It creates `.env` and `apps/web/.env.local` without overwriting unrelated settings, generates missing local secrets, installs dependencies when needed, starts only `docker compose up -d postgres`, and applies numbered migrations only to an empty local `orbit` database. It refuses remote database URLs, non-`orbit` database names, production mode, the wrong PostgreSQL cluster marker and partially initialized schemas. It does not remove Docker volumes or database records. The helper configures local filesystem storage, console auth email and `AI_PROCESSING_ENABLED=false`; it does not call AWS, SMTP or hosted AI providers.

After setup, start `npm run dev:api`, `npm run dev:worker` and `npm run dev:web` in three separate terminals, then open `http://localhost:3000`. Auth verification and password-reset links appear in the API terminal. The manual steps below remain available for custom local PostgreSQL installations.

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

Set a unique `AUTH_SECRET` of at least 32 characters, `AUTH_BASE_URL` and `WEB_ORIGIN`. For cost-free local development, keep `AUTH_EMAIL_MODE=console` and leave all `SMTP_*` variables unset; the API prints verification and password-reset links to its terminal instead of sending email. For real outbound delivery, set `AUTH_EMAIL_MODE=smtp` and configure `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM`. Production rejects console mode and requires SMTP. Never use the administrator or migration URL as an application runtime credential.

The API and worker use the same `ORBIT_STORAGE_DIR` for private source files and generated exports. Keep it outside public/static web directories and on persistent storage.

Set `NEXT_PUBLIC_API_URL=http://localhost:4000` in `apps/web/.env.local` for local web development.

## 6. Cost-free local development and verification

AWS is not required to build, run, or test the current application code. Do not run Terraform apply, create AWS buckets/KMS keys, or deploy cloud infrastructure as part of ordinary development.

The local setup uses PostgreSQL 17 and the filesystem storage adapter. Start PostgreSQL with:

```sh
docker compose up -d postgres
```

Configure the root `.env` with local PostgreSQL URLs, restricted local runtime roles, `ORBIT_STORAGE_DRIVER=local`, an `ORBIT_STORAGE_DIR` outside all public/static directories and `AUTH_EMAIL_MODE=console`. Keep the API and worker pointed at the same persistent local storage directory. This uses no AWS resources or outbound email service. The hosted AI adapter remains available: it makes no provider calls until an endpoint, key and model are configured together. Before connecting a free-tier endpoint, verify its quota, billing behavior and provider terms; ORBIT requires token pricing and a global spend ceiling when hosted AI is configured. Manual memory creation does not require an AI provider.

**Local verification boundary:** filesystem tests cover private local writes/reads, create-only retries, owner write fencing and deletion of orphaned files. They do not prove S3 version listing, delete-marker removal, AWS IAM/account separation, KMS encryption, Object Lock retention or S3 consistency behavior. The local filesystem adapter is not versioned.

For real S3 API protocol tests without AWS, start the optional local SeaweedFS service and run the integration test:

```sh
docker compose --profile s3-test up -d seaweedfs seaweedfs-ledger
```

Set these values in the root `.env` (or export them in the shell):

```sh
ORBIT_TEST_S3_ENDPOINT=http://127.0.0.1:8333
ORBIT_TEST_S3_LEDGER_ENDPOINT=http://127.0.0.1:8334
ORBIT_TEST_S3_ACCESS_KEY_ID=orbit-local-access
ORBIT_TEST_S3_SECRET_ACCESS_KEY=orbit-local-secret
```

Then run `npm run test:storage:s3`. The test creates uniquely named, versioned temporary buckets on the two separate services and sends real SigV4 requests through ORBIT's adapters. It verifies version and delete-marker purge, owner fences, append-only ledger integrity, and replays the ledger through the production restore orchestration core. It injects a partial queue-purge failure, checks the failed manifest, retries, and verifies unrelated-owner data survives. Cleanup removes every object version and delete marker before deleting both buckets. The test refuses non-loopback endpoints.

For the full PostgreSQL + storage restore rehearsal, first apply numbered migrations, Better Auth schema, pg-boss schema and queues, then provision the isolated restore roles on your disposable local database:

Configure `AUTH_MIGRATION_URL` and `QUEUE_MIGRATION_URL` to use the restricted local `orbit_migrator` login described in section 4; do not substitute the administrator URL for those migration connections. Then run:

```sh
npm run db
npm run auth:migrate
npm run queue:migrate
npm run queue:provision
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/queue-runtime-grants.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/restore-runtime-grants.sql
```

Start the local database and both S3-compatible endpoints with `cluster_name=orbit-staging-local` configured on PostgreSQL. Set the local endpoint/credential variables above and `ORBIT_RESTORE_LOCAL_CLUSTER_NAME=orbit-staging-local`, then run:

```sh
npm run test:restore:local
```

The script clones the disposable `orbit` database, temporarily enables the two restore-only roles, inserts disposable Better Auth identities and application users, creates active pg-boss jobs, uploads versioned private objects, writes an independent signed deletion intent, and invokes the actual `scripts/restore-reconcile.mjs` twice. It checks both identity tables, the deletion receipt, queue jobs, object versions, unrelated-owner preservation and the manifest digest. The cloned database, temporary credentials and S3 object versions/buckets are cleaned up. It refuses production mode and non-loopback S3 endpoints; it has no AWS provisioning path. The cloned database is on the same local PostgreSQL server, not an independent physical failure domain.

**Local restore rehearsal boundary:** `npm run test:restore:local` now runs the production restore command against a cloned disposable PostgreSQL database and two separately persisted SeaweedFS endpoints. It verifies restore-only database roles, the Better Auth cleanup function, owner-scoped application deletion, active pg-boss job purge, versioned object purge, unrelated-owner preservation, manifest digest and idempotent repeated reconciliation. The database clone and both SeaweedFS services still share one local host/CI machine, so this does not prove independent physical failure domains or cloud-account separation. It does not emulate AWS IAM, KMS or Object Lock.

No paid AWS service is needed for the development work described here. AWS-specific release gates remain separate and can wait until funding is available.

## 7. Hosted AI configuration

Hosted AI is disabled by default in both the API and worker. Manual memory creation, search and export do not require an AI provider. Enable AI only after selecting a provider, verifying its current plan, and entering the required provider settings deliberately.

### Suggested zero-cost evaluation: Groq Free

ORBIT's current provider adapter uses the OpenAI Chat Completions JSON-object contract. Groq documents an OpenAI-compatible endpoint at `https://api.groq.com/openai/v1`; its `openai/gpt-oss-20b` model supports JSON Object Mode, which matches the request format ORBIT sends. See the [Groq OpenAI compatibility guide](https://console.groq.com/docs/openai), [model page](https://console.groq.com/docs/model/openai/gpt-oss-20b) and [structured-output guide](https://console.groq.com/docs/structured-outputs).

Groq documents separate Free and Developer limit views, and its rate-limit page warns that the precise limits are organization-specific. Do not assume the Developer-plan figures are available on Free. Before activation, choose the Free-plan view and check that `openai/gpt-oss-20b` is available in your account, then read your exact RPM, RPD, TPM and TPD values in the [Groq Limits page](https://console.groq.com/settings/limits). Stay on the Free plan: Groq says a valid payment method is required to upgrade to its pay-as-you-go Developer plan. Do not add a payment method or upgrade for this zero-cost evaluation. See [Groq rate limits](https://console.groq.com/docs/rate-limits) and [billing FAQs](https://console.groq.com/docs/billing-faqs).

Before sending personal context, enable **Global Zero Data Retention (ZDR)** in Groq Console → Data Controls. Groq's Trust Center says inputs and outputs may be retained for up to 30 days for reliability/abuse investigations unless ZDR is enabled; it also says customer data is not used to train Groq's own models. ZDR is available to all customers. See [Groq's data controls](https://console.groq.com/docs/your-data) and [Trust Center FAQ](https://trust.groq.com/faq). A provider still receives and processes the text during inference; ZDR is not local processing.

Use the commented Groq profile in the root `.env.example` only as a conservative starting point: 25 requests/day, 150,000 estimated input tokens/day, 4,000 input characters and 1,000 output tokens per request. Compare these with the actual Free-plan limits shown in your account and reduce them where needed before enabling processing. Start with short, non-sensitive test text. The zero token prices in that Free-plan-only example are for ORBIT's internal usage estimate; they must not be reused on a paid plan. ORBIT cannot override a provider's account tier or guarantee that an account remains on a free plan.

### Other providers

Before enabling any other OpenAI-compatible provider, configure these together in root `.env`:
- `AI_API_BASE_URL`, `AI_API_KEY`, `AI_MODEL`.
- `AI_PROVIDER_NAME`, `AI_PROVIDER_PRIVACY_URL`, `AI_PROVIDER_DATA_TERMS_URL`.
- `AI_INPUT_COST_MICROUSD_PER_MILLION_TOKENS` and `AI_OUTPUT_COST_MICROUSD_PER_MILLION_TOKENS`.
- `AI_GLOBAL_MAX_DAILY_COST_MICROUSD`.

Verify current pricing, free-quota limits, overage behavior and data-retention terms directly with the provider before entering these values. The API key is server-side only and must never be committed or exposed to the browser. Users must see the provider disclosure before consenting to external processing. For quota-based plans that can become billable, use the actual overage rates and provider-side spending controls; ORBIT's local counters cannot enforce a provider's billing policy.

There is no requirement to run a local model. Building or training an ORBIT-owned mini model is out of the current product scope. The files in `benchmarks/extraction/` are parked optional research, not a required milestone.

## 8. Run the applications

Run each process in a separate terminal from the repository root:

```sh
npm run dev:api
npm run dev:worker
npm run dev:web
```

The API listens on `http://127.0.0.1:4000`; the web application listens on `http://localhost:3000`.

## 9. Current API surface

Authentication:
- `/api/auth/*`: Better Auth signup, sign-in, email verification and password recovery.
- `GET /v1/me`: authenticated user details.
- `GET /v1/public-config`: safe public AI provider name, terms and availability only.

Memories:
- `GET /v1/memories?q=&status=&category=&limit=`: owner-scoped search/filtering by review status and category, with source provenance.
- `POST /v1/memories`: create a confirmed user-written memory.
- `PATCH /v1/memories/:id`: edit, confirm or reject.
- `POST /v1/memories/bulk`: confirm or reject up to 100 candidates.
- `DELETE /v1/memories/:id`: delete a memory and create its suppression tombstone.

Imports and sources:
- `POST /v1/imports/text`: paste text; explicit external-AI consent and idempotency key required.
- `POST /v1/imports/file`: upload one supported document; explicit consent and idempotency key required; 10 MiB maximum.
- `POST /v1/imports/text`: paste up to 50,000 characters per import. The API, worker and parser enforce the same extracted/import text ceiling; keep `AI_MAX_IMPORT_CHARACTERS` at or below 50,000 and `IMPORT_MAX_FILE_BYTES` at or below 10 MiB. The application rejects higher environment overrides rather than accepting imports that downstream parser processes cannot handle.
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

## 10. Test and build commands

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

## 11. Verification status and release gates

**Latest completed verification: ORBIT CI #773 passed all 47 reported workflow steps** on 1 January 2027 at commit `28885455cc1af66f02d8952f670fda78cf57b280` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53076803025)). This includes the full API, worker and web builds, parser sandbox isolation, authentication/memory/import/export/account-deletion lifecycle E2E, database/RLS/security checks, local S3 integration and PostgreSQL + S3-compatible restore rehearsal. This CI uses disposable CI resources and local emulators only; it does not provision AWS.

The restore drill cloned the disposable `orbit` database, used the dedicated restore-only worker and queue roles, created Better Auth identities and active pg-boss jobs, populated versioned private objects, wrote a signed deletion intent to a separate local ledger endpoint, and invoked the production `scripts/restore-reconcile.mjs` command twice. It verified deletion of the Better Auth identity, application user row, active queue job and every private-object version/delete marker; preservation of another user's identity, queue job and object; the completed deletion receipt; and the manifest digest. It also completed the full authentication/import/deletion lifecycle E2E, worker parser-child tests, web build and cleanup.

ORBIT CI #743 passed all 44 workflow steps on commit `6f074eef9cf529ab8ea3d3999279c58a277f209e` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53052444405)), the preceding local S3 integration milestone. ORBIT CI #742 passed all 43 steps on commit `0d75bcaeff6d4afb060b2117d363e310fe4e6644` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53051790286)), the first full green run with SeaweedFS.

These runs use disposable CI resources and local SeaweedFS endpoints only. The cloned PostgreSQL database and the two SeaweedFS services share one host/CI machine; the drill does not prove independent physical failure domains, a separately administered security account, live AWS cross-account IAM, KMS encryption, Object Lock compliance or a restore from an actual production backup. ORBIT CI #579 remains the historical first-use API-journey record.

The result is evidence about disposable CI resources only. It does not prove that a separately deployed database has identical roles, memberships, ownership, grants, RLS policies or login attributes. Run the read-only security inventory against each deployment before accepting user data or enabling hosted AI. CI does not provision AWS resources or run Terraform apply.


Still outstanding before beta/production:
- **Parser deployment:** deploy the isolated parser service on a private network, provision its bearer credential, require HTTPS/mTLS, and verify the effective filesystem/network/cgroup controls in the actual runtime. The image, worker adapter and CI lifecycle tests are implemented, but the production service is not deployed.
- **Deletion and restore safety:** the branch implements the S3 append-only deletion-intent ledger, API write-before-delete hook, worker ledger-to-job recovery, restricted Better Auth cleanup, and a fenced staging restore runner (`npm run restore:reconcile`) that removes restored owner data/objects and pg-boss messages before writing a manifest. The separate security-account Object Lock bucket, IAM/KMS deployment, backup system and real pre-deletion restore drill are outstanding. Approve the backup-retention/RPO/RTO policy before configuring irreversible COMPLIANCE retention.
- **Production storage:** the S3 adapter and local/S3 runtime switch are implemented, including version-aware deletion and an account write fence. Provision the private versioned data bucket, KMS key and separate API/worker IAM roles; then run live AWS conformance covering conditional writes, owner-only reads and all-version purge. No AWS resources are provisioned yet.
- **Hosted AI operations:** select and approve a provider; verify its current privacy, retention and pricing terms; configure the endpoint, provider identity, model token rates and global daily spend cap before enabling hosted processing. Until then hosted processing must remain disabled.
- **First-use validation:** conduct the moderated study in [the usability research plan](USABILITY_RESEARCH_PLAN.md) with people unfamiliar with ORBIT, including mobile and low-bandwidth evaluation. The API acceptance journey is automated, but there has been no browser-based novice usability study.

The active development branch is `product/core-experience-api-ai`. It is not merged into `main`, deployed or connected to production data. Do not describe ORBIT as production-ready.
