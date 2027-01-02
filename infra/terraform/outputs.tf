output "private_data_bucket_name" {
  value = module.private_data.bucket_name
}

output "private_data_bucket_region" {
  value = var.aws_region
}

output "private_data_kms_key_arn" {
  value = module.private_data.kms_key_arn
}

output "restore_data_bucket_name" {
  value = module.restore_data.bucket_name
}

output "restore_data_bucket_arn" {
  value = module.restore_data.bucket_arn
}

output "restore_data_bucket_region" {
  value = var.aws_region
}

output "restore_data_kms_key_arn" {
  value = module.restore_data.kms_key_arn
}

output "private_data_api_policy_arn" {
  value = module.private_data.api_policy_arn
}

output "private_data_worker_policy_arn" {
  value = module.private_data.worker_policy_arn
}

output "deletion_ledger_bucket_name" {
  value = module.deletion_ledger.bucket_name
}

output "deletion_ledger_bucket_arn" {
  value = module.deletion_ledger.bucket_arn
}

output "deletion_ledger_kms_key_arn" {
  value = module.deletion_ledger.kms_key_arn
}

output "deletion_ledger_retention_days" {
  value = var.deletion_ledger_retention_days
}
