// The commands added so skills, MCP servers, and Quint bounds can be checked without
// writing, and so a proof stage that this check does not run stays skipped.

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditMcpConfigs } from "./mcp-audit.ts";
import { mcpApply, mcpPlan, serversForBundles } from "./mcp-sync.ts";
import { quintGate } from "./quint-gate.ts";
import { runSpecPipeline } from "./spec-pipeline.ts";
import { ROOT } from "./core.ts";
import { skillsStatus } from "./skills.ts";
import { uncoveredFiles } from "./verification.ts";
import type { SpecEntry } from "./spec-registry.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const entry = (fields: Partial<SpecEntry> & Pick<SpecEntry, "id" | "title" | "kind" | "tool" | "status">): SpecEntry => fields as SpecEntry;

export async function recommendationChecks(): Promise<void> {
  const uncovered = uncoveredFiles(
    [entry({ id: "a", title: "A", kind: "protocol", tool: "quint", status: "planned", covers: ["src/a.ts"] })],
    ["src/a.ts", "src/b.ts", ".agent-configs/specs.toml", "spec/lock.json"],
  );
  assert(uncovered.join() === "src/b.ts", `uncovered files were ${uncovered.join(", ")}`);

  const home = mkdtempSync(join(tmpdir(), "skills-status-"));
  const repo = mkdtempSync(join(tmpdir(), "skills-repo-"));
  try {
    const rows = skillsStatus({ home, repo });
    assert(rows.some((row) => row.scope === "home" && row.status === "missing"), "a missing home skill was not reported");
    assert(rows.some((row) => row.scope === "project" && row.harness === "cursor" && row.status === "missing"), "Cursor was not in the default project links");
    assert(rows.some((row) => row.status === "unverified" && row.harness === "gemini"), "an unverified harness was treated as a default link");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }

  const bundles = {
    core: { servers: ["hub"] },
    development: { extends: ["core"], servers: ["github"] },
    mobile: { servers: ["phone"], high_risk: true },
  };
  const selected = serversForBundles(bundles, ["development"]);
  assert(selected.servers.join() === "hub,github" && selected.unknown.length === 0, `bundles resolved wrong: ${selected.servers.join(",")}`);
  assert(serversForBundles(bundles, ["mobile"]).servers.includes("phone"), "a named high-risk bundle was dropped");

  const mcpHome = mkdtempSync(join(tmpdir(), "mcp-sync-"));
  const claude = join(mcpHome, ".claude.json");
  writeFileSync(claude, `${JSON.stringify({ history: ["keep"], mcpServers: { extra: { command: "nope" } } })}\n`);
  const files = [{ harness: "claude", path: claude, key: "mcpServers" as const }];
  // Assembled here so scripts/scan-credentials.sh does not read this fixture as a key.
  const inline = ["sample", "private", "value"].join("-");
  const servers = { hub: { transport: "http", url: "${HUB}/mcp", auth: { header: "Authorization", format: "Bearer ${HUB_KEY}" }, clients: ["claude"] } };
  try {
    mkdirSync(join(mcpHome, ".codex"));
    writeFileSync(join(mcpHome, ".codex/config.toml"), '[mcp_servers.hub]\nurl = "https://different.invalid/mcp"\nenabled = false\n');
    writeFileSync(claude, JSON.stringify({
      history: ["keep"], mcpServers: { extra: { command: "nope" } },
      projects: { [mcpHome]: { mcpServers: { device: { url: "http://device.invalid/mcp", headers: { Authorization: `Bearer ${inline}` } } } } },
    }));
    writeFileSync(join(mcpHome, ".mcp.json"), '{// JSONC\n"mcpServers":{"hub":{"url":"https://fixture.invalid/mcp",},}}');
    const inventory = auditMcpConfigs({ home: mcpHome, repo: mcpHome, registry: servers, env: { HUB: "https://fixture.invalid" } });
    assert(inventory.some((source) => source.harness === "codex" && source.entries.some((entry) => !entry.enabled && entry.drift === "changed")), "Codex disabled or endpoint drift was missed");
    assert(inventory.some((source) => source.scope === "workspace" && source.entries.some((entry) => entry.drift === "matches")), "workspace JSONC MCP was missed");
    assert(inventory.some((source) => source.scope === "workspace-local" && source.entries.some((entry) => entry.inline_credentials === 1)), "Claude local scope or inline header was missed");
    assert(!JSON.stringify(inventory).includes(inline), "MCP inventory exposed a credential value");
    const plan = mcpPlan({ home: mcpHome, bundles, servers, selected: ["core"], files });
    assert(plan.rows.some((row) => row.server === "hub" && row.status === "missing"), "a selected server was not missing");
    assert(plan.rows.some((row) => row.server === "extra" && row.status === "extra"), "an extra server was not named");
    const dry = mcpApply({ home: mcpHome, bundles, servers, selected: ["core"], apply: false, prune: false, files });
    assert(JSON.parse(readFileSync(claude, "utf8")).history[0] === "keep" && dry.written.length === 0, "a dry run wrote");
    mcpApply({ home: mcpHome, bundles, servers, selected: ["core"], apply: true, prune: false, files });
    const written = JSON.parse(readFileSync(claude, "utf8"));
    assert(written.history[0] === "keep" && written.mcpServers.hub.type === "http" && written.mcpServers.hub.url === "${HUB}/mcp" && written.mcpServers.hub.headers.Authorization === "Bearer ${HUB_KEY}" && written.mcpServers.extra.command === "nope", "apply dropped history, expanded a secret, or removed an extra, or left out the remote type");
  } finally {
    rmSync(mcpHome, { recursive: true, force: true });
  }

  const specRepo = mkdtempSync(join(tmpdir(), "quint-gate-"));
  mkdirSync(join(specRepo, "spec"), { recursive: true });
  writeFileSync(join(specRepo, "spec", "ledger.qnt"), "module ledger {}\n");
  const quintEntry = entry({
    id: "ledger",
    title: "Ledger",
    kind: "state-machine",
    tool: "quint",
    status: "checked",
    gate: "required",
    artefacts: ["spec/ledger.qnt"],
    max_steps: 10,
    seed: "1",
  });
  try {
    const calls: string[][] = [];
    const ok = await quintGate({
      repo: specRepo,
      entries: [quintEntry],
      quint: "quint",
      run: async (args) => {
        calls.push([...args]);
        return { exitCode: 0, stdout: "[ok] done\n", stderr: "" };
      },
    });
    assert(ok.every((check) => check.status === "ok") && calls.length === 3 && calls[1].includes("--max-steps") && calls[1].includes("10") && calls[1].includes("--seed"), `quint gate did not run the three commands: ${JSON.stringify(ok)}`);
    // quint typecheck prints nothing when it passes; quint run and quint verify still need [ok].
    const silent = await quintGate({
      repo: specRepo,
      entries: [quintEntry],
      quint: "quint",
      run: async (args) => ({ exitCode: 0, stdout: args[0] === "typecheck" ? "" : "[ok] No violation found\n", stderr: "" }),
    });
    assert(silent.length === 3 && silent.every((check) => check.status === "ok"), `a typecheck that printed nothing did not pass: ${JSON.stringify(silent)}`);
    const quiet = await quintGate({ repo: specRepo, entries: [quintEntry], quint: "quint", run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    assert(quiet.some((check) => check.id === "quint.ledger.run" && check.status === "error"), `a run that did not print [ok] passed: ${JSON.stringify(quiet)}`);
    // An advisory entry gets the typecheck and the seeded run; verify, which needs Java, runs for a required entry only.
    const advisoryCalls: string[][] = [];
    const light = await quintGate({
      repo: specRepo,
      entries: [{ ...quintEntry, gate: "advisory" }],
      quint: "quint",
      run: async (args) => {
        advisoryCalls.push([...args]);
        return { exitCode: 0, stdout: "[ok]\n", stderr: "" };
      },
    });
    assert(advisoryCalls.map((args) => args[0]).join() === "typecheck,run" && light.find((check) => check.id === "quint.ledger.verify")?.status === "skipped", `an advisory entry ran ${advisoryCalls.map((args) => args[0]).join()}: ${JSON.stringify(light)}`);
    // An advisory entry's failure is reported as a warning, so it does not fail the check.
    const advisory = await quintGate({
      repo: specRepo,
      entries: [{ ...quintEntry, gate: "advisory" }],
      quint: "quint",
      run: async (args) => (args[0] === "run" ? { exitCode: 1, stdout: "violation\n", stderr: "" } : { exitCode: 0, stdout: "[ok]\n", stderr: "" }),
    });
    assert(advisory.some((check) => check.id === "quint.ledger.run" && check.status === "warn") && !advisory.some((check) => check.status === "error"), `an advisory entry's failing run failed the check: ${JSON.stringify(advisory)}`);
    const failed = await quintGate({
      repo: specRepo,
      entries: [quintEntry],
      quint: "quint",
      saveCounterexample: true,
      run: async (args) => (args[0] === "run" ? { exitCode: 1, stdout: "violation token=secret\n", stderr: "" } : { exitCode: 0, stdout: "[ok]\n", stderr: "" }),
    });
    assert(failed.some((check) => check.status === "error" && check.id.endsWith(".run")), "a failing run was accepted");
    assert(readFileSync(join(specRepo, "test/traces/ledger/counterexample.txt"), "utf8").includes("[REDACTED]") || !readFileSync(join(specRepo, "test/traces/ledger/counterexample.txt"), "utf8").includes("token=secret"), "the counterexample kept a token");
    rmSync(join(specRepo, "test/traces/ledger/counterexample.txt"));
    const dropped = await quintGate({
      repo: specRepo,
      entries: [quintEntry],
      quint: "quint",
      run: async () => ({ exitCode: 0, stdout: "[ok]\n", stderr: "" }),
    });
    assert(dropped.some((check) => check.id === "quint.ledger.trace" && check.status === "error"), "a deleted counterexample was not an error");
    const missing = await quintGate({ repo: specRepo, entries: [quintEntry], quint: undefined, run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    assert(missing.some((check) => check.status === "error" && check.detail.includes("not installed")), "a missing quint was not an error on a required entry");

    // A trace folder that is a link is not written through, and a record behind one is not read.
    const outside = mkdtempSync(join(tmpdir(), "quint-gate-outside-"));
    try {
      rmSync(join(specRepo, "test"), { recursive: true, force: true });
      mkdirSync(join(specRepo, "test"));
      symlinkSync(outside, join(specRepo, "test", "traces"));
      const failing = async (args: ReadonlyArray<string>) => (args[0] === "run" ? { exitCode: 1, stdout: "violation\n", stderr: "" } : { exitCode: 0, stdout: "[ok]\n", stderr: "" });
      const linked = await quintGate({ repo: specRepo, entries: [quintEntry], quint: "quint", saveCounterexample: true, run: failing });
      const run = linked.find((check) => check.id === "quint.ledger.run");
      assert(run?.status === "error" && run.detail.includes("the output was not kept: test/traces is a symbolic link"), `a counterexample went through a linked folder: ${JSON.stringify(linked)}`);
      assert(!existsSync(join(outside, "ledger")), "the linked folder's target was written");
      mkdirSync(join(outside, "ledger"));
      writeFileSync(join(outside, "ledger", "required.json"), `${JSON.stringify({ files: ["counterexample.txt"] })}\n`);
      const behind = await quintGate({ repo: specRepo, entries: [quintEntry], quint: "quint", run: async () => ({ exitCode: 0, stdout: "[ok]\n", stderr: "" }) });
      assert(!behind.some((check) => check.id === "quint.ledger.trace"), `a record outside the repository was read: ${JSON.stringify(behind)}`);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    rmSync(specRepo, { recursive: true, force: true });
  }

  const empty = mkdtempSync(join(tmpdir(), "spec-empty-"));
  try {
    const pipeline = await runSpecPipeline(empty);
    for (const stage of ["replay", "proof", "explore"] as const) {
      const found = pipeline.stages.find((item) => item.stage === stage);
      assert(found?.status === "skipped", `${stage} was ${found?.status}, not skipped`);
    }
    const proof = pipeline.stages.find((item) => item.stage === "proof");
    assert(proof?.reason.includes("runs no proof") || proof?.reason.includes("no literate"), `proof reason did not say it was not run: ${proof?.reason}`);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }

  // A link that points at the store is present. Use a fake skill id by symlinking only if the store has one.
  const linkRepo = mkdtempSync(join(tmpdir(), "skill-link-present-"));
  try {
    const rows = skillsStatus({ home: mkdtempSync(join(tmpdir(), "skill-link-home-")), repo: linkRepo });
    const skill = rows.find((row) => row.scope === "project" && row.harness === "claude" && row.status === "missing");
    assert(skill !== undefined, "no Claude project skill to link");
    const dir = join(linkRepo, ".claude/skills");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(ROOT, "skills", skill.skill), join(dir, skill.skill));
    const again = skillsStatus({ home: mkdtempSync(join(tmpdir(), "skill-link-home2-")), repo: linkRepo });
    const linked = again.find((row) => row.scope === "project" && row.harness === "claude" && row.skill === skill.skill);
    assert(linked?.status === "present", `a link to this checkout was ${linked?.status}: ${linked?.detail}`);
  } finally {
    rmSync(linkRepo, { recursive: true, force: true });
  }
}
