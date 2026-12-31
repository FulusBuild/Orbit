data "aws_caller_identity" "current" {}

data "aws_iam_policy_document" "kms" {
  statement {
    sid       = "EnableAccountAdministration"
    effect    = "Allow"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"]
    }
  }

  statement {
    sid    = "AllowApplicationDataEncryption"
    effect = "Allow"
    actions = [
      "kms:Decrypt",
      "kms:Encrypt",
      "kms:GenerateDataKey",
      "kms:DescribeKey",
    ]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = distinct([var.api_role_arn, var.worker_role_arn])
    }
  }
}

resource "aws_kms_key" "private_data" {
  description             = "ORBIT private source/export object encryption"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.kms.json

  lifecycle {
    prevent_destroy = true
  }

  tags = {
    Application = "ORBIT"
    DataClass   = "private-user-data"
  }
}

resource "aws_kms_alias" "private_data" {
  name          = "alias/orbit-private-data-${replace(var.bucket_name, ".", "-")}"
  target_key_id = aws_kms_key.private_data.key_id
}

resource "aws_s3_bucket" "private_data" {
  bucket        = var.bucket_name
  force_destroy = false

  lifecycle {
    prevent_destroy = true
  }

  tags = {
    Application = "ORBIT"
    DataClass   = "private-user-data"
  }
}

resource "aws_s3_bucket_ownership_controls" "private_data" {
  bucket = aws_s3_bucket.private_data.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "private_data" {
  bucket                  = aws_s3_bucket.private_data.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "private_data" {
  bucket = aws_s3_bucket.private_data.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "private_data" {
  bucket = aws_s3_bucket.private_data.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.private_data.arn
    }
    bucket_key_enabled = true
  }
}

data "aws_iam_policy_document" "bucket" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.private_data.arn, "${aws_s3_bucket.private_data.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  statement {
    sid       = "DenyUnencryptedObjectWrites"
    effect    = "Deny"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.private_data.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringNotEquals"
      variable = "s3:x-amz-server-side-encryption"
      values   = ["aws:kms"]
    }
  }

  statement {
    sid       = "DenyWrongKmsKey"
    effect    = "Deny"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.private_data.arn}/*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "StringNotEquals"
      variable = "s3:x-amz-server-side-encryption-aws-kms-key-id"
      values   = [aws_kms_key.private_data.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "private_data" {
  bucket = aws_s3_bucket.private_data.id
  policy = data.aws_iam_policy_document.bucket.json
}

data "aws_iam_policy_document" "api" {
  statement {
    sid    = "OperateOwnPrivateObjects"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObjectVersion",
    ]
    resources = ["${aws_s3_bucket.private_data.arn}/????????-????-????-????-????????????/*"]
  }

  statement {
    sid       = "CheckOwnDeletionFence"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.private_data.arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["_orbit/deleting/*"]
    }
  }

  statement {
    sid       = "ListVersionsWithinUuidOwnerPrefixes"
    effect    = "Allow"
    actions   = ["s3:ListBucketVersions"]
    resources = [aws_s3_bucket.private_data.arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["????????-????-????-????-????????????/*"]
    }
  }

  statement {
    sid       = "UsePrivateDataKey"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [aws_kms_key.private_data.arn]
  }
}

data "aws_iam_policy_document" "worker" {
  statement {
    sid    = "OperateOwnPrivateObjects"
    effect = "Allow"
    actions = [
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObjectVersion",
    ]
    resources = ["${aws_s3_bucket.private_data.arn}/????????-????-????-????-????????????/*"]
  }

  statement {
    sid       = "CreateOwnerDeletionMarkers"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.private_data.arn}/_orbit/deleting/*"]
  }

  statement {
    sid       = "CheckOwnDeletionFence"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.private_data.arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["_orbit/deleting/*"]
    }
  }

  statement {
    sid       = "ListVersionsWithinOwnerAndDeletionPrefixes"
    effect    = "Allow"
    actions   = ["s3:ListBucketVersions"]
    resources = [aws_s3_bucket.private_data.arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["????????-????-????-????-????????????/*", "_orbit/deleting/*"]
    }
  }

  statement {
    sid       = "UsePrivateDataKey"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [aws_kms_key.private_data.arn]
  }
}

resource "aws_iam_policy" "api" {
  name        = "orbit-private-data-api-${replace(var.bucket_name, ".", "-")}"
  description = "ORBIT API access to private source/export objects."
  policy      = data.aws_iam_policy_document.api.json
}

resource "aws_iam_policy" "worker" {
  name        = "orbit-private-data-worker-${replace(var.bucket_name, ".", "-")}"
  description = "ORBIT worker access to private source/export objects and version purge."
  policy      = data.aws_iam_policy_document.worker.json
}

resource "aws_iam_role_policy_attachment" "api" {
  role       = element(reverse(split("/", var.api_role_arn)), 0)
  policy_arn = aws_iam_policy.api.arn
}

resource "aws_iam_role_policy_attachment" "worker" {
  role       = element(reverse(split("/", var.worker_role_arn)), 0)
  policy_arn = aws_iam_policy.worker.arn
}
