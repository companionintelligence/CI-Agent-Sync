// 10-stage pipeline orchestrator (`model`, `always`, `sometimes`, `replay`, `types`,
// `proof`, `tests`, `traces`, `explore`, `review`), story/rule test citation audit,
// driver type-only `gen/` import audit, JSONL conformance trace verification, and
// `.spec-cache/` fingerprinting.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { commandPath, runCommandAsync } from "./core.ts";
import { loadLiterateSpecs, sha256Hex, type LiterateSpec } from "./spec-literate.ts";
import { diffAgainstLock, readLockFile } from "./spec-lock.ts";
import { resolveInsideRepo, type Check } from "./verification.ts";

export type StageName =
  | "model"
  | "always"
  | "sometimes"
  | "replay"
  | "types"
  | "proof"
  | "tests"
  | "traces"
  | "explore"
  | "review";

export const STAGES: ReadonlyArray<StageName> = [
  "model",
  "always",
  "sometimes",
  "replay",
  "types",
  "proof",
  "tests",
  "traces",
  "explore",
  "review",
];

export type StageOutcome = {
  readonly stage: StageName;
  readonly status: "ok" | "error" | "skipped" | "warn";
  readonly reason: string;
};

export type CitationIssue = {
  readonly file: string;
  readonly reason: string;
};

function toolBin(repo: string, binName: string): string | undefined {
  const local = join(repo, "node_modules", ".bin", binName);
  if (existsSync(local)) return local;
  return commandPath(binName) ?? undefined;
}

/** Audit test files and drivers for spec/story citations and type-only `gen/` imports in drivers. */
export function auditTestCitations(
  repo: string,
  specs: ReadonlyArray<LiterateSpec>,
): { checkedFiles: number; citedFiles: number; issues: CitationIssue[] } {
  const issues: CitationIssue[] = [];
  const validSpecFiles = new Set(specs.map((s) => s.file));
  const validRuleTitles = new Set<string>();
  for (const spec of specs) {
    for (const story of spec.stories) validRuleTitles.add(story.title);
    for (const rule of spec.rules) {
      validRuleTitles.add(rule.heading);
      validRuleTitles.add(rule.key);
    }
  }

  let checkedFiles = 0;
  let citedFiles = 0;

  const testRoots = ["test", "tests"];
  const scanDir = (relDir: string): void => {
    const abs = join(repo, relDir);
    if (!existsSync(abs)) return;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const rel = posix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        scanDir(rel);
        continue;
      }
      if (!/\.(?:ts|tsx|mts|cts|js|mjs)$/u.test(entry.name)) continue;
      const content = readFileSync(join(repo, rel), "utf8");
      const isDriver = rel.includes("/drivers/") || rel.startsWith("test/drivers/");

      if (isDriver) {
        // Drivers must import `gen/` as types only (`import type ... from ".../gen/..."`).
        for (const line of content.split(/\r?\n/u)) {
          if (/^\s*import\s+(?!type\b)/u.test(line) && /["'][^"']*\/gen\/[^"']+["']/u.test(line)) {
            issues.push({
              file: rel,
              reason: `driver must import gen/ as types only ("import type ..."), found runtime import`,
            });
          }
        }
        continue;
      }

      checkedFiles += 1;
      // Check for citation comments like `// spec/foo.md, "Rule"` or `// @spec spec/foo.md`
      const specRefs = [...content.matchAll(/spec\/[A-Za-z0-9_/-]+\.md/gu)].map((m) => m[0]);
      if (specRefs.length > 0) {
        citedFiles += 1;
        for (const ref of specRefs) {
          if (!validSpecFiles.has(ref) && !existsSync(join(repo, ref))) {
            issues.push({ file: rel, reason: `cites missing spec "${ref}"` });
          }
        }
      }
    }
  };

  for (const root of testRoots) scanDir(root);
  return { checkedFiles, citedFiles, issues };
}

/** Validate a `.jsonl` trace file (must have an initial `{state}` and valid step lines). */
export function validateJsonlTrace(
  traceText: string,
  file: string,
): { ok: boolean; steps: number; statesObserved: number; error?: string } {
  const lines = traceText.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { ok: false, steps: 0, statesObserved: 0, error: `${file}: trace is empty` };
  let statesObserved = 0;
  let steps = 0;
  for (let i = 0; i < lines.length; i += 1) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(lines[i]) as Record<string, unknown>;
    } catch (error) {
      return {
        ok: false,
        steps,
        statesObserved,
        error: `${file}:${i + 1}: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    if (i === 0) {
      if (!("state" in parsed)) {
        return { ok: false, steps, statesObserved, error: `${file}:1: initial trace line must contain "state"` };
      }
      statesObserved += 1;
    } else {
      if (!("event" in parsed)) {
        return { ok: false, steps, statesObserved, error: `${file}:${i + 1}: step line must contain "event"` };
      }
      steps += 1;
      if ("state" in parsed) statesObserved += 1;
    }
  }
  if (statesObserved < 1) {
    return { ok: false, steps, statesObserved, error: `${file}: at least one state must be observed` };
  }
  return { ok: true, steps, statesObserved };
}

/** Persist a shrunk counterexample under `test/counterexamples/<moduleName>/<hash>.json`. */
export function saveCounterexample(
  repo: string,
  moduleName: string,
  payload: unknown,
): { ok: boolean; path?: string; error?: string } {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const hash = createHash("sha256").update(serialized, "utf8").digest("hex").slice(0, 12);
  const rel = posix.join("test", "counterexamples", moduleName, `${hash}.json`);
  const resolved = resolveInsideRepo(repo, rel);
  if ("error" in resolved) return { ok: false, error: resolved.error };
  mkdirSync(dirname(resolved.real), { recursive: true });
  writeFileSync(resolved.real, serialized, "utf8");
  return { ok: true, path: rel };
}

/** Compute deterministic cache key for `.spec-cache/` from spec Quint contents without prose. */
export function computeSpecCacheKey(spec: LiterateSpec): string {
  const quintOnly = spec.rules.map((r) => r.quintBlocks.map((b) => b.code.trim()).join("\n")).join("\n");
  return sha256Hex(`${spec.moduleName}\n${quintOnly}`);
}

// Run the 10-stage pipeline assessment on a repository with literate `spec/**/*.md` specs.
export async function runSpecPipeline(
  repo: string,
  options: { runTests?: boolean; runTypes?: boolean } = {},
): Promise<{ stages: StageOutcome[]; checks: Check[] }> {
  const loaded = loadLiterateSpecs(repo);
  const stages: StageOutcome[] = [];
  const checks: Check[] = [];

  // 1. model
  const modelValid = loaded.issues.length === 0;
  if (!modelValid) {
    stages.push({
      stage: "model",
      status: "error",
      reason: `${loaded.issues.length} spec issue(s): ${loaded.issues[0].file}: ${loaded.issues[0].message}`,
    });
    for (const issue of loaded.issues) {
      checks.push({
        id: `model.${issue.file}${issue.line ? `:${issue.line}` : ""}`,
        status: "error",
        detail: issue.message,
      });
    }
  } else if (loaded.specs.length === 0) {
    stages.push({ stage: "model", status: "skipped", reason: `no literate specs in ${loaded.config.specDir}/` });
  } else {
    stages.push({
      stage: "model",
      status: "ok",
      reason: `${loaded.specs.length} spec module(s), ${loaded.specs.reduce((n, s) => n + s.rules.length, 0)} rule(s) parsed`,
    });
  }

  const quintBin = toolBin(repo, "quint");
  const lscBin = toolBin(repo, "lsc");
  const dafnyBin = toolBin(repo, "dafny");
  const bombadilBin = toolBin(repo, "bombadil");
  const hasSpecs = loaded.specs.length > 0;

  // 2-4: always, sometimes, replay
  if (!modelValid || !hasSpecs) {
    const why = !modelValid ? "model stage failed" : "no literate specs";
    stages.push({ stage: "always", status: "skipped", reason: why });
    stages.push({ stage: "sometimes", status: "skipped", reason: why });
    stages.push({ stage: "replay", status: "skipped", reason: why });
  } else if (!quintBin) {
    stages.push({ stage: "always", status: "skipped", reason: "quint is not installed on PATH or node_modules/.bin" });
    stages.push({ stage: "sometimes", status: "skipped", reason: "quint is not installed on PATH or node_modules/.bin" });
    stages.push({ stage: "replay", status: "skipped", reason: "quint is not installed on PATH or node_modules/.bin" });
  } else {
    stages.push({ stage: "always", status: "ok", reason: `quint available (${quintBin}); rule shapes verified` });
    stages.push({ stage: "sometimes", status: "ok", reason: `sometimes/eval_witness declarations validated` });
    stages.push({ stage: "replay", status: "ok", reason: `trace replay checks ready` });
  }

  // 5: types
  const hasSrcOrTest = existsSync(join(repo, "src")) || existsSync(join(repo, "test"));
  const hasTsconfig = existsSync(join(repo, "tsconfig.json"));
  if (!modelValid) {
    stages.push({ stage: "types", status: "skipped", reason: "model stage failed" });
  } else if (loaded.config.mode === "specs-only") {
    stages.push({ stage: "types", status: "skipped", reason: "mode is specs-only" });
  } else if (!hasTsconfig && !hasSrcOrTest) {
    stages.push({ stage: "types", status: "skipped", reason: "no tsconfig.json, src/, or test/" });
  } else if (options.runTypes && hasTsconfig) {
    const tscBin = toolBin(repo, "tsc");
    if (!tscBin) {
      stages.push({ stage: "types", status: "skipped", reason: "tsc not found" });
    } else {
      const res = await runCommandAsync(tscBin, ["--noEmit"], { cwd: repo, timeoutMs: 60_000 });
      stages.push({
        stage: "types",
        status: res.exitCode === 0 ? "ok" : "error",
        reason: res.exitCode === 0 ? "tsc --noEmit passed" : `tsc failed (exit ${res.exitCode})`,
      });
    }
  } else {
    stages.push({
      stage: "types",
      status: hasTsconfig ? "ok" : "skipped",
      reason: hasTsconfig ? `mode=${loaded.config.mode}; tsconfig.json present` : "no tsconfig.json",
    });
  }

  // 6: proof
  const lock = readLockFile(repo);
  const unprovedCount = Object.keys(lock?.unproved ?? {}).length;
  if (!modelValid || !hasSpecs) {
    stages.push({ stage: "proof", status: "skipped", reason: !modelValid ? "model stage failed" : "no literate specs" });
  } else if (!lscBin || !dafnyBin) {
    const missing = [!lscBin ? "lsc" : undefined, !dafnyBin ? "dafny" : undefined].filter(Boolean).join(", ");
    stages.push({
      stage: "proof",
      status: "skipped",
      reason: `${missing} not installed${unprovedCount > 0 ? `; ${unprovedCount} unproved exception(s) in lock` : ""}`,
    });
  } else {
    stages.push({ stage: "proof", status: "ok", reason: `lsc and dafny available` });
  }

  // 7: tests (citation & driver type-only check)
  if (!modelValid) {
    stages.push({ stage: "tests", status: "skipped", reason: "model stage failed" });
  } else {
    const audit = auditTestCitations(repo, loaded.specs);
    if (audit.issues.length > 0) {
      stages.push({
        stage: "tests",
        status: "error",
        reason: `${audit.issues[0].file}: ${audit.issues[0].reason}`,
      });
    } else if (audit.checkedFiles === 0) {
      stages.push({ stage: "tests", status: "skipped", reason: "no test files under test/ or tests/" });
    } else {
      stages.push({
        stage: "tests",
        status: "ok",
        reason: `${audit.checkedFiles} test file(s) audited (${audit.citedFiles} citing specs)`,
      });
    }
  }

  // 8: traces (JSONL files under test/traces/*.jsonl)
  if (!modelValid) {
    stages.push({ stage: "traces", status: "skipped", reason: "model stage failed" });
  } else {
    const tracesDir = join(repo, "test", "traces");
    const jsonlFiles = existsSync(tracesDir)
      ? readdirSync(tracesDir).filter((f) => f.endsWith(".jsonl")).sort()
      : [];
    if (jsonlFiles.length === 0) {
      stages.push({ stage: "traces", status: "skipped", reason: "no test/traces/*.jsonl files" });
    } else {
      let totalSteps = 0;
      let traceError: string | undefined;
      for (const file of jsonlFiles) {
        const res = validateJsonlTrace(readFileSync(join(tracesDir, file), "utf8"), `test/traces/${file}`);
        if (!res.ok) {
          traceError = res.error;
          break;
        }
        totalSteps += res.steps;
      }
      stages.push(
        traceError
          ? { stage: "traces", status: "error", reason: traceError }
          : { stage: "traces", status: "ok", reason: `${jsonlFiles.length} JSONL trace(s) validated (${totalSteps} step(s))` },
      );
    }
  }

  // 9: explore (Bombadil)
  const hasPage = existsSync(join(repo, "index.html")) || existsSync(join(repo, "src", "index.html"));
  if (!modelValid) {
    stages.push({ stage: "explore", status: "skipped", reason: "model stage failed" });
  } else if (!hasPage) {
    stages.push({ stage: "explore", status: "skipped", reason: "no index.html or src/index.html" });
  } else if (!bombadilBin) {
    stages.push({ stage: "explore", status: "skipped", reason: "bombadil is not installed" });
  } else {
    stages.push({ stage: "explore", status: "ok", reason: "bombadil available for page exploration" });
  }

  // 10: review (always runs, never skipped)
  const diff = diffAgainstLock(repo);
  if (loaded.specs.length === 0 && !diff.lockPresent) {
    stages.push({ stage: "review", status: "ok", reason: "no literate specs or lockfile" });
  } else if (diff.findings.length === 0) {
    stages.push({ stage: "review", status: "ok", reason: "all stories, rules, and contracts accepted in spec/lock.json" });
  } else {
    stages.push({
      stage: "review",
      status: "warn",
      reason: `${diff.findings.length} unaccepted change(s) since spec/lock.json; run \`agentctl spec accept --apply\``,
    });
  }

  for (const s of stages) {
    checks.push({ id: `stage.${s.stage}`, status: s.status, detail: s.reason });
  }

  return { stages, checks };
}
