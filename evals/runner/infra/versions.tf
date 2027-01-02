terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }

  # deploy.sh gives the bucket, because its name holds the account number.
  backend "s3" {
    key          = "eval-runner.tfstate"
    use_lockfile = true
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = { project = "eval-runner" }
  }
}
