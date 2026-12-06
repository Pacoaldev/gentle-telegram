#!/usr/bin/env node
// T4 / S7: the bridge entry point, replacing `node poller.mjs` as the start command.
//
// This machine's gpui build writes no desktop feed, so the poller would never see a blocker. This
// file runs the two halves: the deriver reads the Pi session JSONL history every 4 s and writes or
// removes `<agentDir>/desktop/sessions/<sessionId>.json`, then the poller (./poller.mjs) announces
// and answers those questions exactly as it does when a real writer exists. Same env vars and same
// gitignored config.local.json as the poller; the bot token is never logged.

import { main as runPoller, agentDirs, SCAN_MS } from "./poller.mjs";
import { writeDerivedSnapshots } from "./feed-deriver.mjs";

const dirs = agentDirs(process.env);

async function derive() {
  try {
    const { written, removed } = await writeDerivedSnapshots(dirs);
    if (written.length || removed.length) {
      process.stderr.write(`[feed] ${written.length} pending, ${removed.length} resolved.\n`);
    }
  } catch (error) {
    process.stderr.write(`[feed] deriving failed: ${error?.message ?? error}\n`);
  }
}

// Once before the poller's first scan, so the first announce sees the real blocker, then on the
// same 4 s beat as the feed scan.
await derive();
let timer = setInterval(derive, SCAN_MS);

const stop = () => {
  if (timer) clearInterval(timer);
  timer = null;
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

process.exitCode = await runPoller();
stop();
