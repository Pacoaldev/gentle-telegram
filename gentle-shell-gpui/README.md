# gentle-shell-gpui — Telegram bridge

A Telegram bridge for the **gentle-shell-gpui** desktop app, the same one the Herdr mod
(`mods/gentle-telegram`) provides: the option question a session is blocked on goes to your phone
with one button per option, a tap answers through the session's own desktop inbox, and a message you
send the bot is relayed as a prompt into the newest session.

This folder is additive: the Herdr mod is untouched (S1). It reuses the mod's tested pure logic
(`mods/gentle-telegram/lib/*.js`) verbatim and re-wires only the host side — the gpui app has no
gpui `View` API for a mod, so the bridge runs as a plain Node process.

## Files

- `poller.mjs` — the standalone bridge (plain Node ≥ 18, global `fetch` with the mod's Windows
  curl/PowerShell fallback). Runs two loops over one state file: a feed scan every 4 s and a long
  `getUpdates`.
- `gentle-telegram.ts` — a thin gpui extension exposing the mod's five commands as one tool.
- `config.local.json` — **gitignored**, the bot token and allowlist (nothing secret is tracked).

## Install

The app home is app-written, so develop here and copy/junction on install. The extension imports
`./poller.mjs`, and the poller imports `../mods/gentle-telegram/lib/*.js`, so install the repo
layout is easiest as a junction of the repo root:

```
# import this folder under ~/.gentle-shell/agent/extensions/ (extensions/*.ts are loaded)
# the poller's "../mods/gentle-telegram/lib" path must resolve from the installed copy
```

## Configure (S3, S6)

The token is never logged and never hardcoded. Order:

1. env `GENTLE_TELEGRAM_TOKEN` wins;
2. else `config.local.json` next to `poller.mjs`:

```json
{ "token": "123456789:AA...", "allowlist": [123456789, -1001234567890] }
```

`allowlist` may be an array of chat ids or a comma string. Empty: the first chat that writes
becomes the operator's, and only it is answered. Other settings mirror the mod's kit.json:
`poll` (default true), `orders` (default true), `details` (default true).

Session folders come from `GENTLE_SHELL_AGENT_DIR`, else `GENTLE_SHELL_HOME` (falling back to
`USERPROFILE`/`HOME`) with `.gentle-shell/agent` and `.pi/agent` — the same rule as the Herdr mod.

## Use

Run `node gentle-shell-gpui/poller.mjs`, or call the `gentle_telegram` tool:

| action | what it does |
| ------ | ------------ |
| `check` | `getMe`: is the token good? |
| `start` | spawn the poller detached (poller pid in `<agentDir>/desktop/telegram-bridge.pid`) |
| `stop` | stop the poller |
| `send {text}` | relay one order to the newest session with an inbox |
| `forget-chat` | forget the learned operator chat |

## Behavior (S2)

- **Out:** every 4 s it reads `<agentDir>/desktop/sessions/*.json`; the newest `blocked|waiting`
  snapshot whose `pendingQuestion` carries options goes to Telegram as one message, one inline
  button per option. Dedup key `gentle-feed:<toolCallId>`: a re-read never re-sends.
- **Terminal-only:** a question the desktop may not pick (`terminalOnly`) arrives as a notice
  ("answer in the Terminal view") with no buttons.
- **Tap:** writes a `gentle-shell.desktop-action/v1` `answer_question` file into
  `<agentDir>/desktop/inbox/<sessionId>/<id>.json`, then polls
  `<agentDir>/desktop/outbox/<sessionId>/<id>.json` for the session's own answer before reporting
  success. No answer in time is reported as unknown, never success.
- **In:** a text message from the operator chat is relayed as a `send_prompt` order into the newest
  session that has an inbox. (A Node poller has no focused-terminal fallback, so a session with no
  inbox is reported, not typed into a terminal.)
- **State:** `<agentDir>/desktop/telegram-bridge-state.json`; log tail:
  `<agentDir>/desktop/telegram-bridge.log` — both outside the repo.
