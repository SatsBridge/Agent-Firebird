#!/bin/bash
# Reads the Anthropic credential from the Compose secret and starts Claude
# Code with the arguments of the container. The credential goes only into the
# environment of this process, not into `docker inspect`.
#
# secrets/claude_credential holds one of:
#   - an OAuth token from `claude setup-token` (sk-ant-oat...), or
#   - an Anthropic API key (sk-ant-api...).
set -euo pipefail

credential_file=/run/secrets/claude_credential
[[ -s ${credential_file} ]] || {
  echo "no ${credential_file}: run scripts/init-secrets.sh --claude" >&2
  exit 1
}
credential=$(tr -d '[:space:]' <"${credential_file}")
case ${credential} in
  sk-ant-oat*) export CLAUDE_CODE_OAUTH_TOKEN=${credential} ;;
  sk-ant-*) export ANTHROPIC_API_KEY=${credential} ;;
  *)
    echo "${credential_file} is not an Anthropic API key or OAuth token" >&2
    exit 1
    ;;
esac
unset credential

exec claude "$@"
