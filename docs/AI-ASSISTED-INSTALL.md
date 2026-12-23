# Install SintBot with an AI assistant

English · [简体中文](./zh-CN/AI-ASSISTED-INSTALL.md)

Use the terminal on the Mac that will run SintBot. A cloud shell cannot install it on the user's Mac. Follow the [installation guide](./install.md); its supported route is 1–32 project conversations in Slack or Feishu, Codex or Claude Code per conversation, and a background service of the user's account.

1. Check macOS, Node 22+, the actual Codex or Claude Code executable and login, and any existing SintBot process or background service. Do not print credentials. Preserve existing installations, configuration and state.
2. Run the one-line installation command in the guide; `--dry-run` is optional. Continue within the user's authorization; ask only for missing decisions. The installer does not change Node, Codex, Claude Code or shell profiles. It registers SintBot's own background service, which starts now and at every login, and opens the local setup page; when SintBot already runs as a background service, that one is left as it is. While the service runs, do not also run `sintbot start` or `sintbot connect`: the service holds the data folder and the console port, so they are refused. Append `-s -- --no-service` only when the user wants a foreground process, then follow the guide's foreground steps.
3. The installer verifies the version and the built-in core at `~/.local/share/sintbot/bin/sintbot`. A successful package install is not a successful group test.
4. Setup happens on the page the installer opened (`http://127.0.0.1:4600`): the user picks the project and connects Slack or scans with Feishu. Only the user can scan and confirm on the phone; SintBot then creates the project folder and group, writes the configuration and starts serving, so no secret passes through the assistant. If the scan is not possible, remove the service the installer registered (`sintbot service uninstall`) and prepare the configuration by the manual route in the install guide: let the user enter secrets locally or use already authorized credential references without revealing them. Use an existing authorized Feishu app only when another process is not connected to it.
5. On the manual route, run `init` for fresh state only, then `start --preflight`, then register the background service with `sintbot service install`. Refusal due to an existing journal or unresolved receipts is a stop condition: never delete files, fabricate a new authority or alter receipts to bypass it.
6. Check `sintbot service status`, send an authorized read-only group request and compare its response with the file. Restart with `sintbot service restart` and check a second request. If no person is available, use an authorized test account to send the request; document the sender and do not call it independent human acceptance. A bot's own API message may be ignored and is not a substitute for an incoming user message.
7. Stop any temporary process before ending the task; leave the background service running unless the user asks otherwise (`sintbot service stop` keeps it stopped until `start`). Report what was installed, what actually ran and any remaining setup.

## Copyable request

```text
Install SintBot on this Mac using the one-line installation guide. Preserve existing services, configuration, state and Codex or Claude Code account data. Do not expose credentials. Verify the actual installed executable and built-in core, and let me finish setup on the local page the installer opens (use the manual route only if the scan is not possible). Then check the background service status, run an authorized read-only group test, check the result, restart the service with sintbot service restart and test again. Distinguish package installation from successful group acceptance.
```
