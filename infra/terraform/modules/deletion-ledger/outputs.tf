output "bucket_name" {
  value = aws_s3_bucket.ledger.bucket
}

output "bucket_arn" {
  value = aws_s3_bucket.ledger.arn
}

output "kms_key_arn" {
  value = aws_kms_key.ledger.arn
}
