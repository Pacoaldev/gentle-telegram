# gpui-port — Telegram bridge in the gentle-shell-gpui interface

Branch `gpui-port`. Keep the Herdr mod (`mods/gentle-telegram`) byte-identical to `main`: its changes, its history and its junction into `~/.config/herdr-app/mods/` must not break. The Herdr developer's setup lives in the repo already; the gpui port is additive work in a separate location/surface.

## Specs

- S1: The branch never rewrites or relocates `mods/gentle-telegram/` — the Herdr mod keeps working as-is after this port, tested with `herdr-app check mods/gentle-telegram` (already passing on the branch).
- S2: A equivalent Telegram bridge surface exists for the gentle-shell-gpui app (`~/.gentle-shell/agent` home with `extensions/*.ts`), reusing `mods/gentle-telegram/lib/*.js` pure logic and the `gentle-shell.desktop-feed/v1` / `desktop-action/v1` contracts verbatim.
- S3: Bot token handling matches Herdr's rule: "The bot token lives in shared(\"gentle-telegram.token\"), the Bot token setting, and is never logged" (README.mp, Settings table).
- S4: Syntax/flow parity with the original mod's commands where possible: `gentle-telegram.check` / `start` / `stop` / `send` / `forget-chat` keep their semantics (same keys, same poll/allowlist/orders/details settings).
- S5: `node --test tests/` (53 tests) still passes from the repo root on the branch; no test is deleted.
- S6: Token storage for the port never enters git or logs; a gitignored local config file or env `GENTLE_TELEGRAM_TOKEN` supplies the bot token, mirroring Herdr's "never logged" rule.

## Tasks

| ID | S# | Route | Commit | Scope |
| -- | -- | ----- | ------ | ----- |
| T1 | S1,S5 | verify | — | Confirm `mods/gentle-telegram` untouched: `herdr-app check` + `node --test tests/` green on gpui-port branch |
| T2 | S2,S3,S4,S6 | implement | — | Port for gentle-shell-gpui (per explorer: extensions are Node-backed TS, `extensions/*.ts` default-export `(pi) => ...`, `node:fs` + `node:child_process` work, no settings API, no desktop-feed wiring). Build: (a) standalone Node poller reusing `mods/gentle-telegram/lib/*.js`, dialoging with `~/.gentle-shell/agent/desktop/`; (b) thin gpui extension `gentle-telegram.ts` wrapping control tools. App-home files are app-written: develop in repo, install is a copy/junction by me. |
| T3 | S2,S4 | verify | — | End-to-end: session blocked on an option question → Telegram message with one button/option → tap writes action file → session unblocks; Telegram text message → order relayed to newest session with an inbox |

## Log

- L1 (user, verbatim 2026-12-06): "Se puede implementar este proyecto para usar Telegram en esta nueva interfaz de Gentle-shell-gpui?"
- L2 (user, verbatim): "Podemos hacerlo de alguna manera que "no" rompa nada de este mod para Herdr? En alguna rama aparte o algo?"
- L3 (assistant action): branch `gpui-port` created off main; `herdr-app check mods/gentle-telegram` passed there. Herdr mod untouched. gpui explorer `mxc4ol4p-1-s1ti` dispatched to map the `extensions/*.ts` API surface before writing anything.
- L4 (explorer mxc4ol4p-1-s1ti, key findings): gpui extensions are TS files default-exporting an initializer; `pi.registerTool`/`pi.on` available; Node imports (`node:fs`, `node:child_process`) work; no fetch example in shipped extensions; no settings/auth store API; no desktop-feed mapping. Files under the app home are app-written and may be overwritten, so develop in repo and copy/junction on install. Evidence: `Roaming/gentle-shell-gpui/extensions/gentle-screen.ts:34-35`, `gentle-ui.ts:2267`, `gentle-browser.ts:7-9,36-38`, `gentle-canvas.ts:11-14,50-54`.
