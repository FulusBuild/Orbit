variable "aws_region" {
  description = "AWS region for the application private-data bucket."
  type        = string
}

variable "private_data_bucket_name" {
  description = "Globally unique, environment-specific private S3 bucket name."
  type        = string
}

variable "api_role_arn" {
  description = "Exact IAM role ARN used by the ORBIT API task."
  type        = string
}

variable "worker_role_arn" {
  description = "Exact IAM role ARN used by the ORBIT worker task."
  type        = string
}

variable "ledger_account_role_arn" {
  description = "Provisioning role ARN in the separate security/backup AWS account."
  type        = string
}

variable "ledger_aws_region" {
  description = "AWS region for the independent deletion-ledger bucket."
  type        = string
}

variable "deletion_ledger_bucket_name" {
  description = "Globally unique ledger bucket name in the security/backup account."
  type        = string
}

variable "restore_data_bucket_name" {
  description = "Globally unique, isolated staging restore bucket name in the application account."
  type        = string
}

variable "deletion_ledger_retention_days" {
  description = "Approved COMPLIANCE retention period. No default: must be approved before apply."
  type        = number

  validation {
    condition     = var.deletion_ledger_retention_days >= 1 && floor(var.deletion_ledger_retention_days) == var.deletion_ledger_retention_days
    error_message = "Deletion ledger retention must be a positive whole number of days approved against the maximum restorable backup age."
  }
}

variable "maximum_restorable_backup_age_days" {
  description = "Approved maximum age in days of any database or object backup that may be restored. No default."
  type        = number

  validation {
    condition     = var.maximum_restorable_backup_age_days >= 1 && floor(var.maximum_restorable_backup_age_days) == var.maximum_restorable_backup_age_days
    error_message = "Maximum restorable backup age must be a positive whole number of days."
  }
}

variable "ledger_restore_role_arn" {
  description = "Dedicated staging restore role ARN in the application account. It may purge only the isolated restore bucket and read the independent ledger."
  type        = string
}
