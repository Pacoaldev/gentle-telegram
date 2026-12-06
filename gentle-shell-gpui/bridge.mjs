#!/usr/bin/env node
// T4 / S7 / S8: the bridge entry point: the deriver plus the poller in one process.
//
// Older gpui builds wrote no desktop feed, so the poller would never see a blocker. The deriver
// reads the Pi session JSONL history every 4 s and, for a session the real writer does not cover,
// writes or removes `<agentDir>/desktop/sessions/<sessionId>.json`; the poller (./poller.mjs) then
// announces and answers those questions exactly as it does when a real writer exists. The installed
// Pi build publishes that same path itself (S8), so the deriver never touches a file it did not
// write — when the real writer is present this file is a no-op over the poller. Same env vars and
// same gitignored config.local.json as the poller; the bot token is never logged.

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
