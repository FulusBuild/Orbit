# Private object storage and deletion ledger

**Provider decision:** use three separate Amazon S3 general-purpose buckets: live private source/export data, isolated staging restore data, and the independent account-deletion ledger. Keep the restore and workload IAM permissions separately scoped. The deletion-ledger bucket must live in a dedicated security/backup AWS account, outside the application account and outside the database/object-backup restore domain.

**Implementation status:** the S3 file-storage adapter, account-deletion write fence, append-only deletion ledger, API/worker integration and staging restore runner are implemented on the `infra/aws-s3-private-storage-ledger` branch. Automated unit and integration tests are included. No AWS bucket, KMS key, IAM role, backup system or production deployment has been provisioned from this repository. The adapter and ledger have not yet been exercised against live AWS resources. Do not enable S3 mode in production until the deployment checklist below is complete.

## Why S3

S3 provides a mature private object store, IAM integration, versioning, KMS encryption, conditional object writes and Object Lock. Conditional writes support `If-None-Match` for create-only objects and `If-Match` for compare-and-swap updates. Object Lock provides a WORM retention model; compliance-mode versions cannot be deleted or have their retention shortened during the retention period, including by the account root user. Object Lock requires bucket versioning and enabling it is an irreversible bucket-level choice.

Primary AWS references:

- [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [S3 Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html)
- [Configuring Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-configure.html)
- [S3 SigV4 header signing examples](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html)

The object-storage interface remains provider-configurable at application startup. S3 is the production choice; the local filesystem implementation remains for development and tests.

## 1. Private user-data bucket

Create a general-purpose bucket such as `orbit-private-data-<environment>` in the application AWS account.

Required bucket configuration:

- S3 Versioning enabled.
- S3 Block Public Access enabled at both account and bucket levels. This Terraform module configures the bucket-level block; the account-level setting is a separate account-wide guardrail and must be enabled/verified by the AWS account administrator.
- Object Ownership set to `BucketOwnerEnforced`; ACLs disabled.
- Default SSE-KMS encryption with a dedicated customer-managed KMS key.
- Bucket policy denies requests without TLS and enforces the exact approved KMS encryption configuration.
- The bucket and KMS key have Terraform `prevent_destroy` lifecycle protection to reduce accidental loss of retained user objects or their decryption key.
- No public website hosting, anonymous access, browser-direct uploads or public object ACLs.
- No lifecycle expiration for current or noncurrent object versions until the retention/backup policy is approved.
- Backup copies, if enabled, must be managed separately and must be included in the deletion-ledger restore protocol.

Objects retain opaque owner-scoped keys of the form `<user-uuid>/<object-uuid>.<extension>`. No email, name, source title or content is used in an S3 key.

The adapter writes with `If-None-Match: *` to avoid replacing an existing current object. It uses ECS/Fargate task-role credentials where available and supports an explicit AWS key pair for controlled local use. It signs S3 REST requests with SigV4 and requests SSE-KMS; a configured KMS key ID selects the customer-managed key.

### Version-aware deletion

A normal `DeleteObject` on a versioned bucket can leave older object versions behind. ORBIT must not treat a delete marker as physical deletion. The S3 adapter lists all versions and delete markers for the exact key and permanently deletes each version ID. Account deletion additionally purges the entire owner prefix so files written before a failed database insert are removed too.

Before any account-wide purge, the worker writes an immutable owner fence at `_orbit/deleting/<user-uuid>`. Both the local and S3 adapters reject new source/export writes after this marker exists. They also check the marker after publishing a new object and remove the object if deletion raced the upload. The account-wide purge then removes all versions under `<user-uuid>/` and verifies the prefix is empty. The small deletion marker is deliberately retained so late jobs cannot recreate private files for a deleted account.

### IAM separation

Use distinct workload roles, not one shared long-lived user key:

- **API role:** `GetObject`, `PutObject` and `DeleteObjectVersion` only under UUID owner prefixes, `ListBucketVersions` scoped to UUID owner prefixes, and `ListBucket` scoped only to `_orbit/deleting/*` for the marker check. It cannot enumerate arbitrary bucket keys or alter the account marker.
- **Worker role:** `GetObject`, `PutObject` and `DeleteObjectVersion` only under UUID owner prefixes; separate `PutObject` permission only for `_orbit/deleting/*`; `ListBucketVersions` scoped only to UUID owner prefixes; and `ListBucket` scoped only to the deletion-marker prefix. It can create the permanent owner marker and purge owners selected by durable deletion-job receipts. It does not enumerate the permanent marker prefix for recovery. It must not change bucket policy, versioning, public access, default encryption or KMS key policy.
- **Ledger API/worker roles:** the API appends deletion intents. The worker also needs narrowly scoped ledger `GetObject`/`PutObject` because it must finish a previously reserved append after an API interruption; neither role may delete ledger objects or alter retention.
- **Restore operator role:** a dedicated role in the application account. On the isolated, versioned staging restore bucket it receives only owner-prefix `DeleteObjectVersion`, marker-only `PutObject`, owner-prefix-scoped `ListBucketVersions` and marker-prefix-scoped `ListBucket`; it receives no `GetObject` or ordinary user-object `PutObject`. Its staging KMS permission is limited to `GenerateDataKey` and `DescribeKey` for markers. It has read-only access to ledger objects and ledger KMS decryption in the security/backup account, no access to the live private-data bucket, and no ability to write/delete ledger records. Audit the effective role (including all attached policies) before a real restore.
- **KMS roles:** grant only the required encrypt/decrypt/data-key actions to API and worker roles. Do not grant KMS administration to application roles.

The S3 adapter checks the owner marker with a `ListObjectsV2` request for that exact marker key. This allows `s3:ListBucket` to be granted only for the `_orbit/deleting/*` prefix; using `HeadObject` for a missing marker would require a broader unconditioned bucket-list permission to reliably distinguish 404 from 403. No component enumerates permanent marker versions for routine recovery: the worker uses durable deletion-job receipts and an owner-prefix purge, so `ListBucketVersions` is limited to UUID owner prefixes.

## 2. Independent account-deletion ledger

Create a separate general-purpose bucket such as `orbit-deletion-ledger-<environment>` in a dedicated security/backup AWS account. This must be separate from the application account and from every database/object-backup restore domain, including the staging restore bucket. Do not reuse the user-data or restore bucket.

Required properties:

- Versioning and S3 Object Lock enabled at bucket creation.
- Default Object Lock retention in **COMPLIANCE** mode.
- Default SSE-KMS encryption with a dedicated ledger customer-managed KMS key, with a bucket policy denying writes that omit SSE-KMS or specify a different key.
- Ledger writer requests explicitly send the configured KMS key ID; API and worker production configuration must set `ORBIT_DELETION_LEDGER_KMS_KEY_ID`.
- TLS-only bucket policy, Block Public Access and BucketOwnerEnforced ownership.
- No application/worker permission for `DeleteObject`, `DeleteObjectVersion`, `PutObjectRetention`, `PutObjectLegalHold`, `BypassGovernanceRetention`, bucket policy changes or versioning changes.
- Separate API and worker workload roles. The worker has narrowly scoped read/write access because it may complete a pending append reserved by the API before a crash; the restore identity is read-only. The ledger bucket policy requires every `PutObject` under `ledger/*` to use `If-Match` or `If-None-Match`; immutable `events/*` and `by-user/*` objects specifically require `If-None-Match: *`, while the mutable `head.json` uses `If-Match` for compare-and-swap and `If-None-Match: *` for initial creation.
- Object Lock retention must cover at least the oldest restorable database or object backup.

**Do not create the Object Lock bucket or set its retention period until the backup-retention policy is approved.** Compliance-mode retention is intentionally difficult to reverse. No number of days is approved in the current product policy. The ledger-retention period must be greater than or equal to the maximum period during which an older database or object backup can be restored.

### Append-log protocol

The ledger uses a single-writer compare-and-swap head with sequential immutable event objects. This avoids depending on an eventually changing paginated listing as a restore high-water mark.

- `head.json` records the committed sequence number and last event digest. It can advance only with an S3 `If-Match` condition against the ETag just read.
- Each event is a versioned JSON envelope under a zero-padded sequence key. Event objects are created with `If-None-Match: *`; an existing key is never overwritten.
- The event contains only a stable user UUID, deterministic event UUID, schema version, event type, server timestamp, sequence, previous digest, current digest and an integrity signature. It must not contain email, names, credentials, sessions, source text, memories, provider requests or object contents.
- The event chain uses SHA-256 digests and an HMAC signature whose key is held separately from the bucket credentials. The application cannot remove prior event versions.
- Readers recompute each event UUID from the owner UUID and ledger namespace, and reject duplicate owners or event IDs in the committed sequence.
- A writer reservation/pending state in the head serializes append operations and makes an interrupted append recoverable. A subsequent writer must complete or validate the pending event before reserving a new sequence.
- The API's account-deletion hook must wait for the ledger append to be durably committed before Better Auth removes the identity or the application begins destructive purge. If the ledger is unavailable or integrity verification fails, the hook fails closed.
- The online worker stores a worker-only contiguous sequence/digest cursor in `orbit.deletion_ledger_checkpoint` (migration 021). The job receipt and cursor advance commit in the same database transaction, so a crash can cause a safe replay but cannot skip an unrecorded deletion. On first use the cursor is at genesis and the full chain is verified; later online passes verify only the suffix after the stored digest, including event HMACs, owner-derived event IDs and the immutable `by-user` index. A missing job is recreated idempotently. Restore does not trust or use this online cursor: it always verifies every event from sequence 1 through the committed head.

The restore reader captures the committed head sequence/digest as its high-water mark, reads every event from sequence 1 through that number, and verifies sequence continuity, hash chaining, HMAC integrity and the final digest. A missing event, invalid signature, missing head, incomplete event set or unreachable ledger fails closed. A restore must never treat an absent/unavailable ledger as an empty ledger.

The database deletion job ID should be the deterministic ledger event UUID. The event is the irreversible intent; the database job is a retryable projection.

**Online recovery cost and retry behavior:** the worker still checks the ledger/queue recovery path every 30 seconds, but a steady-state ledger pass reads only the suffix after the worker-only committed checkpoint; restore remains a full-chain verification from genesis. The worker no longer lists every permanent owner marker on a recurring timer. Every completed deletion without a final-purge receipt—including legacy completed jobs, for which the old sweep left no durable proof—receives one owner-prefix purge after a five-minute grace period. The worker then records `storage_fence_verified_at`. Recovery is capped at 100 eligible jobs per pass. Failed purges leave that receipt unset and persist `storage_fence_last_attempt_at`; they become eligible again after a five-minute backoff, ordered behind other eligible jobs so one failing owner cannot starve the queue. This gives an upload that passed its preflight marker check time to finish its bounded S3 request/retry sequence; the final purge catches a process that died before postflight. The permanent marker still rejects new writes.

## 3. Restore boundary

Restore into an isolated, fenced staging environment:

1. Restore the PostgreSQL backup and object backup; keep API traffic, workers, schedules and hosted AI disabled.
2. Read the independent ledger high-water mark and verify the full event chain.
3. For every deletion intent, revoke identity/session rows, purge all user-owned DB rows and queue metadata, write the S3 owner deletion fence, and purge every restored object version for that owner.
4. Verify no identity, application row, delayed job, object version or delete marker remains for each deleted user.
5. Record a restore manifest containing the backup identifier/time, ledger high-water mark/digest, event count, deleted-user count, start/completion timestamps and failure count. Do not include personal content or email addresses.
6. Re-running reconciliation must be safe. Any failed ledger read, integrity check or purge keeps the environment fenced.
7. Promote staging only after all events through the recorded high-water mark are reconciled and the final integrity checks pass.

The restore runbook must also account for new deletion intents arriving while restoration is running: capture a high-water mark, reconcile through it, then re-read the head immediately before promotion and repeat until the head is unchanged across the final validation window. The operator must define a maintenance/fencing mechanism so new writes cannot race the final promotion.

## 4. Deployment and verification checklist

- [ ] Approve database and object backup frequency, retention, RPO/RTO, encryption, regions, legal-hold handling and secure expiry.
- [ ] Approve `maximum_restorable_backup_age_days` and set `deletion_ledger_retention_days` to at least that value; Terraform now blocks a plan/apply when ledger retention is shorter. Document the irreversible setting and test it in a non-production AWS account first.
- [ ] Provision the live private-data bucket and customer-managed KMS key, with owner-prefix-only API/worker IAM roles.
- [ ] Provision the isolated staging restore bucket and a distinct restore role. The role may purge only this bucket and read, but never write, the independent ledger.
- [ ] Provision the deletion-ledger bucket in the separate security/backup account, its customer-managed KMS key, Object Lock and separate API/worker writer plus restore-reader permissions.
- [ ] Deploy API and worker with their separate task roles and set `ORBIT_STORAGE_DRIVER=s3`, `ORBIT_S3_BUCKET`, `ORBIT_S3_REGION` and `ORBIT_S3_KMS_KEY_ID`.
- [x] Add automated S3 adapter tests for conditional create, same-key retry, content read, exact-key all-version delete, delete-marker removal, paginated owner-prefix purge and KMS request signing.
- [ ] Verify the adapter against a disposable versioned S3 bucket and confirm effective KMS encryption, owner-only IAM access and policy enforcement.
- [ ] Verify account deletion with uploads racing the owner fence, database-insert failure/orphan objects, worker crash/retry and a second worker claim.
- [x] Implement the signed append-only ledger, API write-before-delete hook and worker ledger-to-job reconciliation in application code (migration 019).
- [ ] Exercise the restore runner with pre-deletion database/object backups in a disposable AWS account; inject missing/corrupt events, pending append, failed ledger reads, high-water mark changes, partial object purge and repeated reconciliation.
- [ ] Run the read-only database security inventory against the deployed database; CI on a disposable database is not a substitute.

## Current status

The local development stack uses two SeaweedFS 4.60 services for S3 API integration and restore testing. Start them with `docker compose --profile s3-test up -d seaweedfs seaweedfs-ledger`, set the `ORBIT_TEST_S3_*` variables described in `docs/DEVELOPMENT.md`, and run `npm run test:storage:s3` or `npm run test:restore:local` after the disposable database prerequisites are configured. The services are optional; ordinary development still defaults to the filesystem driver.

The S3 data adapter, local/S3 configuration switch, production environment validation, ECS task-role credential lookup, SigV4 signing, conditional object creation, SSE-KMS requests, version-aware deletion and account write fence are implemented in this branch. Automated adapter tests cover SigV4 reference signing, object reads/writes, all-version deletion, owner-prefix pagination and local write fencing. Live AWS conformance, bucket/key/IAM provisioning and production deployment remain outstanding.

The append-only deletion-ledger client, deterministic owner-derived event IDs, CAS head, pending-append recovery, hash/HMAC verification, API write-before-delete hook, worker ledger-to-job reconciliation, restricted Better Auth identity cleanup (migration 019), sequence/digest pairing (migration 020), worker-only online cursor (migration 021), and delayed final-purge receipt (migration 022) are implemented in code. The online cursor commits with the job receipt; the online verifier reads only the suffix after the stored digest and checks immutable owner indexes. A completed deletion gets one delayed final owner-prefix purge after a five-minute grace, with a persistent retry receipt. Restore continues to read and verify the full event chain from genesis. Terraform enforces conditional ledger writes and confines the restore role to the isolated staging bucket's marker/version-purge operations. The fenced staging restore runner at `scripts/restore-reconcile.mjs` writes a required manifest with a SHA-256 result digest. The earlier baseline CI #695 covered the worker-only ledger checkpoint and delayed final purge. The latest completed full workflow was ORBIT CI #726 on 31 December 2026 at commit `f95db47464c02e76b8d78bb27966b259270ec8c6` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53045884366)); all 41 steps passed, including database/RLS/grants/security, storage/package tests, API/worker builds, parser sandbox checks, lifecycle E2E, bounded teardown, worker parser-child tests, web build and CI resource cleanup. ORBIT CI #729 passed all 41 workflow steps on code commit `16f9e0b2985ddce8dbd4f62efed377875dfd4705` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53046185361)), including the final restore-role version-list scope, IAM regression test and full E2E. CI uses disposable services and mocks only; no AWS resources have been provisioned. Live IAM/KMS/Object Lock conformance, backup-retention/RPO/RTO approval and a pre-deletion AWS restore drill remain open. ORBIT is not production-ready.

## 5. Cost-free local development boundary

The local filesystem adapter is available for development and automated tests. It stores owner-scoped files beneath `ORBIT_STORAGE_DIR`, creates files without overwriting conflicting content, retains a permanent local owner-deletion marker, rejects later writes and removes all files beneath a fenced owner directory. These tests do not require an AWS account or paid cloud services.

The local filesystem adapter is **not** an S3 emulator. It has no object-version history, S3 delete markers, S3 conditional request semantics, IAM policy evaluation, KMS encryption or Object Lock retention. The separate SeaweedFS integration uses real SigV4 HTTP requests against a local S3-compatible server, but it does not establish live AWS conformance.

The local filesystem driver is not versioned and cannot execute the version-aware restore protocol. The repository now has a separate, explicitly gated local S3-compatible mode for restore testing: it requires `ORBIT_RESTORE_ALLOW_LOCAL_S3=true`, non-production mode, distinct loopback HTTP endpoints for data and ledger, and loopback PostgreSQL restore connections. Production mode continues to require the AWS KMS configuration and the same staging role/database/cluster/bucket identity checks.

**Local-first work is the default until AWS funding is available.** Continue to run PostgreSQL, filesystem storage, package tests, worker tests, parser sandbox tests, application builds, Terraform formatting/validation and static IAM policy assertions in local development or CI. Do not provision AWS resources or run Terraform apply to satisfy these checks.

The repository includes two locally persisted SeaweedFS S3-compatible services (Compose profile `s3-test`): one for restored private objects and one for the independent deletion-ledger endpoint. The first integration runs the actual SigV4 adapters against versioned temporary buckets and tests create-only retries/conflicts, version/delete-marker enumeration, owner-prefix purge, owner isolation/write fences, concurrent distinct-owner appends, same-owner retry idempotency, full-chain/checkpoint verification and fail-closed HMAC corruption detection.

The full local restore test, `npm run test:restore:local`, goes beyond the restore-core test: it clones the disposable PostgreSQL `orbit` database, temporarily enables the two restore-only roles, creates disposable Better Auth identities and active pg-boss work, uploads versioned private objects, appends a signed deletion intent on the separate ledger service, and invokes the production `scripts/restore-reconcile.mjs` twice. It verifies that the deleted identity, application row, active queue job, all owner object versions and delete markers are gone; a separate user's identity, row, queue job and object remain; the deletion receipt maps to the ledger sequence/digest; and the result manifest digest is correct. CI #765 passed this complete drill plus the full ORBIT workflow.

The data and ledger SeaweedFS services use separate persistent volumes/endpoints, and the PostgreSQL restore database is a separate cloned database. They still share one local host/CI machine and one PostgreSQL server. This is local recovery evidence, not proof of independent physical failure domains or separate security accounts. It does not prove AWS IAM account separation, live KMS encryption or Object Lock COMPLIANCE retention; those remain AWS-only release gates.