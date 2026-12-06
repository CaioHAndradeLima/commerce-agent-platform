#!/usr/bin/env bash
# Build all service images, push to ECR, force ECS redeploy — no manual docker tags.
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

require_cmd docker
require_cmd aws
load_env

[[ -n "${AWS_ACCOUNT_ID:-}" ]] || die "AWS_ACCOUNT_ID required (make env)"

ECR_HOST="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"
IMAGE_TAG="${IMAGE_TAG:-$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo local)}"

echo "==> ECR login..."
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$ECR_HOST"

SERVICES=(
  mock-catalog mock-ims mock-oms mock-customer
  search-service recs-service personalization-service rag-service
  litellm-gateway agent-api
)

DOCKERFILE="$ROOT/infra/docker/Dockerfile"
[[ -f "$DOCKERFILE" ]] || die "missing $DOCKERFILE (unified build — add when app code exists)"

for svc in "${SERVICES[@]}"; do
  repo="${ECR_HOST}/commerce-agent-platform/${TF_ENV:-dev}/${svc}"
  echo "==> Building and pushing $svc:$IMAGE_TAG"
  docker build -f "$DOCKERFILE" --build-arg "SERVICE=${svc}" -t "${repo}:${IMAGE_TAG}" -t "${repo}:latest" "$ROOT"
  docker push "${repo}:${IMAGE_TAG}"
  docker push "${repo}:latest"
done

CLUSTER="$(cd "$ROOT/infra/terraform/aws/environments/${TF_ENV:-dev}" && terraform output -raw ecs_cluster_name 2>/dev/null || true)"
if [[ -n "$CLUSTER" ]]; then
  echo "==> Forcing ECS rolling restart on cluster $CLUSTER..."
  for svc in "${SERVICES[@]}"; do
    aws ecs update-service --cluster "$CLUSTER" --service "$svc" --force-new-deployment --region "$AWS_REGION" >/dev/null 2>&1 || true
  done
fi

echo "==> Publish complete. Tag=$IMAGE_TAG"
echo "    Smoke: curl \$(grep AGENT_API_PUBLIC_URL .env | cut -d= -f2)/v1/healthz"