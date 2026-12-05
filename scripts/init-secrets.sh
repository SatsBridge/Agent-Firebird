#!/usr/bin/env bash
# Makes the secret files that docker-compose.yml mounts. Existing files are
# kept, so this is safe to run again; delete a file to make it new.
# Pass --e2e for the test peer, --eth-wallet for the Sepolia test wallet,
# --claude for the credential of the claude service, or --mcp-token NAME for
# the bearer token of an MCP server NAME in CLAUDE_MCP_CONFIG.
#
#   phoenixd_password          full-access phoenixd API password (random)
#   phoenixd_password_limited  limited-access phoenixd API password (random)
#   mcp_auth_token             bearer token of the MCP HTTP endpoint (random)
#   mcp_tick_token             MCP token of the tick tool set (random)
#   mcp_read_token             MCP token of the read tool set (random)
#   eth_wallet_key            independent Sepolia private key (--eth-wallet)
#   claude_credential          Anthropic API key or `claude setup-token`
#                              OAuth token (--claude, read from stdin)
#   claude_mcp_tokens          "<server name>=<token>" lines for the MCP
#                              servers of CLAUDE_MCP_CONFIG (--claude makes
#                              it; --mcp-token NAME adds a line from stdin)
#   helios_execution_rpc       Sepolia execution RPC URL; must support
#                              eth_getProof. Set HELIOS_EXECUTION_RPC to use
#                              a provider URL instead of the public default.
#
# The directory is 0700, so only you can open it on the host. The files are
# 0644, because phoenixd and MCP (uid 1000) and Helios (uid 10001) read them
# as different users inside their containers.
set -euo pipefail

usage() {
  printf 'Usage: %s [--e2e | --eth-wallet | --claude | --mcp-token NAME]\n' "$0" >&2
  exit 1
}
case "$#:${1:-}" in
  0: | 1:--e2e | 1:--eth-wallet | 1:--claude) ;;
  2:--mcp-token) [[ $2 =~ ^[A-Za-z0-9_-]+$ ]] || usage ;;
  *) usage ;;
esac

# Tested 2026-12-03: serves eth_getProof inside the window Helios needs. The
# publicnode endpoint gave inconsistent heads and a short proof window.
readonly DEFAULT_EXECUTION_RPC=https://sepolia.gateway.tenderly.co

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
secrets_dir="${root_dir}/secrets"

random_hex() {
  od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
}

tmp=""
trap '[[ -z ${tmp} ]] || rm -f -- "${tmp}"' EXIT

write_secret() {
  local name=$1 value=$2
  local path="${secrets_dir}/${name}"

  if [[ -e ${path} ]]; then
    [[ -s ${path} ]] || { printf '%s is empty. Delete it and run again.\n' "${path}" >&2; exit 1; }
    printf 'kept    %s\n' "${name}"
    return
  fi

  # Write aside, then link into place: an interrupted run leaves no partial
  # secret, and a link never replaces a file that a parallel run made.
  tmp=$(mktemp "${path}.XXXXXX")
  printf '%s\n' "${value}" >"${tmp}"
  chmod 0644 -- "${tmp}"
  if ln -- "${tmp}" "${path}" 2>/dev/null; then
    printf 'created %s\n' "${name}"
  else
    printf 'kept    %s\n' "${name}"
  fi
  rm -f -- "${tmp}"
  tmp=""
}

# Read a secret from stdin without echo, so that it is not on the screen, in
# the arguments or in the shell history.
read_hidden() {
  local prompt=$1 value=""
  if [[ -t 0 ]]; then printf '%s: ' "${prompt}" >&2; fi
  IFS= read -rs value || true
  if [[ -t 0 ]]; then printf '\n' >&2; fi
  printf '%s' "${value}"
}

mkdir -p -- "${secrets_dir}"
chmod 0700 -- "${secrets_dir}"

write_secret phoenixd_password "$(random_hex)"
write_secret phoenixd_password_limited "$(random_hex)"
write_secret mcp_auth_token "$(random_hex)"
write_secret mcp_tick_token "$(random_hex)"
write_secret mcp_read_token "$(random_hex)"
write_secret helios_execution_rpc "${HELIOS_EXECUTION_RPC:-${DEFAULT_EXECUTION_RPC}}"

if [[ ${1:-} == --e2e ]]; then
  write_secret phoenixd_peer_password "$(random_hex)"
  write_secret phoenixd_peer_password_limited "$(random_hex)"
fi

if [[ ${1:-} == --eth-wallet ]]; then
  write_secret eth_wallet_key "$(random_hex)"
fi

if [[ ${1:-} == --claude ]]; then
  credential=""
  if [[ ! -e ${secrets_dir}/claude_credential ]]; then
    credential=$(read_hidden 'Anthropic API key or OAuth token')
    [[ ${credential} == sk-ant-* ]] || { printf 'not an Anthropic credential\n' >&2; exit 1; }
  fi
  write_secret claude_credential "${credential}"
  unset credential
fi

if [[ ${1:-} == --claude || ${1:-} == --mcp-token ]]; then
  write_secret claude_mcp_tokens '# One line for each MCP server: <server name>=<token>'
fi

if [[ ${1:-} == --mcp-token ]]; then
  name=$2
  tokens="${secrets_dir}/claude_mcp_tokens"
  if grep -q -- "^${name}=" "${tokens}"; then
    printf 'claude_mcp_tokens has a token for %s. Remove its line and run again.\n' "${name}" >&2
    exit 1
  fi
  token=$(read_hidden "Bearer token of MCP server ${name}")
  [[ ${token} =~ ^[A-Za-z0-9._~+/=-]+$ ]] || { printf 'not a bearer token\n' >&2; exit 1; }
  printf '%s=%s\n' "${name}" "${token}" >>"${tokens}"
  unset token
  printf 'added   %s to claude_mcp_tokens\n' "${name}"
fi

