# ORBIT AWS private storage infrastructure

This Terraform root provisions three separate storage trust domains:

1. A private source/export bucket in the application AWS account, accessible only to the API and worker roles.
2. A versioned, isolated staging restore bucket in the application AWS account, accessible only to a dedicated restore role.
3. A versioned S3 Object Lock deletion-ledger bucket in a separate security/backup AWS account.

The ledger provider assumes a provisioning role in the security/backup account. The API and worker roles are cross-account principals allowed to read/write ledger objects but are not granted bucket, Object Lock, retention, lifecycle, KMS-key or IAM administration. The staging restore role receives only owner-prefix `s3:DeleteObjectVersion`, marker-prefix `s3:PutObject`, and scoped `s3:ListBucket`/`s3:ListBucketVersions` on the isolated restore bucket; it does not receive `s3:GetObject` or ordinary user-object writes. Its staging KMS access is limited to `GenerateDataKey` and `DescribeKey`. It can read ledger objects and decrypt them with the ledger KMS key, but cannot write/delete ledger records or access the live private-data bucket. Review all effective IAM policies at deployment, since out-of-band role attachments can broaden these permissions.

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

ORBIT CI #695 passed all 41 workflow steps on code commit `3a9379d39354db38bd9de79427714b1e0d16921a` ([run](https://github.com/FulusBuild/Orbit/actions/runs/53016965181)). The run includes the worker-only ledger checkpoint (migration 021), delayed final owner-prefix purge receipt (migration 022), suffix-only online ledger verification, upload/deletion-fence race coverage, and the late-upload-after-first-purge worker-restart E2E regression, alongside database/RLS/grant/security checks, parser sandbox validation and application builds. Terraform CI runs `terraform fmt -recursive`, `terraform init -backend=false` and `terraform validate`; it does not run `terraform plan` or apply infrastructure. CI uses disposable services and mocks only; it does not provision AWS or prove live S3/IAM/KMS/Object Lock/restore behavior. These modules are provisioning templates, not proof of live AWS configuration. Run the S3 conformance tests against a disposable versioned bucket and inspect effective bucket policies, IAM permissions, Object Lock default retention and KMS key policy after applying them. Do not enable production account deletion until the external ledger and worker reconciliation have passed AWS-backed failure/recovery tests.
