// What a check looked at, as 16 hex characters: the spec config as loaded (so a setting in
// x.json or package.json counts), every Markdown file the literate loader reads under the spec
// folder, one that does not load included, and the check registry. The run log keeps the value
// a check started from; a repository whose value differs since is stale (src/repo-status.ts).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SPEC_CONFIG_FILES, unreadable } from "./repo-paths.ts";
import { findLiterateSpecFiles, loadXConfig } from "./spec-literate.ts";
import { REGISTRY_FILE } from "./spec-registry.ts";

export function specFingerprint(repo: string): string {
  // Nothing here is opened through a link that leads out of the repository or into .git.
  const settings = unreadable(repo, SPEC_CONFIG_FILES);
  const config = settings ? undefined : loadXConfig(repo).config;
  const hash = createHash("sha256").update(`config\0${config ? JSON.stringify(config) : settings!.reason}\0`);
  for (const file of [...(config ? findLiterateSpecFiles(repo, config) : []), REGISTRY_FILE]) {
    let content: Buffer | string = "(not read)";
    try {
      if (!unreadable(repo, [file])) content = readFileSync(join(repo, file));
    } catch {
      // Not there, or not to be read.
    }
    hash.update(`${file}\0`).update(content).update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}
