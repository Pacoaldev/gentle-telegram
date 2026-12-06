// gentle-shell-gpui Telegram bridge — standalone poller (S2, S3, S4, S6).
//
// The Herdr mod (mods/gentle-telegram) is a gpui View; the gentle-shell-gpui app has no such view.
// This file is the same bridge as a plain Node process: it reuses the mod's tested pure logic
// (lib/feed.js, lib/actions.js, lib/telegram.js, lib/state.js verbatim) and only re-wires the host
// side — Telegram over `fetch` (with the mod's Windows curl/PowerShell fallback intent) and Gentle
// Shell over its own desktop files under <agentDir>/desktop/.
//
//   feed   every 4 s: the newest blocked|waiting session with a choice question → one Telegram
//          message, one inline button per option; dedup keyed `gentle-feed:<toolCallId>`.
//   updates  a long `getUpdates`: a button tap writes `gentle-shell.desktop-action/v1`
//          (`answer_question`) into the session's inbox and waits for the session's own outbox
//          answer before claiming success; a text message is relayed as a `send_prompt` order to
//          the newest session that has an inbox. A terminal-only question arrives as a notice.
//
// The bot token is never logged and never hardcoded: env GENTLE_TELEGRAM_TOKEN wins, else the
// gitignored config.local.json next to this file ({ "token": "...", "allowlist": [...] }).
//
// Reaching into mods/ is read-only: this port never edits the Herdr mod (S1).

import { readFile, writeFile, readdir, stat, mkdir } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

import {
  apiUrl, getUpdatesBody, decodeUpdate, chooseChat, firstAllowedChat, safeText, blockerText,
  questionKeyboard, TERMINAL_ONLY_NOTE, telegramFetchFailedInHost, telegramPreferCurlTransport,
  telegramCurlTimeoutSeconds, telegramRefusalDetail, telegramRetryAfterSeconds,
  isTelegramWebhookConflict,
} from "../mods/gentle-telegram/lib/telegram.js";
import { pickPending, newestSession, applyTerminalOnly, feedSignature, markTerminalOnly } from "../mods/gentle-telegram/lib/feed.js";
import {
  answerAction, promptAction, validateAction, inboxPath, outboxPath, parseActionResult,
} from "../mods/gentle-telegram/lib/actions.js";
import {
  createState, noteSeen, advanceOffset, sanitizeEvents, sanitizeCounters, syncTokenScope, SEEN_MAX,
} from "../mods/gentle-telegram/lib/state.js";

export const MOD = "gentle-telegram";
export const CONFIG_FILE = "config.local.json";
export const SCAN_MS = 4000;
export const ERROR_MS = 5000;
const POLL_TIMEOUT_S = 25;
const SNAPSHOT_MAX = 16;
const BRIDGES_MAX = 32;
const TEXT_MAX = 4000;
const OUTBOX_WAIT_MS = 6000;
const OUTBOX_STEP_MS = 80;
const LOG_MAX = 100;

const HERE = dirname(fileURLToPath(import.meta.url));
const POLLER_PATH = fileURLToPath(import.meta.url);

// --- pure glue (tested by tests/gpui-port.test.js) --------------------------------------------

/** Settings a config file or the environment may carry; every default matches the mod's kit.json. */
const DEFAULTS = () => ({ token: null, allowlist: "", poll: true, orders: true, details: true, autostart: true });

const trimStr = (value) => (typeof value === "string" ? value.trim() : "");

/**
 * The allowed chats as lib/telegram expects them (one string it splits on commas/whitespace). The
 * gpui config names them as an array (`[123, -100...]`); a plain string is kept as written, and
 * anything that is not an integer id is dropped rather than trusted.
 */
export function normalizeAllowlist(value) {
  if (Array.isArray(value)) {
    const ids = value
      .map((id) => (Number.isInteger(id) ? id : /^\d+$/.test(trimStr(id)) ? Number(trimStr(id)) : null))
      .filter((id) => id !== null);
    return ids.join(", ");
  }
  return trimStr(value);
}

/** A config file's text as settings: junk is no config, and only an explicit false turns a switch off. */
export function parseConfigFile(text) {
  let raw = null;
  try {
    raw = JSON.parse(text);
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULTS();
  const token = trimStr(raw.token);
  return {
    token: token || null,
    allowlist: normalizeAllowlist(raw.allowlist),
    poll: raw.poll !== false,
    orders: raw.orders !== false,
    details: raw.details !== false,
    autostart: raw.autostart !== false,
  };
}

/** The effective settings: the env token wins over the local file (S6), everything else from the file. */
export function mergeConfig({ env = {}, file = null } = {}) {
  const fromFile = file && typeof file === "object" ? file : {};
  const base = { ...DEFAULTS(), ...fromFile };
  const envToken = trimStr(env.GENTLE_TELEGRAM_TOKEN);
  return { ...base, token: envToken || base.token || null, allowlist: normalizeAllowlist(base.allowlist) };
}

/** A path as this module joins it: forward slashes, no trailing one. */
const dirOf = (value) => String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * Where Gentle Shell keeps its sessions, in order: the explicit GENTLE_SHELL_AGENT_DIR, then the
 * two known folders of GENTLE_SHELL_HOME (falling back to USERPROFILE/HOME). Mirrors the mod's
 * runtime.agentDirs, minus Herdr's `home()`.
 */
export function agentDirs(env = process.env) {
  const dirs = [];
  const push = (value) => {
    const dir = dirOf(trimStr(value));
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };
  push(env.GENTLE_SHELL_AGENT_DIR);
  const root = dirOf(trimStr(env.GENTLE_SHELL_HOME) || trimStr(env.USERPROFILE) || trimStr(env.HOME));
  if (root) {
    push(`${root}/.gentle-shell/agent`);
    push(`${root}/.pi/agent`);
  }
  return dirs;
}

/** The session a desktop action goes to, or null when the pending names no reachable folder. */
export function actionTarget(pending) {
  if (!pending || typeof pending !== "object") return null;
  const sessionId = trimStr(pending.sessionId);
  const agentDir = trimStr(pending.agentDir);
  if (!sessionId || !agentDir) return null;
  return { sessionId, agentDir: dirOf(agentDir), toolCallId: trimStr(pending.toolCallId) };
}

/** The inbox folder and the outbox file of one desktop action (lib/actions owns the exact shape). */
export function actionPaths(target, id) {
  return {
    inbox: inboxPath(target.agentDir, target.sessionId),
    outbox: outboxPath(target.agentDir, target.sessionId, id),
  };
}

/** The dedup key of a question, exactly as the mod sends it. */
export function announceKey(pending) {
  return feedSignature(pending);
}

/** The question to announce now: the newest blocker, still blocked, that was never sent. */
export function pickAnnouncement(state, entries) {
  const pending = applyTerminalOnly(pickPending(entries), state);
  if (!pending) return null;
  const signature = announceKey(pending);
  if (!signature || state.seen.includes(signature)) return null;
  return pending;
}

/** Remember a question was sent (bounded, dedup by tool call id). True only the first time. */
export function rememberAnnounced(state, pending) {
  return noteSeen(state, announceKey(pending));
}

/** The session an order goes to when Telegram does not name one: the newest with a reachable inbox. */
export function orderTarget(entries) {
  return newestSession(entries);
}

// --- state (JSON on disk, outside the repo) ---------------------------------------------------

export function statePath(dirs) {
  const base = Array.isArray(dirs) ? dirs[0] : dirs;
  // Never the current directory: with no agent folder known, keep state out of any repo.
  return `${dirOf(base) || dirOf(tmpdir())}/desktop/telegram-bridge-state.json`;
}

export async function readState(path) {
  const state = createState();
  state.bridges = [];
  try {
    const raw = JSON.parse(await readFile(path, "utf8"));
    if (raw && typeof raw === "object") {
      if (Number.isInteger(raw.offset)) state.offset = raw.offset;
      if (typeof raw.tokenKey === "string") state.tokenKey = raw.tokenKey;
      if (Number.isInteger(raw.rateLimitUntil)) state.rateLimitUntil = raw.rateLimitUntil;
      if (Number.isInteger(raw.chatId)) state.chatId = raw.chatId;
      if (Array.isArray(raw.seen)) state.seen = raw.seen.filter((s) => typeof s === "string").slice(-SEEN_MAX);
      if (Array.isArray(raw.terminalOnly)) state.terminalOnly = raw.terminalOnly.filter((s) => typeof s === "string");
      if (Array.isArray(raw.bridges)) state.bridges = raw.bridges.filter((b) => b && typeof b.toolCallId === "string").slice(-BRIDGES_MAX);
      state.events = sanitizeEvents(raw.events);
      state.counters = sanitizeCounters(raw.counters, createState().counters);
    }
  } catch {
    // A state file that is missing or half-written is a fresh bridge, never a blocker.
  }
  return state;
}

export async function saveState(path, state) {
  const payload = {
    offset: state.offset,
    tokenKey: state.tokenKey ?? null,
    rateLimitUntil: Number.isInteger(state.rateLimitUntil) ? state.rateLimitUntil : null,
    chatId: Number.isInteger(state.chatId) ? state.chatId : null,
    seen: state.seen.slice(-SEEN_MAX),
    terminalOnly: Array.isArray(state.terminalOnly) ? state.terminalOnly : [],
    bridges: Array.isArray(state.bridges) ? state.bridges.slice(-BRIDGES_MAX) : [],
    events: sanitizeEvents(state.events, LOG_MAX),
    counters: sanitizeCounters(state.counters, createState().counters),
  };
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(payload, null, 2));
  } catch {
    // A state that cannot be written only costs a resend after restart; never fatal.
  }
}

function rememberBridge(state, { toolCallId, sessionId, agentDir, chatId, messageId }) {
  state.bridges = state.bridges.filter((b) => b.toolCallId !== toolCallId);
  state.bridges.push({ toolCallId, sessionId, agentDir, chatId, messageId });
  if (state.bridges.length > BRIDGES_MAX) state.bridges.splice(0, state.bridges.length - BRIDGES_MAX);
  return state.bridges.at(-1);
}

function bridgeFor(state, toolCallId) {
  return state.bridges.find((b) => b.toolCallId === toolCallId) ?? null;
}

function forgetBridge(state, toolCallId) {
  state.bridges = state.bridges.filter((b) => b.toolCallId !== toolCallId);
}

// --- config + logging -------------------------------------------------------------------------

/** Read config.local.json next to this file (gitignored, S6) and merge the env token over it. */
export async function loadConfig({ env = process.env, dir = HERE } = {}) {
  let file = null;
  try {
    file = parseConfigFile(await readFile(join(dir, CONFIG_FILE), "utf8"));
  } catch {
    file = null;
  }
  return mergeConfig({ env, file });
}

/** One log line, never the token. Stderr always; the state folder keeps a bounded tail when given. */
export function makeLogger(path) {
  let pending = Promise.resolve();
  const log = (line) => {
    const text = `[${new Date().toISOString()}] ${safeText(String(line ?? ""))}`;
    process.stderr.write(`${text}\n`);
    if (path) pending = appendLog(path, text);
  };
  // The last line before exit must land too: `await log.flush()` where the process ends.
  log.flush = () => pending;
  return log;
}

async function appendLog(path, text) {
  try {
    let tail = "";
    try {
      tail = await readFile(path, "utf8");
    } catch {
      tail = "";
    }
    const lines = tail.split("\n").filter(Boolean);
    lines.push(text);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${lines.slice(-LOG_MAX).join("\n")}\n`);
  } catch {
    // Logging is a courtesy; a read-only folder must never stop the bridge.
  }
}

// --- bridge lifecycle (the tool's start/stop and the session-load autostart) -------------------

/** The pid file of the bridge: `<agentDir>/desktop/telegram-bridge.pid`, or null with no folder. */
export function pidPath(dirs) {
  const base = Array.isArray(dirs) ? dirs[0] : dirs;
  return base ? `${dirOf(base)}/desktop/telegram-bridge.pid` : null;
}

/** The pid recorded in the file, or null when it is missing or not a positive integer. */
export async function readPid(path) {
  if (!path) return null;
  try {
    const pid = Number(trimStr(await readFile(path, "utf8")));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** True when a process with that pid exists (signal 0 probes without killing it). */
export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** This poller as a detached child with no console window (Windows `spawn` otherwise flashes one). */
export function spawnPoller({ env = process.env } = {}) {
  return spawn(process.execPath, [POLLER_PATH], { detached: true, stdio: "ignore", env, windowsHide: true });
}

/** SIGTERM a pid this process owns; never fatal. */
export function terminatePid(pid) {
  try {
    process.kill(pid, "SIGTERM");
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the bridge once: spawn it detached and claim the pid file with an exclusive create, so two
 * session loads racing cannot both win. An `EEXIST` with a live pid means another session already
 * brought the bridge up: the child we just spawned is ours, so it is SIGTERMed and the existing pid
 * file is left byte-identical. An `EEXIST` with a dead pid (a stale file) is taken over. Any other
 * pid-write failure keeps today's tolerant behavior: the bridge still runs and the failure only
 * costs `stop` a guess.
 */
export async function startBridge({ dirs, spawnFn = spawnPoller, isAlive = alive, terminate = terminatePid } = {}) {
  const path = pidPath(dirs);
  const running = await readPid(path);
  if (running && isAlive(running)) return { started: false, pid: running };

  const child = spawnFn();
  child.unref();
  const pid = child.pid ?? null;
  if (!path || !pid) return { started: true, pid };

  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, String(pid), { flag: "wx" });
    return { started: true, pid };
  } catch (error) {
    if (error?.code !== "EEXIST") return { started: true, pid };
    const existing = await readPid(path);
    if (existing && isAlive(existing)) {
      terminate(pid);
      return { started: false, pid: existing };
    }
    try {
      await writeFile(path, String(pid));
    } catch {
      // A stale pid file that could not be replaced only costs `stop` a guess; the bridge still runs.
    }
    return { started: true, pid };
  }
}

/** The bridge log next to the state file, or null with no agent folder. */
function bridgeLogPath(dirs) {
  const base = Array.isArray(dirs) ? dirs[0] : dirs;
  return base ? `${dirOf(base)}/desktop/telegram-bridge.log` : null;
}

/**
 * Session-load autostart: bring the bridge up once, idempotently and never fatally. An unreadable
 * config, a failed spawn or an unwritable pid file is swallowed and reported in the bridge log; a
 * missing token or an explicit `"autostart": false` is a logged skip. The token is never logged.
 * Resolves to the outcome and never rejects.
 */
export async function autostartBridge({ env = process.env, dir = HERE, dirs = agentDirs(env), spawnFn = spawnPoller, isAlive = alive } = {}) {
  const log = makeLogger(bridgeLogPath(dirs));
  try {
    const config = await loadConfig({ env, dir });
    if (!config.autostart) {
      log('Autostart off ("autostart": false): the bridge was not started.');
      return { started: false, reason: "disabled" };
    }
    if (!config.token) {
      log("Autostart skipped: no bot token in GENTLE_TELEGRAM_TOKEN or config.local.json.");
      return { started: false, reason: "no_token" };
    }
    const result = await startBridge({ dirs, spawnFn, isAlive });
    if (!result.started) {
      log(`Autostart skipped: the bridge is already running (pid ${result.pid}).`);
      return { ...result, reason: "already_running" };
    }
    log(`Bridge started at session load (pid ${result.pid ?? "?"}).`);
    return { ...result, reason: "started" };
  } catch (error) {
    log(`Autostart failed: ${errorText(error)}`);
    return { started: false, reason: "failed", error: errorText(error) };
  } finally {
    await log.flush();
  }
}

// --- Telegram transport (fetch, with the mod's Windows fallback intent) -----------------------

const CURL = process.platform === "win32" ? "curl.exe" : "curl";

function run(command, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 8 << 20, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr || stdout || error.message || "command failed").trim()));
      else resolve(String(stdout));
    });
  });
}

async function callViaCurl(url, method, body) {
  const seconds = telegramCurlTimeoutSeconds(method);
  const args = ["-sS", "-m", String(seconds), url];
  if (body !== undefined) {
    args.push("-X", "POST", "-H", "content-type: application/json", "-d", JSON.stringify(body));
  }
  try {
    return await run(CURL, args, (seconds + 15) * 1000);
  } catch (error) {
    if (!telegramPreferCurlTransport()) throw error;
    return callViaPowerShell(url, method === "getUpdates" ? "GET" : "POST", body);
  }
}

async function callViaPowerShell(url, httpMethod, body) {
  const seconds = telegramCurlTimeoutSeconds(httpMethod === "GET" ? "getUpdates" : "sendMessage");
  const safeUrl = url.replace(/'/g, "''");
  const jsonBody = body === undefined ? null : JSON.stringify(body).replace(/'/g, "''");
  const command = jsonBody === null
    ? `$r = Invoke-RestMethod -Uri '${safeUrl}' -Method Get -TimeoutSec ${seconds}; $r | ConvertTo-Json -Depth 8 -Compress`
    : `$r = Invoke-RestMethod -Uri '${safeUrl}' -Method Post -ContentType 'application/json' -Body '${jsonBody}' -TimeoutSec ${seconds}; $r | ConvertTo-Json -Depth 8 -Compress`;
  try {
    return String(await run("powershell.exe", ["-NoProfile", "-Command", command], (seconds + 20) * 1000)).trim();
  } catch (error) {
    throw new Error(`Telegram transport failed: ${error.message}`);
  }
}

function parseTelegramBody(method, raw, httpStatus) {
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }
  if (!data || data.ok !== true) {
    const detail = telegramRefusalDetail(method, data, httpStatus);
    const error = new Error(`Telegram refused ${method}: ${detail}`);
    const wait = telegramRetryAfterSeconds(data, detail);
    if (wait > 0) error.retryAfterSeconds = wait;
    throw error;
  }
  return data.result;
}

/** One Telegram call. Never logs the token: the URL is never printed. */
export async function callTelegram(token, method, body) {
  const url = apiUrl(token, method);
  let raw;
  let status = null;
  if (telegramPreferCurlTransport()) {
    raw = await callViaCurl(url, method, body);
    return parseTelegramBody(method, raw, null);
  }
  try {
    const response = body === undefined
      ? await fetch(url)
      : await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    status = response.status;
    raw = await response.text();
  } catch (error) {
    if (!telegramFetchFailedInHost(error)) throw error;
    raw = await callViaCurl(url, method, body);
    status = null;
  }
  return parseTelegramBody(method, raw, status);
}

export async function getMe(token) {
  const me = await callTelegram(token, "getMe");
  return { username: typeof me?.username === "string" ? me.username : null, id: me?.id ?? null };
}

export async function getUpdates(token, offset) {
  const result = await callTelegram(token, "getUpdates", getUpdatesBody({ offset, timeout: POLL_TIMEOUT_S }));
  return Array.isArray(result) ? result : [];
}

export async function sendMessage(token, chatId, text, keyboard) {
  const body = { chat_id: chatId, text: safeText(text).slice(0, TEXT_MAX), disable_web_page_preview: true };
  if (keyboard) body.reply_markup = keyboard;
  return callTelegram(token, "sendMessage", body);
}

export async function clearKeyboard(token, chatId, messageId) {
  return callTelegram(token, "editMessageReplyMarkup", {
    chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] },
  });
}

export async function answerCallback(token, callbackId, text) {
  if (typeof callbackId !== "string" || !callbackId) return null;
  const body = { callback_query_id: callbackId };
  if (text) body.text = safeText(text).slice(0, 200);
  return callTelegram(token, "answerCallbackQuery", body);
}

// --- Gentle Shell desktop feed (files) --------------------------------------------------------

/** Every session snapshot, newest first (mtimeMs from the snapshot's own timestamp when it carries one). */
export async function scanSessions(dirs = agentDirs()) {
  const entries = [];
  for (const agentDir of dirs) {
    const folder = `${dirOf(agentDir)}/desktop/sessions`;
    let names = [];
    try {
      names = await readdir(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      if (typeof name !== "string" || !name.endsWith(".json")) continue;
      const path = `${folder}/${name}`;
      let snapshot = null;
      let mtimeMs = 0;
      try {
        snapshot = JSON.parse(await readFile(path, "utf8"));
        mtimeMs = (await stat(path)).mtimeMs;
      } catch {
        continue;
      }
      if (!snapshot || typeof snapshot !== "object") continue;
      entries.push({ snapshot, path, agentDir, mtimeMs: stampOf(snapshot, mtimeMs) });
    }
  }
  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path)).slice(0, SNAPSHOT_MAX);
}

function stampOf(snapshot, fromStat) {
  for (const value of [snapshot.updatedAt, snapshot.updated_at, snapshot.activity?.at, snapshot.activity?.updatedAt]) {
    const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(at)) return Math.max(at, fromStat);
  }
  return fromStat;
}

// --- desktop actions (write the inbox, wait for the outbox) -----------------------------------

/** Write one action file, or report why it could not be (no session folder, no inbox). */
export async function writeAction(target, action) {
  if (!target?.agentDir) {
    return { ok: false, error: { code: "no_session", message: "That session names no agent folder, so it cannot be reached." } };
  }
  const check = validateAction(action);
  if (!check.ok) return check;
  const dir = inboxPath(target.agentDir, target.sessionId);
  try {
    await stat(dir);
  } catch {
    return { ok: false, error: { code: "no_inbox", message: "This session takes no desktop actions. Update Gentle Shell and restart it." } };
  }
  await writeFile(join(dir, `${action.id}.json`), JSON.stringify(action, null, 2));
  return { ok: true, error: null };
}

/** The session's own answer from its outbox; null (unknown) when none arrives within the window. */
export async function awaitResult(target, action, waitMs = OUTBOX_WAIT_MS, stepMs = OUTBOX_STEP_MS) {
  const path = outboxPath(target.agentDir, target.sessionId, action.id);
  const deadline = Date.now() + waitMs;
  for (;;) {
    let text = null;
    try {
      text = await readFile(path, "utf8");
    } catch {
      text = null;
    }
    const parsed = parseActionResult(text, action.id);
    if (parsed) return parsed;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

/** Answer one open question through the session, and report what the session said back. */
export async function answerQuestion(target, option) {
  const action = answerAction({ sessionId: target.sessionId, toolCallId: target.toolCallId, option });
  const written = await writeAction(target, action);
  if (!written.ok) return { ok: false, error: written.error, action };
  const result = await awaitResult(target, action);
  if (!result) return { ok: false, error: { code: "no_result", message: "The session did not answer in time." }, action };
  return { ...result, action };
}

/** Relay a Telegram order as a prompt inside a session (no terminal fallback: a Node poller has none). */
export async function sendOrder(target, text) {
  const body = safeText(text).trim();
  if (!body) return { ok: false, error: { code: "empty", message: "An empty order is not sent." } };
  if (!target) return { ok: false, error: { code: "no_target", message: "No Gentle Shell session to send that order to." } };
  const action = promptAction({ sessionId: target.sessionId, text: body });
  const written = await writeAction(target, action);
  if (!written.ok) return { ok: false, error: written.error, action };
  const result = await awaitResult(target, action);
  return { ok: true, sessionId: target.sessionId, accepted: result?.ok ?? null, action };
}

// --- the loop ---------------------------------------------------------------------------------

/**
 * The bridge. `feedLoop` reads the sessions every SCAN_MS; `updateLoop` long-polls Telegram. Both
 * end in a value and share one state object, so a tap and a blocker never race over the state file.
 */
export class Bridge {
  constructor({ config, state, statePath: path, log, feeds = async () => [], telegram = callTelegram }) {
    this.config = config;
    this.state = state;
    this.statePath = path;
    this.log = log;
    this.scan = feeds;
    this.call = telegram;
    this.stopped = false;
  }

  stop() {
    this.stopped = true;
  }

  async persist() {
    if (this.statePath) await saveState(this.statePath, this.state);
  }

  /** The newest blocked question → one Telegram message, once (dedup). */
  async announce() {
    const entries = await this.scan();
    const pending = pickAnnouncement(this.state, entries);
    if (!pending) return null;
    if (!this.config.token) return null;
    const chatId = firstAllowedChat(this.config.allowlist, this.state.chatId);
    if (chatId === null) {
      this.log("A question is open, but no Telegram chat may be told yet: write the bot once, or set the allowlist.");
      return null;
    }
    const keyboard = questionKeyboard(pending);
    const message = await sendMessage(this.config.token, chatId, blockerText(pending), keyboard);
    rememberAnnounced(this.state, pending);
    rememberBridge(this.state, {
      toolCallId: pending.toolCallId,
      sessionId: pending.sessionId,
      agentDir: pending.agentDir,
      chatId,
      messageId: message?.message_id,
    });
    this.log(pending.terminalOnly
      ? `Terminal-only question announced: ${safeText(pending.question).slice(0, 80)}`
      : `Blocker announced: ${safeText(pending.question).slice(0, 80)}`);
    await this.persist();
    return pending;
  }

  /** One batch of updates: a tap answers through the session; a text is an order. */
  async consume(updates) {
    for (const raw of updates) {
      const update = decodeUpdate(raw);
      if (!update) continue;
      const allowed = chooseChat(this.state, this.config.allowlist, update.chatId);
      if (!allowed) continue;
      if (update.kind === "callback") await this.takeAnswer(update);
      else if (update.relay && this.config.orders) await this.relay(update.text, update.chatId);
      else if (update.kind === "message") {
        this.log(update.relay ? "Orders are off: that message was not relayed." : `Not an order, nothing sent: ${update.text.slice(0, 80)}`);
      }
    }
    advanceOffset(this.state, updates);
    await this.persist();
  }

  async takeAnswer(update) {
    const token = this.config.token;
    const bridge = bridgeFor(this.state, update.toolCallId);
    const pending = this.state.pending;
    const target = bridge?.agentDir
      ? { sessionId: bridge.sessionId, agentDir: bridge.agentDir, toolCallId: update.toolCallId }
      : pending && pending.toolCallId === update.toolCallId
        ? actionTarget(pending)
        : null;
    if (!target) {
      await answerCallback(token, update.callbackId, "That question is no longer open.").catch(() => null);
      return;
    }
    if (pending?.toolCallId === update.toolCallId && pending.terminalOnly) {
      await answerCallback(token, update.callbackId, TERMINAL_ONLY_NOTE).catch(() => null);
      return;
    }
    const label = pending?.options?.[update.option]?.label ?? `option ${update.option + 1}`;
    const result = await answerQuestion(target, update.option);
    if (!result.ok) {
      if (result.error?.code === "answer_in_terminal") {
        markTerminalOnly(this.state, update.toolCallId);
        await this.refuseInTerminal(update.toolCallId);
        await answerCallback(token, update.callbackId, TERMINAL_ONLY_NOTE).catch(() => null);
        await this.persist();
        return;
      }
      if (result.error?.code === "question_mismatch") forgetBridge(this.state, update.toolCallId);
      this.log(`The session refused the answer: ${result.error?.message ?? "no result"}`);
      await answerCallback(token, update.callbackId, result.error?.message ?? "The session did not answer.").catch(() => null);
      await this.persist();
      return;
    }
    forgetBridge(this.state, update.toolCallId);
    if (this.state.pending?.toolCallId === update.toolCallId) this.state.pending = null;
    this.log(`Answered: ${label}`);
    await answerCallback(token, update.callbackId, `Sent: ${label}`).catch(() => null);
    if (bridge && Number.isInteger(bridge.messageId)) {
      await clearKeyboard(token, bridge.chatId, bridge.messageId).catch(() => null);
    }
    await this.persist();
  }

  async refuseInTerminal(toolCallId) {
    if (this.state.pending?.toolCallId === toolCallId) this.state.pending = { ...this.state.pending, terminalOnly: true };
    const bridge = bridgeFor(this.state, toolCallId);
    if (bridge && Number.isInteger(bridge.messageId)) {
      await clearKeyboard(this.config.token, bridge.chatId, bridge.messageId).catch(() => null);
    }
    this.log(TERMINAL_ONLY_NOTE);
  }

  async relay(text, chatId) {
    const entries = await this.scan().catch(() => []);
    const target = orderTarget(entries);
    const sent = await sendOrder(target, text);
    if (sent.ok) this.log(`Order relayed to ${target?.sessionId ?? "a session"}`);
    else this.log(`The order did not go out: ${sent.error?.message ?? "no target"}`);
    await this.persist();
    if (this.config.token && Number.isInteger(chatId)) {
      const reply = sent.ok ? `→ ${target?.sessionId ?? "the session"}: ${safeText(text).trim()}` : `Not sent: ${sent.error?.message ?? "no target"}`;
      await sendMessage(this.config.token, chatId, reply).catch(() => null);
    }
  }

  async feedLoop() {
    while (!this.stopped) {
      if (!this.config.token) return;
      try {
        await this.announce();
      } catch (error) {
        this.log(`Reading the Gentle Shell feed failed: ${errorText(error)}`);
      }
      await sleep(SCAN_MS);
    }
  }

  async updateLoop() {
    while (!this.stopped) {
      if (!this.config.token) return;
      try {
        const updates = await getUpdates(this.config.token, this.state.offset);
        this.state.rateLimitUntil = null;
        if (updates.length) {
          if (this.state.offset !== null && updates.some((u) => Number.isInteger(u?.update_id) && u.update_id < this.state.offset)) {
            this.state.offset = null;
          }
          advanceOffset(this.state, updates);
          await this.persist();
          await this.consume(updates);
        }
      } catch (error) {
        if (isTelegramWebhookConflict(error)) {
          await callTelegram(this.config.token, "deleteWebhook", { drop_pending_updates: false }).catch(() => null);
        }
        this.log(`Telegram: ${errorText(error)}`);
        await sleep(ERROR_MS);
      }
    }
  }
}

export function errorText(error) {
  const message = error && typeof error === "object" && "message" in error ? String(error.message) : String(error ?? "");
  return message.trim() || "the bridge failed without a message";
}

/** Run until killed: one feed loop and one update loop over one shared state (S4: start/stop). */
export async function main({ env = process.env, dir = HERE } = {}) {
  const config = await loadConfig({ env, dir });
  const dirs = agentDirs(env);
  const path = statePath(dirs);
  const logPath = dirs[0] ? `${dirOf(dirs[0])}/desktop/telegram-bridge.log` : null;
  const log = makeLogger(logPath);
  if (!config.token) {
    log("No bot token: set GENTLE_TELEGRAM_TOKEN or write token in config.local.json. Nothing to poll.");
    await log.flush();
    return 1;
  }
  if (!config.poll) {
    log("Polling is off (\"poll\": false): the bridge sends nothing. Set it true to start it.");
    await log.flush();
    return 0;
  }
  const state = await readState(path);
  syncTokenScope(state, config.token);
  const bridge = new Bridge({
    config,
    state,
    statePath: path,
    log,
    feeds: () => scanSessions(dirs),
  });
  const shutdown = () => {
    bridge.stop();
    process.exitCode = 0;
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  log(`Bridge up: feed every ${SCAN_MS / 1000}s, watching ${dirs.join(", ") || "no folder"}.`);
  await Promise.all([bridge.feedLoop(), bridge.updateLoop()]);
  log("Bridge stopped.");
  await log.flush();
  return 0;
}

/** True only when this file is the process entry point, so importing it in tests runs no loop. */
const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`${errorText(error)}\n`);
    process.exitCode = 1;
  });
}
