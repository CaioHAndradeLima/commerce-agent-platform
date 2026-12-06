#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"
require_cmd terraform
load_env

ENV_DIR="$ROOT/infra/terraform/aws/environments/${TF_ENV:-dev}"
cd "$ENV_DIR"
terraform plan -out="$ROOT/.terraform-plan-${TF_ENV:-dev}.tfplan"
echo "==> Plan saved to .terraform-plan-${TF_ENV:-dev}.tfplan — apply with: make aws-apply"