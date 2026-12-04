// What a check looked at, as 16 hex characters: the spec config as loaded (so a setting in
// x.json or package.json counts), every Markdown file the literate loader reads under the spec
// folder, one that does not load included, and the check registry. The run log keeps the value
// a check started from; a repository whose value differs since is stale (src/repo-status.ts).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findLiterateSpecFiles, loadXConfig } from "./spec-literate.ts";
import { REGISTRY_FILE } from "./spec-registry.ts";

export function specFingerprint(repo: string): string {
  const { config } = loadXConfig(repo);
  const hash = createHash("sha256").update(`config\0${JSON.stringify(config)}\0`);
  for (const file of [...findLiterateSpecFiles(repo, config), REGISTRY_FILE]) {
    let content: Buffer | string;
    try {
      content = readFileSync(join(repo, file));
    } catch {
      content = "(not read)";
    }
    hash.update(`${file}\0`).update(content).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}
