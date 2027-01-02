# ORBIT owner-operated readiness audit

**Audit date:** 2 January 2027  
**Reviewed ref:** `research/orbit-vault-architecture` at `17a70a523ef0d9c176d23121f4d0c21a41f98d5b`  
**Default branch at review:** `main` at `cc3aca78c523a419b886f2ade42920af2719d4d9`  
**Method:** Static review of the 194-file repository tree and the deployment, runtime configuration, authentication, queue, storage, parser, AI, export and architecture files linked below.

## 1. Executive finding

ORBIT already has a meaningful **server-side application foundation** that can be run on infrastructure an operator controls. It has separate web, API and worker processes, non-root container targets, PostgreSQL tenant isolation, a configurable file-storage adapter, provider-neutral hosted-AI integration and a separately containerised document parser.

However, the repository does **not yet provide either of the two approved owner-operated products as a finished user experience**:

- **Personal ORBIT is not implemented.** There is no standalone local application or local vault. The current application uses a web client, Fastify API, Better Auth and PostgreSQL. It cannot currently operate as an offline, owner-local memory product.
- **Self-hosted ORBIT is only partially prepared.** The three application images and deployment guidance exist, but there is no complete application Compose stack or clean-install experience. The current production configuration forces several infrastructure requirements that are expensive or difficult for a typical owner to operate: PostgreSQL, S3 object storage with KMS, a separate deletion-ledger bucket with KMS and HMAC integrity key, SMTP, and a separate private parser service.

**Conclusion:** We have reusable foundations, not a zero-cost, turnkey self-hosted release. The right next step is to make the current deployment genuinely owner-operable without weakening its security controls, then build Personal ORBIT on a separate local Core/Vault path that shares ORBIT's canonical memory semantics.

This is a static readiness audit, not a deployment certification. I did not run a clean installation, start containers, migrate a live PostgreSQL instance, provision S3/KMS/Object Lock, or verify a production parser network in this review. Do not mark either operating mode production-ready on the basis of this document.

## 2. What exists today

| Area | Current repository capability | Readiness for owner operation |
|---|---|---|
| Web application | Next.js application, accessed through the ORBIT web origin | Runs as one of the provided containers; remains server-dependent |
| API | Fastify API with Better Auth, memory, import and export routes | Can be deployed by an owner with its required services |
| Background processing | Separate pg-boss worker | Requires PostgreSQL queue setup and a running worker |
| Database | PostgreSQL 17, with separate API, worker, auth, queue and migration roles | Owner can operate it, but bootstrap is manual and security-sensitive |
| File storage | Local filesystem adapter and S3-compatible adapter | Local adapter is limited to development/test by current production validation; production requires S3 plus KMS configuration |
| Deletion ledger | S3-backed append-only ledger with HMAC integrity | Production requires a second bucket, KMS key and HMAC key; Terraform is AWS-oriented |
| Document parser | Separate parser container with bounded execution and authenticated requests | Production worker requires a separately deployed private HTTPS parser service |
| Email | SMTP adapter for verification and password recovery | SMTP is mandatory in production; no mail relay is bundled |
| AI extraction | Configurable OpenAI-compatible hosted endpoint; disabled by default | Optional; requires the owner to configure and pay/arrange for a provider |
| Portable context | Versioned JSON snapshot export and Markdown export | Export exists; Portable Context V1 import/restore is not implemented |
| Local vault / offline | No local vault implementation found in the reviewed tree | Not implemented |
| USB storage | No USB/document-provider adapter or vault-transfer implementation found | Not implemented |
| End-to-end encryption | Current V1 is server-readable; no local encrypted vault/key lifecycle | Not implemented |

## 3. Owner-controlled services and external dependencies

### 3.1 PostgreSQL and background queue — required by current V1

The API and worker use PostgreSQL directly. Better Auth stores authentication state in a separate `authn` schema, and pg-boss stores durable background jobs in its own schema. The repository uses separate restricted database roles for API data, worker data, auth, queue runtime and schema migration.

The owner must provide PostgreSQL 17, configure the roles, apply numbered migrations, migrate the Better Auth and pg-boss schemas, provision queues and validate grants/RLS. The API's memory endpoints depend on the database. Imports, exports and deletion cleanup also depend on worker/queue operation.

This is a self-hostable dependency in principle: the owner can run PostgreSQL on the same machine or on their own network. It is not embedded in ORBIT, and the repository does not currently provide a supported one-command production bootstrap.

Evidence: `docs/DEVELOPMENT.md`, `apps/api/src/database.ts`, `apps/worker/src/database.ts`, `apps/api/src/auth.ts`, `apps/api/src/queue.ts`, `apps/worker/src/worker.ts`, `scripts/db.sh`, `scripts/auth-schema.sh`, `scripts/queue-schema.sh` and `scripts/provision-queues.ts`.

### 3.2 File storage — local mode exists, but production rejects it

The storage package implements both a local filesystem adapter and an S3-compatible adapter. The local adapter uses private directories/files and deletion markers. It is useful for development and tests.

The API and worker environment schemas explicitly reject `ORBIT_STORAGE_DRIVER=local` when `NODE_ENV=production`. Production requires `ORBIT_STORAGE_DRIVER=s3`, a bucket, region and customer-managed KMS key. The S3 adapter accepts a configurable endpoint, so a compatible storage service can be explored, but the current production KMS and deletion-ledger requirements have not been validated against a range of owner-operated S3-compatible products.

This is a major obstacle to an inexpensive single-server installation. We must not simply remove the production guard. A production-capable owner-local storage mode needs its own durability, filesystem permissions, atomic-write, deletion-fence, backup and restore acceptance tests.

Evidence: `packages/storage/src/index.ts`, `packages/storage/src/s3.ts`, `apps/api/src/env.ts` (production storage validation), `apps/worker/src/env.ts` and `docs/CONTAINER_DEPLOYMENT.md`.

### 3.3 Account-deletion ledger — production currently expects external object storage

In production, both API and worker configuration require a separate deletion-ledger bucket, region, KMS key and HMAC integrity key. The repository's Terraform design provisions the ledger in a distinct security/backup AWS account, with Object Lock retention, alongside separate live-data and staging-restore buckets and separate IAM roles.

That design reflects serious deletion and restore threat-model work. It is not a dependency we should discard casually. But the current implementation and deployment recipe are AWS-shaped and materially increase the cost and operating burden of a one-person self-hosted installation.

Before owner-operated production can be called ready, we need a reviewed local/self-managed ledger option or a clearly supported S3-compatible profile with proven conditional-write, integrity, retention and restore behaviour. A simple file copy or a weaker deletion model is not an acceptable substitute.

Evidence: `apps/api/src/deletion-ledger.ts`, `packages/storage/src/deletion-ledger.ts`, `apps/api/src/env.ts`, `apps/worker/src/env.ts`, `infra/terraform/main.tf` and `infra/terraform/README.md`.

### 3.4 Parser sandbox — separate service required in production

Document parsing is isolated in its own container. This is a good security boundary and should be preserved. In production, the worker refuses to start unless it has both a parser URL and an authentication token, and the URL must use HTTPS. The deployment guide also requires a private network and a TLS/mTLS service boundary, with no public parser ingress.

The parser can run on the same owner-controlled machine as the API and worker; it does not inherently require a third-party company. But the owner must currently deploy and network another service. The repository does not yet provide a complete application Compose stack that wires these components together safely.

Evidence: `apps/parser-sandbox/Dockerfile`, `apps/parser-sandbox/README.md`, `apps/worker/src/env.ts`, `apps/worker/src/parser-sandbox-client.ts` and `docs/PARSER_SANDBOX.md`.

### 3.5 Email — external SMTP required for production accounts

Better Auth uses email/password authentication and requires email verification. The SMTP adapter is configurable, but production startup requires all SMTP settings. Without SMTP, email-dependent signup, verification and password-recovery requests return an explicit unavailable response; the API does not silently verify accounts or pretend mail was sent.

A self-hosted operator can configure their own SMTP relay, but this is an extra provider and may have cost or deliverability work. Personal ORBIT should not inherit this requirement: a local-only product needs an owner-local identity/unlock model, not a mandatory email account.

Evidence: `apps/api/src/auth.ts`, `apps/api/src/smtp-env.ts`, `apps/api/src/email-sender.ts` and `docs/DEVELOPMENT.md`.

### 3.6 AI — optional, but not currently local-first

Hosted AI processing is disabled by default. When enabled, the server sends selected source passages to an operator-configured endpoint implementing the OpenAI Chat Completions JSON contract. The endpoint, API key and model are configurable; the key remains server-side. Provider privacy/data terms, token pricing, user consent and spending limits are required.

When hosted AI is not configured or the queue is unavailable, the current import routes return an unavailable response and tell the user they can still create memories manually. Manual memory creation is therefore the current no-AI path. The local-model files are a parked benchmark/experiment, not a supported extraction runtime for Personal ORBIT.

A user can choose not to use hosted AI. A future local-model option must be treated as a separate capability with device/server resource requirements and explicit user choice.

Evidence: `packages/ai/src/provider.ts`, `apps/api/src/env.ts`, `apps/worker/src/env.ts`, `apps/api/src/routes/imports.ts`, `.env.example` and `benchmarks/extraction/README.md`.

## 4. Personal ORBIT gap

The current repository contains `apps/web`, `apps/api`, `apps/worker` and `apps/parser-sandbox`. Its data layer is a PostgreSQL client; no embedded local database, standalone local app, native Android/iOS/desktop app, local vault package, encryption/key manager or USB-storage integration appears in the reviewed tree.

The existing Portable Context Format V1 code validates and serializes an export snapshot. It does not implement a restore/import pipeline. It is an exchange format, not the full ORBIT Vault.

Therefore Personal ORBIT cannot be achieved by merely changing a deployment variable or running the current web application on a phone. It requires a local Core/Vault application path, an offline data lifecycle, a local unlock/identity model, and restore/migration tests. The Core/Vault boundary should reuse ORBIT's canonical memory semantics rather than copy the current PostgreSQL implementation into a phone app.

Evidence: `apps/*`, `packages/context/src/portable-context.ts`, `packages/db/package.json`, `docs/PRODUCT.md`, `docs/PORTABLE_VAULT_ARCHITECTURE.md` and `docs/OWNER_OPERATED_PRODUCT_MODEL.md`.

## 5. What is already useful for self-hosting

The following can be retained and built upon:

- Separate API, worker and web image targets in the root `Dockerfile`; they run as the unprivileged `node` user.
- The web-to-API same-origin proxy, which keeps the API private rather than exposing it directly to browsers.
- PostgreSQL owner isolation, restricted database roles, forced RLS and the existing database security tests.
- Provider-neutral AI adapter and user consent/cost controls.
- Local file-storage adapter for development/testing, and S3-compatible storage adapter.
- Isolated parser image and worker client.
- Explicit migration scripts and deployment guidance.
- Local PostgreSQL and SeaweedFS services in CI, including S3 storage/ledger tests and a PostgreSQL + S3-compatible restore rehearsal.

These are real assets. The task is to make them straightforward and safe for an owner to operate, not to discard them.

## 6. Documentation and repository inconsistencies found

1. **README PostgreSQL startup instruction is wrong.** It says `docker compose up -d` starts the included PostgreSQL service. The checked-in root `docker-compose.yml` contains only two SeaweedFS test services under the `s3-test` profile; it contains no PostgreSQL service. The command does not provide the database described by the README.
2. **README overstates local-storage use.** It describes the local file adapter as available for self-hosting, but the current API and worker environment validation rejects the local driver in production. It is a development/test option until a production-safe local mode is designed and tested.
3. **The local bootstrap task is marked complete without the implementation.** `docs/TASKS.md` says `npm run setup:local` and `scripts/setup-local.test.mjs` exist and are CI-covered. The checked-in root `package.json` has no `setup:local` script, the repository tree has no `scripts/setup-local.test.mjs`, and the checked-in CI workflow has no corresponding setup-local test step. This task must be reopened or the missing implementation restored and verified.
4. **Historical CI evidence is not a clean-install result.** The workflow includes strong disposable database, S3-compatible and container tests. No CI run exists for the reviewed documentation head, and these tests do not prove a novice can install and operate a complete owner-hosted instance.

## 7. Company infrastructure versus owner infrastructure

In the reviewed application and deployment paths, I found no required URL or licensing/account callback to an ORBIT-company-operated central server. The web-to-API address is deployment-configurable; database, storage, SMTP and AI endpoints are configured by the operator.

That is encouraging for the self-hosting goal. It does **not** mean the current app has no service dependencies: the operator must supply the required database and production infrastructure, and may choose external SMTP, S3/KMS or hosted AI providers. This review was a static code/configuration inspection, not a complete runtime outbound-network trace.

## 8. Recommended sequence

1. **Correct the deployment documentation and task record.** Remove the false PostgreSQL Compose instruction, state the local-storage production limitation, and reopen the missing `setup:local` task.
2. **Define a minimal owner-operated server profile.** Target one owner-controlled machine: web, API, worker, PostgreSQL and the isolated parser. Keep the database and parser on private internal networks. Make persistent local storage and the deletion/recovery design production-safe before enabling them in `NODE_ENV=production`.
3. **Provide a reproducible installer/Compose deployment.** It should configure initial owner access, generate secrets safely, apply migrations with restricted roles, persist data, expose only the web entry point, and include documented upgrade, backup and restore operations. SMTP and hosted AI should be optional for manual/local use.
4. **Run a clean-install acceptance test.** Start from a clean machine with no ORBIT-company service, no AWS account and no hosted AI provider. Verify first-owner setup, manual memory create/search/edit, restart persistence, file import if enabled, backup, restore, update and deletion. Do not call the release self-hosted-ready until this passes.
5. **Build Personal ORBIT on the shared Core/Vault foundation.** Define and prove local memory create/read/search/edit/export/restore offline. Then add supported platform file access and optional USB transfer. Keep Portable Context V1 import/restore as a prerequisite for safe migration, but do not confuse that JSON exchange file with the full vault.

Do not weaken RLS, parser isolation, deletion fencing, encryption or restore requirements just to achieve a one-command installation. Where the current production controls are AWS-specific, design a separately reviewed owner-managed alternative and test it.

## 9. Audit status

- Static repository/deployment inventory: **completed** for this review.
- Documentation inconsistencies: **identified**; README and task-register corrections should be tracked with this report.
- Clean installation on an owner-controlled machine: **not performed**.
- Production S3/KMS/Object Lock conformance: **not performed in a live account**.
- Parser HTTPS/mTLS deployment validation: **not performed**.
- Personal ORBIT local vault: **not implemented**.
- Production-ready Self-hosted ORBIT release: **not demonstrated**.

## 10. Follow-up implementation activity on the research branch

The static inventory above records the repository as reviewed at commit `17a70a5`. Subsequent research-branch changes have started the first owner-local persistence prototype:

- The existing local filesystem adapter now flushes staged file contents before atomic no-replace publication and flushes directory metadata after writes, deletions and owner write-fence creation. This improves process/host interruption behavior, but the adapter remains development/test only pending supported-filesystem, permission, symlink, disk-full, multi-process race and power-loss acceptance.
- A separate PostgreSQL deletion-ledger prototype now exists in `packages/storage/src/local-postgres-deletion-ledger.ts`. It is designed for a dedicated owner-controlled database, not the primary ORBIT application database. It commits each signed event and sequence/digest head atomically, serializes writers with a locked head row, and verifies the HMAC/hash chain on reads.
- The owner-ledger schema defines distinct reader and writer privilege roles, prevents runtime modification/deletion of committed event rows, and guards the head so it advances only one event at a time along the appended digest chain.
- The adapter is not connected to the API or worker startup. The managed-production S3 ledger remains unchanged. A local ledger is not equivalent to S3 Object Lock in a separately administered security account and cannot protect against loss or compromise of the owner-controlled host.
- Local file-storage hardening now also rejects symlinked/permissive storage roots, owner directories and file objects; requires owner read/write/execute on private directories; and has regression tests for concurrent same-key writes and read-only roots. These tests still do not prove real power-loss durability or all host filesystems.
- A separate `npm run restore:reconcile:owner-local` staging-only command and target guards are now present. It reuses the provider-neutral reconciler and shared database-purge routines, checks separate worker/queue/ledger identities, requires a read-only ledger restore identity, and refuses the live storage path. The component integration test combines the real local ledger and filesystem adapter with the reconciler. A stronger full disposable-PostgreSQL rehearsal now runs the actual CLI against a cloned ORBIT application database, with Better Auth identity rows, pg-boss jobs, separate owner-ledger database and local filesystem fixtures; it tests an injected queue-purge interruption, retry, owner preservation and idempotency. The targeted `Rehearse owner-local restore against isolated application database and filesystem` CI step passed in ORBIT CI #53329713544 on code commit `09421de651e9d9b78f8c7ccf71e1c4c9ff0fa894`. This is still a disposable fixture, not a restore from a real owner backup set or a live host.
- The owner-local restore instructions explicitly require the latest independently protected ledger copy, not an older ledger snapshot paired with an older application backup. A stale ledger could omit deletion events that occurred after the application backup.
- The remaining owner-host gates are unchanged: test the local file adapter on supported real filesystems through power loss, disk-full and host restart; separately protect and recover the owner-local ledger/key; and rehearse a restore from a real backup set. The local filesystem adapter and local ledger are not yet approved for production.
- CI coverage has been added for separate admin/API-writer/worker-reader identities, concurrent append, idempotency, rollback after a simulated interrupted transaction, restart persistence, tamper detection and chain verification. The targeted `Test private storage adapter and owner-local ledger` step passed in ORBIT CI #53326273999 on code commit `798a13d6dcf0d88c86aa135d928a46793c619bc1`; the overall workflow was still in progress when this addendum was updated. This is disposable-CI evidence, not a live-host or production acceptance result.

These additions do not change the baseline conclusions: Personal ORBIT is not implemented, a complete self-hosted install is not available, and the owner-local storage/ledger prototype is not production-approved. See [SELF_HOSTED_INSTALL_DESIGN.md](SELF_HOSTED_INSTALL_DESIGN.md) for the revised acceptance gates.
