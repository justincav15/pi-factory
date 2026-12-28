# pi-factory

[Pi](https://github.com/earendil-works/pi) runs with two extensions pinned in this checkout.

- **[Factory](factory/README.md)** keeps a live lead available while agents plan, implement and verify local task branches. Send another request in the same chat. Use `/work` and `/decisions` to see what needs attention.
- **[Pi Memory](pi-memory/README.md)** learns from enabled chats, recalls essential evidence and keeps conditional advice available for lookup.

Pi itself comes from npm at the exact version in `package.json`. Nothing here imports Pi source, so upgrading Pi means bumping that version.

## Start

Requires Linux or macOS, Node 26 or later, Git, npm, `fd` and `rg`.

```sh
git clone <this repository> pi-factory
cd pi-factory
./setup.sh
pi-factory auth login openai --api-key
cd /path/to/project
pi-factory
```

For the local [work board, decision inbox and Strata memory viewer](factory/README.md#browser-workspace), run `pi-factory ui` in the project and open the private URL it prints. The browser and terminal use the same role settings and Pi session files. The [operating policy](factory/OPERATING-POLICY.md) describes how the lead handles mixed requests, delegates parallel work, verifies changes and cleans up worktrees.

`setup.sh` is safe to rerun. It installs the pinned dependencies, links `~/.local/bin/pi-factory`, copies `factory/factory.example.json` to `~/.pi/agent/factory.json` when absent, and, on first install, configures memory to refine itself every six hours with the scout model (a systemd user timer on Linux, manual `/memory dream` elsewhere). Dreams send bounded chat excerpts to that model and incur its charges.

## Develop

```sh
./check.sh                          # format, lint, type check, both offline test suites
./check.sh factory/test/jobs.test.ts  # one file
```

Tests use temporary Git repositories and Pi's faux provider, never real credentials. The [harness map](HARNESS.md) shows how the launcher, both extensions and their storage fit together. The maintainer guides for [Factory](factory/ARCHITECTURE.md) and [Pi Memory](pi-memory/ARCHITECTURE.md) go deeper.

## Layout

| Path | Contents |
| --- | --- |
| `bin/pi-factory` | Launcher: loads both extensions into the pinned Pi with the lead profile's model |
| `factory/` | Factory extension, its launcher logic and tests |
| `pi-memory/` | Memory extension, its checkout CLI and tests |
| `setup.sh`, `check.sh` | Install and verify |
| `docs/` | [Design material](docs/README.md): the original design document, walkthroughs and memory research |
