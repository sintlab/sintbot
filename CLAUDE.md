# SintBot public release workspace

Read [CONTRIBUTING.md](./CONTRIBUTING.md) before changing this repository. The supported route is macOS and Windows, 1–32 project conversations across Slack (direct or channel) and Feishu groups, Codex or Claude Code per project, chat commands, a background service and the local console. This tree contains the integration code, documentation and runtime artifacts for the built-in-core release.

Preserve unrelated work. Never replace the binary with a JavaScript decision fallback. Read [docs/install.md](./docs/install.md) for setup, the background service, foreground startup and the console; do not revive older setup instructions. Keep English and Chinese documentation aligned. Run `node --test tests/public-release-smoke.test.js` after installing dependencies, and verify actual entry startup when changing its wiring.
