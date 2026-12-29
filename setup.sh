#!/usr/bin/env bash
# Install the pinned Pi and extensions, link the launcher and configure memory once.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$root"
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 26 ? 1 : 0)'; then
	echo "Pi Factory requires Node 26 or newer. See .nvmrc, then rerun ./setup.sh." >&2
	exit 1
fi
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
command_name=pi-factory
if [[ ! "$launcher" -ef "$root/bin/pi-factory" ]]; then
	printf 'Kept the existing launcher at %s. Use this checkout directly.\n' "$launcher"
	printf -v command_name '%q' "$root/bin/pi-factory"
elif [[ ! "$(command -v pi-factory || true)" -ef "$launcher" ]]; then
	echo 'Add this line to your shell profile and run it in this terminal.'
	echo '  export PATH="$HOME/.local/bin:$PATH"'
fi
printf 'For the default OpenAI roles, log in with %s auth login openai --api-key\n' "$command_name"
printf 'From your project, run %s ui for the browser or %s for the terminal.\n' "$command_name" "$command_name"
