# Development rules

- Preserve the [Factory operating policy](factory/OPERATING-POLICY.md) when changing live behavior, prompts or the UI.

- Keep answers and commit messages short and technical. No emojis.
- Run `./check.sh` after code changes and fix every error before committing. It formats, lints, type checks and runs both offline suites.
- Use only Pi's public exports (`@earendil-works/pi-coding-agent`, `pi-agent-core`, `pi-ai`). Never import Pi source or `dist/` internals; the launcher runs the pinned npm release.
- Dependencies stay pinned to exact versions. Install with `npm install --ignore-scripts`.
- Tests use temporary directories and Pi's faux provider. No real provider calls or credentials.
- Erasable TypeScript only (Node runs the sources directly): no `enum`, `namespace` or parameter properties.
- Each source file starts with a one-line comment saying what it is for.
- Commit messages: `{feat,fix,docs}(factory|memory): <summary>`.
