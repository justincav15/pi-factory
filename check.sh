#!/usr/bin/env bash
# Format, lint, type check and run both offline suites. Pass test files to run only those.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
node_modules/.bin/biome check --write .
node_modules/.bin/tsc --noEmit -p .

# Tests never see real credentials, user settings or a provider.
home="$(mktemp -d "${TMPDIR:-/tmp}/pi-factory-test.XXXXXX")"
trap 'rm -rf -- "$home"' EXIT
mkdir -p "$home/tmp" "$home/.config"
[[ $# -gt 0 ]] || set -- factory/test/*.test.ts pi-memory/test/*.test.ts
env -i PATH="$PATH" HOME="$home" TMPDIR="$home/tmp" XDG_CONFIG_HOME="$home/.config" LANG=C LC_ALL=C TZ=UTC \
	GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 PI_NO_LOCAL_LLM=1 \
	node --test "$@"
