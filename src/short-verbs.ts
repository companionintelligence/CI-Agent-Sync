// `agentctl review` and `agentctl accept`, short names of `spec review` and `spec accept`. They
// run only where every file they read, followed through its links, is in the repository and
// outside .git, and where what accept writes stays in the spec folder or the acceptance folder.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { MISPLACED_WHY, SPEC_CONFIG_FILES, misplaced, staysIn, unreadable } from "./repo-paths.ts";
import { ACCEPTANCE_DIR, acceptanceFile, readAcceptance } from "./spec-acceptance.ts";
import { acceptedFiles, selectSpecs } from "./spec-kit.ts";
import { loadXConfig } from "./spec-literate.ts";
import { lockFilePath } from "./spec-lock.ts";
import { REGISTRY_FILE } from "./spec-registry.ts";
import { lastValue, listValue, parseSpecArgs, report, specCommand } from "./verification.ts";

export type ShortVerb = "review" | "accept";

/** Why a short verb does nothing in `repo`, or undefined when it may run. */
function refusal(repo: string, verb: ShortVerb, only: ReadonlyArray<string>, apply: boolean): string | undefined {
  const settings = unreadable(repo, SPEC_CONFIG_FILES);
  if (settings) return settings.reason;
  const { config } = loadXConfig(repo);
  const lock = lockFilePath(repo, config);
  const ledger = unreadable(repo, [lock, REGISTRY_FILE]);
  if (ledger) return ledger.reason;
  // A frontmatter spec names its files, and so does the record of its acceptance.
  const { specs } = selectSpecs(repo, only);
  for (const spec of specs) {
    const listed = unreadable(repo, [acceptanceFile(spec.id), ...acceptedFiles(repo, spec)]);
    if (listed) return listed.reason;
    const kept = readAcceptance(repo, spec.id);
    const recorded = kept && "record" in kept ? unreadable(repo, Object.keys(kept.record.files)) : undefined;
    if (recorded) return recorded.reason;
  }
  if (verb !== "accept" || !apply) return undefined;
  // The ledger when every spec is accepted, otherwise the record of each one named.
  const writes = only.length === 0 ? [{ folder: config.specDir, file: lock }] : specs.map((spec) => ({ folder: ACCEPTANCE_DIR, file: acceptanceFile(spec.id) }));
  for (const { folder, file } of writes) {
    const why = misplaced(repo, file);
    if (why) return `${file} ${MISPLACED_WHY[why]}`;
    if (!staysIn(repo, folder, file)) return `${file} leads out of ${folder}/`;
  }
  return undefined;
}

/** Run `agentctl review` or `agentctl accept` with the arguments after the verb. */
export async function shortSpecCommand(verb: ShortVerb, args: ReadonlyArray<string>): Promise<number> {
  const parsed = parseSpecArgs(args);
  const repo = resolve(lastValue(parsed, "--repo") || process.cwd());
  // Wrong arguments and a folder that is not there are the long form's to report.
  const refused = parsed.problems.length === 0 && existsSync(repo) ? refusal(repo, verb, listValue(parsed, "--only"), parsed.flags.has("--apply")) : undefined;
  if (refused === undefined) return specCommand([verb, ...args]);
  return report([{ id: verb, status: "error", detail: `${refused}, so nothing was done` }], { json: parsed.flags.has("--json"), title: `Spec ${verb}` });
}
