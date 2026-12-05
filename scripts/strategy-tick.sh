#!/usr/bin/env bash
# One strategy_tick over the HTTP endpoint of this checkout, with the tick
# token. Prints the answer. Exit status 1 only when the call itself fails; a
# skipped tick and a refused purchase are answers, so read the output.
#
# Usage: scripts/strategy-tick.sh
set -euo pipefail

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
token_file="${root_dir}/secrets/mcp_tick_token"

die() {
  printf 'strategy-tick: %s\n' "$1" >&2
  exit 1
}

[[ -s ${token_file} ]] || die "no token; run ${root_dir}/scripts/init-secrets.sh"
token=$(<"${token_file}")

port=${MCP_LISTEN_PORT:-}
if [[ -z ${port} && -f ${root_dir}/.env ]]; then
  port=$(sed -n 's/^MCP_LISTEN_PORT=\([0-9]*\).*/\1/p' "${root_dir}/.env" | tail -n 1)
fi
url="http://127.0.0.1:${port:-8790}/mcp"

request='{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"strategy_tick","arguments":{},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"strategy-tick","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}'

# The header goes through stdin, so that the token is not in the arguments.
response=$(printf 'header = "Authorization: Bearer %s"\n' "${token}" |
  curl -s -m 300 -w '\n%{http_code}' -K - \
    -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -H 'mcp-protocol-version: 2026-07-28' \
    -H 'mcp-method: tools/call' \
    -H 'mcp-name: strategy_tick' \
    -d "${request}" \
    "${url}") || die "no answer from ${url}; a tick may still be running"
status=${response##*$'\n'}
[[ ${status} == 200 ]] || die "${url} answered ${status}"
answer=${response%$'\n'*}
# An event stream carries the answer in its last data line.
if [[ ${answer} != \{* ]]; then
  answer=$(printf '%s\n' "${answer}" | sed -n 's/^data: *//p' | tail -n 1)
fi
printf '%s\n' "${answer}"
# Quotes inside the result text are escaped, so only real fields match.
[[ ${answer} == *'"result":'* && ${answer} != *'"isError":true'* ]] || exit 1
