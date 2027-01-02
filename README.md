<p align="center">
  <a href="https://sintbot.com"><img src="https://raw.githubusercontent.com/sintlab/sintbot/main/docs/assets/header.png" alt="SintBot — your agents in the group chat" width="880"></a>
</p>

<p align="center"><b>Say it in the group. Any model, one memory. On your own machine.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/sintbot"><img src="https://img.shields.io/npm/v/sintbot?style=flat-square&color=1a1a1a" alt="npm version"></a>
  <a href="https://github.com/sintlab/sintbot/actions/workflows/test.yml"><img src="https://img.shields.io/github/actions/workflow/status/sintlab/sintbot/test.yml?branch=main&style=flat-square&label=tests" alt="tests"></a>
  <img src="https://img.shields.io/node/v/sintbot?style=flat-square" alt="node version">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-PolyForm%20Shield-555555?style=flat-square" alt="PolyForm Shield license"></a>
  <img src="https://img.shields.io/badge/free-open%20source-555555?style=flat-square" alt="free and open source">
</p>

<p align="center">
  <a href="https://sintbot.com">Website</a> ·
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="./docs/install.md">Install guide</a> ·
  <a href="https://github.com/sintlab/sintbot/releases">Releases</a>
</p>

---

SintBot is a free, open-source personal AI agent that runs on your own computer, Mac or Windows. You message it in Slack or Feishu, and it does the work on your computer: it reads and changes code, designs, runs scripts and reports back. On your own, it is your assistant in a direct message. In a team's channel or project group, it is a teammate anyone there can hand work to. Either way a conversation is bound to a project directory, and everything runs on your own machine.

SintBot uses **Claude Code** and **Codex** as agent runners, with tools, MCP servers, skills and project instructions. Each group chooses its runner and model: Claude through Claude Code, GPT through Codex, or DeepSeek, GLM, Kimi, MiniMax and other compatible endpoints through Claude Code.

SintBot is free and open source, distributed under the [PolyForm Shield License 1.0.0](./LICENSE).

## How it works

<p align="center"><img src="https://raw.githubusercontent.com/sintlab/sintbot/main/docs/assets/how-it-works.svg" alt="Group (Slack or Feishu) → SintBot on your machine → Claude Code or Codex in the project directory → the model chosen for that group; progress and results flow back to the group" width="880"></p>

- **One group, one project.** Each group gets its own project directory, session, queue, permissions and scheduled tasks.
- **Same agent, any brain.** Pick the backend, model and thinking depth with `/model` in the chat. A model or depth change continues the conversation; a backend change starts a new one, while project files and shared notes in `CLAUDE.md` and `AGENTS.md` carry over, so save important decisions in the project first.
- **Stays on your machine.** Projects, sessions, memory and logs live on your disk and never pass through a SintBot server. Prompts and the code the model reads still go to the provider you chose.
- **No public IP.** Every platform uses an outbound long connection (Socket Mode on Slack).

## Quick start

**1. Install.** On a Mac, [download the desktop app](https://github.com/sint908/sintbot-desktop/releases/latest) (Apple silicon or Intel), drag it to Applications and open it. Node.js is included, and the setup page opens by itself. On Windows 10 version 1809 or later, or Windows 11 (x64), [download the installer](https://github.com/sintlab/sintbot/releases/download/setup-win-1/SintBot-Setup-x64.exe) and double-click it (when Windows says it protected your PC, choose More info, then Run anyway), or run `irm https://sintbot.com/install.ps1 | iex` in PowerShell; see [Windows](./docs/install.md#windows).

Prefer the terminal on a Mac? With Node.js 22 or newer:

```bash
curl -fsSL https://sintbot.com/install.sh | bash
```

The script checks the environment, installs SintBot and verifies the result, without `sudo`. It then registers a background service that starts SintBot now and whenever you log in, and opens the local setup page. You can read [install.sh](./install.sh) before running it. Installation does not sign in to a model account or connect a group.

**2. Connect your chat and project.** The app or the installer opens the local setup page. Enter a project name and pick your chat platform. On **Slack**, create the app from a link that is already filled in, paste two tokens and send the bot one message. On **Feishu**, scan the QR code under an enterprise or team identity: it creates the app, a project folder and a group. Setup then writes the configuration. The [installation guide](https://sintbot.com/guide/install/) covers the options, the manual route and the startup steps.

Installing with an AI assistant? Use the [AI-assisted install and first-use guide](./docs/AI-ASSISTED-INSTALL.md).

**3. Message the bot.** In a Slack direct message just write to it; in a channel or group, @mention it. Start with a read-only request: “Read the first line of this project's README and reply with that line.” Then try a concrete task, such as investigating a bug or reviewing a page. See the [usage guide](https://sintbot.com/guide/usage/) for examples.

### On your own

You do not need a team to use SintBot. On Slack, your direct message with the bot is bound to one project folder, in a workspace you can create yourself for free. Leave the computer on and message the bot from your phone: the work happens on that computer and the result comes back to the chat. Bind a channel in the console for each further project.

On Feishu, the scan in step 2 creates a group with only you and the bot in it. Feishu only lets an enterprise or team identity create the app, so a personal Feishu account needs a team first; creating one is free.

The [installation guide](./docs/install.md) says which platforms the current package connects, and the [Slack guide](./docs/platforms/slack.md) walks through the Slack steps.

### Pick a model: no single provider required

The runner handles tools and project work; the model handles reasoning and generation. They are separate choices:

| Runner | Models and providers |
|---|---|
| **Claude Code** | Claude, or DeepSeek, GLM, Kimi, MiniMax and other Anthropic-compatible endpoints |
| **Codex** | GPT models available through your configured Codex account |

Choose a model for each project and keep durable context in shared project notes. Account requirements, available models and usage limits follow the provider you choose. See [models on the website](https://sintbot.com/#models) for the product overview and the installation guide for setup.

## What you get

| Area | What it does |
|---|---|
| **In the chat** | Send tasks, reference images and files in Slack or Feishu. Follow progress and receive results in the same conversation. |
| **Commands** | Check status, switch models, stop work or start a fresh conversation from the group. See the [usage guide](https://sintbot.com/guide/usage/). |
| **Permissions** | Set permissions per group: read-only, developer or full trust. Configure allowed tools, mask secrets in outgoing messages and choose how personal data is handled. |
| **Scheduled tasks** | Cron, aliases such as `daily`, or plain “every day at 09:00”. A task can wake the agent, post a reminder or run a script, once or on a schedule. |
| **Design** | Design pages and interfaces in the project itself, from a description or a reference image, and review the result in the chat. With a Claude Code model card whose endpoint also offers the OpenAI image interface, SintBot makes and edits pictures itself. |
| **Files & browser** | Screenshots, pages and other results come back to the chat as files. When a browser task needs sign-in or verification, a group member takes over through a one-time link. |
| **Console** | A local web page with a page per project: its conversation, and a box to send tasks with screenshots and files. Models, permissions, plugins, scheduled tasks and queues are managed there too. Available in English or Chinese. |
| **Operations** | Manage task limits and concurrency, follow failures and check progress from the console. Preserve task state when investigating an interrupted run. |

## Everyday use

Give the agent a concrete task in the group, just as you would in the terminal:

- “Find the cause of this error and explain it before changing files.”
- “Adjust the homepage for mobile. Keep the current visual style.”
- “Review this change and report any regressions.”
- “Save the decisions and next steps in the project's shared notes.”

The [usage guide](https://sintbot.com/guide/usage/) covers group workflows; the [installation guide](./docs/install.md) contains the executable commands and configuration for the package you install.

## Installation details

This README introduces SintBot's overall product workflow. For installation requirements, supported setup and exact startup instructions, use the [installation guide](./docs/install.md); for release changes, see [Releases](https://github.com/sintlab/sintbot/releases).

“Feishu” means the China edition (open.feishu.cn); international Lark uses a separate platform.

## Security

- The bot **executes commands** on the machine running it. Start with read-only permissions and grant broader access only to groups you trust. A bound project directory is not a shell sandbox.
- Project files, configuration, shared notes and task state stay on your machine. Chat platforms receive messages and replies; model input goes to the provider you choose. Local execution does not mean offline execution.
- Keep credentials out of group messages and repositories. Configure authentication before exposing a management console beyond the local machine.
- Check your model provider's account and team-use terms. If a task's outcome is uncertain, preserve its state and investigate before resending it. Recovery guidance is in the [installation guide](./docs/install.md).

## FAQ

<details>
<summary><b>Do I need a Claude subscription?</b></summary>

No. Claude Code can use compatible model providers such as DeepSeek, GLM, Kimi and MiniMax; Codex provides the GPT route. Follow the installation guide for the currently distributed setup and the chosen provider’s account requirements.
</details>

<details>
<summary><b>Can I use it in mainland China?</b></summary>

Feishu and providers such as DeepSeek, GLM, Kimi and MiniMax offer mainland services. Choose the appropriate regional endpoint and check that the machine can reach your chat platform and model provider. The [Chinese website](https://sintbot.com/zh/) has the product introduction and installation instructions.
</details>

<details>
<summary><b>Do I need a server or a public IP?</b></summary>

No. SintBot runs on a computer you keep on, a Mac or a Windows PC. It only makes outbound connections: Socket Mode for Slack and a WebSocket long connection for Feishu. The console stays local unless you open it.
</details>

<details>
<summary><b>Does switching models lose the project's memory?</b></summary>

Changing the model or thinking depth within one provider continues the conversation. Moving to another provider, or between Claude Code and Codex, starts a fresh one: project files and saved shared notes in `CLAUDE.md` and `AGENTS.md` remain available, but the full chat transcript and an agent's private memory are not automatically shared. Save important decisions in the project first.
</details>

<details>
<summary><b>How is it different from cc-bot?</b></summary>

Both are free. cc-bot is a Claude Code plugin: it runs inside your own interactive session, on that session's model. SintBot is a standalone daemon: each group has its own project, model and permissions, with Claude Code and Codex routes and a local console. Follow the installation guide for how to run the installed package.
</details>

## Documentation

| Topic | Docs |
|---|---|
| Getting started | [Website install guide](https://sintbot.com/guide/install/) · [Repository install guide](./docs/install.md) · [AI-assisted install](./docs/AI-ASSISTED-INSTALL.md) |
| Product and workflows | [Features](https://sintbot.com/#features) · [Models](https://sintbot.com/#models) · [Usage guide](https://sintbot.com/guide/usage/) |
| Project | [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [Changelog](./CHANGELOG.en.json) · [Releases](https://github.com/sintlab/sintbot/releases) |

## Feedback

Please report bugs and request features in [GitHub Issues](https://github.com/sintlab/sintbot/issues). Include the following, with secrets redacted:

- the installed version and your OS
- your chat platform and agent runner
- reproduction steps, the expected result and what happened
- relevant error output, with credentials and private project data removed

Report security issues privately through [GitHub Security Advisories](https://github.com/sintlab/sintbot/security/advisories/new); see [SECURITY.md](./SECURITY.md).

## License

SintBot is distributed under the [PolyForm Shield License 1.0.0](./LICENSE). The package includes a built-in core. The license text governs. Dependency notices are in [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).

- You may use, modify and run it for yourself, your team or your company.
- You may not use it to offer a product that competes with SintBot, paid or free.
