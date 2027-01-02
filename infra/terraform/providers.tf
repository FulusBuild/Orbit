provider "aws" {
  region = var.aws_region
}

provider "aws" {
  alias  = "ledger"
  region = var.ledger_aws_region

  assume_role {
    role_arn = var.ledger_account_role_arn
  }
}
