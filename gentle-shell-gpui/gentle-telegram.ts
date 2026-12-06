// Gentle Shell GPUI: the Telegram bridge controls (S2, S4). The bridge itself is the standalone
// Node poller in ./poller.mjs (a copy of the Herdr mod's bridge, reusing mods/gentle-telegram/lib).
// This extension exposes the mod's five commands as one tool, with the same settings —
// `poll`, `orders`, `details`, `allowlist`, `autostart` and the bot token — read from
// config.local.json next to this file, with env GENTLE_TELEGRAM_TOKEN winning (S6: the token is
// never logged or hardcoded). Autostart (default on) brings the bridge up once per session load.
//
//   check         getMe: is the token good?
//   start         spawn the poller detached (feed loop + long getUpdates)
//   stop          stop the poller
//   send          relay a typed order to the newest session with an inbox
//   forget-chat   forget the learned operator chat, so the next writer becomes the operator
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  loadConfig, agentDirs, statePath, readState, saveState, getMe, scanSessions, orderTarget, sendOrder,
  pidPath, readPid, alive, startBridge, autostartBridge,
} from "./poller.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));

const trim = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const line = (content: string) => ({ content: [{ type: "text" as const, text: content }], details: undefined });

export default function gentleTelegram(pi: ExtensionAPI) {
  // Autostart (default on): one idempotent bring-up per session load. Any failure — unreadable
  // config, failed spawn, unwritable pid file — is logged to the bridge log next to the state file
  // and swallowed; the session loads normally and the token is never logged.
  pi.on("session_start", () => {
    void autostartBridge({ dir: HERE }).catch(() => null);
  });

  pi.registerTool({
    name: "gentle_telegram",
    label: "Telegram bridge",
    description:
      "Run the Gentle Shell Telegram bridge on this machine: a blocked session's option question goes to your Telegram chat " +
      "with one button per option, a button tap answers it through the session's own desktop inbox, and a message you send " +
      "the bot is relayed as a prompt into the newest session. Actions: " +
      "check (is the bot token good?), start (run the bridge), stop (stop it), " +
      "send {text} (relay one order now), forget-chat (forget the learned operator chat). " +
      "The token comes from GENTLE_TELEGRAM_TOKEN or the gitignored config.local.json next to the extension; it is never logged.",
    promptSnippet: "Run the Telegram bridge (check/start/stop/send/forget-chat)",
    promptGuidelines: [
      "Use gentle_telegram when the user asks to start, stop or check the Telegram bridge, or to relay one order from Telegram.",
      "gentle_telegram needs a bot token in GENTLE_TELEGRAM_TOKEN or config.local.json; never ask for or print the token.",
    ],
    parameters: Type.Object({
      action: StringEnum(["check", "start", "stop", "send", "forget-chat"] as const, { description: "What to do with the bridge" }),
      text: Type.Optional(Type.String({ description: "send: the order to relay into the newest session" })),
    }),
    async execute(_id, params) {
      const dirs = agentDirs();
      const config = await loadConfig({ dir: HERE });

      if (params.action === "check") {
        if (!config.token) return line("No bot token: set GENTLE_TELEGRAM_TOKEN or write token in config.local.json.");
        const me = await getMe(config.token);
        return line(`Token is good: @${me.username ?? me.id ?? "bot"}.`);
      }

      if (params.action === "start") {
        if (!config.token) return line("No bot token: set GENTLE_TELEGRAM_TOKEN or write token in config.local.json.");
        const result = await startBridge({ dirs });
        if (!result.started) return line(`The bridge is already running (pid ${result.pid}).`);
        return line(`Bridge started (pid ${result.pid ?? "?"}). It polls the sessions every 4s.`);
      }

      if (params.action === "stop") {
        const path = pidPath(dirs);
        const pid = await readPid(path);
        if (!pid || !alive(pid)) {
          if (path) await rm(path, { force: true }).catch(() => null);
          return line("The bridge is not running.");
        }
        try {
          process.kill(pid);
        } catch (error) {
          return line(`Could not stop the bridge (pid ${pid}): ${(error as Error).message}`);
        }
        if (path) await rm(path, { force: true }).catch(() => null);
        return line(`Bridge stopped (pid ${pid}).`);
      }

      if (params.action === "send") {
        const body = trim(params.text);
        if (!body) return line("An empty order is not sent: pass text.");
        const target = orderTarget(await scanSessions(dirs));
        const sent = await sendOrder(target, body);
        if (!sent.ok) return line(`The order did not go out: ${sent.error?.message ?? "no target"}`);
        return line(`Order relayed to ${target?.sessionId ?? "the session"}.`);
      }

      // forget-chat
      const path = statePath(dirs);
      const state = await readState(path);
      state.chatId = null;
      await saveState(path, state);
      return line("The learned chat is forgotten: the next chat that writes becomes the operator's.");
    },
  });
}
