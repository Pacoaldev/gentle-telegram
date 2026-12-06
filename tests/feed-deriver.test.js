// T4 / S7: the feed deriver. This machine's gpui build writes no desktop feed, so the bridge
// reconstructs the `gentle-shell.desktop-feed/v1` contract the missing writer would produce, out of
// the Pi session JSONL history the harness DOES write. The record shapes below are copied from a
// real session (`agent/sessions/.../2026-11-24T09-21-52-681Z_01a20cdc-....jsonl` lines 42-43), with
// every content string sanitized.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, appendFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { deriveSnapshot, writeDerivedSnapshots } from "../gentle-shell-gpui/feed-deriver.mjs";
import { feedSignature } from "../mods/gentle-telegram/lib/feed.js";

const AGENT_DIR = "C:/Users/me/.gentle-shell/agent";
const SESSION_ID = "01a20cdc-9628-76f2-9fb0-2cb48823a8b2";
const OPTS = { sessionId: SESSION_ID, agentDir: AGENT_DIR };

/** An assistant message carrying an `ask_user_question` call (JSONL line 42, content sanitized). */
function askQuestion({
  id = "call_00_40n6njung0hvahrqkgyce82i",
  name = "ask_user_question",
  question = "Which flavour?",
  header = "Flavour",
  options = [{ label: "Vanilla", description: "the plain one" }, { label: "Chocolate" }],
  extra = {},
} = {}) {
  return {
    type: "message",
    id: "1d68abda",
    parentId: "1ed2840a",
    timestamp: "2026-11-24T09:23:25.827Z",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "…", thinkingSignature: "sig" },
        { type: "text", text: "Let me ask." },
        { type: "toolCall", ...(id ? { id } : {}), name, arguments: { questions: [{ header, question, options, ...extra }] } },
      ],
      stopReason: "toolUse",
    },
  };
}

/** The mod's other question name, whose arguments sit at the top level instead of `questions[0]`. */
function askChoice({
  id = "call_00_choice1",
  question = "¿Sigo?",
  options = [{ label: "SI" }, { label: "NO" }],
  extra = {},
} = {}) {
  return {
    type: "message",
    message: {
      role: "assistant",
      content: [{ type: "toolCall", ...(id ? { id } : {}), name: "ask_user_choice", arguments: { question, options, ...extra } }],
    },
  };
}

/** The toolResult that closes a call (JSONL line 43, content sanitized). */
function toolResult({ id, name = "ask_user_question" }) {
  return {
    type: "message",
    id: "1d68abda",
    parentId: "1ed2840a",
    timestamp: "2026-11-24T09:24:02.101Z",
    message: {
      role: "toolResult",
      toolName: name,
      toolCallId: id,
      content: [{ type: "text", text: "Answered: Vanilla" }],
      isError: false,
      durationMs: 12,
    },
  };
}

const jsonl = (...records) => records.map((record) => JSON.stringify(record));

test("deriveSnapshot: a pending ask_user_choice becomes a desktop-feed snapshot (S7)", () => {
  assert.deepEqual(deriveSnapshot(jsonl(askChoice()), OPTS), {
    schema: "gentle-shell.desktop-feed/v1",
    identity: { sessionId: SESSION_ID, agentDir: AGENT_DIR },
    activity: { state: "blocked" },
    pendingQuestion: {
      toolCallId: "call_00_choice1",
      kind: "choice",
      question: "¿Sigo?",
      options: [{ label: "SI" }, { label: "NO" }],
      terminalOnly: false,
    },
  });
});

test("deriveSnapshot: an ask_user_question keeps its labels and descriptions, in order (S7)", () => {
  const snapshot = deriveSnapshot(jsonl(askQuestion()), OPTS);
  assert.equal(snapshot.schema, "gentle-shell.desktop-feed/v1");
  assert.deepEqual(snapshot.identity, { sessionId: SESSION_ID, agentDir: AGENT_DIR });
  assert.deepEqual(snapshot.activity, { state: "blocked" });
  assert.equal(snapshot.pendingQuestion.toolCallId, "call_00_40n6njung0hvahrqkgyce82i");
  assert.equal(snapshot.pendingQuestion.kind, "choice");
  assert.equal(snapshot.pendingQuestion.question, "Which flavour?");
  assert.deepEqual(snapshot.pendingQuestion.options, [
    { label: "Vanilla", description: "the plain one" },
    { label: "Chocolate" },
  ]);
  assert.equal(snapshot.pendingQuestion.terminalOnly, false);
});

test("deriveSnapshot: a question its toolResult already closed is not pending (S7)", () => {
  const id = "call_00_40n6njung0hvahrqkgyce82i";
  assert.equal(deriveSnapshot(jsonl(askQuestion({ id }), toolResult({ id })), OPTS), null);
});

test("deriveSnapshot: an ask_user_choice answered later in the file is not pending (S7)", () => {
  const id = "call_00_choice1";
  const lines = jsonl(
    askChoice({ id }),
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "…" }] } },
    { type: "custom", customType: "gentle-pi.note/v1", data: {} },
    toolResult({ id, name: "ask_user_choice" }),
  );
  assert.equal(deriveSnapshot(lines, OPTS), null);
});

test("deriveSnapshot: two pending questions — the newest in the file wins (S7)", () => {
  const snapshot = deriveSnapshot(jsonl(askChoice({ id: "call_old", question: "Old?" }), askQuestion({ id: "call_new", question: "New?" })), OPTS);
  assert.equal(snapshot.pendingQuestion.toolCallId, "call_new");
  assert.equal(snapshot.pendingQuestion.question, "New?");
});

test("deriveSnapshot: terminalOnly is passed through when the harness marks it (S7)", () => {
  assert.equal(deriveSnapshot(jsonl(askQuestion({ extra: { multiSelect: true } })), OPTS).pendingQuestion.terminalOnly, true);
  assert.equal(deriveSnapshot(jsonl(askQuestion({ extra: { terminalOnly: true } })), OPTS).pendingQuestion.terminalOnly, true);
  assert.equal(deriveSnapshot(jsonl(askQuestion()), OPTS).pendingQuestion.terminalOnly, false);
});

test("deriveSnapshot: a call with no id gets the stable feed id the poller dedups on (S7)", () => {
  const snapshot = deriveSnapshot(jsonl(askQuestion({ id: null })), OPTS);
  const toolCallId = snapshot.pendingQuestion.toolCallId;
  assert.match(toolCallId, /^feed:01a20cdc-9628-76f2-9fb0-2cb48823a8b2:[0-9a-f]+$/);
  assert.equal(feedSignature(snapshot.pendingQuestion), `gentle-feed:${toolCallId}`, "the bridge's own dedup key stays stable");
  assert.equal(deriveSnapshot(jsonl(askQuestion({ id: null })), OPTS).pendingQuestion.toolCallId, toolCallId);
});

test("deriveSnapshot: a session id in a custom record stands in when the option names none (S7)", () => {
  const lines = jsonl(
    { type: "custom", customType: "gentle-pi.session-worktree/v1", data: { sessionId: SESSION_ID, root: "C:/work" } },
    askChoice(),
  );
  const snapshot = deriveSnapshot(lines, { agentDir: AGENT_DIR });
  assert.equal(snapshot.identity.sessionId, SESSION_ID);
});

test("deriveSnapshot: no question in the tail, no snapshot (S7)", () => {
  for (const lines of [[], jsonl({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }), ["not json"], []] ) {
    assert.equal(deriveSnapshot(lines, OPTS), null);
  }
});

test("writeDerivedSnapshots: writes while pending and removes the file once answered (S7)", async () => {
  const root = await mkdtemp(join(tmpdir(), "feed-deriver-"));
  try {
    const agentDir = join(root, "agent");
    const project = join(agentDir, "sessions", "proj");
    await mkdir(project, { recursive: true });
    const session = join(project, `2026-11-24T09-21-52-681Z_${SESSION_ID}.jsonl`);
    const snapshot = join(agentDir, "desktop", "sessions", `${SESSION_ID}.json`);
    await writeFile(session, `${jsonl(askChoice()).join("\n")}\n`);
    await writeDerivedSnapshots([agentDir]);
    assert.equal(JSON.parse(await readFile(snapshot, "utf8")).pendingQuestion.toolCallId, "call_00_choice1");
    await appendFile(session, `${jsonl(toolResult({ id: "call_00_choice1", name: "ask_user_choice" })).join("\n")}\n`);
    await writeDerivedSnapshots([agentDir]);
    await assert.rejects(stat(snapshot), "the snapshot is gone once the question is answered");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** The snapshot the installed Pi build publishes itself: no `derivedBy` mark, absolute agent dir. */
const publishedSnapshot = () => JSON.stringify({
  schema: "gentle-shell.desktop-feed/v1",
  updatedAt: "2026-12-06T22:20:53.911Z",
  identity: { sessionId: SESSION_ID, sessionName: "live", cwd: "C:/work", agentDir: "C:/Users/me/.gentle-shell/agent" },
  activity: { state: "working", phase: "deciding" },
}, null, 2);

/** A temp agent folder whose session JSONL holds `lines` and whose snapshot is the real writer's. */
async function writerFixture(root, lines) {
  const agentDir = join(root, "agent");
  const project = join(agentDir, "sessions", "proj");
  const snapshots = join(agentDir, "desktop", "sessions");
  await mkdir(project, { recursive: true });
  await mkdir(snapshots, { recursive: true });
  await writeFile(join(project, `2026-11-24T09-21-52-681Z_${SESSION_ID}.jsonl`), `${jsonl(...lines).join("\n")}\n`);
  const snapshot = join(snapshots, `${SESSION_ID}.json`);
  const published = publishedSnapshot();
  await writeFile(snapshot, published);
  return { agentDir, snapshot, published };
}

test("writeDerivedSnapshots: a real writer's snapshot is never overwritten while a question is pending (S8)", async () => {
  const root = await mkdtemp(join(tmpdir(), "feed-deriver-"));
  try {
    const { agentDir, snapshot, published } = await writerFixture(root, [askChoice()]);
    const result = await writeDerivedSnapshots([agentDir]);
    assert.deepEqual(result, { written: [], removed: [] }, "the real writer's file is left untouched");
    assert.equal(await readFile(snapshot, "utf8"), published);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writeDerivedSnapshots: a real writer's snapshot survives when no question is pending (S8)", async () => {
  const root = await mkdtemp(join(tmpdir(), "feed-deriver-"));
  try {
    const lines = [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "working" }] } }];
    const { agentDir, snapshot, published } = await writerFixture(root, lines);
    const result = await writeDerivedSnapshots([agentDir]);
    assert.deepEqual(result, { written: [], removed: [] }, "the session keeps the snapshot the order path needs");
    assert.equal(await readFile(snapshot, "utf8"), published);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
