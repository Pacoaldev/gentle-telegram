// T4 / S7: the feed deriver. Older gpui builds wrote no desktop feed, so the bridge reconstructs
// the same `gentle-shell.desktop-feed/v1` contract the missing writer would produce, out of the Pi
// session JSONL history the harness DOES write
// (`<agentDir>/sessions/<project>/<stamp>_<sessionId>.jsonl` — this session 01a24c6e confirmed
// there). It derives a snapshot only when a real blocked choice question is pending: an assistant
// `ask_user_question` / `ask_user_choice` tool call with no matching toolResult later in the file.
// It never fabricates an answer, and it removes its own snapshot once the question resolves so the
// poller's newest-blocker pick stays honest.
//
// S8: the installed Pi build (5.1.0-1.8.0) publishes that same `<sessionId>.json` itself, so the
// two writers share one path. Every snapshot this deriver writes is marked DERIVED_BY; a file that
// carries no such mark belongs to the real writer and is NEVER overwritten or removed. On a build
// that publishes the feed the deriver is a no-op, so it can no longer delete a live session's
// snapshot and break the order path (`newestSession`).
//
// Only the tail is read (DERIVE_TAIL lines): while a question is pending nothing more is appended
// to the session, so the open call is always near the end of the file.
//
// Reaching into mods/ is read-only: this port never edits the Herdr mod (S1).

import { createHash } from "node:crypto";
import { readFile, readdir, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { FEED_SCHEMA } from "../mods/gentle-telegram/lib/feed.js";
import { dirOf } from "../mods/gentle-telegram/lib/actions.js";
import { agentDirs } from "./poller.mjs";

/** How many trailing JSONL lines are read per session: enough to hold an open tool call. */
export const DERIVE_TAIL = 40;
/** Marks a snapshot this deriver wrote, so it never touches the real writer's file (S8). */
export const DERIVED_BY = "gentle-shell-gpui/feed-deriver";
/** The tool names that open a choice question a Telegram keyboard can answer by index. */
const ASK_TOOLS = new Set(["ask_user_question", "ask_user_choice"]);
/** A content block that carries a tool call, as the Pi harness writes it. */
const CALL_BLOCKS = new Set(["toolCall", "toolUse"]);

const str = (value) => (typeof value === "string" ? value.trim() : "");

/** One JSONL line as an object, or null when it is blank or not an object (a half-written tail). */
function record(line) {
  if (line && typeof line === "object" && !Array.isArray(line)) return line;
  if (typeof line !== "string" || !line.trim()) return null;
  try {
    const data = JSON.parse(line);
    return data && typeof data === "object" && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** The call id of a content block, under either name the harness uses. */
const callId = (block) => str(block?.id) || str(block?.toolCallId);

/** The question and its options out of one call's arguments, or null when it is not answerable. */
function askedQuestion(args) {
  if (!args || typeof args !== "object") return null;
  const list = Array.isArray(args.questions) ? args.questions : null;
  const first = list && list.length ? list[0] : args;
  if (!first || typeof first !== "object" || Array.isArray(first)) return null;
  const question = str(first.question);
  const raw = Array.isArray(first.options) ? first.options : [];
  const options = raw
    .filter((option) => option && typeof option === "object" && str(option.label))
    .map((option) => (str(option.description) ? { label: str(option.label), description: str(option.description) } : { label: str(option.label) }));
  if (!question || !options.length) return null;
  // A multi-select question (or one the harness marked terminalOnly) cannot be answered by one
  // button index, so it is announced as a notice instead of an answerable choice.
  const terminalOnly = first.multiSelect === true || first.terminalOnly === true || args.terminalOnly === true;
  return { question, options, terminalOnly };
}

/** The session id a record names, when the caller did not supply one (a custom session record). */
function namedSession(lines) {
  for (const line of lines) {
    const data = record(line)?.data;
    const sessionId = str(data?.sessionId);
    if (sessionId) return sessionId;
  }
  return "";
}

/** The stable fallback id for a call the harness wrote without one (never the same twice per question). */
function feedId(sessionId, question) {
  const digest = createHash("sha256").update(question).digest("hex").slice(0, 16);
  return `feed:${sessionId}:${digest}`;
}

/**
 * The desktop-feed snapshot a session's JSONL history implies, or null when no choice question is
 * awaiting an answer in it. `opts` names the session and the agent folder that own the file.
 */
export function deriveSnapshot(jsonlLines, opts = {}) {
  const lines = Array.isArray(jsonlLines) ? jsonlLines : [];
  const records = lines.map(record).filter(Boolean);
  const sessionId = str(opts.sessionId) || namedSession(lines);
  const agentDir = dirOf(str(opts.agentDir));

  const answered = new Set();
  for (const entry of records) {
    if (entry.message?.role === "toolResult") {
      const id = str(entry.message.toolCallId) || str(entry.toolCallId);
      if (id) answered.add(id);
    }
  }

  let pending = null;
  for (const entry of records) {
    if (entry.message?.role !== "assistant") continue;
    const content = Array.isArray(entry.message.content) ? entry.message.content : [];
    for (const block of content) {
      if (!block || typeof block !== "object" || !CALL_BLOCKS.has(block.type)) continue;
      if (!ASK_TOOLS.has(str(block.name) || str(block.toolName))) continue;
      const id = callId(block);
      if (id && answered.has(id)) continue;
      const asked = askedQuestion(block.arguments);
      if (!asked) continue;
      // The newest open call in the file wins: a later one is the question the session is on now.
      pending = { toolCallId: id || feedId(sessionId, asked.question), ...asked };
    }
  }
  if (!pending) return null;

  return {
    schema: FEED_SCHEMA,
    identity: { sessionId, agentDir },
    activity: { state: "blocked" },
    pendingQuestion: {
      toolCallId: pending.toolCallId,
      kind: "choice",
      question: pending.question,
      options: pending.options,
      terminalOnly: pending.terminalOnly,
    },
  };
}

/** A file's last DERIVE_TAIL lines, as objects; the tail is where an open question lives. */
async function tailRecords(path) {
  const text = await readFile(path, "utf8");
  return text.split("\n").filter(Boolean).slice(-DERIVE_TAIL);
}

/** The session id in a `<stamp>_<sessionId>.jsonl` name: whatever follows the first underscore. */
function sessionIdOf(name) {
  const base = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
  const at = base.indexOf("_");
  return at < 0 ? base : base.slice(at + 1);
}

/** The `<agentDir>/desktop/sessions/<sessionId>.json` the poller's own scan reads back. */
const snapshotPath = (agentDir, sessionId) => `${dirOf(agentDir)}/desktop/sessions/${sessionId}.json`;

/**
 * The snapshot already at a path, as `{ exists, value }`. A file that exists but cannot be parsed
 * is reported as `exists: true, value: null`, so a half-written real-writer file is treated as
 * foreign and never clobbered.
 */
async function readSnapshot(path) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return { exists: false, value: null };
  }
  try {
    const value = JSON.parse(text);
    return { exists: true, value: value && typeof value === "object" && !Array.isArray(value) ? value : null };
  } catch {
    return { exists: true, value: null };
  }
}

/**
 * Derive and write every session's snapshot under the given agent folders (default: the same
 * `agentDirs()` the poller scans). A session whose question is done has its snapshot removed.
 * Returns the paths written and removed, so a caller can log or test without reading disk back.
 */
export async function writeDerivedSnapshots(dirs = agentDirs()) {
  const folders = Array.isArray(dirs) ? dirs : [dirs];
  const written = [];
  const removed = [];
  for (const agentDir of folders) {
    const root = `${dirOf(agentDir)}/sessions`;
    let projects = [];
    try {
      projects = await readdir(root);
    } catch {
      continue;
    }
    for (const project of projects) {
      let names = [];
      try {
        names = await readdir(join(root, project));
      } catch {
        continue;
      }
      for (const name of names) {
        if (typeof name !== "string" || !name.endsWith(".jsonl")) continue;
        const sessionId = sessionIdOf(name);
        if (!sessionId) continue;
        let snapshot = null;
        try {
          snapshot = deriveSnapshot(await tailRecords(join(root, project, name)), { sessionId, agentDir });
        } catch {
          continue;
        }
        const target = snapshotPath(agentDir, sessionId);
        try {
          // A real writer's snapshot (any file this deriver did not mark) is authoritative: the
          // installed Pi build publishes this same path, so it is never overwritten or removed.
          const existing = await readSnapshot(target);
          if (existing.exists && existing.value?.derivedBy !== DERIVED_BY) continue;
          if (snapshot) {
            await mkdir(`${dirOf(agentDir)}/desktop/sessions`, { recursive: true });
            await writeFile(target, JSON.stringify({ ...snapshot, derivedBy: DERIVED_BY }, null, 2));
            written.push(target);
          } else if (existing.exists) {
            await rm(target, { force: true });
            removed.push(target);
          }
        } catch {
          // A folder that cannot be written only costs this bridge the blocker; never fatal.
        }
      }
    }
  }
  return { written, removed };
}
