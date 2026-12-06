// The gpui port's new pure glue (S2, S4, S6): the config a standalone poller reads (env token wins
// over the gitignored local file), the session folders it resolves for desktop actions, and the
// dedup wiring it reuses from lib/state. `mods/gentle-telegram/lib/*.js` is already covered by its
// own tests, so this file exercises only the glue the port adds. Plain ESM, no network, no host.
import test from "node:test";
import assert from "node:assert/strict";

import {
  parseConfigFile,
  normalizeAllowlist,
  mergeConfig,
  agentDirs,
  actionTarget,
  actionPaths,
  announceKey,
  pickAnnouncement,
  rememberAnnounced,
} from "../gentle-shell-gpui/poller.mjs";
import { createState } from "../mods/gentle-telegram/lib/state.js";

const DEFAULTS = { token: null, allowlist: "", poll: true, orders: true, details: true, autostart: true };

/** A feed snapshot as the Gentle Shell writes it, blocked on an option question. */
function snapshot({
  sessionId = "session-1",
  agentDir = "/home/me/.gentle-shell/agent",
  toolCallId = "call-1",
  state = "blocked",
  terminalOnly = false,
} = {}) {
  return {
    schema: "gentle-shell.desktop-feed/v1",
    identity: { sessionId, sessionName: "Gentle Shell", cwd: "/work", agentDir },
    activity: { state },
    pendingQuestion: { toolCallId, question: "Which one?", options: [{ label: "A" }, { label: "B" }], terminalOnly },
  };
}

const entry = (snap, mtimeMs = 1) => ({ snapshot: snap, mtimeMs, path: `/r/${snap.identity.sessionId}.json`, agentDir: snap.identity.agentDir });

test("parseConfigFile: junk is no config, so every default holds", () => {
  assert.deepEqual(parseConfigFile("not json at all"), DEFAULTS);
  assert.deepEqual(parseConfigFile(""), DEFAULTS);
  assert.deepEqual(parseConfigFile("[]"), DEFAULTS);
});

test("parseConfigFile: a valid file is normalized, allowlist array joined, token trimmed", () => {
  const parsed = parseConfigFile(
    JSON.stringify({ token: "  abc:def  ", allowlist: [111, 222], poll: false, orders: false, details: false }),
  );
  assert.deepEqual(parsed, { token: "abc:def", allowlist: "111, 222", poll: false, orders: false, details: false, autostart: true });
});

test("parseConfigFile: only an explicit false turns a switch off", () => {
  assert.deepEqual(parseConfigFile(JSON.stringify({ "poll": 0, "orders": "no", "details": null })), DEFAULTS);
});

test("normalizeAllowlist: an array becomes the comma string lib/telegram splits, junk becomes empty", () => {
  assert.equal(normalizeAllowlist([1, 2]), "1, 2");
  assert.equal(normalizeAllowlist(["123", "456"]), "123, 456");
  assert.equal(normalizeAllowlist("123, 456"), "123, 456");
  assert.equal(normalizeAllowlist("  "), "");
  assert.equal(normalizeAllowlist(null), "");
  assert.equal(normalizeAllowlist([true, {}, "7"]), "7");
});

test("mergeConfig: the env token wins over the local file (S6)", () => {
  const merged = mergeConfig({
    env: { GENTLE_TELEGRAM_TOKEN: "env-token" },
    file: { token: "file-token", allowlist: "5" },
  });
  assert.equal(merged.token, "env-token");
  assert.equal(merged.allowlist, "5");
});

test("mergeConfig: without an env token the local file supplies the token", () => {
  const merged = mergeConfig({ env: {}, file: { token: "file-token" } });
  assert.equal(merged.token, "file-token");
});

test("mergeConfig: a blank env token never shadows the file", () => {
  const merged = mergeConfig({ env: { GENTLE_TELEGRAM_TOKEN: "   " }, file: { token: "file-token" } });
  assert.equal(merged.token, "file-token");
});

test("mergeConfig: no env and no file is the empty bridge with its switches on", () => {
  assert.deepEqual(mergeConfig({ env: {} }), DEFAULTS);
  assert.deepEqual(mergeConfig({ env: {}, file: null }), DEFAULTS);
});

test("agentDirs: GENTLE_SHELL_AGENT_DIR wins, then GENTLE_SHELL_HOME's two known folders", () => {
  assert.deepEqual(agentDirs({ GENTLE_SHELL_AGENT_DIR: "C:\\a\\b\\" }), ["C:/a/b"]);
  assert.deepEqual(agentDirs({ GENTLE_SHELL_HOME: "/home/x/" }), ["/home/x/.gentle-shell/agent", "/home/x/.pi/agent"]);
  assert.deepEqual(agentDirs({ GENTLE_SHELL_AGENT_DIR: "/a", GENTLE_SHELL_HOME: "/home/x" }), [
    "/a",
    "/home/x/.gentle-shell/agent",
    "/home/x/.pi/agent",
  ]);
});

test("agentDirs: USERPROFILE stands in for HOME, and a folder is named once", () => {
  assert.deepEqual(agentDirs({ USERPROFILE: "C:\\Users\\me" }), [
    "C:/Users/me/.gentle-shell/agent",
    "C:/Users/me/.pi/agent",
  ]);
  assert.deepEqual(agentDirs({ GENTLE_SHELL_AGENT_DIR: "/home/x/.gentle-shell/agent", GENTLE_SHELL_HOME: "/home/x" }), [
    "/home/x/.gentle-shell/agent",
    "/home/x/.pi/agent",
  ]);
});

test("actionTarget: a pending names its session and agent folder, or nothing", () => {
  assert.deepEqual(actionTarget({ sessionId: "s1", agentDir: "/a/.gentle-shell/agent", toolCallId: "c1" }), {
    sessionId: "s1",
    agentDir: "/a/.gentle-shell/agent",
    toolCallId: "c1",
  });
  assert.equal(actionTarget({ sessionId: "s1", agentDir: null, toolCallId: "c1" }), null);
  assert.equal(actionTarget(null), null);
});

test("actionPaths: the inbox folder and the outbox file of one desktop action", () => {
  assert.deepEqual(actionPaths({ sessionId: "s1", agentDir: "C:\\x\\y" }, "abc"), {
    inbox: "C:/x/y/desktop/inbox/s1",
    outbox: "C:/x/y/desktop/outbox/s1/abc.json",
  });
});

test("actionPaths: a session id that is not a safe folder name is hashed", () => {
  const paths = actionPaths({ sessionId: "s/1", agentDir: "/a" }, "abc");
  assert.match(paths.inbox, /^\/a\/desktop\/inbox\/[0-9a-f]{64}$/);
  assert.equal(paths.outbox, `${paths.inbox.replace("/inbox/", "/outbox/")}/abc.json`);
});

test("announceKey: the dedup key is the feed's own signature (S2)", () => {
  assert.equal(announceKey({ toolCallId: "call-9" }), "gentle-feed:call-9");
  assert.equal(announceKey({}), null);
});

test("pickAnnouncement: a blocked question that was never sent is announced", () => {
  const state = createState();
  const pending = pickAnnouncement(state, [entry(snapshot())]);
  assert.equal(pending?.toolCallId, "call-1");
  assert.equal(pending?.options.length, 2);
});

test("pickAnnouncement: a question already sent is never sent again on re-read", () => {
  const state = createState();
  const entries = [entry(snapshot())];
  const first = pickAnnouncement(state, entries);
  assert.ok(first);
  assert.equal(rememberAnnounced(state, first), true);
  assert.equal(pickAnnouncement(state, entries), null);
});

test("pickAnnouncement: a new tool call is a new question", () => {
  const state = createState();
  rememberAnnounced(state, pickAnnouncement(state, [entry(snapshot({ toolCallId: "a" }))]));
  const next = pickAnnouncement(state, [entry(snapshot({ toolCallId: "b" }), 2)]);
  assert.equal(next?.toolCallId, "b");
});

test("pickAnnouncement: a terminal-only question is still announced, marked for the terminal notice", () => {
  const state = createState();
  const pending = pickAnnouncement(state, [entry(snapshot({ terminalOnly: true }), 3)]);
  assert.equal(pending?.toolCallId, "call-1");
  assert.equal(pending?.terminalOnly, true);
});

test("pickAnnouncement: no blocker, no announcement", () => {
  const state = createState();
  assert.equal(pickAnnouncement(state, [entry(snapshot({ state: "working" }))]), null);
  assert.equal(pickAnnouncement(state, []), null);
});
