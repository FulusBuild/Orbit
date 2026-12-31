# ORBIT AWS private storage infrastructure

This Terraform root provisions two separate S3 trust domains:

1. A private source/export bucket in the application AWS account.
2. A versioned S3 Object Lock deletion-ledger bucket in a separate security/backup AWS account.

The ledger provider assumes a provisioning role in that second account. The API and worker roles are cross-account principals allowed to read/write ledger objects, but are not granted bucket, Object Lock, retention, lifecycle, KMS-key or IAM administration. The restore role receives read-only ledger access.

## Before using Terraform

The ledger module configures S3 Object Lock in COMPLIANCE mode. That setting is intentionally irreversible for the retention period. Do not apply this configuration until the operator has approved:

- The maximum age of any database and object backup that may be restored.
- Backup frequency, retention, recovery-point and recovery-time objectives.
- Ledger retention at least as long as the oldest restorable backup.
- Encryption/key ownership, key rotation, legal hold and secure-expiry operations.
- The security-account administration, break-glass and restore-operator model.

The required deletion_ledger_retention_days variable has no default. Terraform cannot apply the ledger module unless an explicit positive duration is supplied. This repository does not choose that duration.

## Inputs and commands

Supply unique bucket names, regions, exact API/worker role ARNs, the security-account provisioning role ARN, read-only restore role ARN and approved retention duration through an approved configuration pipeline. Do not put AWS access keys, HMAC keys or other secrets in Terraform variables.

From this directory:

    terraform init
    terraform fmt -check -recursive
    terraform validate
    terraform plan

Review the plan with the security/account owners before applying it.

After provisioning, set the API and worker environment variables for S3 storage, ledger bucket/region and the HMAC integrity key. Store the HMAC key in a secret manager independently from AWS credentials. The HMAC key must be backed up/recoverable through an independently controlled process; losing it prevents ledger integrity verification. Key rotation requires a versioned key-rotation protocol and must not invalidate prior events.

The S3 data bucket enforces TLS and SSE-KMS. The ledger bucket additionally blocks object-version deletion and has default COMPLIANCE retention. Runtime roles do not receive delete, retention-bypass or bucket configuration permissions.

These modules are provisioning templates, not proof of live AWS configuration. Run the S3 conformance tests against a disposable versioned bucket and inspect effective bucket policies, IAM permissions, Object Lock default retention and KMS key policy after applying them. Do not enable production account deletion until the external ledger and worker reconciliation have passed AWS-backed failure/recovery tests.
