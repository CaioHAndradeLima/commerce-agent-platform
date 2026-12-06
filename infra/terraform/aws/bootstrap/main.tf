# Run once per AWS account: remote state bucket (S3-native locking) + GitHub Actions OIDC deploy role.
# Built from terraform-aws-modules (s3-bucket, iam) — see their examples/ for upstream reference.

terraform {
  required_version = ">= 1.10.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.44"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "project_name" {
  type    = string
  default = "commerce-agent-platform"
}

variable "github_org" {
  type        = string
  description = "GitHub org or user that may assume the deploy role"
}

variable "github_repo" {
  type    = string
  default = "commerce-agent-platform"
}

variable "create_github_oidc_provider" {
  type        = bool
  default     = true
  description = "Set false if the account already has the token.actions.githubusercontent.com provider"
}

data "aws_caller_identity" "current" {}

module "tf_state" {
  source  = "terraform-aws-modules/s3-bucket/aws"
  version = "~> 5.18"

  bucket = "${var.project_name}-tfstate-${data.aws_caller_identity.current.account_id}"

  versioning = { enabled = true }
  server_side_encryption_configuration = {
    rule = { apply_server_side_encryption_by_default = { sse_algorithm = "AES256" } }
  }
  block_public_acls        = true
  block_public_policy      = true
  ignore_public_acls       = true
  restrict_public_buckets  = true
  control_object_ownership = true
  object_ownership         = "BucketOwnerEnforced"
}

module "github_oidc_provider" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-oidc-provider"
  version = "~> 6.12"

  create = var.create_github_oidc_provider
}

module "github_deploy_role" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role"
  version = "~> 6.12"

  name               = "${var.project_name}-github-deploy"
  enable_github_oidc = true
  oidc_subjects      = ["repo:${var.github_org}/${var.github_repo}:*"]

  policies = {
    PowerUserAccess = "arn:aws:iam::aws:policy/PowerUserAccess"
    IAMFullAccess   = "arn:aws:iam::aws:policy/IAMFullAccess"
  }

  depends_on = [module.github_oidc_provider]
}

output "state_bucket" {
  value = module.tf_state.s3_bucket_id
}

output "github_deploy_role_arn" {
  value = module.github_deploy_role.arn
}
