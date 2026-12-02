// Rules under test (S1, S2): what makes a desktop-feed snapshot a Telegram blocker, and the
// dedup signature NOX9GO settled on (`gentle-feed:<toolCallId>`).
import test from "node:test";
import assert from "node:assert/strict";
import {
  pendingFrom, feedSignature, pickPending, newestSession, isBlocked, FEED_SCHEMA,
  markTerminalOnly, applyTerminalOnly, TERMINAL_ONLY_MAX,
} from "../mods/gentle-telegram/lib/feed.js";
import { questionKeyboard } from "../mods/gentle-telegram/lib/telegram.js";

const snapshot = (over = {}) => ({
  schema: FEED_SCHEMA,
  identity: { sessionId: "01J-session", sessionName: "nox9go", cwd: "C:\\proyectos\\nox9go", agentDir: "C:\\Users\\me\\.gentle-shell\\agent" },
  activity: { state: "blocked", blockedLabel: "Choice awaiting input" },
  pendingQuestion: {
    kind: "choice", tool: "ask_user_choice", toolCallId: "call_9", question: "¿Sigo?", header: "Plan",
    options: [{ label: "SI", description: "dale" }, { label: "NO" }],
  },
  ...over,
});

test("pendingFrom: a blocked session with an option question becomes a blocker", () => {
  assert.deepEqual(pendingFrom(snapshot()), {
    sessionId: "01J-session", sessionName: "nox9go", cwd: "C:\\proyectos\\nox9go",
    agentDir: "C:\\Users\\me\\.gentle-shell\\agent",
    toolCallId: "call_9", question: "¿Sigo?", header: "Plan", state: "blocked",
    options: [{ label: "SI", description: "dale" }, { label: "NO", description: "" }],
    terminalOnly: false,
  });
});
test("pendingFrom: a question the desktop may not answer keeps the blocker and says so", () => {
  const p = pendingFrom(snapshot({ pendingQuestion: { ...snapshot().pendingQuestion, terminalOnly: true } }));
  assert.equal(p.terminalOnly, true, "the feed's own terminalOnly is the truth, not this mod's guess");
  assert.equal(pendingFrom(snapshot()).terminalOnly, false);
});

test("pendingFrom: 'waiting' counts as blocked, any other state does not", () => {
  assert.equal(pendingFrom(snapshot({ activity: { state: "waiting" } })).state, "waiting");
  assert.equal(pendingFrom(snapshot({ activity: { state: "idle" } })), null);
  assert.equal(pendingFrom(snapshot({ activity: {} })), null);
  assert.equal(isBlocked("blocked"), true);
  assert.equal(isBlocked("working"), false);
});

test("pendingFrom: no question, no blocker", () => {
  assert.equal(pendingFrom(snapshot({ pendingQuestion: null })), null);
  assert.equal(pendingFrom(snapshot({ pendingQuestion: { kind: "choice", question: "¿Sigo?" } })), null);
  assert.equal(pendingFrom(snapshot({ pendingQuestion: { toolCallId: "call_9", options: [{ label: "x" }] } })), null);
});

test("pendingFrom: an option question with no options is not answerable from Telegram", () => {
  assert.equal(pendingFrom(snapshot({ pendingQuestion: { ...snapshot().pendingQuestion, options: [] } })), null);
  assert.equal(pendingFrom(snapshot({ pendingQuestion: { ...snapshot().pendingQuestion, options: [{ description: "no label" }] } })), null);
});

test("pendingFrom: an option list is capped at ten, as the feed is", () => {
  const options = Array.from({ length: 14 }, (_, i) => ({ label: `o${i}` }));
  assert.equal(pendingFrom(snapshot({ pendingQuestion: { ...snapshot().pendingQuestion, options } })).options.length, 10);
});

test("pendingFrom: garbage is not a blocker", () => {
  for (const bad of [null, undefined, 42, "x", [], {}, { schema: "other/v9" }, { identity: {}, activity: { state: "blocked" }, pendingQuestion: {} }]) {
    assert.equal(pendingFrom(bad), null);
  }
});

test("pendingFrom: a session without an agent dir keeps the blocker but cannot be answered", () => {
  const p = pendingFrom(snapshot({ identity: { sessionId: "s", sessionName: "n", cwd: "/tmp" } }));
  assert.equal(p.sessionId, "s");
  assert.equal(p.agentDir, null);
});

test("feedSignature: the tool call id is the identity, so a re-read never re-sends", () => {
  assert.equal(feedSignature(pendingFrom(snapshot())), "gentle-feed:call_9");
});

test("pickPending: the newest snapshot wins, and a snapshot with no blocker is skipped", () => {
  const older = { snapshot: snapshot(), mtimeMs: 100 };
  const newer = { snapshot: snapshot({ identity: { sessionId: "s2" }, pendingQuestion: { ...snapshot().pendingQuestion, toolCallId: "call_2" } }), mtimeMs: 200 };
  const idle = { snapshot: snapshot({ activity: { state: "idle" } }), mtimeMs: 300 };
  assert.equal(pickPending([older, newer, idle]).toolCallId, "call_2");
  assert.equal(pickPending([idle, null, undefined, { snapshot: "x", mtimeMs: 5 }]), null);
  assert.equal(pickPending([]), null);
  assert.equal(pickPending([{ snapshot: newer.snapshot }])?.toolCallId, "call_2", "a snapshot read without an mtime still counts");
});

test("newestSession: the newest session we can type into, blocker or not", () => {
  const blocked = { snapshot: snapshot(), mtimeMs: 100 };
  const free = { snapshot: snapshot({ activity: { state: "idle" }, identity: { ...snapshot().identity, sessionId: "free" } }), mtimeMs: 400 };
  assert.equal(newestSession([blocked, free])?.sessionId, "free");
  assert.equal(newestSession([{ snapshot: snapshot({ identity: { sessionId: "no-dir" } }) }]), null, "a session with no agent dir cannot be talked to");
  assert.equal(newestSession([]), null);
  assert.equal(newestSession(null), null);
});
test("markTerminalOnly: a refusal the bridge learned is remembered once, and bounded", () => {
  const state = { terminalOnly: [] };
  assert.equal(markTerminalOnly(state, "call_9"), true);
  assert.equal(markTerminalOnly(state, "call_9"), false, "the same refusal is not stored twice");
  assert.deepEqual(state.terminalOnly, ["call_9"]);
  assert.equal(markTerminalOnly(state, ""), false, "a question with no tool call id is not remembered");
  assert.equal(markTerminalOnly(null, "call_9"), false);
  for (let i = 0; i < TERMINAL_ONLY_MAX + 5; i += 1) markTerminalOnly(state, `call_${i}`);
  assert.equal(state.terminalOnly.length, TERMINAL_ONLY_MAX, "the memory is bounded like the rest of the state");
  assert.equal(state.terminalOnly.at(-1), `call_${TERMINAL_ONLY_MAX + 4}`, "the newest refusal is the one kept");
});
test("applyTerminalOnly: a refused question is never offered as a button again", () => {
  const pending = pendingFrom(snapshot());
  assert.equal(applyTerminalOnly(pending, { terminalOnly: [] }), pending, "an unknown question is left untouched");
  assert.equal(applyTerminalOnly(pending, null), pending);
  assert.equal(applyTerminalOnly(null, { terminalOnly: ["call_9"] }), null);
  const refused = applyTerminalOnly(pending, { terminalOnly: ["call_9"] });
  assert.equal(refused.terminalOnly, true, "the refusal outranks the feed's optimistic verdict");
  assert.equal(refused.toolCallId, "call_9");
  assert.equal(questionKeyboard(refused), null, "and it carries no answer buttons");
  assert.equal(pending.terminalOnly, false, "the pending question itself is not mutated");
});
