// Imported first by each test module that runs a check, so that one run on its own, as an
// agent runs a single module, never writes the user's run log either: unless the caller chose
// a state folder (CI_AGENT_SYNC_STATE), the checks log to a throwaway one, removed on exit.
// src/test.ts sets a fresh folder of its own as well.

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.CI_AGENT_SYNC_STATE) {
  // Only named here: the run log creates the folder when a check first writes to it.
  const dir = join(tmpdir(), `agent-sync-run-state-${process.pid}-${randomBytes(4).toString("hex")}`);
  process.env.CI_AGENT_SYNC_STATE = dir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}
