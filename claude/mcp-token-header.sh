#!/bin/bash
# headersHelper for the MCP servers that you add in CLAUDE_MCP_CONFIG: prints
# the bearer header of this server. Claude Code gives the server name in
# CLAUDE_CODE_MCP_SERVER_NAME. The tokens are in the Compose secret
# claude_mcp_tokens, one "<server name>=<token>" line each
# (scripts/init-secrets.sh --mcp-token <server name>).
set -euo pipefail
name=${CLAUDE_CODE_MCP_SERVER_NAME:?no server name from Claude Code}
tokens=/run/secrets/claude_mcp_tokens
token=$(awk -v n="${name}" 'index($0, n "=") == 1 { print substr($0, length(n) + 2); exit }' "${tokens}")
[[ -n ${token} ]] || { echo "no token for ${name} in claude_mcp_tokens" >&2; exit 1; }
# Only token characters, so that the token cannot change the JSON.
[[ ${token} =~ ^[A-Za-z0-9._~+/=-]+$ ]] || { echo "token of ${name} has invalid characters" >&2; exit 1; }
printf '{"Authorization":"Bearer %s"}\n' "${token}"
