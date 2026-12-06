// Autostart: the bridge is brought up once per session load (the extension's `session_start`
// hook), by default, idempotently, and never fatally. These tests drive the real
// `autostartBridge`/`startBridge` glue with an injected spawn and pid-liveness probe, against a
// throwaway GENTLE_SHELL_AGENT_DIR + config dir under the OS temp dir. The real app home is never
// touched. Plain ESM, no network, no host, no real process.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { autostartBridge, parseConfigFile, startBridge } from "../gentle-shell-gpui/poller.mjs";

const EXTENSION = fileURLToPath(new URL("../gentle-shell-gpui/gentle-telegram.ts", import.meta.url));
const TMP_ROOT = path.resolve(os.tmpdir());

function scratch() {
  const agent = path.resolve(mkdtempSync(path.join(TMP_ROOT, "autostart-agent-")));
  const cfg = path.resolve(mkdtempSync(path.join(TMP_ROOT, "autostart-cfg-")));
  assert.ok(agent.startsWith(TMP_ROOT + path.sep), `agent dir must live in temp: ${agent}`);
  assert.ok(cfg.startsWith(TMP_ROOT + path.sep), `config dir must live in temp: ${cfg}`);
  return { agent, cfg };
}

function cleanup(...dirs) {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

const logOf = (agent) => {
  try {
    return readFileSync(path.join(agent, "desktop", "telegram-bridge.log"), "utf8");
  } catch {
    return "";
  }
};
const pidFileOf = (agent) => path.join(agent, "desktop", "telegram-bridge.pid");
const writeConfig = (cfg, value) => writeFileSync(path.join(cfg, "config.local.json"), JSON.stringify(value), "utf8");
const envOf = (agent, extra = {}) => ({ GENTLE_SHELL_AGENT_DIR: agent, ...extra });

test("parseConfigFile: autostart defaults on, only an explicit false turns it off", () => {
  assert.equal(parseConfigFile("{}").autostart, true);
  assert.equal(parseConfigFile(JSON.stringify({ autostart: 0 })).autostart, true);
  assert.equal(parseConfigFile(JSON.stringify({ autostart: "no" })).autostart, true);
  assert.equal(parseConfigFile(JSON.stringify({ autostart: false })).autostart, false);
});

test("autostart: with a token it spawns the poller once, records the pid, and never logs the token", async () => {
  const { agent, cfg } = scratch();
  try {
    writeConfig(cfg, { token: "SUPERSECRET123" });
    let calls = 0;
    const spawnFn = () => {
      calls += 1;
      return { pid: 4321, unref() {} };
    };
    await autostartBridge({ env: envOf(agent), dir: cfg, spawnFn, isAlive: () => false });
    assert.equal(calls, 1, "exactly one poller spawn");
    assert.equal(readFileSync(pidFileOf(agent), "utf8"), "4321", "the pid file names the spawned bridge");
    const log = logOf(agent);
    assert.match(log, /4321/, "the success line names the pid");
    assert.doesNotMatch(log, /SUPERSECRET123/, "the token must never reach the log");
  } finally {
    cleanup(agent, cfg);
  }
});

test("autostart: no token is a logged skip and starts nothing", async () => {
  const { agent, cfg } = scratch();
  try {
    let calls = 0;
    const spawnFn = () => {
      calls += 1;
      return { pid: 1, unref() {} };
    };
    await autostartBridge({ env: envOf(agent), dir: cfg, spawnFn, isAlive: () => false });
    assert.equal(calls, 0, "no token, no spawn");
    assert.match(logOf(agent), /token/i, "the skip reason is logged");
  } finally {
    cleanup(agent, cfg);
  }
});

test("autostart: disabled in config is a logged skip and starts nothing", async () => {
  const { agent, cfg } = scratch();
  try {
    writeConfig(cfg, { token: "abc", autostart: false });
    let calls = 0;
    const spawnFn = () => {
      calls += 1;
      return { pid: 1, unref() {} };
    };
    await autostartBridge({ env: envOf(agent), dir: cfg, spawnFn, isAlive: () => false });
    assert.equal(calls, 0, "autostart false, no spawn");
    assert.match(logOf(agent), /autostart/i, "the skip reason is logged");
  } finally {
    cleanup(agent, cfg);
  }
});

test("autostart: a live bridge pid is left alone, idempotently", async () => {
  const { agent, cfg } = scratch();
  try {
    writeConfig(cfg, { token: "abc" });
    mkdirSync(path.join(agent, "desktop"), { recursive: true });
    writeFileSync(pidFileOf(agent), "999999", "utf8");
    let calls = 0;
    const spawnFn = () => {
      calls += 1;
      return { pid: 1, unref() {} };
    };
    await autostartBridge({ env: envOf(agent), dir: cfg, spawnFn, isAlive: () => true });
    assert.equal(calls, 0, "an already-running bridge is never spawned twice");
    assert.match(logOf(agent), /999999/, "the skip names the live pid");
  } finally {
    cleanup(agent, cfg);
  }
});

test("autostart: a stale pid file is replaced by a fresh spawn", async () => {
  const { agent, cfg } = scratch();
  try {
    writeConfig(cfg, { token: "abc" });
    mkdirSync(path.join(agent, "desktop"), { recursive: true });
    writeFileSync(pidFileOf(agent), "999999", "utf8");
    const spawnFn = () => ({ pid: 4321, unref() {} });
    await autostartBridge({ env: envOf(agent), dir: cfg, spawnFn, isAlive: () => false });
    assert.equal(readFileSync(pidFileOf(agent), "utf8"), "4321");
  } finally {
    cleanup(agent, cfg);
  }
});

test("autostart: a failed spawn is logged and swallowed, never rejected", async () => {
  const { agent, cfg } = scratch();
  try {
    writeConfig(cfg, { token: "abc" });
    const spawnFn = () => {
      throw new Error("spawn ENOENT");
    };
    await assert.doesNotReject(autostartBridge({ env: envOf(agent), dir: cfg, spawnFn }));
    assert.match(logOf(agent), /ENOENT/, "the failure reason is logged");
  } finally {
    cleanup(agent, cfg);
  }
});

test("autostart: an unwritable pid file does not stop the bridge", async () => {
  const { agent, cfg } = scratch();
  try {
    writeConfig(cfg, { token: "abc" });
    // A directory where the pid file must go makes writeFile fail; the bridge must still start.
    mkdirSync(pidFileOf(agent), { recursive: true });
    let calls = 0;
    const spawnFn = () => {
      calls += 1;
      return { pid: 4321, unref() {} };
    };
    await autostartBridge({ env: envOf(agent), dir: cfg, spawnFn, isAlive: () => false });
    assert.equal(calls, 1, "the bridge still starts");
    assert.match(logOf(agent), /4321/, "and the success line still lands");
  } finally {
    cleanup(agent, cfg);
  }
});

test("autostart: an unreadable config falls back to the env token and still starts", async () => {
  const { agent, cfg } = scratch();
  try {
    let calls = 0;
    const spawnFn = () => {
      calls += 1;
      return { pid: 77, unref() {} };
    };
    await autostartBridge({
      env: envOf(agent, { GENTLE_TELEGRAM_TOKEN: "envtok" }),
      dir: path.join(cfg, "no-such-config-dir"),
      spawnFn,
      isAlive: () => false,
    });
    assert.equal(calls, 1, "the env token wins over an unreadable file");
    assert.match(logOf(agent), /77/);
  } finally {
    cleanup(agent, cfg);
  }
});

test("startBridge: EEXIST with a live pid kills the fresh child and leaves the file byte-identical", async () => {
  const { agent } = scratch();
  try {
    const pidFile = pidFileOf(agent);
    const killed = [];
    const spawnFn = () => {
      // The other session wins the race after our pre-check saw no file: it writes first.
      mkdirSync(path.dirname(pidFile), { recursive: true });
      writeFileSync(pidFile, "999999", "utf8");
      return { pid: 4321, unref() {} };
    };
    const result = await startBridge({
      dirs: [agent],
      spawnFn,
      isAlive: (pid) => pid === 999999,
      terminate: (pid) => killed.push(pid),
    });
    assert.deepEqual(result, { started: false, pid: 999999 });
    assert.deepEqual(killed, [4321], "the child this session spawned is terminated");
    assert.equal(readFileSync(pidFile, "utf8"), "999999", "the existing pid file is untouched");
  } finally {
    cleanup(agent);
  }
});

test("startBridge: EEXIST with a dead pid is taken over", async () => {
  const { agent } = scratch();
  try {
    const pidFile = pidFileOf(agent);
    const spawnFn = () => {
      mkdirSync(path.dirname(pidFile), { recursive: true });
      writeFileSync(pidFile, "999999", "utf8");
      return { pid: 4321, unref() {} };
    };
    const result = await startBridge({ dirs: [agent], spawnFn, isAlive: () => false });
    assert.deepEqual(result, { started: true, pid: 4321 });
    assert.equal(readFileSync(pidFile, "utf8"), "4321", "the stale pid is replaced");
  } finally {
    cleanup(agent);
  }
});

test("startBridge: any other pid-write error keeps the bridge running and the pid path untouched", async () => {
  const { agent } = scratch();
  try {
    // A directory where the pid file must go makes the write fail with something other than EEXIST.
    mkdirSync(pidFileOf(agent), { recursive: true });
    const spawnFn = () => ({ pid: 4321, unref() {} });
    const result = await startBridge({ dirs: [agent], spawnFn, isAlive: () => false });
    assert.deepEqual(result, { started: true, pid: 4321 });
    assert.equal(statSync(pidFileOf(agent)).isDirectory(), true, "the pid path is left as it was");
  } finally {
    cleanup(agent);
  }
});

test("gentle-telegram.ts: the session load hook calls autostartBridge without awaiting it", () => {
  const source = readFileSync(EXTENSION, "utf8");
  assert.match(source, /pi\.on\(\s*["']session_start["']/, "the extension must register a session_start load hook");
  assert.match(source, /autostartBridge\(/, "the hook must call autostartBridge");
  assert.doesNotMatch(source, /await\s+autostartBridge/, "the load hook must not block session startup on autostart");
});

test("gentle-telegram.ts: the load hook swallows autostart failures", () => {
  const source = readFileSync(EXTENSION, "utf8");
  assert.match(source, /autostartBridge\([\s\S]*?\)\s*\.catch\(/, "the hook must catch autostart's rejection");
});
