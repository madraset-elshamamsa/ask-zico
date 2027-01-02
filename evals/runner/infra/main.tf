locals {
  name = "eval-runner"

  functions = {
    api = {
      memory  = 512
      timeout = 30
    }
    # A run that needs longer goes on at the next start.
    worker = {
      memory  = 1024
      timeout = 900
    }
  }
}

data "aws_caller_identity" "current" {}

# --- cost ---

resource "aws_budgets_budget" "monthly" {
  name         = local.name
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  dynamic "notification" {
    for_each = { ACTUAL = 50, FORECASTED = 100 }
    content {
      comparison_operator        = "GREATER_THAN"
      notification_type          = notification.key
      threshold                  = notification.value
      threshold_type             = "PERCENTAGE"
      subscriber_email_addresses = [var.alert_email]
    }
  }
}

# --- images ---

resource "aws_ecr_repository" "images" {
  name                 = local.name
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "images" {
  repository = aws_ecr_repository.images.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last two versions of both images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 4 }
      action       = { type = "expire" }
    }]
  })
}

# --- the two functions ---

resource "aws_cloudwatch_log_group" "function" {
  for_each          = local.functions
  name              = "/aws/lambda/${local.name}-${each.key}"
  retention_in_days = 30
}

data "aws_iam_policy_document" "lambda_may_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "function" {
  for_each           = local.functions
  name               = "${local.name}-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.lambda_may_assume.json
}

# Each function can write its own log and read its own secrets, and nothing else.
data "aws_iam_policy_document" "function" {
  for_each = local.functions

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.function[each.key].arn}:*"]
  }

  statement {
    actions   = ["ssm:GetParametersByPath"]
    resources = [for end in ["", "/*"] : "arn:aws:ssm:${var.region}:${data.aws_caller_identity.current.account_id}:parameter/${local.name}/${each.key}${end}"]
  }
}

resource "aws_iam_role_policy" "function" {
  for_each = local.functions
  name     = "own-log-and-secrets"
  role     = aws_iam_role.function[each.key].id
  policy   = data.aws_iam_policy_document.function[each.key].json
}

resource "aws_lambda_function" "function" {
  for_each      = local.functions
  function_name = "${local.name}-${each.key}"
  role          = aws_iam_role.function[each.key].arn
  package_type  = "Image"
  image_uri     = "${aws_ecr_repository.images.repository_url}:${each.key}-${var.image_tag}"
  memory_size   = each.value.memory
  timeout       = each.value.timeout

  environment {
    # The secrets are not here, because Terraform would write them to its state file.
    variables = { SETTINGS_PATH = "/${local.name}/${each.key}/" }
  }

  depends_on = [aws_iam_role_policy.function, aws_budgets_budget.monthly]
}

# --- the API's public address ---

# The app itself checks a token on every route except /health and the API's own documentation.
resource "aws_lambda_function_url" "api" {
  function_name      = aws_lambda_function.function["api"].function_name
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "public_url" {
  statement_id           = "public-url"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.function["api"].function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "public_invoke" {
  statement_id             = "public-invoke-through-url"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.function["api"].function_name
  principal                = "*"
  invoked_via_function_url = true
}

# --- the worker's schedule ---

data "aws_iam_policy_document" "scheduler_may_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "${local.name}-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_may_assume.json
}

resource "aws_iam_role_policy" "scheduler" {
  name = "start-the-worker"
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.function["worker"].arn }]
  })
}

# With nothing to do the worker stops within seconds. Two workers at once are safe.
resource "aws_scheduler_schedule" "worker" {
  name                = "${local.name}-worker"
  schedule_expression = "rate(1 hour)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.function["worker"].arn
    role_arn = aws_iam_role.scheduler.arn

    retry_policy {
      maximum_retry_attempts = 0
    }
  }
}

# A failed start is not repeated at once: the next hour does that.
resource "aws_lambda_function_event_invoke_config" "worker" {
  function_name          = aws_lambda_function.function["worker"].function_name
  maximum_retry_attempts = 0
}

output "api_url" {
  value = aws_lambda_function_url.api.function_url
}

output "repository_url" {
  value = aws_ecr_repository.images.repository_url
}
