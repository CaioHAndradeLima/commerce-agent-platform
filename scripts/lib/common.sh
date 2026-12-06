#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

die() {
  echo "error: $*" >&2
  exit 1
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "missing required command: $1"
}

load_env() {
  if [[ ! -f "$ROOT/.env" ]]; then
    die ".env not found. Run: make env"
  fi
  # shellcheck disable=SC1091
  set -a && source "$ROOT/.env" && set +a
}

env_get() {
  local key="$1"
  local default="${2:-}"
  if [[ -f "$ROOT/.env" ]]; then
  # shellcheck disable=SC1091
    source "$ROOT/.env"
  fi
  echo "${!key:-$default}"
}

prompt_if_empty() {
  local key="$1"
  local prompt="$2"
  local secret="${3:-false}"
  local current
  current="$(env_get "$key" "")"
  if [[ -n "$current" ]]; then
    return 0
  fi
  if [[ "$secret" == "true" ]]; then
    read -r -s -p "$prompt: " value
    echo
  else
    read -r -p "$prompt: " value
  fi
  if [[ -z "$value" ]]; then
    die "empty value for $key"
  fi
  export value
  upsert_env "$key" "$value"
}

upsert_env() {
  local key="$1"
  local value="$2"
  local file="$ROOT/.env"
  touch "$file"
  if grep -q "^${key}=" "$file" 2>/dev/null; then
    if [[ "$(uname)" == "Darwin" ]]; then
      sed -i '' "s|^${key}=.*|${key}=${value}|" "$file"
    else
      sed -i "s|^${key}=.*|${key}=${value}|" "$file"
    fi
  else
    echo "${key}=${value}" >>"$file"
  fi
}