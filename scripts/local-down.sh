#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

COMPOSE_FILE="$ROOT/infra/local/docker-compose.yml"
[[ -f "$COMPOSE_FILE" ]] || { echo "nothing to stop (no compose file)"; exit 0; }

load_env
echo "==> Stopping local containers (volumes kept)..."
docker compose -f "$COMPOSE_FILE" --env-file "$ROOT/.env" stop