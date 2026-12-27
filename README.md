# Cursor Agent for Slack

Cursor Agent for Slack is a self-hosted bot that runs [Cursor Agent](https://docs.cursor.com/en/cli/overview) for approved people in one Slack workspace. It uses [Slack Bolt](https://docs.slack.dev/tools/bolt-js/) in Socket Mode and the Cursor Agent CLI on the same machine. It does not use Cursor's private wire protocol.

This is a local integration for one workspace. It is not a hosted Slack app, and it does not serve more than one workspace. The CLI uses the credentials of the local account and the project you configure. Install the bot only in a project you trust, and keep the sender and channel allowlists narrow.

## Before you begin

You need:

- Node.js 24 or newer, and npm.
- A Slack workspace where you can create and install an app.
- The Cursor Agent CLI, installed and authenticated, available as `cursor` with the `agent` subcommand.
- A local project directory for Cursor Agent to work in.

On macOS, Linux, or WSL, install and authenticate the CLI:

```bash
curl https://cursor.com/install -fsS | bash
cursor agent login
cursor agent status
```

Finish the browser login. Before you start the bot, confirm that `cursor agent status` reports an authenticated account.

For the CLI requirements, see [Install Cursor CLI](https://docs.cursor.com/en/cli/installation) and [Authenticate Cursor CLI](https://docs.cursor.com/en/cli/reference/authentication).

## Create the Slack app

Create and configure the app in the [Slack app dashboard](https://api.slack.com/apps). The Slack CLI is not required.

1. Create an app from [`manifest.json`](./manifest.json) and select your workspace. The manifest turns on Socket Mode, a writable App Home Messages tab, the bot scopes, and the message events.
2. Go to **Basic Information > App-Level Tokens**. Create an app-level token with the `connections:write` scope. Save the `xapp-` value as `SLACK_APP_TOKEN`.
3. Go to **OAuth & Permissions**. Install the app to the workspace and copy the **Bot User OAuth Token** (`xoxb-`) as `SLACK_BOT_TOKEN`. If you change scopes later (including `files:read` or `files:write`), reinstall the app so the workspace grants the new scopes, then restart the bot with the refreshed bot token.
4. Go to **App Home > Messages Tab**. Turn on the Messages tab and **Allow users to send Slash commands and messages from the messages tab**. The manifest sets `messages_tab_read_only_enabled` to `false`.
5. Invite the bot to each channel it should listen in. For example, run `/invite @Cursor Agent`.
6. To use the Cursor app icon, upload [`assets/cursor-app-icon.png`](./assets/cursor-app-icon.png) in the app settings. Slack does not accept the icon in the manifest. The image comes from [Cursor brand assets](https://cursor.com/brand).

The manifest requests `app_mentions:read`, `channels:history`, `groups:history`, `chat:write`, `files:read`, `files:write`, `reactions:write`, and `im:history`. It subscribes to `app_mention`, `message.channels`, `message.groups`, and `message.im`. Slack requires `im:history` to deliver [`message.im`](https://docs.slack.dev/reference/events/message.im/) events. After adding file scopes, reinstall the app in **OAuth & Permissions** before expecting downloads or uploads to work.

## Configure the bot

Set `BOT_DIR` to this checkout. Run the commands from the root of the project you want Cursor Agent to work in. That directory becomes the workspace. To use a different project, set `CURSOR_WORKSPACE` to that project's absolute path.

```bash
export BOT_DIR="/path/to/cursor-slack"
export CURSOR_WORKSPACE="$PWD"
cp "$BOT_DIR/.env.example" "$BOT_DIR/.env"
```

Edit `$BOT_DIR/.env`. Keep the file private. `.gitignore` excludes it.

| Variable | Required | Description |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | Yes | Workspace bot token (`xoxb-`). |
| `SLACK_APP_TOKEN` | Yes | App-level Socket Mode token (`xapp-`). |
| `SLACK_ALLOWED_USER_IDS` | One of the sender lists | Comma-separated Slack user IDs. |
| `SLACK_ALLOWED_BOT_IDS` | One of the sender lists | Comma-separated bot IDs (`B`) and app IDs (`A`). App IDs match the sender's `bot_profile.app_id`. |
| `SLACK_ALLOWED_CHANNEL_IDS` | Yes | Comma-separated channel IDs the bot may process. |
| `CURSOR_MODEL` | No | Model ID passed to `cursor agent --model`. Defaults to `composer-2.5`. Set `auto` for the CLI account default. List models with `cursor agent models`. |
| `CURSOR_SYSTEM_PROMPT` | No | Instructions sent as the first prompt of each new chat. The bot ignores that turn's reply. Later Slack messages continue the same chat. |

Set at least one ID in `SLACK_ALLOWED_USER_IDS` or `SLACK_ALLOWED_BOT_IDS`. The bot ignores every other sender. It also ignores channels that are not listed, except for a direct message with the bot.

`SLACK_AGENT_STATE_PATH` is optional. Set it to change the state file. The default is `state/conversations.json` in this checkout. `npm start` loads `$BOT_DIR/.env`.

## Run the bot

```bash
npm --prefix "$BOT_DIR" install
npm --prefix "$BOT_DIR" start
```

The bot runs in the foreground. Stop it with Ctrl+C.

To try it, send the bot a direct message, mention it in a configured channel, or include `Cursor Agent` in a channel message. In a DM you can also drop a file or photo with or without a caption. In a channel, the caption or text must still mention the bot or include `Cursor Agent`.

## Conversations

Each Slack thread has its own Cursor chat, including threads in a direct message with the bot. A new top-level message starts a new thread and chat. Many threads can run at the same time, up to four Cursor processes.

The first turn in a chat runs `cursor agent --session-id`. Later turns run `cursor agent --resume`.

A new message in a thread that is already running stops that thread's Cursor process and continues the same chat with the new message. Other threads keep running.

A message that is only a halt stops that thread. The halt words are `stop`, `cancel`, `abort`, `halt`, and `never mind`, with or without a mention. The bot cancels that thread's pending follow-ups and replies `Stopped.` A halt that also contains a new instruction is a new message: the bot interrupts the current run and continues.

The prompt includes the sender's Slack user ID and preserves incoming user mentions, so Cursor can reuse those IDs. Valid mention tokens in Cursor replies pass through to Slack. After the CLI run finishes, each distinct assistant text entry is posted as its own Slack message. Line breaks inside an entry stay in that message. Common Markdown becomes Slack `mrkdwn`, including emphasis, headings, links, lists, code, and tables. The bot adds an hourglass reaction while it works, then a success or failure reaction.

## Files

Inbound Slack files need `files:read`. The bot downloads each attached file with the bot token from the private download URL, rejects HTML login or redirect bodies (usually a missing scope), and skips files larger than **25 MiB**. The body is read with that hard cap even when `Content-Length` is missing, so memory cannot grow past the limit. Saved bytes go under the OS temp directory at `cursor-slack-files/<safe-thread-key>/`, with directory mode `0700` and file mode `0600`. Paths are never under this git checkout or `state/`. The agent prompt for that turn lists each saved absolute path with name, mimetype, and size, plus a note for each skipped file. Private URLs and file bytes are not written to `conversations.json` or other session state.

Outbound sharing needs `files:write`. The agent uploads a local file back into the same Slack channel and thread by running this bot's `share-cli.js` with `--file` and optional `--comment`. Authorization uses the same per-run `CURSOR_SCHEDULE_SOCKET` and `CURSOR_SCHEDULE_TOKEN` environment as follow-ups. There is no path jail: any readable local path may be shared; Slack's own upload limits apply. The bot ignores its own messages and uploads so an outbound share does not start a new agent turn.

## Follow-ups

The agent manages follow-ups for the Slack thread it is running in by running this bot's `schedule-cli.js`. The command talks only to this process. List, create, update, and cancel apply only to that thread. Share uses the same Unix socket and token map.

`--at` stores an absolute time and runs once. The timestamp needs a numeric offset or `Z`, for example `2026-12-11T09:00:00-05:00`. `--cron` stores a crontab expression and repeats until cancelled. The cron clock is the machine's local time. Examples are `0 9 * * 1` and `@daily`. Pass a time or a cron expression, not both. The prompt gives the agent the current local time so it can choose the timestamp.

The bot waits in this process. When a job is due, it resumes that thread's chat and sends the stored instruction. If the bot was down, it runs each missed follow-up once at startup. A missed repeat then arms its next occurrence. A missed one-shot finishes. Update and cancel apply to pending follow-ups. A follow-up that has already started runs until it finishes. A `Stopped.` message cancels that thread's pending follow-ups.

## Access and stored data

The bot checks the allowlists before a message can start or continue a Cursor chat. Slack still delivers subscribed events to the process. Senders and channels that are not allowed are ignored.

Cursor Agent runs with `--cwd` set to the workspace and with `--always-approve`. Commands the agent chooses run without an approval prompt. Do not expose the bot to untrusted users. Do not point it at a project you do not want Cursor Agent to read or change.

The state file stores Slack-to-Cursor chat mappings, follow-up jobs, and the 1,000 most recent processed message identities. It does not store Slack message text, file bytes, or private file URLs. A follow-up job keeps its instruction until the job finishes or is cancelled. On shutdown, the bot stops the Cursor process groups it started. Saved chat mappings stay on disk so a later message can resume the chat. Keep the state file private and out of version control.
