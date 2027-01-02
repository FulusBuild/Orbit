variable "bucket_name" {
  type = string
}

variable "api_role_arn" {
  type = string
}

variable "worker_role_arn" {
  type = string
}

variable "restore_role_arn" {
  type = string
}

variable "retention_days" {
  description = "Approved minimum retention in COMPLIANCE mode, at least as long as any restorable backup."
  type        = number

  validation {
    condition     = var.retention_days >= 1 && floor(var.retention_days) == var.retention_days
    error_message = "COMPLIANCE retention must be a positive whole number of days."
  }
}
