# ORBIT AWS private storage infrastructure

This Terraform root provisions three separate storage trust domains:

1. A private source/export bucket in the application AWS account, accessible only to the API and worker roles.
2. A versioned, isolated staging restore bucket in the application AWS account, accessible only to a dedicated restore role.
3. A versioned S3 Object Lock deletion-ledger bucket in a separate security/backup AWS account.

The ledger provider assumes a provisioning role in the security/backup account. Terraform resolves caller identity through both the application provider and the assumed ledger provider and fails validation if the resulting account IDs are equal. It also checks that the ledger provisioning role belongs to the ledger provider's resolved account and that the API, worker and staging-restore roles belong to the application account. The API and worker roles are cross-account principals allowed to read/write ledger objects but are not granted bucket, Object Lock, retention, lifecycle, KMS-key or IAM administration. The staging restore role receives only owner-prefix `s3:DeleteObjectVersion`, marker-prefix `s3:PutObject`, owner-prefix-scoped `s3:ListBucketVersions` and marker-prefix-scoped `s3:ListBucket` on the isolated restore bucket; it does not receive `s3:GetObject` or ordinary user-object writes. Its staging KMS access is limited to `GenerateDataKey` and `DescribeKey`. It can read ledger objects and decrypt them with the ledger KMS key, but cannot write/delete ledger records or access the live private-data bucket. Review all effective IAM policies at deployment, since out-of-band role attachments can broaden these permissions.

## Before using Terraform

The ledger module configures S3 Object Lock in COMPLIANCE mode. That setting is intentionally irreversible for the retention period. Do not apply this configuration until the operator has approved:

- The maximum age of any database and object backup that may be restored.
- Backup frequency, retention, recovery-point and recovery-time objectives.
- Ledger retention at least as long as the oldest restorable backup.
- Encryption/key ownership, key rotation, legal hold and secure-expiry operations.
- The security-account administration, break-glass and restore-operator model.

The required deletion_ledger_retention_days variable has no default. Terraform cannot apply the ledger module unless an explicit positive duration is supplied. This repository does not choose that duration.

## Inputs and commands

Supply three distinct globally unique bucket names (live private data, isolated staging restore, and deletion ledger), both AWS regions, exact API/worker role ARNs, a distinct staging restore role ARN in the application account, the security-account provisioning role ARN, maximum restorable backup age and approved ledger retention duration through an approved configuration pipeline. Do not put AWS access keys, HMAC keys or other secrets in Terraform variables.

From this directory:

    terraform init
    terraform fmt -check -recursive
    terraform validate
    terraform plan

Review the plan with the security/account owners before applying it.

After provisioning, set the API and worker environment variables for the live S3 bucket/KMS key, deletion-ledger bucket/region/KMS key and HMAC integrity key. Production API/worker validation requires `ORBIT_DELETION_LEDGER_KMS_KEY_ID`. For restore, run with the dedicated staging restore role and set `ORBIT_S3_BUCKET`/`ORBIT_S3_KMS_KEY_ID` to the isolated restore bucket/key, never the live private-data bucket. Store the HMAC key in a secret manager independently from AWS credentials. The HMAC key must be backed up/recoverable through an independently controlled process; losing it prevents ledger integrity verification. Key rotation requires a versioned key-rotation protocol and must not invalidate prior events.

The live and restore data buckets enforce TLS and the exact SSE-KMS key. Both have Terraform `prevent_destroy` protection. The ledger bucket additionally enforces its exact SSE-KMS key, blocks object-version deletion, requires conditional headers on all ledger writes (and create-only `If-None-Match: *` for immutable event/index objects), and has default COMPLIANCE retention. Bucket-level Block Public Access is configured here; account-level Block Public Access remains an AWS account-wide administrative guardrail to enable and verify separately. Runtime roles do not receive delete, retention-bypass or bucket configuration permissions.

The earlier baseline CI #695 covered the worker-only ledger checkpoint and delayed final purge. The latest completed full verification is ORBIT CI #726 on 31 December 2026 at commit `f95db47464c02e76b8d78bb27966b259270ec8c6` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53045884366)), which passed all 41 steps, including Terraform formatting/validation, database/RLS/grant/security checks, storage/package tests, parser sandbox validation, lifecycle E2E, bounded teardown, worker parser-child tests and the web build. The follow-up ORBIT CI #729 on commit `16f9e0b2985ddce8dbd4f62efed377875dfd4705` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53046185361)) adds an automated assertion that worker and restore `ListBucketVersions` policies exclude the permanent marker prefix, and its full lifecycle E2E was still running when this note was updated. These modules remain provisioning templates, not proof of live AWS configuration. Run the S3 conformance tests against a disposable versioned bucket and inspect effective bucket policies, IAM permissions, Object Lock default retention and KMS key policy after applying them. Do not enable production account deletion until the external ledger and worker reconciliation have passed AWS-backed failure/recovery tests.
