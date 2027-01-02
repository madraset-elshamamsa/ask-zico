variable "region" {
  description = "AWS region. Use the one the database is in, or the nearest your account allows."
  type        = string
}

variable "alert_email" {
  description = "Who hears when the cost passes the budget."
  type        = string
}

variable "monthly_budget_usd" {
  type    = number
  default = 5
}

variable "image_tag" {
  description = "The commit the images were built from. Left out only for the first step, which makes the repository."
  type        = string
  default     = "none"
}
