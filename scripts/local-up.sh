#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib/common.sh"

require_cmd docker
COMPOSE_FILE="$ROOT/infra/local/docker-compose.yml"
[[ -f "$COMPOSE_FILE" ]] || die "missing $COMPOSE_FILE"

load_env
echo "==> Building and starting local stack (waits for healthchecks)..."
docker compose -f "$COMPOSE_FILE" --env-file "$ROOT/.env" up -d --build --wait --wait-timeout 600

echo "    Stack healthy."
echo "    Web:        http://localhost:3000"
echo "    agent-api:  ${AGENT_API_URL:-http://localhost:8020}"
echo "    MCP (SSE):  http://localhost:8030/mcp"
echo "    RAG index bootstraps on first start; re-run after policy edits: make rag-ingest"
