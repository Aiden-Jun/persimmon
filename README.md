<div align="center">

# Persimmon

**Drive Claude Code on your own server from Discord.**

![Linux](https://img.shields.io/badge/platform-Linux-333?logo=linux&logoColor=white)
![Node.js 20+](https://img.shields.io/badge/node-20%2B-5FA04E?logo=nodedotjs&logoColor=white)
![Discord](https://img.shields.io/badge/Discord-bot-5865F2?logo=discord&logoColor=white)

[Install](#install) · [Usage](#usage) · [Configuration](#configuration) · [Security](#security)

</div>

Each Discord thread is one Claude Code conversation in a project folder you choose. Persimmon runs the standard `claude` CLI, so your login, `CLAUDE.md`, skills, MCP servers and settings work as they do in a terminal.

- Allow or deny commands and file edits with buttons
- Answer Claude's questions from a menu or in your own words
- Send files to Claude, and get charts, screenshots and builds back
- Switch models and permission modes per thread
- Pick up any conversation in a terminal

## Install

On a dedicated Linux VM, as a regular user with `sudo`:

```bash
curl -fsSL https://raw.githubusercontent.com/Aiden-Jun/persimmon/main/install.sh | bash
```

This also installs Node.js and Claude Code if they are missing. Run it again to update, which restarts the service and interrupts any work in progress.

Next, create an application in the [Discord Developer Portal](https://discord.com/developers/applications). On its **Bot** page, turn on **Message Content Intent** and copy the token. Then run:

```bash
persimmon setup
```

Setup checks everything, prints an invite link for the bot and installs a systemd service.

## Usage

Create a thread in a channel the bot can see, choose a folder and start typing. For a thread older than the bot, run `/folder` first.

| Command | Description |
|---|---|
| `/folder` | Set the project folder and start a new conversation |
| `/new` | Start a new conversation in the same folder |
| `/stop` | Interrupt Claude |
| `/mode` | Change the permission mode |
| `/model` | Choose a model |
| `/context` | Show how full the conversation is |
| `/cli` | Run a Claude Code slash command, such as `/compact` |
| `/status` | Show settings and the command to continue in a terminal |

On the server, `persimmon doctor` checks the installation and `persimmon logs` follows the logs.

## Configuration

Settings live in `~/.persimmon/config.json`. Apply changes with `persimmon service restart`.

| Setting | Default | Description |
|---|---|---|
| `defaultMode` | `null` | Permission mode for new threads, such as `"acceptEdits"` |
| `defaultModel` | `null` | Model for new threads |
| `idleMinutes` | `30` | Minutes before an idle Claude process is closed, along with its background tasks. The conversation resumes on your next message. |

Put environment variables for Claude, such as `ANTHROPIC_API_KEY`, in `~/.persimmon/env`.

## Security

> [!WARNING]
> Anyone on the allowed list can run commands on your server as the user Persimmon runs as. Protect those Discord accounts with two-factor authentication.

- Use a private channel. Prompts, code and command output pass through Discord and are visible to everyone in the thread.
- Only open folders you trust. Claude Code's folder trust prompt is skipped, so a project's own hooks and settings take effect.
- Claude runs as the same user as Persimmon and can read the bot token in `~/.persimmon`.
- Use your own Claude account or API key. Persimmon never handles those credentials and isn't for sharing a subscription.

## Development

```bash
npm install
npm test
```

Tests use mock Claude and Discord APIs, so no accounts are needed. Those that need the `claude` CLI are skipped if it isn't installed.
