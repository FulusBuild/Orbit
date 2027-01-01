data "aws_caller_identity" "application" {}

data "aws_caller_identity" "ledger" {
  provider = aws.ledger
}

module "private_data" {
  source = "./modules/private-data"

  bucket_name     = var.private_data_bucket_name
  api_role_arn    = var.api_role_arn
  worker_role_arn = var.worker_role_arn
}

module "restore_data" {
  source = "./modules/private-data"

  bucket_name     = var.restore_data_bucket_name
  api_role_arn    = var.ledger_restore_role_arn
  worker_role_arn = var.ledger_restore_role_arn
  restore_only    = true
}

resource "terraform_data" "deletion_ledger_retention_guard" {
  input = {
    retention_days                     = var.deletion_ledger_retention_days
    maximum_restorable_backup_age_days = var.maximum_restorable_backup_age_days
    application_account_id              = data.aws_caller_identity.application.account_id
    ledger_account_id                   = data.aws_caller_identity.ledger.account_id
  }

  lifecycle {
    precondition {
      condition     = var.deletion_ledger_retention_days >= var.maximum_restorable_backup_age_days
      error_message = "Deletion-ledger COMPLIANCE retention must be at least the maximum restorable database/object backup age."
    }

    precondition {
      condition     = data.aws_caller_identity.application.account_id != data.aws_caller_identity.ledger.account_id
      error_message = "The deletion-ledger provider must resolve to a different AWS account from the application provider."
    }

    precondition {
      condition = try(
        split(":", var.ledger_account_role_arn)[4] == data.aws_caller_identity.ledger.account_id,
        false
      )
      error_message = "ledger_account_role_arn must be a role in the account actually selected by the ledger provider."
    }

    precondition {
      condition = alltrue([
        for role_arn in [var.api_role_arn, var.worker_role_arn, var.ledger_restore_role_arn] :
        try(split(":", role_arn)[4] == data.aws_caller_identity.application.account_id, false)
      ])
      error_message = "API, worker and staging restore roles must all belong to the application AWS account."
    }

    precondition {
      condition = length(distinct([
        var.private_data_bucket_name,
        var.restore_data_bucket_name,
        var.deletion_ledger_bucket_name,
      ])) == 3
      error_message = "Private data, staging restore and deletion ledger buckets must have three distinct globally unique names."
    }

    precondition {
      condition = length(distinct([
        var.api_role_arn,
        var.worker_role_arn,
        var.ledger_restore_role_arn,
      ])) == 3
      error_message = "API, worker and isolated staging restore must use three distinct IAM roles."
    }
  }
}

module "deletion_ledger" {
  source = "./modules/deletion-ledger"

  depends_on = [terraform_data.deletion_ledger_retention_guard]

  providers = {
    aws = aws.ledger
  }

  bucket_name      = var.deletion_ledger_bucket_name
  api_role_arn     = var.api_role_arn
  worker_role_arn  = var.worker_role_arn
  restore_role_arn = var.ledger_restore_role_arn
  retention_days   = var.deletion_ledger_retention_days
}

data "aws_iam_policy_document" "ledger_api" {
  statement {
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${module.deletion_ledger.bucket_arn}/ledger/*"]
  }

  statement {
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [module.deletion_ledger.kms_key_arn]
  }
}

data "aws_iam_policy_document" "ledger_worker" {
  statement {
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${module.deletion_ledger.bucket_arn}/ledger/*"]
  }

  statement {
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:Encrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [module.deletion_ledger.kms_key_arn]
  }
}

resource "aws_iam_policy" "ledger_api" {
  name   = "orbit-deletion-ledger-api-writer"
  policy = data.aws_iam_policy_document.ledger_api.json
}

resource "aws_iam_policy" "ledger_worker" {
  name   = "orbit-deletion-ledger-worker-reconciler"
  policy = data.aws_iam_policy_document.ledger_worker.json
}

resource "aws_iam_role_policy_attachment" "ledger_api" {
  role       = element(reverse(split("/", var.api_role_arn)), 0)
  policy_arn = aws_iam_policy.ledger_api.arn
}

resource "aws_iam_role_policy_attachment" "ledger_worker" {
  role       = element(reverse(split("/", var.worker_role_arn)), 0)
  policy_arn = aws_iam_policy.ledger_worker.arn
}

data "aws_iam_policy_document" "ledger_restore" {
  statement {
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${module.deletion_ledger.bucket_arn}/ledger/*"]
  }

  statement {
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:DescribeKey"]
    resources = [module.deletion_ledger.kms_key_arn]
  }
}

resource "aws_iam_policy" "ledger_restore" {
  name   = "orbit-deletion-ledger-restore-reader"
  policy = data.aws_iam_policy_document.ledger_restore.json
}

resource "aws_iam_role_policy_attachment" "ledger_restore" {
  role       = element(reverse(split("/", var.ledger_restore_role_arn)), 0)
  policy_arn = aws_iam_policy.ledger_restore.arn
}
