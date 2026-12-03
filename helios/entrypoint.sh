#!/bin/bash
# Starts Helios on the configured network.
#
# The execution RPC URL can carry a provider API key, so it arrives as a
# compose secret and goes to Helios through its EXECUTION_RPC variable. It
# never shows in argv or `docker inspect`.
#
# Optional settings are exported only when they are set: Helios rejects an
# empty URL. `--load-external-fallback` is never used: it takes a checkpoint
# from a community list, which Helios itself calls insecure.
set -euo pipefail

fail() {
  printf 'helios-entrypoint: %s\n' "$1" >&2
  exit 1
}

secret_file=/run/secrets/helios_execution_rpc
[[ -r ${secret_file} ]] || fail "${secret_file} is missing"

execution_rpc=$(<"${secret_file}")
execution_rpc=${execution_rpc//[[:space:]]/}
[[ -n ${execution_rpc} ]] || fail "the helios_execution_rpc secret is empty"
export EXECUTION_RPC=${execution_rpc}
unset execution_rpc

# Required: with no consensus RPC on the command line, Helios 0.12.1 fails to
# parse its configuration instead of using its network default.
[[ -n ${HELIOS_CONSENSUS_RPC:-} ]] || fail "set HELIOS_CONSENSUS_RPC"
export CONSENSUS_RPC=${HELIOS_CONSENSUS_RPC}

if [[ -n ${HELIOS_CHECKPOINT:-} ]]; then
  export CHECKPOINT=${HELIOS_CHECKPOINT}
fi

if [[ -n ${HELIOS_FALLBACK:-} ]]; then
  export FALLBACK=${HELIOS_FALLBACK}
fi

if [[ -z ${HELIOS_CHECKPOINT:-} && -z ${HELIOS_FALLBACK:-} ]]; then
  fail "set HELIOS_CHECKPOINT (recommended) or HELIOS_FALLBACK"
fi

args=(
  ethereum
  --network "${HELIOS_NETWORK:-sepolia}"
  --rpc-bind-ip 0.0.0.0
  --rpc-port 8545
  --data-dir /data
)

if [[ ${HELIOS_STRICT_CHECKPOINT_AGE:-true} == "true" ]]; then
  args+=(--strict-checkpoint-age)
fi

exec /usr/local/bin/helios "${args[@]}" "$@"
