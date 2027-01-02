output "bucket_name" {
  value = aws_s3_bucket.private_data.bucket
}

output "bucket_arn" {
  value = aws_s3_bucket.private_data.arn
}

output "kms_key_arn" {
  value = aws_kms_key.private_data.arn
}

output "api_policy_arn" {
  value = try(aws_iam_policy.api[0].arn, null)
}

output "worker_policy_arn" {
  value = try(aws_iam_policy.worker[0].arn, null)
}

output "restore_policy_arn" {
  value = try(aws_iam_policy.restore[0].arn, null)
}
