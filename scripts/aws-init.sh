#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

require_cmd terraform
load_env

ENV_NAME="${TF_ENV:-dev}"
ENV_DIR="$ROOT/infra/terraform/aws/environments/${ENV_NAME}"
[[ -d "$ENV_DIR" ]] || die "unknown TF_ENV=$ENV_NAME"

if [[ ! -f "$ENV_DIR/terraform.tfvars" ]]; then
  cp "$ENV_DIR/terraform.tfvars.example" "$ENV_DIR/terraform.tfvars"
  echo "==> Created terraform.tfvars from example — review $ENV_DIR/terraform.tfvars"
fi

BACKEND="$ENV_DIR/backend.hcl"
[[ -f "$BACKEND" ]] || die "missing $BACKEND — set bucket/account from make aws-bootstrap output"

cd "$ENV_DIR"
terraform init -backend-config="$BACKEND" -reconfigure