#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"
require_cmd terraform
load_env

ENV_NAME="${TF_ENV:-dev}"
ENV_DIR="$ROOT/infra/terraform/aws/environments/${ENV_NAME}"
PLAN="$ROOT/.terraform-plan-${ENV_NAME}.tfplan"

cd "$ENV_DIR"
if [[ -f "$PLAN" ]]; then
  terraform apply "$PLAN"
else
  terraform apply -auto-approve
fi

URL="$(terraform output -raw agent_api_url 2>/dev/null || true)"
if [[ -n "$URL" ]]; then
  upsert_env "AGENT_API_PUBLIC_URL" "$URL"
fi

REGISTRY="$(terraform output -json ecr_repository_urls 2>/dev/null | head -c 1 || true)"
if [[ -n "$REGISTRY" ]]; then
  upsert_env "ECR_REGISTRY" "${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
fi

echo "==> AWS apply complete. Public URL in .env as AGENT_API_PUBLIC_URL"