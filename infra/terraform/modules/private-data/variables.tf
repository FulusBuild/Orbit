variable "bucket_name" {
  type = string
}

variable "api_role_arn" {
  type = string
}

variable "worker_role_arn" {
  type = string
}

variable "restore_only" {
  description = "Attach only the restricted staging restore policy instead of normal API/worker object access."
  type        = bool
  default     = false
}
