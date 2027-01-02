# Account deletion across backup and restore

**Status: application code and restore-target safeguards are implemented.** The latest completed full 41-step verification is ORBIT CI #726 on 31 December 2026 at commit `f95db47464c02e76b8d78bb27966b259270ec8c6` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53045884366)). ORBIT CI #729 passed all 41 workflow steps on code commit `16f9e0b2985ddce8dbd4f62efed377875dfd4705` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53046185361)), including the restore-role IAM prefix assertion and full lifecycle E2E. The application includes version-aware private S3 storage, permanent owner write fences, an append-only S3 deletion-intent ledger with pending-append recovery and SHA-256/HMAC verification, owner-derived deterministic event IDs, a worker-only incremental online checkpoint (migration 021), delayed final owner-prefix purge and retry-backoff receipts (migration 022), the Better Auth write-before-delete hook, worker ledger-to-job reconciliation, and the fenced restore runner at `scripts/restore-reconcile.mjs`. CI #726 passed database/RLS/grant/security checks, storage/package tests, API/worker builds, parser sandbox validation, full lifecycle E2E, bounded cleanup of all processes and mock servers, worker parser-child tests, web build and runner cleanup. CI #729 also passed the final restore IAM scope test; neither run exercises a live AWS restore. AWS production acceptance remains outstanding: no AWS resources have been provisioned and no live AWS restore drill has been run. Terraform defines separate live-data, staging-restore and security-account ledger buckets; live IAM/KMS/Object Lock conformance, backup-retention/RPO/RTO approval, backups and a pre-deletion restore drill remain unverified.

## Restore runner

The repository includes `scripts/restore-reconcile.mjs`. It is deliberately a staging-only, fail-closed command; it does not start services, promote a deployment or configure cloud infrastructure. Terraform provisions a separate versioned staging restore bucket and a dedicated application-account restore role. The restore role has no access to the live private-data bucket. On the isolated restore bucket its policy permits only owner-prefix `DeleteObjectVersion`, marker-only `PutObject`, owner-prefix `ListBucketVersions`, and marker-prefix `ListBucket`; it does not grant `GetObject` or ordinary user-object writes. Its staging KMS policy is limited to `GenerateDataKey` and `DescribeKey` for deletion-marker creation. Separately, the same operator role can read ledger objects and decrypt with the ledger KMS key, but cannot write or delete ledger records. Review effective IAM permissions at deployment because other attached policies can expand the effective role.

After restoring the database and private-object backup into isolated staging, keep the API, workers, schedules and hosted AI stopped. Provision the two restore-only PostgreSQL privilege identities in that isolated staging cluster:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/restore-runtime-grants.sql
```

The script creates `orbit_restore_worker` and `orbit_restore_queue` as NOLOGIN roles. It grants them inherited access to the existing `orbit_worker` and `orbit_queue` privilege groups, but explicitly prevents either restore identity from using `SET ROLE` to become the parent runtime role. This reuses the existing owner-scoped RLS policies and least-privilege SQL grants instead of inventing a weaker restore-only policy. **Run this script only on the isolated restore target.** Do not enable LOGIN for these roles on a live application cluster. Set unique passwords and LOGIN only after the staging database and network are isolated. Do not reuse `orbit_worker`, `orbit_queue`, API credentials or migration credentials for the restore connection.

The restore worker group inherits the restricted SECURITY DEFINER auth cleanup function but still cannot directly delete `authn.user`; its application-row delete remains subject to the worker owner-context RLS policy. The restore queue group inherits the pg-boss runtime table grants needed to purge active and archived tasks.

Configure the PostgreSQL `cluster_name` setting on the staging database service to a unique value beginning with `orbit-staging-`; this server-side setting is not copied by a database snapshot. Set the expected values independently from the connection URLs:

- `ORBIT_RESTORE_TARGET=staging`
- `ORBIT_RESTORE_FENCED=true` (an operator attestation only; it is not a technical traffic-fence check)
- `ORBIT_RESTORE_BACKUP_ID` to the snapshot identifier
- `ORBIT_RESTORE_MANIFEST_PATH` to a protected operator-controlled path
- `ORBIT_RESTORE_EXPECTED_DATA_BUCKET` and `ORBIT_RESTORE_EXPECTED_LEDGER_BUCKET` to the exact staging and independent ledger bucket names
- `ORBIT_RESTORE_WORKER_DATABASE_URL` and `ORBIT_RESTORE_QUEUE_DATABASE_URL` using the two staging-only restore roles
- `ORBIT_RESTORE_EXPECTED_WORKER_DATABASE`, `ORBIT_RESTORE_EXPECTED_WORKER_ROLE` and `ORBIT_RESTORE_EXPECTED_WORKER_CLUSTER_NAME`
- `ORBIT_RESTORE_EXPECTED_QUEUE_DATABASE`, `ORBIT_RESTORE_EXPECTED_QUEUE_ROLE` and `ORBIT_RESTORE_EXPECTED_QUEUE_CLUSTER_NAME`
- The isolated staging restore S3 bucket and its KMS key (never the live production private-data bucket)
- The independent deletion-ledger bucket, its KMS key and HMAC integrity key

## Cost-free local restore rehearsal

The CI/local rehearsal uses the same production restore command but opts into a deliberately constrained local mode. It requires `ORBIT_RESTORE_ALLOW_LOCAL_S3=true`, `NODE_ENV` other than production, loopback-only PostgreSQL connections, two distinct loopback HTTP S3 endpoints and no KMS key variables. The option is rejected in production. Do not use this mode for a deployed restore.

After applying migrations, Better Auth/pg-boss schemas, queue grants and `scripts/restore-runtime-grants.sql` to a disposable local `orbit` database, start both SeaweedFS services and set the PostgreSQL `cluster_name` to an `orbit-staging-*` value. Run `npm run test:restore:local`. It clones the database, creates test identities/jobs/objects and a signed deletion event, invokes the actual restore command twice, verifies deleted and preserved owner state, checks the receipt and manifest digest, then drops the clone, disables temporary role logins and removes all S3 object versions/buckets. The test harness refuses non-loopback targets.

ORBIT CI #765 passed this real PostgreSQL/S3 local rehearsal. The cloned database and both SeaweedFS instances share one local host/CI machine; this does not prove independent physical failure domains, live AWS IAM/KMS behavior, Object Lock retention or a restore from an actual production backup. Those remain separate production release gates.

Build and run:

```sh
npm run restore:reconcile
```

Before reading the ledger or deleting any object, the runner compares the live `current_database()`, `current_user` and PostgreSQL `cluster_name` returned by each connection with the independently supplied expected database, restore-role and staging-cluster values. It refuses to continue unless both connections match; restore role names must use the `orbit_restore_` prefix, cluster names must use the `orbit-staging-` prefix, and the worker/queue roles must differ. It also requires the configured S3 bucket names to match the exact expected staging-data and ledger bucket names. A target mismatch aborts before ledger enumeration or destructive work. The runner requires `ORBIT_RESTORE_MANIFEST_PATH` before it opens the database pools; there is no stdout-only manifest fallback. It reads the ledger without settling/mutating pending ledger events, uses the configured ledger KMS key, verifies the full sequence/hash/HMAC chain, fences each owner in the isolated restored-object bucket, purges every object version under that owner prefix, deletes matching active/archived pg-boss payloads, invokes the restricted auth identity cleanup function, removes the ORBIT user row and records a completed deletion receipt. It repeats the ledger read until the high-water mark stabilizes, then writes a manifest with backup ID, ledger high-water mark/digest, event count, deleted-owner count, queue purge count and a SHA-256 `resultDigest` over the manifest contents (excluding the digest field itself). Both successful and failed manifests include that digest where the manifest can be written. It includes no names, email addresses or personal content.

A missing ledger head, pending append, invalid HMAC, sequence gap, unavailable bucket, unsupported queue schema, failed object purge, database failure or database/bucket identity mismatch causes a non-zero exit and a failed manifest where possible. The two environment flags do not prove that traffic is blocked or that services are stopped. The operator must enforce the fence outside this process (for example, disable ingress and background services and use staging-only database credentials/network policy that production services cannot reach). Keep the environment fenced after success until an operator verifies the manifest, confirms the ledger head has not advanced, runs the deployment database security inventory and explicitly authorizes promotion. The script does not provide an atomic barrier against a deletion request arriving after its final head check; the API must remain fenced until promotion is complete.

The restore runner is not a backup system and does not restore backups. Its automated behavior has not yet been exercised against a real S3 Object Lock bucket or a pre-deletion production-like backup. The restore acceptance tests in this document remain release gates.

## Why the database deletion job is not enough

The `orbit.account_deletion_jobs` table coordinates normal online deletion. It is not a restore-safe record: restoring a database snapshot taken before deletion can restore the user, sessions, memories, sources, exports, tombstones, and pending work.

A database backup and the ordinary private-file backup may also contain objects already deleted from the live system. Removing the live row or object cannot remove a copy from an older snapshot.

**A deletion must therefore leave an independently durable record outside every database and file-backup restore set.** Restore must replay that record before the restored environment can accept traffic.

## Required deletion-ledger contract

The selected provider is Amazon S3 in a dedicated security/backup AWS account, operationally separate from PostgreSQL and from the data-bucket/backup restore domain. The implementation uses a versioned append-only sequence, conditional head updates, immutable event keys, SHA-256 chaining and HMAC integrity. Ledger PUT requests explicitly set the designated customer-managed KMS key; the bucket policy denies missing or mismatched SSE-KMS headers. The security-account bucket and its IAM/KMS resources still require provisioning and live conformance testing.

For each confirmed account-deletion request, append an idempotent deletion-intent event before Better Auth removes the identity or application data is purged. The write must be durably acknowledged. If it is unavailable, invalid, or cannot be verified, the deletion path must fail closed before destructive deletion proceeds.

The deletion intent is authoritative and must not be rolled back or deleted because a later purge step failed. The existing database job then retries the operational purge.

The ledger must also be an online recovery source, not only a restore artifact. Use the ledger event UUID as the durable account-deletion job ID. After the ledger append, materialize the corresponding `orbit.account_deletion_jobs` row idempotently. A startup/periodic ledger-to-job reconciler must recreate a missing job if the process crashes after the external append but before the database write commits. Its online cursor is held in the worker-only `orbit.deletion_ledger_checkpoint` table and advances in the same transaction as the job receipt (migration 021); it verifies only the new suffix after the stored digest. Restore must ignore this cursor and verify the full chain from genesis. If the Better Auth deletion flow fails after the intent is durable, the intent remains authoritative: the reconciler must revoke the account's remaining sessions and finish deletion rather than silently abandoning the request. Repeated ledger reads and job materialization must be safe.

This order deliberately treats a confirmed deletion request as irrevocable. The external ledger append is the write-ahead commit point; the database job and private-file purge are retryable projections of that intent. If the ledger append fails, the auth hook must stop before removing the identity or purging application data.

Each event should contain only the minimum reconciliation data:

- A stable ORBIT user UUID and unique deletion-event UUID.
- Event schema version and event type.
- A server-generated UTC timestamp.
- A canonical payload digest and integrity proof supported by the selected ledger provider.

Do not write email addresses, names, passwords, sessions, source text, extracted memories, provider requests, or uploaded file contents to the ledger. The ledger writer must not have permission to overwrite or delete prior events. A restore reader must be read-only. Event writes must be idempotent so a request retry cannot create conflicting deletion histories.

The ledger's durability, pagination, consistency and retention must be independently testable. A restore process must be able to obtain a stable high-water mark and enumerate every committed deletion intent through that mark. It must fail closed if it cannot prove that the event listing is complete.

## Restore protocol

A restore must run in a fenced staging environment. No browser/API traffic, background workers, scheduled recovery jobs, or hosted-AI calls may start while reconciliation is pending.

1. Restore the database backup and the matching private-file/object backup into isolated staging resources.
2. Connect to the independent deletion ledger and obtain a complete, integrity-verified event listing and stable high-water mark. Do not read the ledger from the backup being restored.
3. For each deletion intent, run the same owner-scoped, idempotent purge logic against the restored data. Remove identity/session rows, application rows, imports, attempts, memories, conflicts, tombstones, exports, purge records, and every private object/version belonging to that user.
4. If any record or object cannot be removed, keep the environment fenced and retry. A partially reconciled restore must never be promoted.
5. Verify that no identity, application row, queued task, private object, or restorable object version remains for each deleted user. Record a restore-reconciliation result and the ledger high-water mark in an operational restore manifest.
6. Re-run reconciliation safely. Repetition must not recreate data, fail on already-absent rows, or delete another user's data.
7. Only after all checks pass may the operator enable API traffic, workers, scheduled recovery, or hosted AI.

The ledger itself is never rolled back to the database backup's timestamp. Reconciliation must include every deletion intent committed after that backup was taken.

## Required failure behavior

The restore must remain unavailable to users if the ledger cannot be reached, an event signature/digest is invalid, pagination is incomplete, the high-water mark cannot be proven, or any user-owned object cannot be purged.

Do not fall back to restoring the snapshot without reconciliation. Do not treat a missing ledger as an empty ledger. Do not enable queue workers during an incomplete restore, because they could recreate derived state or process data for an account that should remain deleted.

The restore manifest should contain the backup identifier/time, ledger high-water mark, reconciliation start/completion times, event count, deleted-user count, failure count, and a digest of the reconciliation result. It must not contain user email addresses or content.

## Backup retention and operations

Before beta, publish explicit decisions for:

- Database and private-object backup frequency, retention windows, and restore-point objectives.
- Encryption at rest and in transit, key ownership/rotation, restore access, and separation of duties.
- Backup regions, replication, immutable retention, legal-hold handling, and secure expiry/destruction.
- The maximum age of a backup that may be restored and the required ledger-retention period.

The deletion ledger must be retained at least as long as any backup or object version that could predate a deletion event remains restorable. If backups are retained indefinitely, the ledger or an equivalent compact deletion index must also remain available indefinitely. A ledger event may be retired only after the operator can prove that no retained database or object backup can resurrect that account.

No numeric retention duration is chosen here. It must be approved against the product's legal obligations, operating model, backup costs, and recovery objectives. Until that policy and the independent ledger are implemented and restore-tested, backup/restore reconciliation remains a beta release gate.

## Acceptance tests before closing task 11b

1. Create an account with memories, source files and exports, then take a database and private-object backup.
2. Delete the live account and confirm a durable external deletion intent exists before purge begins.
3. Restore the pre-deletion database and object backup into isolated staging, replay the ledger, and prove all account and object versions are absent before the environment can be promoted.
4. Repeat reconciliation and prove it is idempotent.
5. Simulate ledger unavailability, invalid integrity proof, incomplete pagination, partial object-store failure and worker failure. Every case must keep staging fenced and recover safely on retry.
6. Verify that the reconciliation ledger is outside the restored backup domain, retained beyond the oldest restorable backup, and cannot be overwritten or deleted by the application or worker roles.
7. Verify that a restore taken after deletion also stays deleted, and that no delayed queue message can recreate data after reconciliation.
