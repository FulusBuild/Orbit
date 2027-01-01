# Account deletion across backup and restore

**Status: design contract only, not implemented or tested end to end.** ORBIT does not currently include a backup system, restore runner, external deletion ledger, or production object-storage adapter. The online account-deletion path has passed purge-failure/retry and duplicate-worker fencing E2E in CI #418 and the full branch-head suite reran those checks in ORBIT CI #579 ([run](https://github.com/FulusBuild/Orbit/actions/runs/52975082943)). The expanded branch-head E2E also covers memory/source/import deletion interactions. Those tests do not implement or verify the external ledger, restore runner, or backup reconciliation specified here. This document defines the required contract before beta.

## Why the database deletion job is not enough

The `orbit.account_deletion_jobs` table coordinates normal online deletion. It is not a restore-safe record: restoring a database snapshot taken before deletion can restore the user, sessions, memories, sources, exports, tombstones, and pending work.

A database backup and the ordinary private-file backup may also contain objects already deleted from the live system. Removing the live row or object cannot remove a copy from an older snapshot.

**A deletion must therefore leave an independently durable record outside every database and file-backup restore set.** Restore must replay that record before the restored environment can accept traffic.

## Required deletion-ledger contract

The ledger is an append-only external service or object store, operationally separate from PostgreSQL and from the storage snapshots being restored. Suitable implementations may use immutable/versioned object storage with separate IAM roles and retention controls. The provider is not selected yet.

For each confirmed account-deletion request, append an idempotent deletion-intent event before Better Auth removes the identity or application data is purged. The write must be durably acknowledged. If it is unavailable, invalid, or cannot be verified, the deletion path must fail closed before destructive deletion proceeds.

The deletion intent is authoritative and must not be rolled back or deleted because a later purge step failed. The existing database job then retries the operational purge.

The ledger must also be an online recovery source, not only a restore artifact. Use the ledger event UUID as the durable account-deletion job ID. After the ledger append, materialize the corresponding `orbit.account_deletion_jobs` row idempotently. A startup/periodic ledger-to-job reconciler must recreate a missing job if the process crashes after the external append but before the database write commits. If the Better Auth deletion flow fails after the intent is durable, the intent remains authoritative: the reconciler must revoke the account's remaining sessions and finish deletion rather than silently abandoning the request. Repeated ledger reads and job materialization must be safe.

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
