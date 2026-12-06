#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

COMPOSE_FILE="$ROOT/infra/local/docker-compose.yml"
[[ -f "$COMPOSE_FILE" ]] || { echo "nothing to destroy"; exit 0; }

load_env
echo "==> Removing local containers, networks, and volumes..."
docker compose -f "$COMPOSE_FILE" --env-file "$ROOT/.env" down -v --remove-orphans

RUNTIME="$ROOT/data/runtime"
if [[ -d "$RUNTIME" ]]; then
  echo "==> Clearing data/runtime (SQLite holds, checkpoints)..."
  rm -rf "${RUNTIME:?}"/*
fi

echo "==> Local destroy complete."