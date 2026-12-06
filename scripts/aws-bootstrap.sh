#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

require_cmd terraform
require_cmd aws
load_env

[[ -n "${AWS_ACCOUNT_ID:-}" ]] || die "set AWS_ACCOUNT_ID via: make env"
[[ -n "${GITHUB_ORG_OR_USER:-}" ]] || die "set GITHUB_ORG_OR_USER via: make env (for OIDC role)"

echo "==> Verifying AWS credentials..."
aws sts get-caller-identity >/dev/null

BOOTSTRAP_DIR="$ROOT/infra/terraform/aws/bootstrap"
cd "$BOOTSTRAP_DIR"

export TF_VAR_aws_region="${AWS_REGION}"
export TF_VAR_github_org="${GITHUB_ORG_OR_USER}"
export TF_VAR_github_repo="commerce-agent-platform"

terraform init
terraform apply -auto-approve

echo
echo "==> Bootstrap outputs — set bucket in environments/dev/backend.hcl from state_bucket:"
terraform output
echo
echo "    Then: make aws-init && make aws-plan && make aws-apply"