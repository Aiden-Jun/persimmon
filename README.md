# Persimmon

Drive Claude Code on your own server from Discord.

Create a thread, choose a project folder, and start typing. Each thread is one Claude Code conversation. Persimmon runs the normal `claude` command line tool on your server, so your login, `CLAUDE.md` files, skills, MCP servers and settings all work as they do in a terminal.

It is meant for a dedicated Linux VM.

## Install

Log in to the server as the user Claude should work as, then:

```bash
curl -fsSL https://raw.githubusercontent.com/Aiden-Jun/persimmon/main/install.sh | bash
```

This installs Node.js and Claude Code if they are missing, then Persimmon. A regular user with `sudo` is better than root, because Claude Code doesn't allow its bypass mode as root.

You need a Discord bot:

1. Create an application at <https://discord.com/developers/applications>.
2. On its **Bot** page, turn on **Message Content Intent** and copy the token.

Then run setup, which asks for the token, checks everything, prints an invite link and installs a systemd service:

```bash
persimmon setup
```

## Use

1. Create a thread in any channel the bot can see.
2. Choose a folder from the menu, or use `/folder` for any other path.
3. Talk to Claude. Attached files are saved to the server for Claude to read.

When Claude wants to run a command or edit a file, the thread shows exactly what, with buttons to allow or deny it. **Always allow** saves the rule to the project's `.claude/settings.local.json`. When Claude asks a question, choose an answer or type your own.

Claude can send you images and other files: ask for a chart, a screenshot or a build. Files in the project or the temporary folder are sent straight away, and anything else on the server asks you first.

Messages sent while Claude is working are answered next.

| Command | What it does |
|---|---|
| `/folder` | Set the project folder, creating it if you like. Starts a new conversation. |
| `/stop` | Interrupt Claude |
| `/new` | New conversation in the same folder |
| `/mode` | Ask, accept edits, plan, auto or bypass |
| `/model` | Choose from a menu of the models your account can use |
| `/context` | Show how full the conversation is, and what is using the space |
| `/cli` | Run a Claude Code slash command, such as `/compact` |
| `/status` | Show the folder and settings, and the command to continue in a terminal |

To use a thread made before the bot joined, run `/folder` in it.

## On the server

```bash
persimmon doctor            # check Claude Code, Discord and the service
persimmon logs              # follow the logs
persimmon service restart   # apply changes to the config (no sudo needed)
```

Run the install command again to update. That restarts the service, which interrupts any work in progress.

Settings are in `~/.persimmon/config.json`. Beyond what setup asks, you can set:

| Setting | Default | |
|---|---|---|
| `defaultMode` | `null` | Permission mode for new threads, such as `"acceptEdits"` |
| `defaultModel` | `null` | Model for new threads |
| `idleMinutes` | `30` | How long an idle Claude process is kept. Closing it also ends anything it left running in the background. The conversation resumes on your next message. |

Environment variables for Claude, such as `ANTHROPIC_API_KEY` or a `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, can go in `~/.persimmon/env`.

## Security

- Anyone on the allowed list can run commands on the server as the user Persimmon runs as. Everyone else is ignored. Protect those Discord accounts with two-factor authentication.
- Prompts, code and command output pass through Discord, and everyone who can see the thread can read them. Use a private channel.
- Claude runs as the same user, so it could read the bot token in `~/.persimmon`.
- Claude Code skips its "do you trust this folder?" question here. A project's own hooks and settings take effect, so only open folders you trust.
- Log in with your own Claude account or API key. Persimmon never handles those credentials, and isn't for sharing one Claude subscription with other people.

## Develop

```bash
npm install
npm test
```

The tests run the real `claude` against a mock API, and the bot against a mock Discord, so they need no accounts. Without `claude` installed, or `CLAUDE_BIN` set, the tests that need it are skipped.
