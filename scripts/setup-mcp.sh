#!/usr/bin/env bash
# Makes missing secrets, then builds and starts the MCP service and what it
# depends on. Works from any directory: all paths come from this checkout.
#
# Usage: scripts/setup-mcp.sh
set -euo pipefail

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd -- "${root_dir}"

if [[ ! -e .env ]]; then
  cp .env.example .env
  printf 'created .env\n'
fi

scripts/init-secrets.sh
docker compose up -d --build --wait mcp
printf 'mcp is up. Connect Claude Code with: %s/scripts/connect-mcp.sh\n' "${root_dir}"
