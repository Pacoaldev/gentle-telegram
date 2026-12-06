# gpui-port — Telegram bridge in the gentle-shell-gpui interface

Branch `gpui-port`. Keep the Herdr mod (`mods/gentle-telegram`) byte-identical to `main`: its changes, its history and its junction into `~/.config/herdr-app/mods/` must not break. The Herdr developer's setup lives in the repo already; the gpui port is additive work in a separate location/surface.

## Specs

- S1: The branch never rewrites or relocates `mods/gentle-telegram/` — the Herdr mod keeps working as-is after this port, tested with `herdr-app check mods/gentle-telegram` (already passing on the branch).
- S2: A equivalent Telegram bridge surface exists for the gentle-shell-gpui app (`~/.gentle-shell/agent` home with `extensions/*.ts`), reusing `mods/gentle-telegram/lib/*.js` pure logic and the `gentle-shell.desktop-feed/v1` / `desktop-action/v1` contracts verbatim.
- S3: Bot token handling matches Herdr's rule: "The bot token lives in shared(\"gentle-telegram.token\"), the Bot token setting, and is never logged" (README.mp, Settings table).
- S4: Syntax/flow parity with the original mod's commands where possible: `gentle-telegram.check` / `start` / `stop` / `send` / `forget-chat` keep their semantics (same keys, same poll/allowlist/orders/details settings).
- S5: `node --test tests/` (53 tests) still passes from the repo root on the branch; no test is deleted.
- S6: Token storage for the port never enters git or logs; a gitignored local config file or env `GENTLE_TELEGRAM_TOKEN` supplies the bot token, mirroring Herdr's "never logged" rule.
- S7 (T4 workaround, user's "Hazlo"): the port drives the bridge WITHOUT the missing gpui feed writer: a deriver reads the live session JSONL history this Pi harness DOES write (`~/.gentle-shell/agent/sessions/<project>/*.jsonl` — this session id 01a24c6e confirmed there), and derives/writes a compatible `gentle-shell.desktop-feed/v1` snapshot into `~/.gentle-shell/agent/desktop/sessions/<sessionId>.json` when and only when a real blocked choice question is pending (an `ask_user_question` awaiting an answer in the JSONL tail). Never fabricates answers; never writes once the question is answered; removes the snapshot when the question resolves.

## Tasks

| ID | S# | Route | Commit | Scope |
| -- | -- | ----- | ------ | ----- |
| T1 | S1,S5 | verify | — | Confirm `mods/gentle-telegram` untouched: `herdr-app check` + `node --test tests/` green on gpui-port branch |
| T2 | S2,S3,S4,S6 | implement | f828f21 | DONE (worker mxc4r0r9-2-622z): poller.mjs + gentle-telegram.ts + README + tests. RED 0/1 → GREEN 19/0; full suite 80/80; `herdr-app check` passes; `git diff --stat main -- mods/` empty (S1 kept). Note: spec's "53 tests" was stale → 80 now. |
| T3 | S2,S4 | verify | — | End-to-end: session blocked on an option question → Telegram message with one button/option → tap writes action file → session unblocks; Telegram text message → order relayed to newest session with an inbox |
| T4 | S7 | implement | — | Feed-deriver workaround: read real Pi session JSONL, derive a desktop-feed snapshot when a blocked choice is pending, clean it up on resolution; wire it before the bridge's announce scan |

## Log

- L1 (user, verbatim 2026-12-06): "Se puede implementar este proyecto para usar Telegram en esta nueva interfaz de Gentle-shell-gpui?"
- L2 (user, verbatim): "Podemos hacerlo de alguna manera que "no" rompa nada de este mod para Herdr? En alguna rama aparte o algo?"
- L3 (assistant action): branch `gpui-port` created off main; `herdr-app check mods/gentle-telegram` passed there. Herdr mod untouched. gpui explorer `mxc4ol4p-1-s1ti` dispatched to map the `extensions/*.ts` API surface before writing anything.
- L4 (explorer mxc4ol4p-1-s1ti, key findings): gpui extensions are TS files default-exporting an initializer; `pi.registerTool`/`pi.on` available; Node imports (`node:fs`, `node:child_process`) work; no fetch example in shipped extensions; no settings/auth store API; no desktop-feed mapping. Files under the app home are app-written and may be overwritten, so develop in repo and copy/junction on install. Evidence: `Roaming/gentle-shell-gpui/extensions/gentle-screen.ts:34-35`, `gentle-ui.ts:2267`, `gentle-browser.ts:7-9,36-38`, `gentle-canvas.ts:11-14,50-54`.
- L5 record kept; worker mxc4r0r9-2-622z completed T2. Evidence: 80/80 tests, `herdr-app check` passes, `mods/` byte-identical to main (0 diff lines). Commit f828f21. Risks kept: install needs repo layout (junction, documented in README); scratch temp dirs cleaned by parent.
- L6 (review, 2026-12-06): native review failed deterministically: reviewer provider `nox9go/MinionsROBIN` returned prose (~200 chars, no `findings`/`evidence` arrays); gentle-ai admission refused both lens slots twice (rejected bytes preserved under `.git/gentle-ai/rejected-results/review-1966cfff7c02a0db/`). User chose "continue without reporting" in the provider-defect handoff; no GitHub mutation. RDD mode off (`gentle-ai review mode status`: "off (decided by global)") — candidate left unreviewed by explicit user decision; decline start returned typed `rdd_disabled` pre-native failure, never started. T3 pending.
- L7 (2026-12-06): New review candidate opened for commit 541d3b9 (docs-only, `odd/tasks/gpui-port.md`, +2/−1). Disposition: review not invoked. The reviewer provider defect recorded in L6 is unchanged (no published fix verified), so a fresh review would deterministically hit the same admission refusal already refused twice; the user's standing choice for this defect is "continue without reporting", and this commit only documents that in-repo. T3 remains the open step.
- L8 (2026-12-06, close): Full round-trip demo achieved with real data: deriver captured the live review questionnaire from this session's JSONL, Telegram delivered it with both buttons on the phone (user screenshot), tap wrote the inbox action, bridge removed the snapshot on resolve. The session itself refused with "takes no desktop actions" — verified upstream: Pi bundle on this machine has 0 `desktop-action` references, gentle-ai.exe none, herdr-app.exe none. User decision: stop here ("Lo dejamos aqui por ahora"); no upstream report, no push. Bridge processes stopped. Everything committed on `gpui-port` (2d7961c tip). Resume path: junction `gentle-shell-gpui/` into the gpui app home, run `node gentle-shell-gpui/bridge.mjs` with GENTLE_TELEGRAM_TOKEN, when a Pi build ships the desktop-action consumer the entry path already works unchanged.
