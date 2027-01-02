# Self-hosted ORBIT: minimum owner-operated installation design

**Status:** Engineering proposal, 2 January 2027. The product direction is approved; this installation design is not yet implemented or a production certification.

## 1. Purpose

Make the existing ORBIT server application installable on infrastructure controlled by its owner, without requiring an ORBIT-company server, AWS account, SMTP provider or paid AI service.

This is the first practical step toward **Self-hosted ORBIT**. It is not the Personal ORBIT local vault. Personal ORBIT remains a separate local-first application/runtime milestone, and both modes must ultimately use the same ORBIT Core and canonical memory model.

The first self-hosted target should be a private, single-owner installation on a modest Linux machine using Docker Compose. This is a proposed first target, not a claim of current platform support. Public internet exposure, multi-owner hosting and a managed ORBIT service are later concerns.

## 2. Current implementation facts

The current research branch contains reusable server-side components:

- Separate non-root Docker targets for the web app, API and worker.
- PostgreSQL 17, owner-scoped RLS and separate restricted runtime/migration roles.
- A local filesystem private-file adapter and an S3 adapter.
- A separate parser container and a provider-neutral hosted-AI adapter.
- Durable account-deletion jobs and an S3-backed append-only deletion-intent ledger.

It does **not** yet provide a complete owner installation. The checked-in root Compose file only starts optional S3-compatible test services.

The following current restrictions are deliberate and must not be bypassed:

| Area | Current behavior | Owner-installation gap |
|---|---|---|
| Database and queue | PostgreSQL and pg-boss are required; database roles and schemas are provisioned by controlled scripts | No complete owner bootstrap or application Compose stack |
| Private files | Local filesystem adapter exists, with owner-scoped paths, restrictive file/directory modes, atomic no-replace publication and permanent write fences | Production configuration currently requires S3 with customer-managed KMS; the local adapter is documented for development/tests and has not passed production crash-durability, backup or restore acceptance |
| Deletion ledger | The implementation is S3-only and uses conditional writes, an append chain and HMAC integrity | Production currently requires a separate ledger bucket, KMS key and integrity key; there is no owner-local ledger backend |
| Document parsing | Worker uses a separately sandboxed parser service in production | Production worker requires a private HTTPS parser endpoint and token; the owner installation needs a secure internal TLS arrangement |
| Authentication | Better Auth requires email verification; production deployment documentation requires an SMTP relay | No closed-registration, first-owner bootstrap path that works without SMTP |
| AI | Hosted AI is disabled by default and manual memory creation exists | Keep AI optional; no provider should be required for installation or basic memory use |
| Web/API routing | Web, API and worker container targets exist; deployment guidance keeps API/database/worker private | No complete, tested owner deployment stack and update/backup workflow |

Relevant implementation sources include `Dockerfile`, `docker-compose.yml`, `.env.example`, `apps/api/src/env.ts`, `apps/worker/src/env.ts`, `apps/api/src/auth.ts`, `packages/storage/src/index.ts`, `packages/storage/src/deletion-ledger.ts` and `docs/CONTAINER_DEPLOYMENT.md`.

## 3. Non-negotiable safety rule

**Do not make self-hosting work by setting development mode in production, skipping the deletion ledger, disabling write fences, weakening RLS, removing email verification while leaving public registration open, or exposing internal services.**

Introduce an explicit owner-operated deployment profile with its own reviewed capabilities and tests. Keep the existing managed-production profile and its S3/KMS/separate-ledger requirements intact. Do not infer a weaker security profile merely from `NODE_ENV`.

## 4. Target owner-operated installation

The proposed first deployment has these internal components:

1. **Web** — the only application service exposed to the owner's chosen private network or reverse proxy.
2. **API** — private to the Compose network; never publish its port by default.
3. **Worker** — private, with no public listener.
4. **PostgreSQL 17** — persistent local volume, private to the Compose network, using the existing restricted roles and migrations.
5. **Parser sandbox** — separate non-root service, with CPU/memory/process limits, restricted filesystem and network access, no database or AI credentials, authenticated private HTTPS, and no public port.
6. **Private file storage** — owner-controlled persistent storage, with a production-reviewed implementation of the existing owner-scoped key and permanent deletion-fence contract.
7. **Deletion ledger** — a separately persisted, integrity-protected local ledger for this deployment profile, with its own secret and backup/recovery procedure.

The web container should use the existing private Next.js-to-API rewrite. The database, API, worker, parser and storage must not be directly exposed to the internet.

The initial installation must not need an ORBIT account, company API, central callback, license check, telemetry endpoint, AWS account, SMTP relay or hosted AI provider. The operator may independently choose to configure optional external services later.

## 5. Storage and deletion recovery design gates

### 5.1 Owner-local private-file storage

The current filesystem adapter remains a development/test adapter and is not production-approved. Research-branch changes now flush staged file contents before atomic no-replace publication; flush directory metadata after successful writes, deletions and permanent write-fence creation; and reject symlinked or group/other-accessible storage roots, owner directories and file objects. The adapter continues to use opaque owner-scoped keys and a post-publish deletion-fence check. Tests now cover private permissions, symlink rejection and concurrent identical/conflicting writes to one object key. The latest branch CI run must pass these new regression tests before they are described as verified.

This is an implementation change, not a durability certification. Before enabling it for an owner-operated production profile, test and document:

- Safe root-directory ownership, permissions and symlink/path handling, including hostile mount/symlink cases.
- Atomic publication and no accidental replacement of an existing object under concurrent API/worker writes.
- Actual crash/power-loss behavior on supported filesystems, not only process-level tests.
- Upload/delete races and permanent owner write fences across multiple processes.
- Disk-full, read-only volume, permission failure, interrupted write and interrupted deletion handling.
- Backup consistency, restore validation and orphan cleanup.
- The at-rest protection actually provided. Do not claim end-to-end encryption or application-level encryption unless implemented and tested.

### 5.2 Owner-local deletion ledger

The existing managed-production ledger remains S3-specific and unchanged. A first owner-local prototype now exists in `packages/storage/src/local-postgres-deletion-ledger.ts`. It uses a **dedicated PostgreSQL database**, not the primary ORBIT application database, and commits each signed event plus the sequence/digest head in one transaction. A row lock serializes API/worker appends; unique constraints enforce one event per owner and one event per sequence; event HMACs and the hash chain are checked during reads. Because the event insert and head advance share one PostgreSQL transaction, an interrupted transaction rolls both back rather than leaving a separately reserved pending append.

The prototype's runtime dependency is declared by `@orbit/storage`; its initial schema and split no-login privilege roles are defined in [`db/owner-ledger/001_owner_deletion_ledger.sql`](../db/owner-ledger/001_owner_deletion_ledger.sql). A dedicated API login must inherit `orbit_ledger_writer`; the worker receives `orbit_ledger_reader` only. The database trigger permits only a one-event head advance linked to the newly inserted event. Runtime roles cannot update or delete committed event rows, and the worker cannot append. Do not point this adapter at the primary application database. The CI harness uses separate admin, API-writer and worker-reader connections and exercises role boundaries, concurrent appends, idempotent retries, suffix/full-chain verification, restart persistence, HMAC rejection, tamper detection, head-rewind rejection and rollback after a simulated failure between event insertion and head update. The targeted `Test private storage adapter and owner-local ledger` step passed in ORBIT CI #53326273999 on code commit `798a13d6dcf0d88c86aa135d928a46793c619bc1`. The overall ORBIT CI workflow is still running; this targeted pass is disposable-database test evidence, not live-host or production acceptance.

This is a prototype, not permission to wire it into production. Remaining acceptance includes restricted-runtime-role testing, true separate-volume deployment, backup/restore choreography, restore replay before any traffic, host/volume failure testing, key recovery and operational runbooks. Keep the integrity key outside the database and separately protected from ordinary database backups.

A local ledger on the same physical host is **not equivalent** to an S3 Object Lock ledger in a separate security account. It cannot protect against loss or compromise of the entire host, nor against an owner who controls and replaces every copy. The owner-operated threat model must say this plainly. Require a separately protected ledger copy outside the ordinary database/file backup set, and do not claim immutable/WORM retention unless a deployment actually provides it.

The adapter deliberately is not connected to API/worker startup yet. Keep the managed S3 ledger path unchanged until the prototype passes its complete security, CI, backup and restore review.

## 6. First-owner authentication without SMTP

A private owner-run instance needs a safe way to create its first owner without depending on an email provider.

Design a first-run bootstrap flow that:

- Generates or requires a high-entropy one-time setup secret.
- Allows creation of the first owner only while the installation is uninitialized.
- Consumes the setup secret atomically and permanently closes public sign-up by default after setup.
- Does not place the secret in source control, image layers, URLs, browser logs or application logs.
- Supports a documented owner-controlled recovery/reset procedure.
- Preserves password/session security and rate limits.
- Does not weaken the managed service's email-verification policy.
- Leaves any later invitation or multi-user feature as an explicit, separately secured choice.

Do not simply turn off verification and leave anonymous or unrestricted registration enabled.

## 7. AI, connectivity and owner control

- Manual memory creation and core memory management must work with hosted AI disabled.
- No external AI endpoint, API key, quota service or model download is required for installation.
- If the owner configures hosted AI, disclose the provider and what information is sent before processing.
- A local model may be considered later; it is not a prerequisite.
- Core operation must not make mandatory calls to ORBIT-company infrastructure.
- Optional updates may contact a code/distribution host only when requested or as clearly disclosed by the owner.
- Remote access is optional. Recommend an owner-controlled VPN/private network; public exposure requires TLS, authentication hardening, updates, firewall rules and tested backups.

## 8. Backup, restore and operations

Before the installation accepts important personal data, provide a tested procedure for backing up and restoring all required state:

- PostgreSQL database and the required schema/role configuration.
- Private source/export files.
- Deletion ledger and its integrity key, protected separately from ordinary application backups.
- Authentication/owner bootstrap recovery material and other required secrets.
- A versioned manifest identifying the backup set and application/schema version.

Restore must occur into an isolated target. Verify the database, file set and ledger; replay deletion intents; validate owner fences; and only then permit traffic. A database dump alone is not a complete ORBIT backup.

The install guide must explain update, rollback, disk-full, permission, service-health and recovery procedures. The owner is responsible for the host, physical access, OS updates and independent backups.


### 8.1 Owner-local deletion replay prototype

A separate staging-only reconciliation command has been added as a research prototype:

`npm run restore:reconcile:owner-local`

It reuses the existing provider-neutral reconciliation engine and shared database purge routines. It does not replace or change the managed S3 command `npm run restore:reconcile`.

The owner-local command requires all of the following before it will begin:

- An operator-attested fenced staging restore: `ORBIT_RESTORE_TARGET=staging` and `ORBIT_RESTORE_FENCED=true`. These variables are attestations, not technical proof that production traffic or workers are stopped. Enforce the fence separately.
- `ORBIT_STORAGE_DRIVER=local`, the configured live `ORBIT_STORAGE_DIR`, and a separate absolute restore directory supplied identically as `ORBIT_RESTORE_STORAGE_DIR` and `ORBIT_RESTORE_EXPECTED_STORAGE_DIR`. The restore directory must already exist, be owned by the restore operator, have mode 0700, and must not be the live storage directory.
- Three separately identified staging connections: `ORBIT_RESTORE_WORKER_DATABASE_URL`, `ORBIT_RESTORE_QUEUE_DATABASE_URL` and `ORBIT_RESTORE_LEDGER_DATABASE_URL`. The ledger database must be separate from the app/queue database. Expected database, role and cluster values must be supplied as `ORBIT_RESTORE_EXPECTED_WORKER_DATABASE/ROLE/CLUSTER_NAME`, `ORBIT_RESTORE_EXPECTED_QUEUE_DATABASE/ROLE/CLUSTER_NAME` and `ORBIT_RESTORE_EXPECTED_LEDGER_DATABASE/ROLE/CLUSTER_NAME`. Each role must use the `orbit_restore_` prefix, and each cluster name must begin `orbit-staging-`.
- The owner-ledger schema from `db/owner-ledger/001_owner_deletion_ledger.sql` on that separate staging ledger database, plus a dedicated read-only login `orbit_restore_ledger` that inherits `orbit_ledger_reader`. After applying the migration with a database administrator, create the restore login with a unique protected password, for example: `CREATE ROLE orbit_restore_ledger LOGIN PASSWORD '<unique-secret>' IN ROLE orbit_ledger_reader NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;`. The command checks the actual database/role/cluster identity and rejects writer-role membership, elevated role attributes, schema/database creation and INSERT, UPDATE, DELETE or TRUNCATE privileges for the restore identity.
- Set a non-empty `cluster_name` on the isolated staging PostgreSQL server(s), for example with `ALTER SYSTEM SET cluster_name = 'orbit-staging-owner';`, then restart the server. Set each `ORBIT_RESTORE_EXPECTED_*_CLUSTER_NAME` to the exact value returned by that server. When the staging application and ledger databases are on the same PostgreSQL cluster, their expected cluster names must be the same; when they use separate clusters, configure and verify each cluster independently.
- `ORBIT_DELETION_LEDGER_HMAC_KEY` with the same separately protected integrity key used to verify the ledger, plus `ORBIT_RESTORE_BACKUP_ID` and an absolute `ORBIT_RESTORE_MANIFEST_PATH`.

Do not point any of these URLs at a live production database. Restore the application database and private-file backup into isolated staging first. The owner-local ledger database must be the **latest independently protected ledger copy**, not an older ledger snapshot paired with the older application backup: deletion intents recorded after that application backup are precisely what restore must replay. If the latest ledger copy or its HMAC key is unavailable, stop rather than substitute a stale ledger. The command checks database identity before replay, validates the ledger's read-only permissions, verifies the complete HMAC/hash chain from genesis, fences each deleted owner in the restored file directory, purges file objects and queue jobs, and applies the existing database deletion routine. Keep traffic fenced after success until the manifest and staging target are reviewed manually.

An owner-local integration test combines the real PostgreSQL ledger, the local filesystem adapter and the provider-neutral deletion reconciler. The `Rehearse owner-local ledger, file and deletion reconciliation` step passed in ORBIT CI #53327965106 on commit `a6d580898ed7b481342fc51f0a4e3ca33be388f9`. It verifies that deleted owners' source/export/orphan files are removed, subsequent writes are fenced, unrelated owners' files survive, the manifest is written, and the restore identity can read but not append to the ledger. The test injects the final application-database and queue purge callbacks; it is not yet a full restore of the ORBIT application database. A newer commit adds stricter restore-role membership/privilege checks and is undergoing CI separately. A complete isolated restore using a restored application database, queue, file backup and separate owner-ledger database remains outstanding. The storage adapter remains development/test only and is not production-approved. Do not use this command against the only copy of important data or treat it as a general-purpose backup/restore system.

## 9. Acceptance criteria for the first owner-operated release

The work is not complete until a clean machine can pass all of these checks with no ORBIT-company account or service, AWS credentials, SMTP relay or hosted AI provider:

1. Follow the documented install steps and start the complete stack.
2. Complete first-owner setup exactly once; verify a second unauthorised setup attempt is rejected.
3. Sign in and create, edit, search, export and delete manual memories.
4. Restart the stack and verify owner data persists.
5. Verify imports run only through the isolated parser; if parsing is unavailable, fail safely without losing the source or creating an unreviewed partial result.
6. Verify account deletion records a durable intent before destructive work and fences later writes.
7. Restore an earlier database/file backup into isolation, replay the deletion ledger, and prove deleted owners/files do not return.
8. Prove the API, worker, parser and database have no public ports; check effective container users, capabilities, mounts and resource limits.
9. Run RLS, storage, ledger, API, worker, parser and first-owner tests on the exact release commit.
10. Run with outbound network access blocked after installation and prove core manual memory operations still work. No mandatory company endpoint may be contacted.
11. Test update and rollback without losing or silently rewriting user data.

A Compose file that merely starts containers is not sufficient acceptance.

## 10. Implementation order

1. **Owner P0b — runtime contract and threat model:** complete this design and verify exact current dependency blockers.
2. **Owner P0c — local persistence:** prototype and test production-suitable owner-local private-file storage and a separately persisted local deletion ledger. Keep the current S3 implementations unchanged.
3. **Owner P0d — first-owner setup:** implement closed-registration bootstrap and owner recovery without mandatory SMTP for the owner-operated profile.
4. **Owner P0e — isolated application stack:** package PostgreSQL, web, API, worker and parser with private networking, TLS for the parser boundary, explicit persistent mounts, health checks and protected secrets.
5. **Owner P0f — end-to-end acceptance:** implement install, restart, deletion, backup, isolated restore, deletion replay, offline manual operation, update and rollback tests. Do not call it production-ready before the acceptance criteria pass.
6. Continue the approved Personal ORBIT Core/Vault work in parallel only where it can reuse proven domain and storage contracts; do not couple the future local vault to the current server runtime.

## 11. What this design does not claim

- The current repository is not yet a turnkey self-hosted product.
- This design does not implement a local deletion ledger, first-owner bootstrap, production local-file storage, Compose deployment or backup/restore tooling.
- Self-hosted ORBIT is not the same as Personal ORBIT and is not automatically offline.
- The current V1 is not end-to-end encrypted.
- The local ledger proposal does not offer the same threat protection as a separately administered immutable cloud ledger.
- Self-hosting can still require hardware, electricity, storage, internet access and owner maintenance.
