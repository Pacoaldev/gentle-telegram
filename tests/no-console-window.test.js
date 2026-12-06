// The gpui bridge spawns native console apps on Windows every few seconds: `curl.exe` (or the
// `powershell.exe` fallback) for each Telegram call, and `node` for the detached poller itself.
// Without `windowsHide: true` each spawn flashes a visible console window, which is the
// "ventanas del terminal abriéndose sin parar" bug (T3). This test pins the option on both
// spawn sites by reading the two source files.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const here = new URL(".", import.meta.url);
const pollerSource = readFileSync(new URL("../gentle-shell-gpui/poller.mjs", here), "utf8");
const extensionSource = readFileSync(new URL("../gentle-shell-gpui/gentle-telegram.ts", here), "utf8");

/** The first object literal passed to the given call, as source text. */
function optionsObject(source, callPattern) {
  const call = source.match(new RegExp(`${callPattern}\\([\\s\\S]*?\\{([\\s\\S]*?)\\}`));
  assert.ok(call, `expected a ${callPattern}(...) call with an options object in the source`);
  return call[1];
}

test("poller.mjs: every execFile spawn hides its console window on Windows", () => {
  const options = optionsObject(pollerSource, "execFile");
  assert.match(options, /windowsHide\s*:\s*true/, `execFile options must set windowsHide: true, got: {${options}}`);
});

test("poller.mjs: the detached poller spawn hides its console window on Windows", () => {
  const options = optionsObject(pollerSource, "spawn");
  assert.match(options, /windowsHide\s*:\s*true/, `spawn options must set windowsHide: true, got: {${options}}`);
});

test("gentle-telegram.ts: start delegates to the shared lifecycle, not its own spawn", () => {
  assert.match(extensionSource, /startBridge\(/, "the extension must reuse the shared start, not build its own spawn options");
  assert.doesNotMatch(extensionSource, /child_process/, "the extension must not spawn the poller itself");
});
