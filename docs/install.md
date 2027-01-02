# Install SintBot

English · [简体中文](./zh-CN/install.md)

You need a Mac, Node.js 22 or newer, and projects stored on that Mac; for Windows, see [Windows](#windows). The setup page installs Codex and Claude Code when they are missing; sign in to one of them, or add an API key, on the console's Models page. This release connects 1–32 project conversations across Slack and Feishu China groups, binds each conversation to one local project, and runs as a background service of your account.

## Desktop app

On a Mac, [download SintBot for macOS](https://github.com/sint908/sintbot-desktop/releases/latest), drag it to Applications and open it. Node.js is included. Choose a project, then connect Slack, scan with Feishu, or start locally. Closing the window keeps the service running. Quitting SintBot stops it until you next log in or open the app. From app 0.2.0 on macOS 13 and later, SintBot opens when you log in, as a menu bar icon only; turn that off under More in its menu or in System Settings > Login Items. Remove Background Service preserves configuration and history.

For Slack, follow the [Slack connection and usage guide](./platforms/slack.md).

## Windows

SintBot also runs on Windows 10 version 1809 or later and Windows 11, on x64, with nothing to install first. [Download the installer](https://github.com/sintlab/sintbot/releases/download/setup-win-1/SintBot-Setup-x64.exe) (about 24 MB) and double-click it; when Windows shows "Windows protected your PC", choose More info, then Run anyway.

You can also run the line below in PowerShell. When the PC has no Node.js 22, the installer fetches its own copy into the SintBot install folder and leaves the system Node.js alone. Administrator rights are normally not needed; if it reports that the background service could not be registered, run it once more as administrator:

```powershell
irm https://sintbot.com/install.ps1 | iex
```

The installer installs SintBot into `%USERPROFILE%\.local\share\sintbot` and verifies it. It then registers a background task that starts SintBot now and whenever you sign in, without a window, and opens local setup in the browser at `http://127.0.0.1:4600`. From there it works as on macOS: scan with Feishu, or connect a Slack app (see section 2). A missing Codex or Claude Code is installed for you, as on macOS; also install [Git for Windows](https://git-scm.com/download/win) so that Claude Code has its Bash tool.

Projects go under `D:\Projects` when the PC has a D: drive, otherwise `%USERPROFILE%\Projects`; setup also lets you choose an existing folder. Settings, history and logs are in `%USERPROFILE%\.sbot`. Keep the PC on and signed in: SintBot starts when you sign in to Windows and stops when you sign out or shut down; locking the screen does not stop it.

Manage the background service in PowerShell: `status` shows whether it is running, `restart` restarts it, and `uninstall` stops and removes the background task while keeping settings and history. From 1.5.11, `stop` stops SintBot and keeps it stopped, also after you sign in again, until you run `start`.

```powershell
& "$env:USERPROFILE\.local\share\sintbot\sintbot.cmd" service status
```

To upgrade, use Settings → Software updates in the console, or run the install command again; it stops the running service first and keeps its config and data folders. In 1.5.10 and earlier, a task that failed before its agent started could keep a console upgrade waiting for ever; running the install command again gets past it. To install without starting SintBot, use the command below; when it finishes it shows how to start SintBot in that window or register the background service later.

```powershell
& ([scriptblock]::Create((irm https://sintbot.com/install.ps1))) -NoService
```

To uninstall, run the command above with `service uninstall`, then delete the `%USERPROFILE%\.local\share\sintbot` folder; delete `%USERPROFILE%\.sbot` as well once you no longer need the settings and history.

The desktop app is macOS only.

## 1. Install with one command

```bash
curl -fsSL https://sintbot.com/install.sh | bash
```

The installer checks the environment, installs SintBot into `~/.local/share/sintbot`, and verifies the entry, built-in core and Feishu module (`Installed and verified SintBot …`). No sudo is needed. It then registers a background service that starts SintBot now and whenever you log in, and opens local setup in the browser (section 2). When this Mac already runs SintBot as a background service set up another way (the desktop app, or your own launchd agent), that service is left as it is and no second one is registered; upgrade it in its console. When SintBot is still running in a terminal, stop it first (Ctrl-C).

To preview, append `-s -- --dry-run`. To install without registering the background service, append `-s -- --no-service`; the installer then shows how to start SintBot in that window or register the background service later. To choose another location, set `SINTBOT_INSTALL_DIR` and adjust the executable paths below.

Manage the background service in Terminal: `status` shows whether it is running, `restart` restarts it, `stop` stops it and keeps it stopped, also after you log in again, until you run `start`, and `uninstall` stops and removes it while keeping settings and history. Its log is `~/Library/Logs/SintBot/daemon.log`.

```bash
"$HOME/.local/share/sintbot/bin/sintbot" service status
```

To upgrade, use Settings → Software updates in the console, or run the install command again; the background service then starts again on the new version (a newer version it has upgraded itself to in the console is kept). To uninstall, run `service uninstall`, then delete `~/.local/share/sintbot`; delete `~/.sbot` as well once you no longer need the settings and history.

## 2. Connect in the browser (recommended)

The installer opens this page. Installed with `--no-service`, start SintBot in the foreground instead:

```bash
"$HOME/.local/share/sintbot/bin/sintbot" start --ui
```

Without a configuration file SintBot does not fail; it opens the local setup page (`http://127.0.0.1:4600`, reachable only from this Mac). Choose a project, then pick your chat platform. Codex and Claude Code are installed in the background when missing (about 750 MB together, into SintBot's own folder, no sudo); the scan does not wait for them. In English the page lists Slack first.

On a Mac whose system language is Chinese, each platform's setup step has a Network proxy line, prefilled with the system's proxy (or, when you started SintBot in a terminal, that terminal's proxy); change it or clear it. It is saved as the proxy for the whole service. On an existing installation, set the proxy under Settings → General in the console; it takes effect after a restart. On such a Mac the overview also says so when the system has a proxy the service is not using and a conversation in use has its model served by Claude or ChatGPT themselves (a sign-in, or an API key at their own endpoint). A model reached with an API key at a third-party endpoint needs no proxy: without one its turns run as they are, and with one saved the endpoint is still reached directly whenever it answers a direct connection.

### Slack

Slack has no scan-to-create step, so connecting takes three short steps on the page, with no terminal:

1. Click **Create app in Slack**. Slack opens with the app's permissions and events already filled in; pick your workspace, click **Next**, then **Create**.
2. On the app's **Basic Information** page, generate an app-level token with the `connections:write` scope and paste it (it starts with `xapp-`). The page checks it at once.
3. Click **Open install page**, install the app to your workspace, and paste the **Bot User OAuth Token** (it starts with `xoxb-`).

Click **Connect Slack**, then send the bot any message in Slack: a direct message, or an @mention in a channel you invited it to. That conversation is bound to the project, and the service starts.

You need permission to install apps in the workspace; a free workspace you create yourself works. Both tokens are stored in clear text in `~/.sbot/config.json` (file 0600, directory 0700). In Slack, commands start with `!` (`!status`, `!stop`, `!new`), because Slack keeps `/` for itself. The [Slack guide](./platforms/slack.md) has every step, everyday use and troubleshooting.

To add Slack to an installation that started with a local conversation, open **Settings → Slack** in the console; projects and history are kept.

### Feishu

Prerequisite: scan with Feishu on your phone while it is on a team account; a personal account cannot host the bot. No team yet: tap your avatar, then Log in to more accounts, then Create new account, and choose the company, team or organization lead role. It is free and needs no verification. To work with colleagues, invite them into that team. The app created by the scan belongs to the scanner's organization; approval depends on its policies. If you scanned on a personal account, the page stops; make the team, then choose Scan again, which creates a new app.

On the setup page, choose **Feishu** under **Chat platform**. Enter a project name (default `sintbot`, created under `~/Projects` with a `README.md`) or pick an existing folder, tick the basic option if you are not an organization administrator, then click Start. Scan the QR code on the page with Feishu and confirm on the phone. It then, in order: obtains the app credentials → runs the self-check → opens the contact range and visibility and publishes a version → creates a group and adds you → creates the project folder → writes `~/.sbot/config.json` → initializes the message journals, showing each result on the page. Once the scan is confirmed, the app exists in your organization; any later failed check stops before the folder and the configuration exist and the page offers Retry (it reuses the app already created, never a second one); if the group could not be created, the page asks you to create one by hand, add the bot, paste the group ID and continue.

When an executor on this Mac is already signed in, setup reads its live model catalog and saves the recommended model and thinking depth for the new group. Otherwise the group is created waiting for a model: a message there gets one line pointing to the console's Models page, where you sign in to a Claude or ChatGPT account in the browser (the Claude and Codex cards have a sign-in button) or add an API key. The first model added becomes the default. Change the choices later in the console or with `/model`; existing group choices are preserved.

When setup completes the service starts right away and the page switches to the console a few seconds later. If you started SintBot in a terminal, keep it open. In the new group, send "Read the first line of the project README and reply with only that line", then compare it with the `README.md` in the project folder.

### Start on this Mac without a chat platform

If you have no Feishu team yet, or just want to try it first, the setup page ends with "Use on this Mac first". It does not scan or create any app: it writes the configuration for the project chosen on the page, the service starts, and the console opens on that conversation's page. Say what you need there; Claude Code or Codex on this Mac works in the project folder and the answer comes back to the page. The transcript is stored in the data directory (`local-chats/` and `conversations/`), on this Mac only.

A conversation here runs through the same flow as a Feishu group: messages are registered, a task whose outcome is unknown is held for confirmation instead of being run again, and the commands listed by `/help` work. The answer appears on the page as it is written, with the progress and Stop beside it. Paste screenshots, or drag in or choose files: up to 9 per message, 25 MB each. Unlike a group, there are no group message tools.

To add Slack later, use Settings in the console (see [Connect Slack](#connect-slack)). To connect Feishu later, open Settings → Feishu in the console, choose a project folder, or leave it empty and SintBot creates one named after the new group, select "Scan to connect Feishu" and confirm in Feishu on your phone. SintBot keeps running: it creates the app and a project group, first backs up the configuration under `config-backups/` in the data directory, and connects. Your conversations, transcripts and settings are kept, and the new group uses the model your conversation already uses.

With the service stopped, the terminal does the same:

```bash
"$HOME/.local/share/sintbot/bin/sintbot" connect --attach
```

### Terminal route

The same flow is available without a browser; the flags map to the options on the page:

```bash
"$HOME/.local/share/sintbot/bin/sintbot" connect
```

In an interactive terminal it first asks for the project name (press Enter for the default `sintbot`), then prints the scan link and opens a local page with the QR code; the steps are the same as above, results are printed in the terminal, and a failure prints the rerun command with `--app-id`.

- The credentials are stored in clear text in `~/.sbot/config.json` (file 0600, directory 0700). To switch back to environment variables, change `appId` / `appSecret` to `"env:FEISHU_APP_ID"` / `"env:FEISHU_APP_SECRET"` and export both before every start.
- `--basic`: for a non-administrator in a company organization. It does not request `application:application:patch` and skips the range and publish steps; ask an administrator to finish those two in the Open Platform.
- `--app-id cli_…`: reuse an existing app (add permissions to it instead of creating one), to rerun after a stop or once a review is approved. Allowed only when there is no configuration file, or the file belongs to that app and binds no group yet; a configuration with groups is never replaced.
- `--chat oc_…`: skip group creation and bind a group you created by hand with the bot added (the notice after a failed group creation shows this command).
- `--workdir /absolute/path`: bind an existing directory instead of creating one; `--name` changes the default folder name; `--provider codex|claude` picks the runner (chosen automatically when only one is installed); `--no-open` prints the link without opening the page.
- `connect` refuses to run when a Feishu configuration already exists or the service is running. The scan requests the card callbacks used by `/model`. If the card does not respond, check the callback subscription as in section 4.

## 3. Everyday start

With the background service there is nothing to start: SintBot starts when you log in, and the console is at `http://127.0.0.1:4600`. In the foreground, every start uses the same command; with the configuration in its default location it is the same one you used to connect:

```bash
"$HOME/.local/share/sintbot/bin/sintbot" start --ui
```

This checks the configuration and runners, connects the configured chat platforms (Slack, Feishu) and opens the local console. Keep the terminal open. If you used `--config` or `--data-dir`, pass the same flags on every start. A passing preflight does not prove that a chat platform accepts the credentials or delivers messages.

## 4. Manual setup (alternative)

Use the manual route when the scan fails, an administrator does not approve, or you prefer to manage the app yourself; it is the same procedure as before.

<details>
<summary>Show the manual steps</summary>

#### 4.1 Create the app

In the [Feishu Open Platform](https://open.feishu.cn/), create a custom app, enable the bot, grant the same permissions scan setup requests under Permissions (`im:message.group_msg`, `im:message:readonly`, `im:message:send_as_bot`, `im:resource`, `im:message.reactions:write_only`, `im:chat`, `cardkit:card:write`, `contact:contact.base:readonly`, `contact:department.base:readonly`, `contact:user.base:readonly`) and set the contact data range to all members, choose long connection for event subscription and subscribe to message receipt. For callbacks, also choose long connection and subscribe to card action callbacks (the tap-to-pick `/model` card needs them). Publish the app, add the bot to the groups you will use, and copy each group's `oc_…` chat ID.

Enter the app credentials in the default macOS terminal (the secret is not echoed):

```zsh
read -r "FEISHU_APP_ID?Feishu App ID: "
read -rs "FEISHU_APP_SECRET?Feishu App Secret: "
printf '\n'
export FEISHU_APP_ID FEISHU_APP_SECRET
```

Never post the secret in a group or commit it. Keep using this terminal; set both variables again in a new one.

#### 4.2 Write the configuration

Create a private directory with `mkdir -p ~/.sbot && chmod 700 ~/.sbot`, then create `~/.sbot/config.json`. Replace the chat IDs and absolute project paths; each project directory must already exist. The example binds two groups, one with Codex and one with Claude Code. With one group, delete the other entry.

```json
{
  "defaultProvider": "codex",
  "providers": {
    "codex": { "runner": "codex" },
    "claude": { "runner": "claude" }
  },
  "feishu": {
    "appId": "env:FEISHU_APP_ID",
    "appSecret": "env:FEISHU_APP_SECRET",
    "onlyWhenMentioned": false
  },
  "groups": {
    "oc_REPLACE_WITH_FIRST_CHAT_ID": {
      "platform": "feishu",
      "provider": "codex",
      "workdir": "/absolute/path/to/first/project",
      "permissionMode": "dontAsk",
      "steer": true
    },
    "oc_REPLACE_WITH_SECOND_CHAT_ID": {
      "platform": "feishu",
      "provider": "claude",
      "workdir": "/absolute/path/to/second/project",
      "permissionMode": "dontAsk"
    }
  }
}
```

Then run `chmod 600 ~/.sbot/config.json`.

- `permissionMode: "dontAsk"` is restricted and suits a first test group. Use `"bypassPermissions"` (full access) once it should edit files and run commands.
- To pin a Claude model, add `"model"` to `providers.claude`; otherwise Claude Code's default model on this Mac is used.
- At most 2 tasks run at once by default; add `"agent": { "maxConcurrent": 4 }` at the top level to change it (1–32). A running service keeps the value it started with, in the console too: edit the configuration file, then restart the service.

#### 4.3 Initialize and start

Copy and run in the same terminal (the manual route runs `init` itself):

```bash
SINTBOT="$HOME/.local/share/sintbot/bin/sintbot"
"$SINTBOT" init --config "$HOME/.sbot/config.json" &&
"$SINTBOT" start --config "$HOME/.sbot/config.json" --preflight &&
"$SINTBOT" start --config "$HOME/.sbot/config.json" --ui
```

This initializes the message journals, checks the configuration and runners, connects Feishu and opens the local console, stopping at the first failure. **Run `init` only once**; never run it again for a restart. Keep the terminal open.

In a group, send "Read the first line of the project README and reply with only that line", then compare it with the file. A passing preflight does not prove Feishu authentication or delivery.

</details>

## 5. Use it in a group

In a Feishu group, any text message is a task. Replies arrive in a card that appears once the model starts answering, or after 3 seconds if it is still working without output. While the task runs, the card shows how long it has run, what it is doing and the steps already delivered; at the end those steps fold into a Process section.

| Command | Effect |
| --- | --- |
| `/status` | Group status: model (and a pending model change), project, busy or idle (steps and current work while busy), queue |
| `/skip` | Cancel only the current task; queued messages run next and the conversation is kept |
| `/stop` | Stop the current task and cancel queued ones; the conversation is kept |
| `/new` | Start a new conversation, forgetting the previous one (only while the group is idle) |
| `/model` | Opens a tap-to-pick card: choose the backend, model and thinking depth, then confirm. You can also send `/model high`, `/model <model>` or `/model <backend>`. A model or depth change continues the conversation; a backend change starts a new one. Change it at any time: a change made while a task runs applies from the next task, and the running task finishes on the model it started with |
| `/hud` | Quota of the current model and usage of this conversation; Claude groups also show the idle compaction line and the last compaction time |
| `/issue text` | Log feedback; review and close it in the console overview |
| `/help` | List commands, with this group's project and model |

Send a command as a message of its own; except for `/issue` and `/model`, do not add other text after it. If the Feishu app also subscribes to the message-recall event (scan setup subscribes to it; add it on the manual path too), recalling your own message cancels it: a queued message is dropped, and the running task stops if that message alone started it; recalling a follow-up handed to either runner cancels the whole task, including accepted input not yet read.

In Slack, commands start with `!` instead of `/`: `!status`, `!stop`, `!skip`, `!new`, `!model` and `!help`; in a channel, @mention the bot with the command. Instead of a card, a running task has a progress message where the answer will go, showing what it is doing, and the answer ends with a grey line giving the time taken, usage and model. See Everyday use in the [Slack guide](./platforms/slack.md).

Busy follow-ups default on for both Codex and Claude Code. Set `steer: false` to queue them instead; an explicit `steer` value overrides the legacy Codex setting. Claude Code must advertise the required input capabilities, otherwise messages stay queued. Reading can wait until a long-running tool finishes. The reply card follows confirmed reading, and continuation answers are combined into one final reply. If a turn returns a model error or no result, only that group is asked to resend; there is no automatic retry. If a group's last result cannot be confirmed, such as a reply whose delivery is unknown, only that group is paused and answers new messages with a short notice; other groups keep working. Nothing is replayed or retried. When Claude Code, or Codex in a group with busy follow-ups off, reports an error before it starts on a message, such as a reached usage limit, the group is not paused: the message is closed as not handled and the group is told why. In a Codex group with busy follow-ups on, a Codex program that exits before it starts on a message is closed the same way, and a failure it reports once the turn has begun (a reached usage limit, an expired sign-in, a network failure) ends the turn with one notice, together with any follow-up merged into it. A single task cut off when the service exits on an unexpected error is reported once in its conversation after the restart and is not redone; the group is not paused.

When the reply card moves below a confirmed follow-up, its existing text is shown immediately and subsequent output continues from that point. Moving the card does not restart the task.

On Claude Code versions advertising compact, an idle group can compact its session after a normal turn once context reaches half the configured compaction window: it runs one `/compact` on the same session and posts nothing in the group. New work stops compaction first. Compaction takes one concurrency slot and starts only when another slot remains free. A value of 0 leaves normal compaction to the executor and disables this idle step. On the turn after a successful idle compaction, the reply already delivered to the group is handed back to the model unchanged (only the end of a long one), so a follow-up that answers by number, such as "1 and 3", still connects; that reply is held in memory only and is not handed back after a service restart. Claude subscription usage is read from the quota event each turn carries: a fresh event updates usage immediately, and while events remain fresh, supplemental quota requests are limited to once every 30 minutes. Idle compaction is experimental in this release: successful compaction and cache behavior still await real-model validation.

## 6. Console

Model and thinking depth are chosen per group: open the group from the console's sidebar and its settings at the top right of its page; Model has the backend, the model and the thinking depth, from lists read live from the local Codex and Claude Code. Each group keeps its own model and depth for every backend it has used, so switching back to a backend restores that choice; changing the model or depth continues the conversation, and only a backend change starts a new one. Subscription model cards no longer carry a model or depth. Model cards from an API-key preset also leave the model to each group: the list shows the provider's models, read live once the card has a working key, and a group that has not chosen runs the model stored on the card. A custom endpoint's card picks its model from the models the endpoint lists, or takes a typed one; when the endpoint lists them, each group can pick its own too, and a group that has not runs the card's model. After the upgrade, each model card's existing model and depth move into its groups with the same effective values and no session reset, after a configuration backup. Model cards distinguish requested settings from runtime reports; expand Capacity and runtime details for reference limits. Codex context and per-model compaction each offer Executor default or Custom. Numeric inputs appear only for Custom. Changes apply next turn without resetting the session; known catalog context limits are enforced. Compaction means a threshold for Codex and a window for Claude Code, and may start earlier. Explicit legacy global compaction values are converted into independent settings for existing models, preserving per-model overrides. New models start with a compaction line (500k tokens for Claude Code, 400k for Codex); choose Executor default on the model card to leave compaction to the executor. Reading does not rewrite the file; the converted settings are persisted on the next normal configuration save.

A Claude Code model card whose endpoint also offers the OpenAI image interface (its model list has gpt-image models) can make pictures: ask for a picture, or for changes to one in the project, in the conversation, and the bot keeps the original in the project's `generated/` folder, posts it to a Feishu group or Slack conversation that takes pictures, and names its path in a local conversation. It checks its work on a small preview instead of reading the original into the conversation, so later turns carry far less.

In a model card's panel, Check login or Verify login re-reads the available models once the login is confirmed and shows which were added and which are no longer offered; `/model` in a group also fetches the latest list first. The Codex model card's panel also shows the version of the Codex program on this machine, with an Upgrade button when a newer one exists: after you confirm, the latest version is reinstalled globally and every group uses it from its next turn. It does not upgrade while a group is running a Codex task, and the button is offered only for a Codex installed globally with npm; a model card whose configuration names its own Codex program (`bin`) shows that program's version and is upgraded on the machine by hand. If an upgrade fails, the reason stays under the row and the button comes back so you can retry. The Claude subscription card does the same for the Claude Code program: one installed with npm is reinstalled with npm, one from the native installer uses its own updater, and any other install is upgraded on the machine by hand; it does not upgrade while a group is running or queuing a Claude Code task.

The overview has a table with one row per project: state, model, context, access and scheduled tasks; click a row to open that project's page. Context is a session sample, not cumulative token consumption; unknown capacity and older samples are labeled. Below Health, Model usage shows each model's tightest figure on one line, with the ones running low first; unfold it for each model's usage windows (how much is used and when it resets) or balance.

For a Claude Code model with a compaction line, the context bar has two marks: past the tidy line the context is tidied after a turn, while the group is idle; at the compaction line it is compacted during a turn. The line below the bar shows tidying in progress or the last result. In a long conversation, a message that arrives after tidying has started waits for it: the group is told roughly how many minutes, 5 at most. A Claude Code model added now starts with a 500k-token compaction line; change it under Auto-compaction on the model card. A Codex model with a compaction line has one mark, where Codex compacts during a turn: the card's line or nine tenths of the current window, whichever is lower. Codex is not tidied while idle. A Codex model added now starts with a 400k-token compaction line.

The settings of a Claude Code group have Plugins: an unchecked MCP server is not loaded for that group, everything else loads as before, from the next turn. A server that cannot be reached is skipped and comes back by itself.

With `--ui`, open `http://127.0.0.1:4600` on this Mac. The console shows each group, stops tasks, starts a new conversation for an idle group, binds new groups, switches a group's model (a change made while a task runs applies from the next task) or an idle group's project folder, and adds or configures models. For LAN access, set a console password in its settings first, then enable LAN access.

Every project (a group, a channel or a local conversation) has a page, listed under Projects in the sidebar. Its header has the name, platform, access and project folder, and at the right New conversation, Pause or Resume, Stop and the settings; a key that cannot be used right now says why when you hover over it. Below it one line shows the state, model, context and the turns of this conversation. Then comes the conversation: only the messages handed to the bot and what the bot wrote, not other people's chat in the group, and nothing is deleted automatically; a running task's answer appears part by part as it is written, and under it, as on the Feishu reply card, what it is doing now and the main agent with each subagent (model, what it is on, how long it has run); once it is done, open Process to see every step, each subagent and the tools it used. The box at the bottom sends a task; in a group project the line goes into the group marked as from the administrator, and so does the reply. Select part of an answer or a message and click Quote, or use the quote key under an answer, to take it into your next message. You can paste a screenshot, drop files or pick them, up to 9 per message and 25 MB each (for a larger file, put it in the project folder and write its path in your message): they are kept in the data directory under `uploads/`, never in the project folder, and in a group project they also go into the group. Files never sent are cleared after a day; the ones sent stay, and the project's settings show how much room they take under Attachments, where you can clear them. The + beside Projects adds a group project or a new local conversation; removing a group project, and disbanding its Feishu group with it, is the last section of the project's settings. With only local conversations and no chat platform connected, the console opens on the first of them.

The Message action also works while a group is busy. It follows the group’s follow-up setting: the message waits for model reading or joins the queue. “Accepted” does not yet confirm that the model has read it. New sessions still require an idle group; a model change made while the group is busy applies from its next task.

Settings → Software updates checks for new releases. In the foreground it shows the upgrade steps: press Ctrl-C and wait for exit, then rerun the one-line installer. From 1.5.19 the installer then runs SintBot as a background service, with nothing to start by hand; to keep running it in the foreground, append `-s -- --no-service` and start again with the same command. When SintBot runs as a background service (from the installer, the desktop app or your own launchd agent), Upgrade now waits until every group is idle and settled, installs the new version into an isolated release directory and switches the agent to it; if the new version does not connect every group within 90 seconds, the previous one is restored. When the new version first installs a Codex or Claude Code that has gone missing, the 90 seconds start once that install ends; an install that takes more than 35 minutes also restores the previous version. This applies to upgrades from 1.5.19 on. A window shows each step, reconnects by itself while the service restarts and can be left running in the background. On the first start after an upgrade, each serving group gets one card listing what changed, with a link to that version's release notes on the website; to turn this off, clear "Announce upgrades in groups" under Settings → Software updates.

If an installation fails, retry uses a fresh directory and preserves the failed attempt for diagnosis. It switches only after verification.

You can also add a group without the console: add it to the configuration, stop the service and run `start` again; the new group is registered automatically. Bound groups cannot be removed or renamed by editing the configuration.

### Scheduled tasks

A conversation can have scheduled tasks; they are managed from the console. A task has a name, a time and one of three kinds:

- **Model.** At the time, one line marked `[Scheduled]` (`【定时】` in a Chinese conversation) with the task's name and the beginning of its text is posted in the conversation. The text is then handled like a message someone sent there: it waits its turn when the conversation is busy, and the answer appears under that line. This turn takes no follow-ups and runs at standard speed.
- **Message.** The text is posted, nothing else.
- **Script.** A command runs in the conversation's project folder, outside the conversation and with the service's own permissions, not the conversation's access mode. Nothing is said when it succeeds; one line is posted when it fails or runs past its time limit (15 minutes unless the task sets another). Two optional settings pass a run on to the conversation's model. With **Hand a failed run to the model** on, a failed run is not reported in one line: the model is given the command, why it failed and the end of the output, and looks into it in the project. With **What follows a handoff** filled in, a script that ends with exit code 10 counts as a success that has work to pass on: its output and that text go to the model, which carries on from there; exit code 0 still says nothing. Either way the turn starts with one line in the conversation and waits its turn like a Model task. If the conversation cannot take it then (paused, held for a person, or two messages already waiting), one line says so and the run is not repeated.

The time is a five-field cron expression, an alias such as `@daily`, a shorthand such as `每天 09:00`, or one date and time for a task that runs once (`YYYY-MM-DD HH:mm`). It is read in the product time zone (`timezone` in the configuration, Asia/Shanghai by default) unless the task has its own.

- **At most once.** Each due time is written to a run record before anything is posted or started, and it never fires twice. A post or a run whose result is unknown, for example because the service stopped at that moment, is shown as unknown and is not repeated.
- **Missed runs are not made up for.** If the service was not running at the time, or reaches it more than two minutes late, that run is shown as missed. A run is also skipped, and shown as such, while its conversation is paused or the service is upgrading; a Model task is skipped too while the conversation is held for a person or already has two messages waiting.
- **Clock changes.** When clocks go back, a time that occurs twice fires once. When they go forward, a time that does not exist that day does not fire.
- **Where it is kept.** Tasks and the run record are in `schedules/` in the data directory, not in the configuration file. If these files cannot be read, scheduled tasks stay off and everything else keeps working; the service log says why.
- **Limits.** 20 tasks per conversation; a name up to 60 characters; text up to 4,000 characters.

## Stop and restart

Press Ctrl-C and wait for exit. If the configuration uses `env:` references, set those variables first, then run:

```bash
"$HOME/.local/share/sintbot/bin/sintbot" start --config "$HOME/.sbot/config.json" --ui
```

If a group is paused, an admin can send `/resume` in that group (`!resume` in Slack, or your own command prefix): the previous task's record is archived unchanged, its messages are never processed again, and the group is back right away while the service keeps running. With a Feishu admin list, only people on it can use it in Feishu groups. A Codex quota that runs out mid-task no longer pauses a group; the task ends with a notice instead.

If a group stays paused, first restart: a group whose records can recover reopens on its own and is told once to resend. If it is still paused, check what actually happened in that group, then stop the service and seal the group's incident:

```bash
"$HOME/.local/share/sintbot/bin/sintbot" incident seal --config "$HOME/.sbot/config.json" --group oc_PAUSED_GROUP_ID
```

Sealing keeps the old journal unchanged under `incidents/` in the data directory and gives the group a new journal; messages left unfinished before the seal are never processed again. Start the service again to reopen the group. When the service runs in the background (for example under the desktop app), **Seal and continue** on the console overview's "Needs attention" card performs the same seal. Once the paused task has fully stopped, it seals in place and the service keeps running; otherwise the service restarts by itself after the seal and waits until other groups have no task. The service still starts when every group is paused, so the console stays available. A preflight fails while any group would stay paused. Never delete journals or resend to get around a paused group. Run only one connected process per Feishu or Slack app.

Every time the service starts, and after every setting changed while it runs, the configuration in use is stored unchanged under `config-history/` in the data directory. The latest 50 are kept and only you can read the files. To list the stored versions and which settings changed in each (setting names only, never values):

```bash
"$HOME/.local/share/sintbot/bin/sintbot" config history
```

To go back to one, stop the service first, then run the command below with a version from that list, or the beginning of one. The current configuration is stored before the restore, so the restore can itself be undone; affected groups must have settled records, and a group whose backend or project directory changed starts a new conversation. It takes effect at the next start. The command refuses to run while the service is running.

```bash
"$HOME/.local/share/sintbot/bin/sintbot" config restore VERSION --config "$HOME/.sbot/config.json"
```

[Illustrated website guide](https://sintbot.com/guide/install/) · [AI-assisted installation](./AI-ASSISTED-INSTALL.md)

## Connect Slack

Choose Slack on the first-launch setup page, or add it from Settings in an existing console. Follow the [Slack connection guide](./platforms/slack.md) to create the app, paste the two tokens, bind a conversation and send the first task.
