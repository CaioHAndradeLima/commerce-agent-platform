#!/usr/bin/env bash
# Interactive .env builder — run via: make env
set -euo pipefail
# shellcheck source=scripts/lib/common.sh
source "$(dirname "$0")/lib/common.sh"

ENV_FILE="$ROOT/.env"
EXAMPLE="$ROOT/.env.example"

echo "==> Commerce Agent Platform — environment setup"
echo "    This writes/updates $ENV_FILE (never commit it)."
echo

if [[ ! -f "$ENV_FILE" ]] && [[ -f "$EXAMPLE" ]]; then
  cp "$EXAMPLE" "$ENV_FILE"
  echo "    Created .env from .env.example"
fi

# AWS (optional until you run aws-* targets)
read -r -p "AWS region [us-east-1]: " aws_region
aws_region="${aws_region:-us-east-1}"
upsert_env "AWS_REGION" "$aws_region"

read -r -p "AWS account ID (12 digits, Enter to skip for local-only): " aws_account
if [[ -n "$aws_account" ]]; then
  upsert_env "AWS_ACCOUNT_ID" "$aws_account"
fi

read -r -p "GitHub org or username (for Terraform bootstrap OIDC, Enter to skip): " gh_user
if [[ -n "$gh_user" ]]; then
  upsert_env "GITHUB_ORG_OR_USER" "$gh_user"
fi

read -r -p "Terraform environment name [dev]: " tf_env
tf_env="${tf_env:-dev}"
upsert_env "TF_ENV" "$tf_env"

echo
echo "==> LLM keys (required for agents and eval; paste when ready)"

prompt_if_empty "OPENAI_API_KEY" "OPENAI_API_KEY" true || true
if [[ -z "$(env_get OPENAI_API_KEY "")" ]]; then
  echo "    (skipped OPENAI_API_KEY — set later before make dev-agents)"
fi

read -r -s -p "ANTHROPIC_API_KEY (optional, Enter to skip): " anthropic || true
echo
if [[ -n "${anthropic:-}" ]]; then
  upsert_env "ANTHROPIC_API_KEY" "$anthropic"
fi

# Ensure LiteLLM dev defaults
upsert_env "LITELLM_API_KEY" "$(env_get LITELLM_API_KEY "local-dev-master-key")"
upsert_env "LITELLM_BASE_URL" "$(env_get LITELLM_BASE_URL "http://localhost:4000")"

echo
echo "==> Done. Next steps:"
echo "    make local-up     # start local Docker stack"
echo "    make test         # unit tests (when code exists)"
echo "    make aws-bootstrap   # once per AWS account (needs AWS CLI login)"
echo "    make aws-publish     # build, push ECR, deploy ECS"