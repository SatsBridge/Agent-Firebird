#!/usr/bin/env bash
# Builds dist/firebird.mcpb, a bundle for desktop clients. It holds only the
# manifest and the launcher: the stack itself is started by setup-mcp.sh.
#
# Usage: scripts/build-mcpb.sh
set -euo pipefail

root_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
package="${root_dir}/dist/firebird.mcpb"

command -v zip >/dev/null || {
  printf 'build-mcpb: zip is not installed\n' >&2
  exit 1
}

mkdir -p "${root_dir}/dist"
# zip would add to an existing archive.
rm -f "${package}"
(cd "${root_dir}/mcp/mcpb" && zip -q -X "${package}" manifest.json server/launcher.cjs)
printf 'built %s\n' "${package}"
