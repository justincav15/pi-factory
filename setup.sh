#!/usr/bin/env bash
# Install the pinned Pi and both extensions, put pi-factory on PATH and start memory refinement. Safe to rerun.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$root"
node -e 'if (!process.execve || !require("node:module").registerHooks) throw new Error("Use Node 24 or newer (see .nvmrc).")'
npm ci --ignore-scripts --no-audit --no-fund

dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
mkdir -p "$HOME/.local/bin" "$dir"
if [[ ! -e "$dir/factory.json" && ! -L "$dir/factory.json" ]]; then
	install -m 600 factory/factory.example.json "$dir/factory.json"
fi
launcher="$HOME/.local/bin/pi-factory"
if [[ ! -e "$launcher" && ! -L "$launcher" ]]; then
	ln -s "$root/bin/pi-factory" "$launcher"
fi

# Memory refines itself with the scout model. Configure it once; a later run keeps your choice.
if [[ ! -e "$dir/memory/config.json" ]]; then
	model="$(node --input-type=module -e 'import { loadConfig } from "./factory/core/config.ts"; console.log(loadConfig(process.argv[1]).profiles.scout.model);' "$dir")"
	if command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
		"$root/bin/pi-factory" --agent-dir "$dir" memory configure "$model" 6
	else
		"$root/bin/pi-factory" --agent-dir "$dir" memory configure "$model" 6 --manual
		echo "No systemd user session: run /memory dream to refine memory by hand."
	fi
fi
"$root/bin/pi-factory" --version
printf 'Run pi-factory from your project. Log in once with: pi-factory auth login openai --api-key\n'
