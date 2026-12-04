#!/usr/bin/env bash
# Registers the stdio bridge of the running mcp container as the `firebird`
# server of a client, in the client's user scope. No token goes into any
# configuration: the bridge reads it inside the container.
#
# Usage: scripts/connect-stdio.sh claude|codex|qwen|desktop|doctor
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
name=firebird
container="${FIREBIRD_CONTAINER:-agent-firebird-mcp-1}"
codex_config="${CODEX_HOME:-$HOME/.codex}/config.toml"
tmp=""

trap '[ -z "$tmp" ] || rm -f "$tmp"' EXIT

die() {
  echo "connect: $*" >&2
  exit 1
}

usage() {
  die "usage: scripts/connect-stdio.sh claude|codex|qwen|desktop|doctor"
}

# The name is written into JSON below, so only what docker allows is accepted.
[[ $container =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] ||
  die "FIREBIRD_CONTAINER is not a container name"

running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null)" = true ]
}

require_container() {
  command -v docker >/dev/null || die "docker is not installed"
  running || die "container $container is not running; run scripts/setup-mcp.sh"
}

# The client's configuration, as mcp/src/client-config.ts expects it on stdin.
read_config() {
  local file="" output

  case $1 in
    claude) file="${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json" ;;
    qwen) file="$HOME/.qwen/settings.json" ;;
    codex)
      if output=$(codex mcp get "$name" --json 2>/dev/null); then
        printf '%s' "$output"
        return
      fi

      # The error may quote the configuration, so it is only matched.
      output=$(codex mcp get "$name" --json 2>&1 >/dev/null) || true
      [[ $output == *"No MCP server named"* ]]
      return
      ;;
  esac

  [ ! -e "$file" ] || cat "$file"
}

# Sets `state`, `details` and `shadows` for a client.
verdict() {
  local client=$1 image config output line

  image=$(docker inspect -f '{{.Config.Image}}' "$container") || return 1
  config=$(read_config "$client") || return 1
  output=$(printf '%s' "$config" |
    docker run --rm -i --network none "$image" \
      node dist/client-config.js "$client" "$container") || return 1

  state=""
  details=""
  shadows=""

  while IFS= read -r line; do
    case $line in
      "detail: "*) details="$details  ${line#detail: }"$'\n' ;;
      "shadow: "*) shadows="$shadows${line#shadow: }"$'\n' ;;
      *) state=$line ;;
    esac
  done <<<"$output"

  case $state in
    absent | same | different) ;;
    *) return 1 ;;
  esac
}

warn_shadows() {
  local directory

  [ -n "$shadows" ] || return 0

  while IFS= read -r directory; do
    [ -n "$directory" ] || continue
    echo "claude: a local entry in $directory overrides the user one there; remove it with:"
    echo "  (cd '$directory' && claude mcp remove $name -s local)"
  done <<<"$shadows"
}

remove_entry() {
  case $1 in
    claude | qwen) "$1" mcp remove -s user "$name" ;;
    codex) codex mcp remove "$name" ;;
  esac
}

# `codex mcp add` has no flag for the tool timeout, whose default is 60 s.
add_codex_timeout() {
  local header="^\\[mcp_servers\\.$name\\][[:space:]]*\$"

  grep -Eq "$header" "$codex_config" 2>/dev/null ||
    die "cannot find [mcp_servers.$name] in $codex_config; add tool_timeout_sec = 600 to it by hand"

  tmp=$(mktemp "$codex_config.XXXXXX")
  awk -v header="$header" \
    '{ print } $0 ~ header { print "tool_timeout_sec = 600" }' \
    "$codex_config" >"$tmp"
  # Written through, so that the file keeps its mode and a link stays a link.
  cat "$tmp" >"$codex_config"
  rm -f "$tmp"
  tmp=""
}

add_entry() {
  case $1 in
    claude)
      claude mcp add-json -s user "$name" \
        "{\"type\":\"stdio\",\"command\":\"docker\",\"args\":[\"exec\",\"-i\",\"$container\",\"node\",\"dist/bridge.js\"],\"timeout\":600000}"
      ;;
    codex)
      codex mcp add "$name" -- docker exec -i "$container" node dist/bridge.js
      add_codex_timeout
      ;;
    qwen)
      qwen mcp add -s user --timeout 600000 "$name" docker -- \
        exec -i "$container" node dist/bridge.js
      ;;
  esac
}

check_exchange() {
  docker exec "$container" node dist/bridge.js --check
}

register() {
  local client=$1 answer

  command -v "$client" >/dev/null || die "$client is not installed"
  require_container
  verdict "$client" || die "cannot read the $client configuration"

  case $state in
    same)
      echo "$client: already connected"
      ;;
    different)
      echo "$client: a different '$name' entry exists:"
      printf '%s' "$details"
      printf 'Replace? [y/N] '
      read -r answer || answer=""
      echo

      case $answer in
        y | Y | yes) ;;
        *)
          echo "$client: left unchanged"
          warn_shadows
          return
          ;;
      esac

      remove_entry "$client"
      add_entry "$client"
      ;;
    absent)
      add_entry "$client"
      ;;
  esac

  if ! verdict "$client" || [ "$state" != same ]; then
    die "the $client entry is not what was registered; check its configuration"
  fi
  warn_shadows
  check_exchange || die "$client is registered, but the server did not answer"
}

desktop() {
  local path package="$root/dist/firebird.mcpb"

  path=$(command -v docker) || die "docker is not installed"
  path=${path//\\/\\\\}
  path=${path//\"/\\\"}

  cat <<JSON
{
  "mcpServers": {
    "$name": {
      "command": "$path",
      "args": ["exec", "-i", "$container", "node", "dist/bridge.js"]
    }
  }
}
JSON

  echo "Merge this into claude_desktop_config.json (Settings, Developer)," >&2

  if [ -f "$package" ]; then
    echo "or install $package through Install Extension." >&2
  else
    echo "or build dist/firebird.mcpb with scripts/build-mcpb.sh." >&2
  fi
}

doctor() {
  local client result

  if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
    die "docker: unavailable"
  fi
  echo "docker: ok"
  running || die "container: $container is not running"
  echo "container: $container is running"
  result=$(check_exchange) || die "server: the exchange failed"
  echo "server: $result"

  for client in claude codex qwen; do
    if ! command -v "$client" >/dev/null; then
      echo "$client: not installed"
    elif ! verdict "$client"; then
      echo "$client: unreadable configuration"
    else
      case $state in
        absent) echo "$client: not connected" ;;
        same) echo "$client: connected" ;;
        different) echo "$client: differs" ;;
      esac
      warn_shadows
    fi
  done
}

[ $# -eq 1 ] || usage

case $1 in
  claude | codex | qwen) register "$1" ;;
  desktop) desktop ;;
  doctor) doctor ;;
  *) usage ;;
esac
