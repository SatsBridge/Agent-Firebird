#!/usr/bin/env bash
# Registers the HTTP endpoint of this checkout as the `firebird` server of
# Claude Code, in user scope. It replaces the entries of that name in user
# scope and in the local scope of the current directory.
#
# Usage: scripts/connect-mcp.sh
set -euo pipefail

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
token_file="${root_dir}/secrets/mcp_auth_token"

die() {
  printf 'connect: %s\n' "$1" >&2
  exit 1
}

command -v claude >/dev/null || die "claude is not installed"
[[ -s ${token_file} ]] || die "no token; run ${root_dir}/scripts/setup-mcp.sh"
token=$(<"${token_file}")

port=${MCP_LISTEN_PORT:-}
if [[ -z ${port} && -f ${root_dir}/.env ]]; then
  port=$(sed -n 's/^MCP_LISTEN_PORT=\([0-9]*\).*/\1/p' "${root_dir}/.env" | tail -n 1)
fi
url="http://127.0.0.1:${port:-8790}/mcp"

# The header goes through stdin, so that the token is not in the arguments.
status=$(printf 'header = "Authorization: Bearer %s"\n' "${token}" |
  curl -s -m 10 -o /dev/null -w '%{http_code}' -K - \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"connect","version":"1"}}}' \
    "${url}") || die "no answer from ${url}; run ${root_dir}/scripts/setup-mcp.sh"
[[ ${status} == 200 ]] ||
  die "${url} answered ${status}; another service may use this port"

for scope in local user; do
  claude mcp remove firebird -s "${scope}" >/dev/null 2>&1 || true
done
claude mcp add --transport http -s user firebird "${url}" \
  --header "Authorization: Bearer ${token}" >/dev/null
printf 'connected firebird: %s\n' "${url}"
