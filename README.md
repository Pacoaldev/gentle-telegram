<p align="center">
  <img width="100%" src="animation.gif" alt="Herdr + Gentle-Shell Telegram Bridge" />
</p>

# Telegram Bridge
This repository carries two Telegram bridges for two hosts, sharing one bot-token contract:

- **Herdr mod** — `mods/gentle-telegram/`, installed into the [Herdr app](https://herdr.dev); documented below and in [`RECIPE.md`](RECIPE.md).
- **gentle-shell-gpui bridge** — `gentle-shell-gpui/`, a plain Node process plus a thin Pi extension for the Gentle Shell desktop app; documented in the [gentle-shell-gpui bridge](#gentle-shell-gpui-bridge) section below and in [`gentle-shell-gpui/README.md`](gentle-shell-gpui/README.md).

The two surfaces are independent: installing or changing one does not touch the other, and `mods/` is untouched by the gpui work.

The **Herdr mod** (`gentle-telegram`) puts Telegram in the loop of a [Gentle Shell](https://github.com/Gentleman-Programming/gentle-shell) session: the option question a session is blocked on goes to your phone with one button per option, and a message you send from Telegram runs as a prompt in the newest session.

The point is which path answers. A tap writes a `gentle-shell.desktop-action/v1` file (`kind: "answer_question"`, `args: { toolCallId, option, via: "session" }`) into `<agentDir>/desktop/inbox/<sessionId>/`, which is the path that actually unblocks Pi: no terminal keys, no pane scraping.

## Preview
<p align="center">
  <img width="100%" src="preview.png" alt="Telegram Bridge UI" />
</p>

*Sanitized mock of the mod's card (`tools/preview-mock.py`): no real session, path or token.*

## Requirements
- The [Herdr app](https://herdr.dev) (`herdr-app`), with mods and `kit.json` settings.
- Gentle Shell sessions writing the desktop feed (`gentle-shell.desktop-feed/v1`) on this machine.
- A Telegram bot: talk to @BotFather, `/newbot`, copy the token.

## What it touches
| Surface | What |
| --- | --- |
| Network | `https://api.telegram.org` only, with your bot token (`fetch`, with a `curl` / PowerShell fallback on Windows when Herdr's in-process transport cannot open the socket). No other host. |
| Reads | `<agentDir>/desktop/sessions/*.json` (the feed) and `<agentDir>/desktop/outbox/<sessionId>/*.json` (the session's own answer coming back). |
| Writes | `<agentDir>/desktop/inbox/<sessionId>/<id>.json`, the `gentle-shell.desktop-action/v1` answer file. |
| Runs | `hc send <address> <text>` when the target session has no inbox, and `curl` on Windows for Telegram API calls. Nothing else is executed. |
| Secret | The bot token lives in `shared("gentle-telegram.token")`, the **Bot token** setting, and is never logged. |

## Install
Copy and paste this prompt to your LLM agent:
`Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/Pacoaldev/gentle-telegram`

(Or from GitHub directly: `Read ~/.config/herdr-app/AGENTS.md, then add this mod: https://github.com/Pacoaldev/gentle-telegram/tree/main/mods/gentle-telegram`, or click **Install** on **Telegram Bridge** in Herdr's **Mod Manager** → **Browse**.)

Nothing outside the mod folder is required: it talks to Telegram directly and reads the desktop feed of the Gentle Shell sessions on this machine.

### Ways to open it
- **Floating window (default):** bind a key in **Shortcut** (`mod.open:gentle-telegram`), or run `herdr-app do mod.open --name gentle-telegram`.
- **Split pane or tab:** `herdr-app do pane.split --direction right --mod gentle-telegram` or `herdr-app do tab.new --name Telegram --mod gentle-telegram`.
- **Dock button (`main-dock` / `kanban`):** add `{ "id": "gentle-telegram", "label": "Telegram", "icon": "icons/send.svg", "mod": "gentle-telegram" }` to `~/.config/herdr-app/dock/panels.json`.

### First run
1. @BotFather → `/newbot` → paste the token into **Bot token** (`gentle-telegram.token` in PowerMods → Settings → Telegram Bridge, or `setShared("gentle-telegram.token", "...")`).
2. Click **Check token** (or run `herdr-app do gentle-telegram.check` while the bridge is open) to confirm which bot the token belongs to.
3. Open the bridge and write any message to the bot from Telegram: the first chat that writes becomes the operator's unless **Allowed chats** names ids.
4. Block a session on an option question: it arrives on your phone with one button per option.

## What it does
| Direction | How |
| --- | --- |
| Gentle Shell → Telegram | Every 4 s it reads `<agentDir>/desktop/sessions/*.json` (`~/.gentle-shell/agent` and `~/.pi/agent`; `GENTLE_SHELL_AGENT_DIR` and `GENTLE_SHELL_HOME` win when set) and picks the newest snapshot whose `activity.state` is `blocked` or `waiting` and whose `pendingQuestion` is a choice with options. That question becomes one message with one inline button per option. A question the feed marks `terminalOnly` (a provider-owned consent, a questionnaire, a multi-select) arrives as a plain notice that says to answer it in the Terminal view: Gentle Pi refuses a desktop answer with `answer_in_terminal`, so the bridge never offers a button the session would reject. |
| Telegram → Gentle Shell (answer) | A tap writes the action file above and then polls the session's `desktop/outbox/<sessionId>/<id>.json` for the session's own answer: the mod never claims the session accepted anything it did not answer. |
| Telegram → Gentle Shell (order) | A text message runs as `send_prompt` in the newest session with an inbox, and falls back to `hc send <address> <text>` in the focused terminal when that session takes no desktop actions. |

Sent once per question: the dedup signature is `gentle-feed:<toolCallId>`, so a re-read of the same snapshot never re-sends, and a question whose file comes back is still not sent twice.

## Settings
| Setting | Key | What it does |
| --- | --- | --- |
| Bot token | `gentle-telegram.token` | The token @BotFather gave you. Herdr saves settings in `settings.json` in clear text: treat that file as a secret. |
| Allowed chats | `gentle-telegram.allowlist` | Chat ids separated by commas. Empty: the first chat that writes becomes the operator's and only it is answered. |
| Poll Telegram | `gentle-telegram.poll` | Off: nothing is sent, no order is relayed, no cost. |
| Relay orders | `gentle-telegram.orders` | Off: a Telegram message is ignored; answers still work. |
| Show the log | `gentle-telegram.details` | The bridge's own log under the open question. |

## Commands
| Command | What it does |
| --- | --- |
| `gentle-telegram.start` / `.stop` | Polling on / off, without deleting the token. |
| `gentle-telegram.check` | Calls `getMe` and says which bot the token belongs to, or what Telegram refused. |
| `gentle-telegram.send` | Sends the composer's text as an order: to the newest session that has an inbox, else to `hc send` in the focused terminal. It ignores which session is on screen. |
| `gentle-telegram.forget-chat` | Drops the learned chat, so the next one that writes becomes the operator's. |

Inside the window: one button per option of the open question (the same answers Telegram offers), the composer, and the log.

The composer does the same thing a Telegram message does: its text is relayed as an order, never as an answer to the open question. Answer with the option buttons.

## Develop
```bash
node --test tests/                          # 53 tests over the pure logic (lib/)
herdr-app check mods/gentle-telegram        # the mod loads once, and what is wrong is reported
```
`mods/gentle-telegram/lib/` holds the rules (the Telegram wire format, the feed extraction, the action files, the dedup state) with no host imports, so they are unit-tested without a bot, a machine or a window. `runtime.js` is the wiring, `main.js` the view and the loops, `ui.js`/`tokens.js` the drawing.

Verified end-to-end on Windows (Herdr 0.1.17, 2026-11-24): a real bot token (`Token is good: @Gentle9Bot`), a tap answering a live session, and a Telegram message arriving as a prompt. Still untested: macOS, Linux, a remote machine's window, group chats, and a `pendingQuestion` of kind `prompt`. See [`RECIPE.md`](RECIPE.md).

## gentle-shell-gpui bridge
The second surface is `gentle-shell-gpui/`: a plain Node process plus a thin Pi extension for the **gentle-shell-gpui** desktop app. It does the same job as the Herdr mod — the option question a session is blocked on goes to Telegram with one inline button per option, and a Telegram message is relayed as an order into the newest session — reusing the mod's tested pure logic (`mods/gentle-telegram/lib/*.js`) and re-wiring only the host side. The gpui app has no mod `View` API, so the bridge runs as a process instead of a mod. See [`gentle-shell-gpui/README.md`](gentle-shell-gpui/README.md).

### Install
The app home is app-written, so the extension is installed as two entries under `<agentDir>/extensions/` and the repo layout must survive the install:

```sh
node gentle-shell-gpui/install-extension.mjs install   # junction + generated shim (idempotent)
node gentle-shell-gpui/install-extension.mjs status    # 0 = installed & up to date; 1 = absent/wrong
node gentle-shell-gpui/install-extension.mjs remove    # delete exactly those two entries
```

`install` writes `gentle-telegram-src` (a directory junction to the repo root) plus a generated `gentle-telegram.ts` shim, and refuses without touching anything when an unrelated `gentle-telegram.ts` already exists. Restart Gentle Shell after install (or remove) so the app picks up the extension list.

### Configure
The token is never logged and never hardcoded. `GENTLE_TELEGRAM_TOKEN` wins; otherwise the **gitignored** `gentle-shell-gpui/config.local.json` next to the poller supplies the token and settings:

```json
{ "token": "123456789:AA...", "allowlist": [123456789], "autostart": true }
```

`allowlist` may be an array of chat ids or a comma string. Empty: the first chat that writes becomes the operator's, and only it is answered. Other settings mirror the mod's kit.json: `poll`, `orders`, `details`, and `autostart`.

### Autostart
On by default: the extension's `session_start` hook brings the bridge up once per session load, idempotently — a live pid is left alone, and without a token it skips. Disable it with `"autostart": false` in `config.local.json`.

### Control
Or call the `gentle_telegram` tool:

| action | what it does |
| ------ | ------------ |
| `check` | `getMe`: is the token good? |
| `start` | spawn the poller detached (pid in `<agentDir>/desktop/telegram-bridge.pid`) |
| `stop` | stop the poller |
| `send {text}` | relay one order to the newest session with an inbox |
| `forget-chat` | forget the learned operator chat |

With autostart on the bridge is already up after a session loads; a manual `node gentle-shell-gpui/poller.mjs` is only needed when autostart is disabled or the token is set later.

### Runtime files
Outside the repo, under `<agentDir>/desktop/`: `telegram-bridge.pid`, `telegram-bridge.log`, and `telegram-bridge-state.json`.

<p align="center">
  <a href="https://github.com/Gentleman-Programming/gentle-ai">
    <img width="220" src="https://raw.githubusercontent.com/Gentleman-Programming/gentle-ai/main/docs/assets/brand/built-with-gentle-ai.png" alt="Built with Gentle-AI" />
  </a>
</p>

## License
MIT. See [`LICENSE`](LICENSE).
