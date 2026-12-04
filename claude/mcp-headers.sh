#!/bin/bash
# headersHelper of the `firebird` MCP server: prints the bearer header. The
# token stays in the Compose secret file; it is not in the configuration,
# the environment or the arguments.
set -euo pipefail
token=$(tr -d '[:space:]' </run/secrets/mcp_auth_token)
[[ ${token} =~ ^[0-9a-f]+$ ]] || { echo 'mcp_auth_token is not hex' >&2; exit 1; }
printf '{"Authorization":"Bearer %s"}\n' "${token}"
