#!/usr/bin/env bash
# Compares the fork image with stock acinq/phoenixd:0.9.3 on three new
# testnet3 wallets with one seed (phoenixd/compare/), one after the other.
# Run it after a change of
# PHOENIXD_COMMIT, when both images are built:
#
#   docker compose build phoenixd mcp && scripts/compare-phoenixd.sh
#
# It signs LNURL-auth logins on the lnurl2evm vault (VAULT_BASE, default the
# testnet3 instance on mcp.satsbridge.com). It pays nothing. All containers,
# volumes and the seed are removed at the end.
set -euo pipefail

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
compare_dir="${root_dir}/phoenixd/compare"
fork_image=agent-firebird-phoenixd:0.9.3-firebird
driver_image=agent-firebird-mcp:0.1.0
vault_base=${VAULT_BASE:-https://mcp.satsbridge.com/api/v1/vault/sepolia}
fork_commit=$(sed -n 's/^ARG PHOENIXD_COMMIT=\([0-9a-f]\{7\}\).*/\1/p' "${root_dir}/phoenixd/Dockerfile")

COMPARE_DIR=$(mktemp -d)
export COMPARE_DIR
compose=(docker compose -f "${compare_dir}/compose.yml")

# shellcheck disable=SC2329 # called by the EXIT trap
cleanup() {
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf -- "${COMPARE_DIR}"
}
trap cleanup EXIT

od -An -tx1 -N32 /dev/urandom | tr -d ' \n' >"${COMPARE_DIR}/password"
docker run --rm --read-only --network none "${driver_image}" node -e '
  const { generateMnemonic } = require("@scure/bip39");
  const { wordlist } = require("@scure/bip39/wordlists/english");
  console.log(generateMnemonic(wordlist, 128));' >"${COMPARE_DIR}/seed"
chmod 0644 -- "${COMPARE_DIR}/password" "${COMPARE_DIR}/seed"
# Compose checks the mount source of the `policy` service; the driver
# writes the real file in the first phase.
printf '{}\n' >"${COMPARE_DIR}/lnurl-aa-policy.json"

driver() {
  docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges:true \
    --network firebird-compare_default \
    -e VAULT_BASE="${vault_base}" \
    -e FORK_COMMIT="${fork_commit}" \
    -v "${COMPARE_DIR}:/out" \
    -v "${COMPARE_DIR}/password:/run/secrets/compare_password:ro" \
    -v "${compare_dir}/compare.mjs:/compare/compare.mjs:ro" \
    "${driver_image}" node /compare/compare.mjs "$1"
}

# One seed: never two of these wallets at the same time.
failed=0
for phase in stock fork policy; do
  "${compose[@]}" up -d --wait "${phase}"
  driver "${phase}" || failed=$((failed + $?))
  [[ ${phase} == policy ]] || "${compose[@]}" stop "${phase}" >/dev/null
done

printf '\nAudit file of the policy wallet:\n'
"${compose[@]}" exec -T policy cat /phoenix/.phoenix/lnurl-aa-audit.jsonl |
  sed -E 's/"k1":"[0-9a-f]{64}"/"k1":"…"/g'

# An unknown field in the policy must stop phoenixd at startup.
printf '{"version":1,"unknown":true}\n' >"${COMPARE_DIR}/bad-policy.json"
chmod 0644 -- "${COMPARE_DIR}/bad-policy.json"
set +e
bad=$(docker run --rm --read-only --tmpfs /tmp --network none \
  -v "${COMPARE_DIR}/bad-policy.json:/etc/firebird/bad.json:ro" \
  -v "${COMPARE_DIR}/seed:/run/secrets/seed:ro" \
  "${fork_image}" --chain=testnet --seed-path=/run/secrets/seed \
  --lnurl-aa-policy-file=/etc/firebird/bad.json 2>&1)
status=$?
set -e
if [[ ${status} -ne 0 && ${bad} == *"invalid --lnurl-aa-policy-file"* ]]; then
  printf 'PASS  invalid policy file stops phoenixd (exit %s)\n' "${status}"
else
  printf 'FAIL  invalid policy file: exit %s: %s\n' "${status}" "${bad}"
  failed=$((failed + 1))
fi

printf '\ncompare: %s failed checks\n' "${failed}"
exit $((failed > 0))
