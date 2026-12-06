#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"
require_cmd terraform
load_env

ENV_NAME="${TF_ENV:-dev}"
if [[ "$ENV_NAME" == "prod" ]]; then
  read -r -p "Destroy PROD? Type 'destroy-prod' to confirm: " confirm
  [[ "$confirm" == "destroy-prod" ]] || die "aborted"
fi

ENV_DIR="$ROOT/infra/terraform/aws/environments/${ENV_NAME}"
cd "$ENV_DIR"
terraform destroy -auto-approve

echo "==> AWS environment '$ENV_NAME' destroyed."