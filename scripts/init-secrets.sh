#!/usr/bin/env bash
# Makes the secret files that docker-compose.yml mounts. Existing files are
# kept, so this is safe to run again; delete a file to make it new.
# Pass --e2e for the test peer, --eth-wallet for the Sepolia test wallet, or
# --claude for the credential of the claude service.
#
#   phoenixd_password          full-access phoenixd API password (random)
#   phoenixd_password_limited  limited-access phoenixd API password (random)
#   mcp_auth_token             bearer token of the MCP HTTP endpoint (random)
#   eth_wallet_key            independent Sepolia private key (--eth-wallet)
#   claude_credential          Anthropic API key or `claude setup-token`
#                              OAuth token (--claude, read from stdin)
#   helios_execution_rpc       Sepolia execution RPC URL; must support
#                              eth_getProof. Set HELIOS_EXECUTION_RPC to use
#                              a provider URL instead of the public default.
#
# The directory is 0700, so only you can open it on the host. The files are
# 0644, because phoenixd and MCP (uid 1000) and Helios (uid 10001) read them
# as different users inside their containers.
set -euo pipefail

if [[ $# -gt 1 || ($# -eq 1 && $1 != --e2e && $1 != --eth-wallet && $1 != --claude) ]]; then
  printf 'Usage: %s [--e2e | --eth-wallet | --claude]\n' "$0" >&2
  exit 1
fi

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

mkdir -p -- "${secrets_dir}"
chmod 0700 -- "${secrets_dir}"

write_secret phoenixd_password "$(random_hex)"
write_secret phoenixd_password_limited "$(random_hex)"
write_secret mcp_auth_token "$(random_hex)"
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
    # Read without echo, so that the credential is not on the screen, in the
    # arguments or in the shell history.
    if [[ -t 0 ]]; then printf 'Anthropic API key or OAuth token: ' >&2; fi
    IFS= read -rs credential || true
    if [[ -t 0 ]]; then printf '\n' >&2; fi
    [[ ${credential} == sk-ant-* ]] || { printf 'not an Anthropic credential\n' >&2; exit 1; }
  fi
  write_secret claude_credential "${credential}"
  unset credential
fi
