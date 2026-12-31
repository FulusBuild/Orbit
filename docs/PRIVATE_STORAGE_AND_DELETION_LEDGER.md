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
- **Worker role:** `GetObject`, `PutObject` and `DeleteObjectVersion` only under UUID owner prefixes; separate `PutObject` permission only for `_orbit/deleting/*); `ListBucketVersions` for UUID owner prefixes and `_orbit/deleting/*`; and `ListBucket` scoped only to the deletion-marker prefix. It can create the permanent owner marker and recover/purge marked owners. It must not change bucket policy, versioning, public access, default encryption or KMS key policy.
- **Ledger API/worker roles:** the API appends deletion intents. The worker also needs narrowly scoped ledger `GetObject`/`PutObject` because it must finish a previously reserved append after an API interruption; neither role may delete ledger objects or alter retention.
- **Restore operator role:** a dedicated role in the application account. On the isolated, versioned staging restore bucket it receives only owner-prefix `DeleteObjectVersion`, marker-only `PutObject`, and owner/marker-prefix-scoped `ListBucket` and `ListBucketVersions`; it receives no `GetObject` or ordinary user-object `PutObject`. Its staging KMS permission is limited to `GenerateDataKey` and `DescribeKey` for markers. It has read-only access to ledger objects and ledger KMS decryption in the security/backup account, no access to the live private-data bucket, and no ability to write/delete ledger records. Audit the effective role (including all attached policies) before a real restore.
- **KMS roles:** grant only the required encrypt/decrypt/data-key actions to API and worker roles. Do not grant KMS administration to application roles.

The S3 adapter checks the owner marker with a `ListObjectsV2` request for that exact marker key. This allows `s3:ListBucket` to be granted only for the `_orbit/deleting/*` prefix; using `HeadObject` for a missing marker would require a broader unconditioned bucket-list permission to reliably distinguish 404 from 403. The worker's recovery sweep also needs `ListBucketVersions` permission for the marker prefix, not only UUID owner prefixes.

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

**Online recovery cost and retry behavior:** the worker still checks the ledger/queue recovery path every 30 seconds, but a steady-state ledger pass performs a constant number of head reads; it does not reread the lifetime event history. Each new event adds an event-object read and an immutable owner-index read. The database cursor is worker-only and advances atomically with the corresponding durable job receipt. The worker also no longer lists every permanent owner marker on a recurring timer. Every completed deletion without a final-purge receipt—including legacy completed jobs from before migration 022—receives one owner-prefix purge after its five-minute grace period (legacy jobs are immediately eligible because their original completion timestamp is old). The worker then records `storage_fence_verified_at`, selected through a partial index. This gives an upload that passed its preflight marker check time to finish its bounded S3 request/retry sequence; the final purge catches a process that died before postflight. The old periodic sweep did not store proof of successful purge, so migration 022 deliberately does not grandfather old completed jobs. A failed purge leaves the receipt unset, persists `storage_fence_last_attempt_at`, and becomes eligible again after a five-minute backoff. This rotates the bounded queue so repeated failures for early owners cannot starve later completed deletions. The permanent marker still rejects new writes. The restore reader remains read-only and verifies the complete chain from genesis.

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

The S3 data adapter, local/S3 configuration switch, production environment validation, ECS task-role credential lookup, SigV4 signing, conditional object creation, SSE-KMS requests, version-aware deletion and account write fence are implemented in this branch. Automated adapter tests cover SigV4 reference signing, object reads/writes, all-version deletion, owner-prefix pagination and local write fencing. Live AWS conformance, bucket/key/IAM provisioning and production deployment remain outstanding.

The append-only deletion-ledger client, deterministic owner-derived event IDs, CAS head, pending-append recovery, hash/HMAC verification, API write-before-delete hook, worker ledger-to-job reconciliation, restricted Better Auth identity cleanup (migration 019), sequence/digest pairing (migration 020), worker-only online cursor (migration 021), and delayed final-purge receipt (migration 022) are implemented in code. The online cursor commits with the job receipt; the online verifier reads only the suffix after the stored digest and checks immutable owner indexes. A completed deletion gets one delayed final owner-prefix purge after a five-minute grace, with a persistent retry receipt. Restore continues to read and verify the full event chain from genesis. Terraform enforces conditional ledger writes and confines the restore role to the isolated staging bucket's marker/version-purge operations. The fenced staging restore runner at `scripts/restore-reconcile.mjs` writes a required manifest with a SHA-256 result digest. ORBIT CI #695 passed all 41 workflow steps on code commit `3a9379d39354db38bd9de79427714b1e0d16921a` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53016965181)). The run includes the worker-only ledger checkpoint (migration 021), delayed final owner-prefix purge receipt (migration 022), suffix-only online ledger verification, upload/deletion-fence race coverage, and the late-upload-after-first-purge worker-restart E2E regression, alongside database/RLS/grant/security checks, parser sandbox validation and application builds. Terraform CI runs `terraform fmt -recursive`, `terraform init -backend=false` and `terraform validate`; it does not run `terraform plan` or apply infrastructure. CI uses disposable services and mocks only; it does not provision AWS or prove live S3/IAM/KMS/Object Lock/restore behavior. No AWS resources have been provisioned; live IAM/KMS/Object Lock conformance, backup-retention/RPO/RTO approval and a pre-deletion restore drill remain open. ORBIT is not production-ready.
