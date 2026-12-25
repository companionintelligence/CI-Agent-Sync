import "./run-state.test.ts";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import { TOKEN_HEADER, docsPath, refusal, type Boundary } from "./atlas-web.ts";
import { HOME, ROOT, commandPath, fileExists, readText, redactSecrets, runCommand, runCommandAsync, safeChildPath, safeDetail } from "./core.ts";
import * as Effect from "effect/Effect";
import * as doorCore from "./fixtures/spec-kit/gen/door.ts";
import { make as makeDoor, type Door as DoorService } from "./fixtures/spec-kit/gen/door.effect.ts";
import { core as doorAdapter, replay as replayDoor, replayAsync as replayDoorAsync, type Adapter as DoorAdapter, type AsyncAdapter as DoorAsyncAdapter } from "./fixtures/spec-kit/gen/door.replay.ts";
import * as jobsCore from "./fixtures/spec-kit/gen/jobs.ts";
import { replay as replayJobs, type Adapter as JobsAdapter } from "./fixtures/spec-kit/gen/jobs.replay.ts";
import { ACTION_TAKEN, ItfError, NONDET_PICKS, decodeItfValue, itfAction, itfPicks, parseItfTrace, type ItfValue } from "./itf.ts";
import { classifyNanoKvmMcp, classifyProduct, envName, loadKvmTargets, mcpSnippet, nanoKvmKeyEnv, rowStatus } from "./kvm.ts";
import { RENDER_MARKER, protectedOutputReason, renderArtifacts } from "./operations.ts";
import { childWithin } from "./path-containment.ts";
import { summarizeTailscaleStatus } from "./platform.ts";
import { credentialScanChecks } from "./credential-scan.test.ts";
import { recoveryChecks } from "./backups.test.ts";
import { consoleRecoveryChecks } from "./console-recovery.test.ts";
import { endpointUrlChecks } from "./endpoint-urls.test.ts";
import { installedBuildChecks } from "./installed-build.test.ts";
import { changeChecks } from "./change.test.ts";
import { redactConfigChecks } from "./redact-config.test.ts";
import { consoleSpecChecks } from "./console-spec.test.ts";
import { dafnyChecks } from "./dafny.test.ts";
import { findDafny } from "./dafny.ts";
import { specLiterateChecks } from "./spec-literate.test.ts";
import { storeCommandChecks } from "./store-commands.test.ts";
import { skillLinkChecks } from "./skill-links.test.ts";
import { phoneToolChecks } from "./phone-tools.test.ts";
import { setupWizardChecks } from "./setup-wizard.test.ts";
import { toolchainSetupChecks } from "./toolchain-setup.test.ts";
import { skillsApplyChecks } from "./skills-apply.test.ts";
import { recommendationChecks } from "./recommendations.test.ts";
import { contrastGateChecks } from "./contrast.test.ts";
import { docsCheckChecks } from "./docs-check.test.ts";
import { lineDiffChecks } from "./line-diff.test.ts";
import { repoStatusChecks } from "./repo-status.test.ts";
import { repoAccessChecks } from "./repo-access.test.ts";
import { specRuleEditChecks } from "./spec-rule-edit.test.ts";
import { reviewDiffChecks } from "./spec-review-diff.test.ts";
import { prototypeChecks } from "./prototypes.test.ts";
import { specConsoleRouteChecks } from "./spec-console-routes.test.ts";
import { specConsoleViewChecks } from "./spec-console-views.test.ts";
import { liveChecks } from "./live.test.ts";
import { worktreeChecks } from "./worktrees.test.ts";
import { specSimulateChecks } from "./spec-simulate.test.ts";
import { managedFileChecks } from "./managed-files.test.ts";
import { ciTemplateChecks } from "./ci-template.test.ts";
import { blueprintChecks } from "./blueprints.test.ts";
import { consoleShellChecks } from "./console-shell.test.ts";
import { hubModeChecks } from "./hub-mode.test.ts";
import { skillPackChecks } from "./skill-pack.test.ts";
import { parseQuintJson, resolveQuint, sha256, type ModelIr } from "./quint-ir.ts";
import { formatSpecIssue, loadSpecs, parseSpecMarkdown } from "./spec-format.ts";
import { ITF_TEMPLATE, SPEC_GEN_VERSION, generate, itfTemplate } from "./spec-gen.ts";
import { INDEX_BEGIN, INDEX_END, REPORT_ENV, acceptChecks, alwaysChecks, dafnySummary, genChecks, generateSpecs, indexChecks, modelChecks, proofChecks, quintExecution, quintResultLine, quintTraceStats, reviewChecks, sometimesChecks, specSources, storiesChecks, tlcCounterexample, tlcStats, traceExcerpt, tracesChecks, tracesFreshnessChecks, type IrProvider } from "./spec-kit.ts";
import { entry, specRegistryChecks } from "./spec-registry.test.ts";
import { SPEC_GATES, SPEC_KINDS, SPEC_STATUSES, SPEC_TOOLS, parseRegistry, type SpecEntry } from "./spec-registry.ts";
import { POLICY_FILE, TOOLCHAINS_FILE, displayPath, hideHome, probeToolchain, readProbeVersion, resolveProbeCommand, type Toolchain } from "./toolchains.ts";
import { verificationChecks } from "./validate.ts";
import {
  BLOCK_BEGIN,
  BLOCK_END,
  applyBlock,
  blockChecks,
  checkEntries,
  entriesTouchedBy,
  initRegistry,
  matchesPattern,
  parseSpecArgs,
  probeDirs,
  renderSpecBlock,
  resolveInsideRepo,
  validateChecks,
  type Check,
} from "./verification.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function kvmChecks(): void {
  // MCP classification follows the HTTP status of /api/mcp on NanoKVM firmware.
  assert(classifyNanoKvmMcp(401) === "enabled_auth_required", "401 from /api/mcp must mean MCP is on and keyed");
  assert(classifyNanoKvmMcp(200) === "enabled_unauthenticated", "200 without a key must be flagged, not treated as safe");
  assert(classifyNanoKvmMcp(403) === "disabled_or_blocked", "403 must not look like an enabled MCP");
  assert(classifyNanoKvmMcp(404) === "not_in_firmware", "404 must point at firmware, not at a keyed MCP");
  assert(classifyNanoKvmMcp(null) === "not_reachable" && classifyNanoKvmMcp(500) === "unexpected", "unknown answers must not be guessed");
  // Product detection: the NanoKVM title wins, PiKVM is recognised by its login redirect or API auth.
  assert(classifyProduct({ rootStatus: 200, rootTitle: "NanoKVM" }) === "nanokvm", "NanoKVM title not recognised");
  assert(classifyProduct({ rootStatus: 302, redirectsToLogin: true }) === "pikvm", "PiKVM login redirect not recognised");
  assert(classifyProduct({ rootStatus: 200, apiInfoStatus: 401 }) === "pikvm", "PiKVM API 401 not recognised");
  assert(classifyProduct({ rootStatus: null }) === "unreachable", "a silent device must not be reported as a product");
  // Status: excluded or unreachable devices are never reported as ready.
  assert(rowStatus({ enabled: true, product: "nanokvm", mcp: "enabled_auth_required", model: "nanokvm" }).status === "ok", "keyed NanoKVM MCP should be ok");
  assert(rowStatus({ enabled: true, product: "nanokvm", mcp: "enabled_unauthenticated", model: "nanokvm" }).status === "warn", "open MCP must warn");
  assert(rowStatus({ enabled: true, product: "nanokvm", mcp: "disabled_or_blocked", model: "nanokvm" }).status === "warn", "disabled MCP must warn");
  assert(rowStatus({ enabled: false, product: "unreachable", mcp: "not_reachable", model: "nanokvm" }).status === "skipped", "disabled targets must be skipped");
  assert(envName("core-14-kvm") === "CORE_14_KVM" && nanoKvmKeyEnv("core-14-kvm") === "NANOKVM_CORE_14_KVM_API_KEY", "env naming drifted");

  // Every probed NanoKVM that may be driven has a 1Password env line, and nothing excluded does.
  const targets = loadKvmTargets().targets;
  const envFile = readText("integrations/kvm/op.env.example");
  for (const [name, spec] of Object.entries(targets)) {
    assert(["nanokvm", "pikvm"].includes(spec.model), `${name} has an unknown model`);
    if (spec.model === "nanokvm" && !spec.excluded_from_mcp) assert(envFile.includes(`${nanoKvmKeyEnv(name)}=op://Agent Configs/agent-configs-kvm-${name}/credential`), `${name} has no 1Password key line`);
    if (spec.excluded_from_mcp) assert(!envFile.includes(nanoKvmKeyEnv(name)), `${name} is excluded from MCP but has a key line`);
  }
  const snippet = mcpSnippet("core-14-kvm", targets["core-14-kvm"], "https");
  assert(snippet.includes("${NANOKVM_CORE_14_KVM_API_KEY}") && snippet.includes("https://core-14-kvm/api/mcp"), "MCP snippet must use an env placeholder and the device endpoint");
  assert(!/Bearer\s+[A-Za-z0-9]{12,}/.test(snippet), "MCP snippet must never contain a literal key");

  // Operator decisions from the fleet roster stay enforced in the sync targets.
  const fleetTargets = readText("integrations/fleet/targets.yaml");
  assert(!/^\s{2}ci-core:/m.test(fleetTargets), "removed fleet target must stay removed");
}

function itfChecks(): void {
  // A hand-written trace shaped like `quint run --mbt --out-itf` output, vars listed twice included.
  const text = readText("src/fixtures/itf/traffic-light.itf.json");
  const trace = parseItfTrace(text);
  assert(isDeepStrictEqual(trace.vars, ["light", "ticks", "seen", "visits", "last", ACTION_TAKEN, NONDET_PICKS]), "ITF vars were not deduplicated in order");
  assert(trace.states.length === 3 && trace.meta.format === "ITF", "ITF states or #meta were lost");
  const [first, second, third] = trace.states;
  assert(second.ticks === 2n && third.ticks === 9007199254740993n, "#bigint did not decode to an exact bigint");
  assert(third.seen instanceof Set && isDeepStrictEqual(third.seen, new Set(["Green", "Red", "Yellow"])), "#set did not decode to a Set");
  assert(third.visits instanceof Map && (third.visits as Map<ItfValue, ItfValue>).get("Green") === 1n && isDeepStrictEqual(first.visits, new Map()), "#map did not decode to a Map");
  assert(isDeepStrictEqual(second.last, [1n, "step"]), "#tup did not decode to an array");
  assert(isDeepStrictEqual(second.light, { tag: "Green", value: [] }), "a variant did not stay a { tag, value } record");
  assert(itfAction(first) === "init" && itfAction(second) === "step", "itfAction did not read mbt::actionTaken");
  assert(isDeepStrictEqual(itfPicks(second), { next: "Green", wait: 2n }), "itfPicks did not unwrap Some");
  assert(isDeepStrictEqual(itfPicks(third), { next: "Yellow", wait: undefined }), "itfPicks did not turn None into undefined");
  assert(isDeepStrictEqual(parseItfTrace(JSON.parse(text)), trace), "a parsed object and its JSON text decode differently");
  const rejects = (input: unknown, fragment: string): boolean => {
    try {
      decodeItfValue(input);
      return false;
    } catch (error) {
      return error instanceof ItfError && error.message.includes(fragment);
    }
  };
  assert(rejects({ "#unserializable": "fn" }, "unserializable"), "#unserializable was not an error");
  assert(rejects({ a: { "#set": [1, { "#unserializable": "x" }] } }, "$.a.#set[1]"), "an ITF error lost its path");
  assert(rejects({ "#bigint": "12x" }, "#bigint"), "a malformed #bigint was accepted");
  assert(rejects({ "#weird": 1 }, "unknown ITF key"), "an unknown # key was accepted");
  assert(rejects(1.5, "not an integer"), "a fraction was accepted as an ITF value");
  assert(rejects(null, "null"), "null was accepted as an ITF value");
  let missingVar = false;
  try {
    parseItfTrace({ vars: ["x"], states: [{}] });
  } catch (error) {
    missingVar = error instanceof ItfError && error.message.includes("missing variable x");
  }
  assert(missingVar, "a state without a declared variable was accepted");
}

// A throwaway directory for a test, removed afterwards whatever happens.
async function withTempDir(prefix: string, run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `agent-sync-${prefix}-`));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A PATH that holds node and nothing else, so a test can hide Quint, Java and lsc however
 * they were installed: npm -g and version managers put their bins next to the node binary.
 */
let bareBinDir: string | undefined;
function bareBin(): string {
  if (bareBinDir === undefined) {
    bareBinDir = mkdtempSync(join(tmpdir(), "agent-sync-bare-bin-"));
    symlinkSync(process.execPath, join(bareBinDir, process.platform === "win32" ? "node.exe" : "node"));
  }
  return bareBinDir;
}

function writeRepoFile(repo: string, path: string, text: string): void {
  mkdirSync(join(repo, path, ".."), { recursive: true });
  writeFileSync(join(repo, path), text);
}

const javaPattern = 'version "(\\d+(?:\\.\\d+)*)';
const fakeToolchain = (fields: Partial<Toolchain> & Pick<Toolchain, "id">): Toolchain => ({ name: fields.id, kind: "tool", ring: "trial", provides: [], prerequisites: [], environment: [], ...fields });
const nodeToolchain = fakeToolchain({ id: "node", kind: "runtime", ring: "adopt", minimum: "22.6.0", probe: { kind: "command", commands: [process.execPath], args: ["--version"], stream: "stdout", pattern: "^v(\\d+\\.\\d+\\.\\d+)" } });
const missingToolchain = fakeToolchain({ id: "missing-tool", version: "1.0.0", probe: { kind: "command", commands: ["agent-sync-no-such-tool"], args: ["--version"], stream: "both", pattern: "(\\d+\\.\\d+\\.\\d+)" } });

async function probeChecks(): Promise<void> {
  const stderrOnly = { stdout: "", stderr: 'openjdk version "21.0.13" 2025-10-21\nOpenJDK Runtime Environment (build 21.0.13+11)\n' };
  assert(readProbeVersion(stderrOnly, "stderr", javaPattern) === "21.0.13", "a version on stderr was not read");
  assert(readProbeVersion(stderrOnly, "stdout", javaPattern) === undefined, "stdout-only probing read stderr");
  assert(readProbeVersion(stderrOnly, "both", javaPattern) === "21.0.13", "a both-stream probe missed stderr");
  const java = (minimum: string, stream: "stdout" | "stderr") => fakeToolchain({ id: "java", kind: "runtime", minimum, probe: { kind: "command", commands: [process.execPath], args: ["-e", "process.stderr.write('openjdk version \"21.0.13\" 2025-10-21\\n')"], stream, pattern: javaPattern } });
  const ok = await probeToolchain(java("21", "stderr"), { repo: ROOT });
  assert(ok.status === "ok" && ok.usable && ok.version === "21.0.13", `a stderr probe failed: ${ok.detail}`);
  const old = await probeToolchain(java("22", "stderr"), { repo: ROOT });
  assert(old.status === "warn" && old.usable && old.detail.includes("needs 22 or later"), `a version below the minimum was not a warning: ${old.detail}`);
  const wrongStream = await probeToolchain(java("21", "stdout"), { repo: ROOT });
  assert(wrongStream.status === "warn" && !wrongStream.usable, "a probe of the wrong stream claimed a version");
  const missing = await probeToolchain(missingToolchain, { repo: ROOT });
  assert(missing.status === "not-installed" && !missing.usable, "a missing command was not reported as not installed");
  const hung = await probeToolchain(fakeToolchain({ id: "slow", version: "1.0.0", probe: { kind: "command", commands: [process.execPath], args: ["-e", "setTimeout(() => {}, 5000)"], stream: "stdout", pattern: "(\\d+)" } }), { repo: ROOT, timeoutMs: 200 });
  assert(hung.status === "warn" && !hung.usable && hung.detail.includes("timed out"), "a hung probe did not time out");
  assert(displayPath("/home/someone/.local/bin/node", "/home/someone") === "~/.local/bin/node" && displayPath("/home/someoneelse/x", "/home/someone") === "/home/someoneelse/x", "a report path kept the home directory");
  assert(hideHome("at /home/someone/repo/x.ts:1 and /home/someone/y", "/home/someone") === "at ~/repo/x.ts:1 and ~/y", "check output kept the home directory");
  const held = await probeToolchain(fakeToolchain({ id: "held", ring: "hold", version: "0.0.1" }), { repo: ROOT });
  assert(held.status === "info" && !held.usable, "a held tool was probed");
  await withTempDir("probe", async (repo) => {
    writeRepoFile(repo, "node_modules/fake-lib/package.json", JSON.stringify({ name: "fake-lib", version: "1.2.3" }));
    const pinned = await probeToolchain(fakeToolchain({ id: "fake-lib", kind: "library", version: "1.2.3", probe: { kind: "package", package: "fake-lib" } }), { repo });
    const other = await probeToolchain(fakeToolchain({ id: "fake-lib", kind: "library", version: "1.2.4", probe: { kind: "package", package: "fake-lib" } }), { repo });
    assert(pinned.status === "ok" && other.status === "warn" && other.usable, "a package probe misjudged the pinned version");
  });
  await withTempDir("probe-pnp", async (repo) => {
    writeRepoFile(repo, ".pnp.cjs", "// Yarn Plug'n'Play loader\n");
    const pnp = await probeToolchain(fakeToolchain({ id: "fake-lib", kind: "library", version: "1.2.3", probe: { kind: "package", package: "fake-lib" } }), { repo });
    assert(pnp.status === "not-installed" && !pnp.usable && pnp.detail.includes("Plug'n'Play"), `a Plug'n'Play repository was not named as the reason: ${pnp.detail}`);
  });
}

/**
 * Run `task` and count the child processes it starts. The node:child_process exports are
 * wrapped and synced into the ESM bindings, so the spawn that core.ts imports is counted.
 */
async function countChildProcesses<T>(task: () => Promise<T>): Promise<{ result: T; started: number }> {
  const childProcess = createRequire(import.meta.url)("node:child_process");
  const originals = new Map(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"].map((name) => [name, childProcess[name]]));
  let started = 0;
  for (const [name, original] of originals) {
    childProcess[name] = (...args: unknown[]) => {
      started += 1;
      return original(...args);
    };
  }
  syncBuiltinESMExports();
  try {
    const result = await task();
    return { result, started };
  } finally {
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  }
}

// A monorepo keeps a tool in a workspace package, so probes look in node_modules from the
// entry's own directories up to the repository root, and never above it or through a
// symlink out of it. A package probe runs nothing.
async function workspaceProbeChecks(): Promise<void> {
  await withTempDir("probe-workspace", async (dir) => {
    const repo = join(dir, "repo");
    writeRepoFile(repo, "apps/web/node_modules/fake-ui/package.json", JSON.stringify({ name: "fake-ui", version: "2.0.0", bin: { "fake-ui": "cli.js" } }));
    writeRepoFile(repo, "apps/web/node_modules/fake-ui/cli.js", "require('node:fs').writeFileSync(__dirname + '/ran', '');\n");
    writeRepoFile(repo, "apps/web/src/Button.stories.tsx", "export {};\n");
    writeRepoFile(repo, "packages/ui/src/index.ts", "export {};\n");
    writeRepoFile(repo, "spec/a.txt", "x\n");
    // The same package outside the repository: above its root, and behind a symlink in it.
    writeRepoFile(dir, "node_modules/fake-ui/package.json", JSON.stringify({ name: "fake-ui", version: "2.0.0" }));
    writeRepoFile(dir, "elsewhere/node_modules/fake-ui/package.json", JSON.stringify({ name: "fake-ui", version: "2.0.0" }));
    writeRepoFile(dir, "elsewhere/src/x.ts", "export {};\n");
    symlinkSync(join(dir, "elsewhere"), join(repo, "apps", "linked"));
    const root = realpathSync(repo);
    const names = (dirs: string[]) => dirs.map((path) => relative(root, path).split(sep).join("/"));

    const fromArtefact = probeDirs(repo, { artefacts: ["apps/web/src/Button.stories.tsx"] });
    assert(isDeepStrictEqual(names(fromArtefact), ["apps/web/src", "apps/web", "apps", ""]), `an artefact's directories were wrong: ${names(fromArtefact).join(", ")}`);
    const ordered = probeDirs(repo, { workdir: "apps/web", artefacts: ["spec/a.txt"], covers: ["packages/ui/src/**", "**/*.ts", "missing/dir/x.ts"] });
    assert(isDeepStrictEqual(names(ordered), ["apps/web", "apps", "spec", "packages/ui/src", "packages/ui", "packages", ""]), `the workdir, artefact and covers directories were wrong: ${names(ordered).join(", ")}`);
    const linked = probeDirs(repo, { artefacts: ["apps/linked/src/x.ts"], covers: ["apps/linked/**"] });
    assert(isDeepStrictEqual(names(linked), ["apps", ""]), `a symlink out of the repository was searched: ${names(linked).join(", ")}`);

    const fakeUi = fakeToolchain({ id: "fake-ui", version: "2.0.0", provides: ["storybook"], probe: { kind: "package", package: "fake-ui" } });
    const found = await countChildProcesses(() => probeToolchain(fakeUi, { repo, dirs: fromArtefact }));
    assert(found.result.status === "ok" && found.result.usable && found.result.detail.includes("apps/web/node_modules/fake-ui"), `a package in a workspace was not found from an artefact path: ${found.result.detail}`);
    assert(found.started === 0 && !existsSync(join(repo, "apps/web/node_modules/fake-ui/ran")), `a package probe ran something (${found.started} child processes)`);
    const control = await countChildProcesses(() => probeToolchain(nodeToolchain, { repo }));
    assert(control.result.usable && control.started > 0, "the child process count missed a command probe, so it proves nothing");
    const atRoot = await probeToolchain(fakeUi, { repo });
    assert(atRoot.status === "not-installed" && !atRoot.usable && atRoot.detail.includes("no node_modules/fake-ui in the repository root"), `a package above the repository root was found: ${atRoot.detail}`);

    const common = { kind: "component", tool: "storybook", status: "checked", gate: "required", requires: ["fake-ui"], check: [process.execPath, "-e", "0"] };
    writeRepoFile(repo, ".agent-configs/specs.toml", 'version = 1\nrepo = "workspace-test"\n\n'
      + entry({ id: "web", title: "Web", ...common, artefacts: ["apps/web/src/Button.stories.tsx"] })
      + entry({ id: "root", title: "Root", ...common, artefacts: ["spec/a.txt"] })
      + entry({ id: "linked", title: "Linked", ...common, artefacts: ["apps/linked/src/x.ts"], covers: ["apps/linked/**"] }));
    const { checks } = await checkEntries({ repo, toolchains: [fakeUi] });
    const byId = new Map(checks.map((check) => [check.id, check]));
    assert(byId.get("spec.web")?.status === "ok", `an entry did not find its tool in its workspace package: ${byId.get("spec.web")?.detail}`);
    assert(byId.get("spec.root")?.status === "error" && String(byId.get("spec.root")?.detail).includes("no node_modules/fake-ui in spec or the repository root"), `a tool outside the repository was found: ${byId.get("spec.root")?.detail}`);
    assert(byId.get("spec.linked")?.status === "error" && String(byId.get("spec.linked")?.detail).includes("no node_modules/fake-ui in apps or the repository root"), `a tool behind a symlink out of the repository was found: ${byId.get("spec.linked")?.detail}`);

    // The node_modules/.bin lookup follows the same directories, and entries that find a
    // command in the same place share one probe.
    if (process.platform !== "win32") {
      writeRepoFile(repo, "apps/web/node_modules/.bin/agent-sync-fake-cli", "#!/bin/sh\necho 'agent-sync-fake-cli 3.1.4'\n");
      chmodSync(join(repo, "apps/web/node_modules/.bin/agent-sync-fake-cli"), 0o755);
      const fakeCli = fakeToolchain({ id: "fake-cli", version: "3.1.4", probe: { kind: "command", commands: ["agent-sync-fake-cli"], args: ["--version"], stream: "stdout", pattern: "(\\d+\\.\\d+\\.\\d+)" } });
      const fromWeb = await probeToolchain(fakeCli, { repo, dirs: fromArtefact });
      const fromRoot = await probeToolchain(fakeCli, { repo });
      assert(fromWeb.status === "ok" && fromWeb.version === "3.1.4" && fromRoot.status === "not-installed", `a command in a workspace's node_modules/.bin was resolved wrongly: ${fromWeb.detail}; ${fromRoot.detail}`);
      const cli = { ...common, tool: "property", kind: "invariant", requires: ["fake-cli"] };
      writeRepoFile(repo, ".agent-configs/specs.toml", 'version = 1\nrepo = "workspace-test"\n\n'
        + entry({ id: "cli-a", title: "A", ...cli, artefacts: ["apps/web/src/Button.stories.tsx"] })
        + entry({ id: "cli-b", title: "B", ...cli, workdir: "apps/web", artefacts: ["apps/web/src/Button.stories.tsx"] }));
      const shared = await countChildProcesses(() => checkEntries({ repo, toolchains: [fakeCli] }));
      const passed = shared.result.checks.filter((check) => check.status === "ok").map((check) => check.id);
      assert(isDeepStrictEqual(passed, ["spec.cli-a", "spec.cli-b"]) && shared.started === 3, `two entries did not share one probe of the same command (${shared.started} child processes; ok: ${passed.join(", ")})`);
    }
  });
}

function storeVerificationChecks(): void {
  const vocabulary = { tools: SPEC_TOOLS, kinds: SPEC_KINDS, gates: SPEC_GATES, statuses: SPEC_STATUSES };
  const toolchains = parseYaml(readText(TOOLCHAINS_FILE));
  const policy = parseYaml(readText(POLICY_FILE));
  const registries = [{ id: "example", file: "x", text: readText("integrations/verification/specs.toml.example") }];
  const clean = verificationChecks({ toolchains, policy, registries, decode: parseRegistry, vocabulary });
  assert(clean.every((check) => check.status === "ok"), `verification store checks failed: ${JSON.stringify(clean.filter((check) => check.status !== "ok"))}`);
  assert(clean.some((check) => check.id === "verification.toolchain.vibelang") && toolchains.toolchains.find((item: any) => item.id === "vibelang").ring === "hold", "vibelang must stay listed on hold");
  const duplicated = structuredClone(toolchains);
  duplicated.toolchains.push(structuredClone(duplicated.toolchains.find((item: any) => item.id === "quint")));
  delete duplicated.toolchains.find((item: any) => item.id === "bombadil").not_for;
  Object.assign(duplicated.toolchains.find((item: any) => item.id === "storybook").probe, { command: "storybook", args: ["--version"] });
  const broken = structuredClone(policy);
  broken.change_classes[0].tools.push("tla-plus");
  const failing = verificationChecks({ toolchains: duplicated, policy: broken, registries: [{ id: "bad", file: "x", text: 'version = 1\nrepo = "x"\n' + entry({ id: "a", title: "A", kind: "protocol", tool: "quint", status: "planned", requires: ["no-such-toolchain"] }) }], decode: parseRegistry, vocabulary });
  const errors = failing.filter((check) => check.status === "error").map((check) => `${check.id}: ${check.detail}`);
  assert(errors.some((error) => error.startsWith("verification.toolchain.quint: duplicate id")), `a duplicate toolchain id was not caught: ${errors.join("; ")}`);
  assert(errors.some((error) => error.startsWith("verification.toolchain.bombadil: not_for")), `a tool without not_for was not caught: ${errors.join("; ")}`);
  assert(errors.some((error) => error === "verification.toolchain.storybook: a package probe runs nothing, so it takes no command, args"), `a package probe with command fields was not caught: ${errors.join("; ")}`);
  assert(errors.some((error) => error.includes('unknown or held tool "tla-plus"')), "a policy naming an unknown tool was not caught");
  assert(errors.some((error) => error.includes('"no-such-toolchain" is not a toolchain id')), "a registry requiring an unknown toolchain was not caught");
}

function argumentAndPathChecks(): void {
  const parsed = parseSpecArgs(["--json", "report.txt", "--repo=a=b", "--only", "x,y", "--only", "z"]);
  assert(parsed.flags.has("--json") && isDeepStrictEqual(parsed.positional, ["report.txt"]), "a boolean flag consumed the next token");
  assert(isDeepStrictEqual(parsed.values.get("--repo"), ["a=b"]) && isDeepStrictEqual(parsed.values.get("--only"), ["x,y", "z"]), "--key=value or a repeated option was parsed wrongly");
  assert(parseSpecArgs(["--only"]).problems.length === 1 && parseSpecArgs(["--bogus"]).problems.length === 1 && parseSpecArgs(["--json=1"]).problems.length === 1, "bad options were accepted");
  assert(matchesPattern("src/a/b.ts", "src/**") && matchesPattern("src/a.ts", "src/*.ts") && !matchesPattern("src/a/b.ts", "src/*.ts"), "* or ** matched wrongly");
  assert(matchesPattern("spec/quint/a.qnt", "**/*.qnt") && matchesPattern("a.qnt", "**/*.qnt") && matchesPattern("docs/x.md", "docs") && !matchesPattern("docsx/y.md", "docs"), "globs or directory prefixes matched wrongly");
  assert(matchesPattern("scripts/sync.rb", "scripts/sync.rb") && !matchesPattern("scripts/sync.rbx", "scripts/sync.rb") && matchesPattern("a1.ts", "a?.ts"), "exact paths or ? matched wrongly");
}

async function checkRunnerChecks(): Promise<void> {
  await withTempDir("check", async (repo) => {
    writeRepoFile(repo, "spec/a.txt", "x\n");
    const node = process.execPath;
    const common = { kind: "invariant", tool: "property", artefacts: ["spec/a.txt"] };
    writeRepoFile(repo, ".agent-configs/specs.toml", 'version = 1\nrepo = "check-test"\n\n'
      + entry({ id: "passes", title: "Passes", ...common, status: "checked", gate: "required", covers: ["src/**"], requires: ["node"], check: [node, "-e", "console.log('fine')"] })
      + entry({ id: "fails-advisory", title: "Fails", ...common, status: "checked", check: [node, "-e", "console.error('boom'); process.exit(3)"] })
      + entry({ id: "fails-required", title: "Fails", ...common, status: "conformance", gate: "required", check: [node, "-e", "process.exit(1)"] })
      + entry({ id: "times-out", title: "Hangs", ...common, status: "checked", gate: "required", timeout_seconds: 1, check: [node, "-e", "setTimeout(() => {}, 20000)"] })
      + entry({ id: "missing-required", title: "Missing", ...common, status: "checked", gate: "required", requires: ["missing-tool"], check: ["agent-sync-no-such-tool"] })
      + entry({ id: "missing-advisory", title: "Missing", ...common, status: "draft", requires: ["missing-tool"], check: ["agent-sync-no-such-tool"] })
      + entry({ id: "unknown-toolchain", title: "Unknown", ...common, status: "checked", requires: ["no-such-toolchain"], check: [node, "-e", "0"] })
      + entry({ id: "later", title: "Later", kind: "protocol", tool: "quint", status: "planned" }));
    const started = Date.now();
    const { checks } = await checkEntries({ repo, toolchains: [nodeToolchain, missingToolchain] });
    const byId = new Map(checks.map((check) => [check.id, check]));
    const status = (id: string) => byId.get(`spec.${id}`)?.status;
    assert(status("passes") === "ok", `a passing check was not ok: ${byId.get("spec.passes")?.detail}`);
    assert(status("fails-advisory") === "warn" && String(byId.get("spec.fails-advisory")?.detail).includes("boom") && byId.get("spec.fails-advisory")?.exit_code === 3, "an advisory failure was not a warning with its output");
    assert(status("fails-required") === "error", "a required failure was not an error");
    assert(status("times-out") === "error" && String(byId.get("spec.times-out")?.detail).includes("timed out after 1 s") && Date.now() - started < 10_000, "a hung check was not stopped by its timeout");
    assert(status("missing-required") === "error" && String(byId.get("spec.missing-required")?.detail).includes("missing toolchain missing-tool"), "a missing toolchain was not an error for a required entry");
    assert(status("missing-advisory") === "warn", "a missing toolchain was not a warning for an advisory entry");
    assert(status("unknown-toolchain") === "error", "an unknown toolchain was not an error");
    assert(status("later") === "skipped", "a planned entry was not reported as skipped");
    assert(checks.filter((check) => check.status === "ok").every((check) => check.id === "spec.passes"), "a skipped or unrun entry was reported as ok");

    const only = await checkEntries({ repo, only: ["passes", "nope"], toolchains: [nodeToolchain, missingToolchain] });
    assert(only.checks.some((check) => check.id === "spec.passes") && !only.checks.some((check) => check.id === "spec.later") && only.checks.some((check) => check.id === "selection.only.nope" && check.status === "error"), "--only selected wrongly");
    const tools = await checkEntries({ repo, tools: ["quint"], toolchains: [nodeToolchain, missingToolchain] });
    assert(tools.checks.length === 1 && tools.checks[0].id === "spec.later", "--tool selected wrongly");

    // --changed-from selects the entries whose covers or artefacts the branch touched.
    const git = (...args: string[]) => runCommand("git", ["-C", repo, "-c", "user.email=test@example.invalid", "-c", "user.name=agent-sync test", ...args], { timeoutMs: 30_000 });
    assert(git("init", "-q", "-b", "main").exitCode === 0 && git("add", "-A").exitCode === 0 && git("commit", "-qm", "base").exitCode === 0, "could not create a test git repository");
    writeRepoFile(repo, "src/x.ts", "export {};\n");
    assert(git("checkout", "-qb", "feature").exitCode === 0 && git("add", "-A").exitCode === 0 && git("commit", "-qm", "change").exitCode === 0, "could not commit on a test branch");
    const changed = await checkEntries({ repo, changedFrom: "main", toolchains: [nodeToolchain, missingToolchain] });
    assert(isDeepStrictEqual(changed.selection.selected, ["passes"]) && changed.checks.length === 1 && changed.checks[0].status === "ok", `--changed-from selected wrongly: ${JSON.stringify(changed.selection)}`);
    const badRef = await checkEntries({ repo, changedFrom: "--output=x", toolchains: [nodeToolchain] });
    assert(badRef.checks.some((check) => check.id === "selection.changed-from" && check.status === "error"), "an option passed as a ref was not refused");
    const touched = entriesTouchedBy([{ id: "a", title: "A", kind: "protocol", tool: "quint", status: "planned", covers: ["lib/**"] }], ["lib/x.ts"]);
    assert(touched.length === 1, "entriesTouchedBy missed a covered file");
  });

  // A registry edit can change any entry's check, bound, gate or status, and the package
  // manifest or a lockfile can change what a check runs, so both select entries too.
  const withCheck = { title: "T", kind: "protocol", tool: "quint", status: "checked", artefacts: ["spec/a.qnt"], check: ["npm", "test"] } as const;
  const sample: SpecEntry[] = [
    { id: "root", ...withCheck, covers: ["lib/**"] },
    { id: "app", ...withCheck, workdir: "./app/", covers: ["app/src/**"] },
    { id: "later", title: "L", kind: "protocol", tool: "quint", status: "planned", covers: ["lib/**"] },
  ];
  const touchedIds = (files: string[]) => entriesTouchedBy(sample, files).map((item) => item.id);
  assert(isDeepStrictEqual(touchedIds(["package.json"]), ["root", "app"]), "a root package.json change did not select every entry with a check");
  assert(isDeepStrictEqual(touchedIds(["app/pnpm-lock.yaml"]), ["app"]), "a lockfile in a workdir did not select its entry alone");
  assert(isDeepStrictEqual(touchedIds([".agent-configs/specs.toml"]), ["root", "app", "later"]), "a registry change did not select every entry");
  assert(isDeepStrictEqual(touchedIds(["docs/x.md", "app/package.json.bak"]), []), "an unrelated change selected an entry");

  // An entry's tool fixes its environment (telemetry opt-outs) even when `requires` leaves
  // its toolchain out, and both validate and check say that the tool is not probed.
  await withTempDir("check-tool", async (repo) => {
    writeRepoFile(repo, "spec/a.txt", "x\n");
    const optOut = fakeToolchain({ id: "fake-ui", provides: ["storybook"], environment: [{ name: "AGENT_SYNC_TEST_OPT_OUT", value: "1" }], probe: { kind: "command", commands: ["agent-sync-no-such-tool"], args: ["--version"], stream: "both", pattern: "(\\d+)" } });
    writeRepoFile(repo, ".agent-configs/specs.toml", 'version = 1\nrepo = "tool-test"\n\n'
      + entry({ id: "stories", title: "Stories", kind: "component", tool: "storybook", status: "checked", artefacts: ["spec/a.txt"], requires: ["node"], check: [process.execPath, "-e", "process.exit(process.env.AGENT_SYNC_TEST_OPT_OUT === '1' ? 0 : 7)"] })
      + entry({ id: "later", title: "Later", kind: "component", tool: "storybook", status: "planned" }));
    const ran = await checkEntries({ repo, toolchains: [nodeToolchain, optOut] });
    const run = ran.checks.find((check) => check.id === "spec.stories");
    assert(run?.status === "ok", `the tool's environment was not set for its check: ${run?.detail}`);
    assert(ran.checks.some((check) => check.id === "spec.stories.requires" && check.status === "warn" && check.detail.includes('"fake-ui"')), "check did not warn that requires leaves out the tool's toolchain");
    const validated = validateChecks(repo, { toolchains: [nodeToolchain, optOut] });
    assert(validated.some((check) => check.id === "spec.stories.requires" && check.status === "warn"), "validate did not warn that requires leaves out the tool's toolchain");
    assert(!validated.some((check) => check.id === "spec.later.requires"), "validate warned about requires on a planned entry, which has nothing to probe");
  });
}

// A descendant that leaves the process group and keeps stdout open must not hold up the
// result, after a normal exit or after a timeout.
async function heldOutputChecks(): Promise<void> {
  const holder = (wait: boolean) => ["-e", [
    'const { spawn } = require("node:child_process");',
    'const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });',
    "held.unref();",
    'console.log("holder " + held.pid);',
    wait ? "setTimeout(() => {}, 15000);" : "",
  ].join("\n")];
  const holders: number[] = [];
  const holderStarted = (stdout: string): boolean => {
    const match = /holder (\d+)/u.exec(stdout);
    if (match) holders.push(Number(match[1]));
    return match !== null;
  };
  try {
    const started = Date.now();
    const done = await runCommandAsync(process.execPath, holder(false), { cwd: ROOT, timeoutMs: 10_000 });
    const doneMs = Date.now() - started;
    assert(holderStarted(done.stdout) && done.exitCode === 0 && !done.timedOut && doneMs < 5_000, `a held-open pipe kept a finished command waiting ${doneMs} ms (exit ${done.exitCode})`);
    const hungStarted = Date.now();
    const hung = await runCommandAsync(process.execPath, holder(true), { cwd: ROOT, timeoutMs: 1_000 });
    const hungMs = Date.now() - hungStarted;
    assert(holderStarted(hung.stdout) && hung.timedOut && hung.exitCode === null && hungMs < 6_000, `a held-open pipe kept a timed-out command waiting ${hungMs} ms`);
  } finally {
    for (const pid of holders) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}

async function blockAndInitChecks(): Promise<void> {
  const registryText = 'version = 1\nrepo = "block-test"\n\n'
    + entry({ id: "schema", title: "Schema", kind: "data-contract", tool: "effect-schema", status: "checked", gate: "required", artefacts: ["a.ts"], check: ["npm", "test"] })
    + entry({ id: "ledger", title: "Ledger", kind: "state-machine", tool: "quint", status: "planned", target: "X-1" });
  await withTempDir("block", async (repo) => {
    writeRepoFile(repo, ".agent-configs/specs.toml", registryText);
    const before = "# Agents\n\nHand-written text before the block.\n";
    const stale = `# Claude\n\nIntro.\n\n${BLOCK_BEGIN}\nold managed text\n${BLOCK_END}\n\nHand-written text after the block.\n`;
    writeRepoFile(repo, "AGENTS.md", before);
    writeRepoFile(repo, "CLAUDE.md", stale);
    const drift = blockChecks(repo, "check").checks;
    assert(drift.length === 2 && drift.every((check) => check.status === "error"), "block --check did not report drift in both files");
    assert(blockChecks(repo, "apply").checks.every((check) => check.status === "ok"), "block --apply failed");
    const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
    const claude = readFileSync(join(repo, "CLAUDE.md"), "utf8");
    assert(agents.startsWith(`${before}\n${BLOCK_BEGIN}\n`) && agents.endsWith(`${BLOCK_END}\n`), "block --apply changed text outside the markers in AGENTS.md");
    assert(claude.startsWith(`# Claude\n\nIntro.\n\n${BLOCK_BEGIN}\n`) && claude.endsWith(`${BLOCK_END}\n\nHand-written text after the block.\n`) && !claude.includes("old managed text"), "block --apply changed text outside the markers in CLAUDE.md");
    assert(agents.includes("| `schema` | effect-schema | checked | required |") && agents.includes("Planned: `ledger` (quint, X-1).") && agents.includes("1. Before you change behaviour"), "the block lost the table, the planned list or the agent loop");
    assert(blockChecks(repo, "check").checks.every((check) => check.status === "ok"), "block --check reported drift right after --apply");
    assert(blockChecks(repo, "apply").checks.every((check) => check.detail === "already up to date") && readFileSync(join(repo, "AGENTS.md"), "utf8") === agents, "a second block --apply was not a no-op");
    const decoded = parseRegistry(registryText);
    assert(decoded.ok && renderSpecBlock(decoded.registry, ["step"]) === renderSpecBlock(decoded.registry, ["step"]), "block rendering is not deterministic");
    const withSkills = renderSpecBlock(decoded.registry, ["step"], { skills: true });
    assert(!renderSpecBlock(decoded.registry, ["step"]).includes("skills/") && withSkills.includes("npx skills add companionintelligence/CI-Agent-Sync"), "the skills pointer did not follow the skills option");
  });
  await withTempDir("block-new", async (repo) => {
    writeRepoFile(repo, ".agent-configs/specs.toml", registryText);
    assert(blockChecks(repo, "apply").checks[0]?.detail === "created" && existsSync(join(repo, "AGENTS.md")) && !existsSync(join(repo, "CLAUDE.md")), "block --apply did not create AGENTS.md alone");
  });
  await withTempDir("block-escape", async (dir) => {
    const repo = join(dir, "repo");
    writeRepoFile(repo, ".agent-configs/specs.toml", registryText);
    writeRepoFile(dir, "outside.md", "outside\n");
    symlinkSync(join(dir, "outside.md"), join(repo, "AGENTS.md"));
    const escaped = blockChecks(repo, "apply").checks;
    assert(escaped.some((check) => check.status === "error") && readFileSync(join(dir, "outside.md"), "utf8") === "outside\n", "block --apply wrote through a symlink out of the repository");
    assert("error" in resolveInsideRepo(repo, "../outside.md") && "error" in resolveInsideRepo(repo, "AGENTS.md"), "resolveInsideRepo accepted a path outside the repository");
  });
  assert("error" in applyBlock(`${BLOCK_BEGIN}\n${BLOCK_BEGIN}\n${BLOCK_END}\n`, `${BLOCK_BEGIN}\nx\n${BLOCK_END}`), "duplicate markers were not refused");
  const crlf = applyBlock("# Title\r\n", `${BLOCK_BEGIN}\nx\n${BLOCK_END}`);
  assert("text" in crlf && !/[^\r]\n/u.test(crlf.text), "CRLF line endings were not kept");

  await withTempDir("init", async (repo) => {
    const printed = initRegistry(repo, { apply: false, name: "Init-Test" });
    assert(printed.template?.includes('repo = "Init-Test"') && parseRegistry(printed.template).ok && !existsSync(join(repo, ".agent-configs")), "init without --apply wrote a file or printed a bad template");
    assert(initRegistry(repo, { apply: true, name: "Init-Test" }).checks[0].status === "ok", "init --apply failed in an empty repository");
    const file = join(repo, ".agent-configs", "specs.toml");
    writeFileSync(file, "# edited by hand\n");
    const again = initRegistry(repo, { apply: true, name: "Init-Test" });
    assert(again.checks[0].status === "error" && readFileSync(file, "utf8") === "# edited by hand\n", "init --apply overwrote an existing registry");
    assert(initRegistry(repo, { apply: false, name: "bad name" }).checks[0].status === "error", "init accepted an invalid repository name");
  });
  await withTempDir("init-escape", async (dir) => {
    const repo = join(dir, "repo");
    mkdirSync(join(dir, "elsewhere"), { recursive: true });
    mkdirSync(repo, { recursive: true });
    symlinkSync(join(dir, "elsewhere"), join(repo, ".agent-configs"));
    assert(initRegistry(repo, { apply: true, name: "x" }).checks[0].status === "error" && !existsSync(join(dir, "elsewhere", "specs.toml")), "init --apply wrote outside the repository");
  });
}

function specCliChecks(): void {
  const cli = (...args: string[]) => runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "spec", ...args], { cwd: ROOT, timeoutMs: 60_000 });
  const validated = cli("validate", "--repo", ROOT, "--json");
  const payload = JSON.parse(validated.stdout || "{}");
  assert(validated.exitCode === 0 && payload.schema_version === 1 && payload.summary?.error === 0 && Array.isArray(payload.checks), `spec validate --json failed: ${validated.stderr || validated.stdout}`);
  assert(cli("schema", "--check").exitCode === 0, "spec schema --check failed on the committed schema");
  assert(cli("bogus").exitCode === 2 && cli("check", "--write").exitCode === 2, "a bad spec command or option did not exit 2");
  // spec new says what it would write, and writes only with --apply, as every write does.
  withTempDirSync("spec-new", (repo) => {
    const planned = cli("new", "--repo", repo, "--name", "billing", "--json");
    const plan = JSON.parse(planned.stdout || "{}");
    assert(planned.exitCode === 0 && plan.checks?.[0]?.status === "info" && plan.checks[0].file === "spec/billing/index.md" && plan.checks[0].detail.includes("pass --apply") && !existsSync(join(repo, "spec")), `spec new without --apply wrote or failed: ${planned.stdout}${planned.stderr}`);
    const written = cli("new", "--repo", repo, "--name", "billing", "--apply");
    assert(written.exitCode === 0 && written.stdout.includes("wrote starter spec spec/billing/index.md") && existsSync(join(repo, "spec", "billing", "index.md")), `spec new --apply did not write: ${written.stdout}${written.stderr}`);
    const again = cli("new", "--repo", repo, "--name", "billing");
    assert(again.exitCode !== 0 && again.stdout.includes("already exists"), `spec new planned a spec over a written one: ${again.stdout}${again.stderr}`);
  });
  // spec accept with nothing to sign off says so, and what comes first: the registry, then a spec.
  withTempDirSync("spec-accept-empty", (repo) => {
    const accept = (...args: string[]) => {
      const run = cli("accept", "--repo", repo, "--json", ...args);
      const detail: string = JSON.parse(run.stdout || "{}").checks?.find((check: { id: string }) => check.id === "accept")?.detail ?? "";
      return { exitCode: run.exitCode, detail, commands: [...detail.matchAll(/`agentctl ([^`]+)`/gu)].map((match) => match[1]).join(" | "), said: `${run.exitCode}: ${run.stdout}${run.stderr}` };
    };
    const empty = accept();
    assert(empty.exitCode === 1 && empty.detail.startsWith("nothing to sign off yet") && empty.commands === "spec init --repo . --apply | spec new --repo . --name <area> --apply | spec check --repo .", `spec accept in an empty repository said ${empty.said}`);
    assert(cli("init", "--repo", repo, "--apply").exitCode === 0, "spec init --apply failed in an empty repository");
    const registered = accept("--apply");
    assert(registered.exitCode === 1 && registered.detail.startsWith("nothing to sign off yet") && registered.commands === "spec new --repo . --name <area> --apply | spec check --repo .", `spec accept --apply with a registry and no spec said ${registered.said}`);
  });
}

// Fake credential values, built at run time in every format the redactors know, in the
// places they turn up. No redactor may let one through. Seeded, so a failure repeats.
function generatedRedactionChecks(): void {
  const seed = 0x5ec2e7;
  let state = seed;
  const draw = (alphabet: string, length: number): string => Array.from({ length }, () => {
    state = (state * 48_271) % 2_147_483_647;
    return alphabet[state % alphabet.length];
  }).join("");
  const mixed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const digits = "0123456789";
  const hex = "0123456789abcdef";
  const shapes: Array<[string, () => string]> = [
    ["an OpenAI key", () => `sk-${draw(mixed, 48)}`],
    ["an OpenAI project key", () => `sk-proj-${draw(mixed, 48)}`],
    ["an Anthropic key", () => `sk-ant-api03-${draw(mixed, 40)}`],
    ["an OpenRouter key", () => `sk-or-v1-${draw(hex, 40)}`],
    ["a Stripe key", () => `sk_live_${draw(mixed, 24)}`],
    ["a Google API key", () => `AIza${draw(mixed, 35)}`],
    ["a Hugging Face token", () => `hf_${draw(mixed, 34)}`],
    ["an npm token", () => `npm_${draw(mixed, 36)}`],
    ["a GitLab token", () => `glpat-${draw(mixed, 20)}`],
    ["a GitHub token", () => `ghp_${draw(mixed, 36)}`],
    ["a GitHub app token", () => `ghs_${draw(mixed, 36)}`],
    ["a GitHub fine-grained token", () => `github_pat_${draw(mixed, 22)}_${draw(mixed, 59)}`],
    ["a Slack bot token", () => ["xo", `xb-${draw(digits, 12)}-${draw(mixed, 24)}`].join("")],
    ["a Slack app token", () => `xapp-1-${draw(upper, 11)}-${draw(digits, 13)}-${draw(hex, 64)}`],
    ["an AWS access key id", () => `AKIA${draw(upper, 16)}`],
    ["a temporary AWS access key id", () => `ASIA${draw(upper, 16)}`],
    ["a JSON Web Token", () => `eyJ${draw(mixed, 20)}.eyJ${draw(mixed, 30)}.${draw(mixed, 43)}`],
  ];
  // Where a value sits says it is secret, whether or not it has a shape of its own.
  const places: Array<[string, (value: string) => string]> = [
    ["a Bearer header", (value) => `Authorization: Bearer ${value}`],
    ["a token authorization header", (value) => `Authorization: token ${value}`],
    ["an x-api-key header", (value) => `x-api-key: ${value}`],
    ["a token variable", (value) => `export GITHUB_TOKEN=${value}`],
    ["an AWS secret variable", (value) => `AWS_SECRET_ACCESS_KEY=${value}`],
    ["a --token flag", (value) => `gh auth login --token ${value}`],
    ["a --password= flag", (value) => `tool --password=${value} --verbose`],
    ["a URL password", (value) => `https://x-access-token:${value}@example.invalid/o/r`],
    ["a URL user", (value) => `https://${value}@example.invalid/o/r.git`],
    ["a query token", (value) => `GET /callback?access_token=${value}&state=1`],
    ["a JSON field", (value) => JSON.stringify({ apiKey: value, other: "kept" })],
    ["a Cookie header", (value) => `Cookie: theme=dark; session=${value}`],
  ];
  const survivor = (text: string, value: string): string | null => {
    if (safeDetail(text).includes(value)) return "safeDetail";
    if (String(redactSecrets(text)).includes(value)) return "redactSecrets";
    if (text.startsWith("{") && JSON.stringify(redactSecrets(JSON.parse(text))).includes(value)) return "redactSecrets on the object";
    return null;
  };
  const check = (what: string, text: string, value: string, round: number): void => {
    const found = survivor(text, value);
    assert(found === null, `${found} let ${what} through (seed ${seed}, round ${round})`);
  };
  for (let round = 0; round < 25; round += 1) {
    for (const [label, make] of shapes) {
      const value = make();
      check(`${label} in plain text`, `request failed for ${value} today`, value, round);
      for (const [place, wrap] of places) check(`${label} in ${place}`, wrap(value), value, round);
    }
    for (const [place, wrap] of places) {
      const value = `q1${draw(mixed, 30)}`;
      check(`a value in ${place}`, wrap(value), value, round);
    }
  }
  // A private key, whole or cut off, also when only the last 20 lines are kept.
  const lines = [draw(mixed, 64), draw(mixed, 64)];
  const kind = ["PRIVATE", "KEY"].join(" ");
  const later = Array(19).fill("next line").join("\n");
  check("a private key", `-----BEGIN ${kind}-----\n${lines.join("\n")}\n-----END ${kind}-----\n${later}`, lines[1], 0);
  check("a cut-off private key", `-----BEGIN RSA ${kind}-----\n${lines.join("\n")}\n${later}`, lines[1], 0);
}

// Credential shapes in report output become a fixed placeholder, the text around them is
// kept, and ordinary text passes through unchanged. Every value here is synthetic and is
// built at run time, so the source holds nothing credential-shaped.
async function redactionChecks(): Promise<void> {
  const body = "Q7xT2mK9vR4wZ8nB".repeat(4);
  const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = `${base64url({ alg: "HS256", typ: "JWT" })}.${base64url({ sub: "someone", iat: 0 })}.${body.slice(0, 43)}`;
  const shapes: Array<[string, string]> = [
    ...["p", "o", "u", "s", "r"].map((letter): [string, string] => [`a GitHub gh${letter}_ token`, `gh${letter}_${body.slice(0, 36)}`]),
    ["a GitHub fine-grained token", `github_pat_${body.slice(0, 22)}_${body.slice(0, 59)}`],
    ...["a", "b", "p", "r", "s"].map((letter): [string, string] => [`a Slack xox${letter}- token`, `xox${letter}-1234567890-1234567890123-${body.slice(0, 24)}`]),
    ["an sk- key", `sk-${body.slice(0, 48)}`],
    ["an sk-proj- key", `sk-proj-${body}`],
    ["an sk-ant- key", `sk-ant-api03-${body}`],
    ["an AWS access key id", `AKIA${body.slice(0, 16).toUpperCase()}`],
    ["a JSON Web Token", jwt],
    ["an unsigned JSON Web Token", `${base64url({ alg: "none" })}.${base64url({ sub: "someone" })}.`],
  ];
  for (const [label, secret] of shapes) {
    const redacted = safeDetail(`before ${secret} after`);
    assert(redacted === "before [REDACTED] after", `${label} was not replaced with the text around it kept: ${redacted}`);
  }

  const password = `not-a-real-${body.slice(0, 12)}`;
  const basic = Buffer.from(`someone:${password}`).toString("base64");
  const github = `ghs_${body.slice(0, 36)}`;
  const inContext: Array<[string, string, string]> = [
    ["a Bearer value", `Authorization: Bearer ${body}`, "Authorization: Bearer [REDACTED]"],
    ["a Basic header", `Authorization: Basic ${basic}`, "Authorization: Basic [REDACTED]"],
    ["a Basic header in JSON", `{"authorization": "Basic ${basic}", "accept": "*/*"}`, '{"authorization": "Basic [REDACTED]", "accept": "*/*"}'],
    ["a Basic value without a header", `retrying with Basic ${basic} now`, "retrying with Basic [REDACTED] now"],
    ["a URL password", `cloning https://someone:${password}@example.invalid/repo.git failed`, "cloning https://someone:[REDACTED]@example.invalid/repo.git failed"],
    ["a URL password with an @ in it", `redis://:p@ss${password}@cache.example.invalid:6379/0`, "redis://:[REDACTED]@cache.example.invalid:6379/0"],
    ["a token as a URL password", `https://x-access-token:${github}@github.com/o/r.git`, "https://x-access-token:[REDACTED]@github.com/o/r.git"],
    ["a token as a URL user", `https://${github}@github.com/o/r.git`, "https://[REDACTED]@github.com/o/r.git"],
    ["a token after a key", `export GITHUB_TOKEN=${github}; npm test`, "export GITHUB_TOKEN=[REDACTED]; npm test"],
  ];
  for (const [label, text, expected] of inContext) {
    const redacted = safeDetail(text);
    assert(redacted === expected, `${label} was redacted wrongly: ${redacted}`);
  }

  const ordinary = [
    "commit a5324b2f8bb45e9638fb6aec6c18dc63818432bc (HEAD -> fix/verification-review), parent 7094152",
    "Basic functionality works; Basic data and Basic auth checks passed",
    "task-runner-for-everything and disk-cleanup-scheduled-nightly finished in 1.2 s",
    "see https://example.invalid/docs#section and http://localhost:3000/path?x=1",
    "ssh://deploy@127.0.0.1:2222/srv/repo and http://[::1]:8080/health",
    "AKIA is a prefix, eyJ starts base64 JSON, and 4 of 4 checks passed",
    "MAX_TOKENS=4096 TOKENIZERS_PARALLELISM=false TOKEN_URL=https://example.invalid/oauth",
    "usage: tool --token <TOKEN> --password PASSWORD or --token-file ./token.txt",
    "npm_config_cache=/tmp/cache npm_package_version=0.2.0, git@example.invalid:o/r.git",
  ];
  for (const line of ordinary) {
    assert(safeDetail(line) === line, `ordinary text was changed: ${safeDetail(line)}`);
    assert(redactSecrets(line) === line, `ordinary payload text was changed: ${redactSecrets(line)}`);
  }

  generatedRedactionChecks();

  const payload = redactSecrets({ note: `pushed with ${github}`, nested: [`session ${jwt}`] }) as { note: string; nested: string[] };
  assert(payload.note === "pushed with [REDACTED]" && payload.nested[0] === "session [REDACTED]", "payload strings were not redacted with the same shapes");

  // A failing check's detail in `agentctl spec check` goes through the same redaction.
  await withTempDir("check-redaction", async (repo) => {
    writeRepoFile(repo, "spec/a.txt", "x\n");
    const leak = "console.error('pushing with gh' + 'p_' + 'Q7xT2mK9'.repeat(5) + ' to https://someone:' + 'pw'.repeat(8) + '@example.invalid/x'); process.exit(1)";
    writeRepoFile(repo, ".agent-configs/specs.toml", 'version = 1\nrepo = "redaction-test"\n\n'
      + entry({ id: "leaky", title: "Leaky", kind: "invariant", tool: "property", status: "checked", artefacts: ["spec/a.txt"], check: [process.execPath, "-e", leak] }));
    const { checks } = await checkEntries({ repo, toolchains: [] });
    const leaky = checks.find((check) => check.id === "spec.leaky");
    assert(leaky?.status === "warn" && leaky.detail === "failed with exit 1\npushing with [REDACTED] to https://someone:[REDACTED]@example.invalid/x", `a failing check's output was not redacted: ${leaky?.detail}`);
  });
}

const KIT = "src/fixtures/spec-kit";

function specFormatChecks(): void {
  // The worked example parses cleanly, with its model resolved next to it.
  const loaded = loadSpecs(join(ROOT, KIT));
  assert(loaded.issues.length === 0, `the worked example has format issues: ${loaded.issues.map(formatSpecIssue).join("; ")}`);
  const door = loaded.specs.find((spec) => spec.id === "door");
  assert(door !== undefined && door.model === "spec/door.qnt" && door.genDir === "gen" && door.tracesDir === "test/traces/door" && door.proof, "the worked example lost its model, gen_dir, traces or proof");
  assert(isDeepStrictEqual(door.gen, ["ts", "effect", "react"]) && door.stories.map((story) => story.id).join(",") === "S1,S2,S3,S4", "the worked example lost its gen list or stories");
  assert(door.stories[2].text.endsWith("only with the same code.") && door.rules.length === 7 && door.rules[0].kind === "always" && door.rules[0].name === "countBounded" && door.rules[0].line === 32, "a wrapped story or a rule was parsed wrongly");

  // Every problem in one pass, each at an exact path and line.
  const bad = [
    "---", "id: Door_1", "title: x", "kind: state-machin", "status: draft", "gate: required", "gen: [ts, rust, ts]", "proof: yes", "modle: door.qnt", "check: []", "---",
    "", "## Stories", "", "- S1 no bold", "- **S2** fine", "- **S2** dup", "", "## Rule", "", "- x", "", "## Rules", "", "paragraph",
    "- **invariant** `countBounded`: x", "- **always** `bad name`: y", "- **always** `ok`: z", "- **always** `ok`: again", "",
  ].join("\n");
  const parsed = parseSpecMarkdown(bad, "spec/bad.md");
  const issues = parsed.issues.map(formatSpecIssue);
  const expected = [
    'spec/bad.md:2: frontmatter.id: Expected a kebab-case id such as action-ledger, got "Door_1"',
    'spec/bad.md:4: frontmatter.kind: Expected "protocol" | "state-machine" | "invariant" | "algorithm" | "data-contract" | "ui-flow" | "component" | "agent-step" | "doc-claims", got "state-machin"',
    'spec/bad.md:6: frontmatter.gate: gate "required" needs status "checked" or "conformance", not "draft"',
    'spec/bad.md: frontmatter.model: model is required unless status is "planned"',
    'spec/bad.md:7: frontmatter.gen[1]: Expected "ts" | "effect" | "react" | "vibe", got "rust"',
    'spec/bad.md:7: frontmatter.gen[2]: "ts" is listed twice',
    'spec/bad.md:8: frontmatter.proof: Expected boolean, got "yes"',
    "spec/bad.md:10: frontmatter.check: check needs at least the program to run",
    'spec/bad.md:9: frontmatter.modle: unknown key "modle" (did you mean "model"?)',
    "spec/bad.md:15: stories[0]: a story starts with a bold id such as **S1**, then its text",
    'spec/bad.md:17: stories[2].id: duplicate story id "S2": stories[1] already uses it',
    'spec/bad.md:19: body: unknown section "## Rule" (did you mean "## Rules"?); a spec has ## Stories, ## Rules and optionally ## Notes',
    'spec/bad.md:25: rules: only list items belong in ## Rules; start the line with "- "',
    'spec/bad.md:26: rules[0].kind: "invariant" is not a rule kind; use one of always, step, sometimes, leadsTo, law',
    'spec/bad.md:27: rules[1].name: "bad name" is not a Quint definition name',
    'spec/bad.md:29: rules[3].name: duplicate rule "ok": rules[2] already names it',
  ];
  assert(!parsed.ok && isDeepStrictEqual(issues, expected), `spec format errors drifted:\n${issues.join("\n")}`);

  const shapes: Array<[string, string]> = [
    ["no frontmatter", "# Title\n"],
    ["the frontmatter has no closing --- line", "---\nid: a\n"],
    ["YAML:", "---\nid: [unclosed\n---\n"],
    ["must be a YAML mapping", "---\n- a\n---\n"],
    ["gen must list \"ts\"", "---\nid: a\ntitle: A\nkind: protocol\nstatus: draft\nmodel: a.qnt\ngen: [react]\n---\n## Stories\n- **S1** x\n## Rules\n- **always** `a`: b\n"],
    ['"../../a.qnt" leaves the repository', "---\nid: a\ntitle: A\nkind: protocol\nstatus: draft\nmodel: ../../a.qnt\n---\n## Stories\n- **S1** x\n## Rules\n- **always** `a`: b\n"],
    ["must name a .qnt file", "---\nid: a\ntitle: A\nkind: protocol\nstatus: draft\nmodel: a.tla\n---\n## Stories\n- **S1** x\n## Rules\n- **always** `a`: b\n"],
    ["missing the ## Stories section", "---\nid: a\ntitle: A\nkind: protocol\nstatus: draft\nmodel: a.qnt\n---\n## Rules\n- **always** `a`: b\n"],
  ];
  for (const [fragment, source] of shapes) {
    const result = parseSpecMarkdown(source, "spec/x.md");
    assert(!result.ok && result.issues.some((issue) => formatSpecIssue(issue).includes(fragment) || (fragment === "no frontmatter" && issue.message.startsWith("a spec starts with a --- line"))), `expected "${fragment}", got: ${result.issues.map(formatSpecIssue).join("; ")}`);
  }
  // A planned spec needs neither a model nor rules.
  const planned = parseSpecMarkdown("---\nid: later\ntitle: Later\nkind: protocol\nstatus: planned\n---\n## Stories\n- **S1** Some day.\n", "spec/later.md");
  assert(planned.ok && planned.spec.model === undefined && planned.spec.rules.length === 0, `a planned spec without a model was refused: ${planned.issues.map(formatSpecIssue).join("; ")}`);

  return withTempDirSync("spec-files", (repo) => {
    const one = readText(`${KIT}/spec/door.md`);
    writeRepoFile(repo, "spec/door.md", one);
    writeRepoFile(repo, "spec/nested/again.md", one);
    writeRepoFile(repo, "spec/README.md", "# Not a spec\n");
    writeRepoFile(repo, "spec/.hidden/x.md", "not read\n");
    const found = loadSpecs(repo);
    assert(isDeepStrictEqual(found.files, ["spec/door.md", "spec/nested/again.md"]), `spec discovery drifted: ${found.files.join(", ")}`);
    assert(found.specs.length === 1 && found.issues.some((issue) => issue.file === "spec/nested/again.md" && issue.message.startsWith('duplicate id "door": spec/door.md')), "a duplicate spec id across files was not caught");
  });
}

/** IR fixtures committed next to the specs, so the tests run without Quint. */
function fixtureIr(dir: string): IrProvider {
  return async (spec) => {
    const file = join(dir, "ir", `${spec.id}.ir.json`);
    if (!existsSync(file)) return { ok: false, error: `no IR fixture at ${file}` };
    return { ok: true, ir: parseQuintJson(readFileSync(file, "utf8")) as ModelIr };
  };
}

/** A throwaway copy of the spec-kit fixture: a small repository with spec/, gen/ and traces. */
async function withKitCopy(prefix: string, run: (repo: string) => Promise<void> | void): Promise<void> {
  await withTempDir(prefix, async (dir) => {
    const repo = join(dir, "kit");
    cpSync(join(ROOT, KIT), repo, { recursive: true });
    await run(repo);
  });
}

async function storiesCrossChecks(): Promise<void> {
  // The committed IR is the one Quint 0.34.0 writes for the committed model.
  const ir = parseQuintJson(readText(`${KIT}/ir/door.ir.json`)) as ModelIr;
  assert(ir.source_sha256 === sha256(readText(`${KIT}/spec/door.qnt`)) && ir.quint === "0.34.0" && isDeepStrictEqual(ir.files, ["spec/door.qnt"]), "the door IR fixture is stale; regenerate it with src/fixtures/spec-kit/regenerate.ts");
  const clean = await storiesChecks({ repo: join(ROOT, KIT), irProvider: fixtureIr(join(ROOT, KIT)) });
  const failing = clean.checks.filter((check) => check.status !== "ok");
  assert(failing.length === 0 && clean.checks.filter((check) => check.id.startsWith("door.rule.")).length === 7, `the worked example does not cross-check: ${JSON.stringify(failing)}`);
  assert(clean.checks.some((check) => check.id === "door.rule.openingsNeverDrop" && check.detail === "step: temporal openingsNeverDrop at spec/door.qnt:71:12"), "a rule check lost its definition or its location");

  // Names and shapes: each wrong rule is an error on its own line, and an invariant that no
  // rule names is a warning.
  await withKitCopy("stories", async (repo) => {
    const original = readFileSync(join(repo, "spec/door.md"), "utf8");
    const crossCheck = async (rules: string[]) => {
      writeFileSync(join(repo, "spec/door.md"), original.replace(/## Rules\n\n[\s\S]*?\n\n## Notes/u, `## Rules\n\n${rules.join("\n")}\n\n## Notes`));
      const { checks } = await storiesChecks({ repo, irProvider: fixtureIr(repo) });
      return { checks, errors: checks.filter((check) => check.status === "error").map((check) => `${check.id}: ${check.detail}`) };
    };
    const first = await crossCheck([
      "- **always** `countBound`: a typo.",
      "- **always** `open`: an action.",
      "- **always** `limitReached`: an observation.",
      "- **step** `codeKnown`: a val.",
      "- **step** `lockedLeadsToClosed`: temporal, but no next state.",
      "- **leadsTo** `remaining`: pure.",
      "- **sometimes** `MAX_OPENINGS`: pure.",
    ]);
    const second = await crossCheck([
      "- **law** `codeKnown`: reads state.",
      "- **law** `remaining`: not boolean.",
      "- **sometimes** `countBounded`: an invariant.",
      "- **always** `lockedOnce`: fine.",
    ]);
    const expected = [
      'spec/door.md:32: rules[0]: always rule "countBound" names nothing in spec/door.qnt (did you mean "countBounded"?)',
      'spec/door.md:33: rules[1]: always rule "open" is an action; an always rule names a boolean val, a parameterless def or an invariant over state (spec/door.qnt:21:10)',
      'spec/door.md:34: rules[2]: always rule "limitReached" is an observation; an always rule names an invariant or a val (spec/door.qnt:64:15)',
      'spec/door.md:35: rules[3]: step rule "codeKnown" is a val, not a temporal definition; a step rule names a temporal action property such as always((next(x) >= x).orKeep(x)) (spec/door.qnt:59:7)',
      'spec/door.md:36: rules[4]: step rule "lockedLeadsToClosed" never refers to the next state (next, orKeep or mustChange); use a leadsTo rule, or an always rule for a state property (spec/door.qnt:73:12)',
      'spec/door.md:37: rules[5]: leadsTo rule "remaining" is a puredef, not a temporal definition; a leadsTo rule names a temporal definition (spec/door.qnt:14:12)',
      'spec/door.md:38: rules[6]: sometimes rule "MAX_OPENINGS" is pure, so it says nothing about state; use a law rule for it (spec/door.qnt:7:12)',
    ];
    const expectedSecond = [
      'spec/door.md:32: rules[0]: law rule "codeKnown" is a val, not pure; a law names a pure def or pure val that returns a boolean (spec/door.qnt:59:7)',
      'spec/door.md:33: rules[1]: law rule "remaining" returns int, not bool (spec/door.qnt:14:12)',
      'spec/door.md:34: rules[2]: sometimes rule "countBounded" is an invariant; a sometimes rule names an observation or a val (spec/door.qnt:57:13)',
    ];
    for (const [got, want] of [[first.errors, expected], [second.errors, expectedSecond]] as const) {
      const lines = got.filter((line) => line.startsWith("spec/door.md:"));
      assert(isDeepStrictEqual(lines, want), `cross-check errors drifted:\n${got.join("\n")}`);
    }
    assert(first.checks.some((check) => check.id === "spec.door" && check.status === "error"), "a spec with a mismatched rule was not an error");
    assert(first.checks.some((check) => check.id === "door.model.countBounded" && check.status === "warn" && check.detail.startsWith("invariant countBounded (spec/door.qnt:57:13) is not named by any rule")), "an invariant that no rule names was not a warning");
    assert(second.checks.some((check) => check.id === "door.rule.lockedOnce" && check.status === "ok") && second.checks.some((check) => check.id === "door.model.limitReached" && check.status === "warn"), "a matching rule or an unnamed observation was misreported");
    writeFileSync(join(repo, "spec/door.md"), original);
    // Without Quint the command says what to install and exits 1, after the format checks.
    const cli = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "spec", "stories", "--repo", repo, "--json"], { cwd: repo, timeoutMs: 60_000, env: { PATH: bareBin() } });
    const payload = JSON.parse(cli.stdout || "{}");
    assert(cli.exitCode === 1 && payload.checks?.some((check: Check) => check.id === "spec.door" && check.detail.includes("@informalsystems/quint@0.34.0")), `stories without quint did not fail clearly: ${cli.stdout}${cli.stderr}`);
  });
}

function findNode(ir: ModelIr, defName: string, match: (node: any) => boolean): any {
  const def = ir.modules[0].declarations.find((declaration: any) => declaration.name === defName);
  let found: any;
  const walk = (node: any) => {
    if (!node || found) return;
    if (match(node)) found = node;
    if (node.kind === "app") node.args.forEach(walk);
    if (node.kind === "lambda") walk(node.expr);
    if (node.kind === "let") {
      walk(node.opdef.expr);
      walk(node.expr);
    }
  };
  walk(def?.expr);
  return found;
}

async function generatorChecks(): Promise<void> {
  const kit = join(ROOT, KIT);
  // Goldens: generating from the committed IR gives the committed files, byte for byte.
  const { checks, generated } = await generateSpecs({ repo: kit, irProvider: fixtureIr(kit) });
  assert(checks.every((check) => check.status !== "error") && generated.length === 2, `generation failed: ${JSON.stringify(checks)}`);
  const files = generated.flatMap((item) => item.files);
  assert(isDeepStrictEqual(files.map((file) => file.path), ["gen/door.ts", "gen/door.effect.ts", "gen/door.react.ts", "gen/door.replay.ts", "gen/itf.ts", "gen/jobs.ts", "gen/jobs.effect.ts", "gen/jobs.react.ts", "gen/jobs.replay.ts", "gen/itf.ts"]), `generated paths drifted: ${files.map((file) => file.path).join(", ")}`);
  for (const file of files) assert(file.content === readText(`${KIT}/${file.path}`), `${KIT}/${file.path} differs from the generator output; run src/fixtures/spec-kit/regenerate.ts`);
  const core = files[0].content;
  assert(core.startsWith(`// Generated by agentctl spec gen ${SPEC_GEN_VERSION} (CI-Agent-Sync): generated, do not edit.\n// Sources:\n//   spec/door.md sha256 ${sha256(readText(`${KIT}/spec/door.md`))}\n//   spec/door.qnt sha256 ${sha256(readText(`${KIT}/spec/door.qnt`))}\n`), "the core header lost its sources, hashes, version or mark");
  assert(!/\d{4}-\d{2}-\d{2}T|Date\(|timestamp/u.test(files.map((file) => file.content).join("")), "a generated file carries a timestamp");
  assert(core.includes("//@ ensures \\result === undefined || (countBounded(\\result) && codeKnown(\\result))") && core.includes("export function initialHolds(): boolean") && core.includes("//@ skip\nexport const invariants"), "proof: true lost a contract");
  assert(!/^import /mu.test(core) && !files[5].content.includes("//@"), "the core imports something, or a proof: false core carries contracts");
  assert(readText("src/itf.ts") === itfTemplate() && files[4].content.endsWith(readText("src/itf.ts")), `${ITF_TEMPLATE} must be a byte copy of src/itf.ts`);
  const again = await generateSpecs({ repo: kit, irProvider: fixtureIr(kit) });
  assert(isDeepStrictEqual(again.generated.flatMap((item) => item.files), files), "generation is not deterministic");

  // --check: no drift on the fixture; a hand edit and a missing file are both drift.
  await withKitCopy("gen", async (repo) => {
    const clean = await genChecks({ repo, check: true, irProvider: fixtureIr(repo) });
    assert(clean.checks.every((check) => check.status !== "error"), `gen --check reported drift on the fixture: ${JSON.stringify(clean.checks.filter((check) => check.status === "error"))}`);
    writeFileSync(join(repo, "gen/door.ts"), `${readFileSync(join(repo, "gen/door.ts"), "utf8")}// a hand edit\n`);
    rmSync(join(repo, "gen/jobs.react.ts"));
    const drift = await genChecks({ repo, check: true, irProvider: fixtureIr(repo) });
    const byId = new Map(drift.checks.map((check) => [check.id, check]));
    assert(byId.get("gen.gen/door.ts")?.status === "error" && byId.get("gen.gen/door.ts")?.detail.startsWith("differs") && byId.get("gen.gen/jobs.react.ts")?.detail.startsWith("missing") && !existsSync(join(repo, "gen/jobs.react.ts")), "gen --check missed drift, or wrote a file");
    // Writing restores door.ts, and never replaces a file without the generated header. A
    // spec's outputs are written all or none, so jobs.react.ts waits for jobs.effect.ts.
    writeFileSync(join(repo, "gen/jobs.effect.ts"), "// written by hand\n");
    const write = await genChecks({ repo, irProvider: fixtureIr(repo) });
    const written = new Map(write.checks.map((check) => [check.id, check]));
    assert(written.get("gen.gen/door.ts")?.detail === "updated" && written.get("gen.gen/jobs.effect.ts")?.status === "error" && written.get("gen.gen/jobs.react.ts")?.status === "skipped" && written.get("gen.jobs")?.status === "error" && String(written.get("gen.jobs")?.detail).endsWith("nothing written"), `gen wrote wrongly: ${JSON.stringify(write.checks)}`);
    assert(readFileSync(join(repo, "gen/jobs.effect.ts"), "utf8") === "// written by hand\n" && !existsSync(join(repo, "gen/jobs.react.ts")) && readFileSync(join(repo, "gen/door.ts"), "utf8") === readText(`${KIT}/gen/door.ts`), "gen overwrote a hand-written file, wrote half of a spec, or did not restore a generated one");
    rmSync(join(repo, "gen/jobs.effect.ts"));
    const whole = await genChecks({ repo, irProvider: fixtureIr(repo) });
    assert(whole.checks.every((check) => check.status !== "error") && readFileSync(join(repo, "gen/jobs.react.ts"), "utf8") === readText(`${KIT}/gen/jobs.react.ts`) && !readdirSync(join(repo, "gen")).some((name) => name.endsWith(".tmp")), `gen did not write the whole spec, or left a temporary file: ${JSON.stringify(whole.checks)}`);
  });

  // Refusals name the construct and its source position, and generate nothing.
  const doorIr = parseQuintJson(readText(`${KIT}/ir/door.ir.json`)) as ModelIr;
  const door = loadSpecs(kit).specs.find((spec) => spec.id === "door")!;
  const sources = specSources(kit, door);
  const mutated = structuredClone(doorIr);
  const plus = findNode(mutated, "open", (node) => node.kind === "app" && node.opcode === "iadd");
  plus.opcode = "fold";
  const fold = generate(door, mutated, { sources });
  assert(!fold.ok && fold.errors.some((error) => error.message === "fold is outside the machine profile" && error.at === "spec/door.qnt:25:17"), `an out-of-profile operator was not refused with its location: ${JSON.stringify(!fold.ok && fold.errors)}`);
  const listed = structuredClone(doorIr);
  const openings = listed.modules[0].declarations.find((declaration: any) => declaration.kind === "var" && declaration.name === "openings");
  openings.typeAnnotation = { kind: "list", elem: { kind: "int" } };
  const list = generate(door, listed, { sources });
  assert(!list.ok && list.errors.some((error) => error.message.startsWith("List[int] is outside the profile") && error.at === "spec/door.qnt:11:3"), `a List variable was not refused: ${JSON.stringify(!list.ok && list.errors)}`);
  const jobsIr = parseQuintJson(readText(`${KIT}/ir/jobs.ir.json`)) as ModelIr;
  const jobs = loadSpecs(kit).specs.find((spec) => spec.id === "jobs")!;
  const proved = generate({ ...jobs, proof: true }, jobsIr, { sources: specSources(kit, jobs) });
  const proofErrors = proved.ok ? [] : proved.errors.map((error) => `${error.at}: ${error.message}`);
  const pairs = structuredClone(jobsIr);
  const last = pairs.modules[0].declarations.find((declaration: any) => declaration.kind === "var" && declaration.name === "last");
  last.typeAnnotation = { kind: "tup", fields: { kind: "row", fields: [{ fieldName: "0", fieldType: { kind: "int" } }, { fieldName: "1", fieldType: { kind: "int" } }], other: { kind: "empty" } } };
  const tuple = generate({ ...jobs, proof: true }, pairs, { sources: specSources(kit, jobs) });
  if (!tuple.ok) proofErrors.push(...tuple.errors.map((error) => `${error.at}: ${error.message}`));
  for (const expected of [
    "spec/jobs.qnt:25:13: Map construction with mapBy is outside the proof subset (proof: true): LemmaScript 0.6.14 has no pure form of it in code; set proof: false, or write it another way",
    "spec/jobs.qnt:50:13: Set intersect is outside the proof subset (proof: true)",
    "spec/jobs.qnt:79:28: Set forall is outside the proof subset (proof: true)",
    "spec/jobs.qnt:17:3: the tuple (int, int) is outside the proof subset (proof: true): LemmaScript 0.6.14 models a tuple whose items share a type as a sequence",
  ]) assert(proofErrors.some((line) => line.startsWith(expected)), `missing proof-subset refusal: ${expected}\ngot:\n${proofErrors.join("\n")}`);
  assert(!proved.ok, "a proof: true spec outside the proof subset generated files");
  // A rule that does not match the model refuses generation too.
  const renamed = generate({ ...door, rules: [{ kind: "always", name: "countBound", text: "x", line: 32 }] }, doorIr, { sources });
  assert(!renamed.ok && renamed.errors.some((error) => error.message.includes('names nothing in spec/door.qnt (did you mean "countBounded"?)')), "a mismatched rule did not stop generation");

  // Names: the id must give a class name, and a generated helper never takes a name the
  // model uses (a def equalStr) or the replay file has (decodeStr, for a type Str).
  const digit = generate({ ...door, id: "2-door" }, doorIr, { sources });
  assert(!digit.ok && digit.errors.some((error) => error.at === "spec/door.md" && error.message.includes("2Door, which cannot start with a digit")), `an id that starts with a digit was accepted: ${JSON.stringify(!digit.ok && digit.errors)}`);
  const taken = generate({ ...door, id: "effect" }, doorIr, { sources });
  assert(!taken.ok && taken.errors.some((error) => error.message.includes("class name Effect")), "an id whose class name the adapters use was accepted");
  const named = JSON.parse(JSON.stringify(doorIr).replaceAll('"name":"Mode"', '"name":"Str"').replaceAll('"name":"remaining"', '"name":"equalStr"')) as ModelIr;
  // open's guard mode == Closed becomes mode == mode, which compares two Str values.
  const guard = findNode(named, "open", (node) => node.kind === "app" && node.opcode === "eq");
  guard.args[1] = guard.args[0];
  const renamedFiles = generate({ ...door, proof: false }, named, { sources });
  const variant = renamedFiles.ok ? new Map(renamedFiles.files.map((file) => [file.kind, file.content])) : new Map<string, string>();
  assert(variant.get("core")?.includes("export function equalStr(n: number): number") && variant.get("core")?.includes("function equalStr_2(a: Str, b: Str): boolean") && variant.get("replay")?.includes("function decodeStr_2(value: ItfValue | undefined, path: string): Str"), `generated names collided: ${JSON.stringify(!renamedFiles.ok && renamedFiles.errors)}`);
  const reservedType = generate(door, JSON.parse(JSON.stringify(doorIr).replaceAll('"name":"Mode"', '"name":"Adapter"')) as ModelIr, { sources });
  assert(!reservedType.ok && reservedType.errors.some((error) => error.message.startsWith("rename the type Adapter")), "a type named like a replay export was accepted");

  // The goldens typecheck: the core, the Effect 4.1.6 adapter, the React hook and the replay,
  // and so do the renamed core and replay.
  await withTempDir("tsc", async (dir) => {
    mkdirSync(join(dir, "variant"));
    writeFileSync(join(dir, "variant", "package.json"), '{ "type": "module" }\n');
    for (const [kind, name] of [["core", "door.ts"], ["replay", "door.replay.ts"], ["itf", "itf.ts"]]) writeFileSync(join(dir, "variant", name), variant.get(kind) ?? "");
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: join(ROOT, "tsconfig.json"), compilerOptions: { noEmit: true, types: [] }, include: [join(ROOT, KIT, "gen", "*.ts"), join(dir, "variant", "*.ts")] }));
    const tsc = runCommand(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "--project", join(dir, "tsconfig.json")], { cwd: dir, timeoutMs: 120_000 });
    assert(tsc.exitCode === 0, `the goldens do not typecheck:\n${tsc.stdout}${tsc.stderr}`);
  });
}

const kitCli = (repo: string, args: string[], env?: NodeJS.ProcessEnv) =>
  runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "spec", ...args, "--repo", repo], { cwd: repo, timeoutMs: 300_000, ...(env ? { env } : {}) });

/** Quint for the tests that need it: from node_modules/.bin or PATH. Without it they are skipped, visibly. */
function testQuint(): string | undefined {
  return resolveQuint(ROOT);
}

const skipped: string[] = [];

async function tracesCommandChecks(): Promise<void> {
  assert(quintResultLine("x\n[ok] No violation found (47ms at 1064 traces/second).\nUse --seed=0x1 to reproduce.") === "[ok] No violation found", "the ok result line was misread");
  assert(quintResultLine("[violation] Found an issue (12ms at 83 traces/second).\nerror: Invariant violated") === "[violation] Found an issue", "a violation line was misread");
  assert(quintResultLine("[not observed] No trace reached openings > 5 (14ms at 7143 traces/second).") === "[not observed] No trace reached openings > 5" && quintResultLine("[observed] Observed lockedOnce, which stopped the run (11ms at 91 traces/second).")?.startsWith("[observed]"), "an observation line was misread");
  assert(quintResultLine("[warning] No violation found, but no trace reached limitReached (123ms at 16260 traces/second).") === "[warning] No violation found, but no trace reached limitReached", "a warning line was misread");
  assert(quintResultLine("Error: something else\n") === undefined, "output without a result line produced one");
  // What --verbosity 3 adds: the trace lengths, and the execution before the result line.
  const run = "An example execution:\n\n[State 0] { mode: Closed, openings: 0 }\n\n[State 1]\n{\n  mode: Open,\n  openings: 1\n}\n\n[violation] Found an issue (14ms at 714 traces/second).\n  ❌ countBounded\nUse --seed=0x618e --backend=rust to reproduce.\nerror: Invariant violated\n";
  assert(isDeepStrictEqual(quintExecution(run), ["[State 0] { mode: Closed, openings: 0 }", "[State 1]\n{\n  mode: Open,\n  openings: 1\n}"]) && quintExecution("[ok] No violation found").length === 0, `the execution was misread: ${JSON.stringify(quintExecution(run))}`);
  assert(isDeepStrictEqual(quintTraceStats("Checked invariants: x\nTrace length statistics: max=13, min=4, average=9.50\n"), { max: 13, min: 4, average: 9.5 }) && quintTraceStats("[ok] No violation found") === undefined, "the trace length statistics were misread");
  const tlc = 'Error: Action property openingsNeverDrop is violated.\nError: The behavior up to this point is:\nState 1: <Initial predicate>\n/\\ mode = [Closed |-> [tag |-> "UNIT"]]\n/\\ openings = 0\n\nState 2: <open line 133, col 3 to line 136, col 32 of module door>\n/\\ mode = [Open |-> [tag |-> "UNIT"]]\n/\\ openings = 1\n\nState 3: Stuttering\nWarning: The stuttering counterexample above may be caused by the absence of a behavior specification.\n9 states generated, 5 distinct states found, 0 states left on queue.\nThe depth of the complete state graph search is 2.\n';
  assert(isDeepStrictEqual(tlcCounterexample(tlc), ['State 1: init\n/\\ mode = [Closed |-> [tag |-> "UNIT"]]\n/\\ openings = 0', 'State 2: open\n/\\ mode = [Open |-> [tag |-> "UNIT"]]\n/\\ openings = 1', "State 3: Stuttering"]) && isDeepStrictEqual(tlcStats(tlc), { distinct: 5, depth: 2 }), `the TLC counterexample or statistics were misread: ${JSON.stringify(tlcCounterexample(tlc))}`);
  const long = traceExcerpt(Array.from({ length: 200 }, (_, index) => `[State ${index}] { x: ${"y".repeat(50)} }`), 2_000);
  assert(long.steps === 199 && long.states[0].startsWith("[State 0]") && long.states.at(-1)!.startsWith("[State 199]") && long.omitted > 0 && long.omitted + long.states.length === 200, `a long trace was excerpted wrongly: ${long.states.length} states, ${long.omitted} omitted`);

  // The committed traces: a manifest that records the command, the seed, the Quint version,
  // and the length and sha256 of every trace.
  for (const id of ["door", "jobs"]) {
    const manifest = JSON.parse(readText(`${KIT}/test/traces/${id}/manifest.json`));
    assert(manifest.quint === "0.34.0" && manifest.seed === "0x5eed" && manifest.model_sha256 === sha256(readText(`${KIT}/spec/${id}.qnt`)), `the ${id} traces are stale; regenerate them with src/fixtures/spec-kit/regenerate.ts --traces`);
    assert(manifest.command.includes("--max-samples") && manifest.command.includes("--seed") && manifest.command.includes("--mbt") && manifest.result === "[ok] No violation found", `the ${id} manifest lost the command or the result line`);
    for (const item of manifest.traces) {
      const text = readText(`${KIT}/test/traces/${id}/${item.file}`);
      const trace = parseItfTrace(text);
      assert(trace.states.length === 13 && item.states === 13 && item.sha256 === sha256(text) && itfAction(trace.states[0]) === "init" && trace.meta.timestamp === undefined && trace.meta.description === undefined, `${id}/${item.file} is not a 12-step MBT trace without time stamps, as its manifest says`);
    }
  }
  assert(tracesFreshnessChecks({ repo: join(ROOT, KIT) }).every((check) => check.status === "ok"), `the committed traces are not fresh: ${JSON.stringify(tracesFreshnessChecks({ repo: join(ROOT, KIT) }))}`);

  // Stale traces: another model, or a trace edited since. A warning for an advisory entry
  // and an error for a required one.
  await withKitCopy("traces-stale", async (repo) => {
    writeFileSync(join(repo, "spec/door.qnt"), `${readFileSync(join(repo, "spec/door.qnt"), "utf8")}// edited\n`);
    const edited = join(repo, "test/traces/jobs/trace-2.itf.json");
    writeFileSync(edited, readFileSync(edited, "utf8").replace('"#meta":{', '"#meta":{"note":"edited",'));
    const stale = new Map(tracesFreshnessChecks({ repo }).map((check) => [check.id, check]));
    assert(stale.get("traces.door")?.status === "warn" && String(stale.get("traces.door")?.detail).includes("written for another version of spec/door.qnt") && String(stale.get("traces.door")?.detail).includes("agentctl spec traces --id door --seed 0x5eed --n 3 --steps 12"), `stale door traces were not reported: ${JSON.stringify(stale.get("traces.door"))}`);
    assert(stale.get("traces.jobs")?.status === "warn" && String(stale.get("traces.jobs")?.detail).includes("trace-2.itf.json changed since agentctl spec traces wrote it"), `an edited trace was not reported: ${JSON.stringify(stale.get("traces.jobs"))}`);
    writeFileSync(join(repo, "spec/door.md"), readFileSync(join(repo, "spec/door.md"), "utf8").replace("gate: advisory", "gate: required"));
    assert(tracesFreshnessChecks({ repo, only: ["door"] }).some((check) => check.id === "traces.door" && check.status === "error"), "stale traces of a required entry were not an error");
    // A committed trace of the initial state alone replays without one event.
    const jobsManifest = join(repo, "test/traces/jobs/manifest.json");
    const listed = JSON.parse(readFileSync(jobsManifest, "utf8"));
    listed.traces[0].states = 1;
    writeFileSync(jobsManifest, JSON.stringify(listed));
    assert(tracesFreshnessChecks({ repo, only: ["jobs"] }).some((check) => check.id === "traces.jobs" && check.detail.includes("trace-0.itf.json holds the initial state alone")), "a committed trace of the initial state alone was not reported");
  });

  // traces writes nothing through a symlink: a trace or a manifest linked out of the
  // repository is refused before anything is written, with or without Quint.
  await withTempDir("traces-link", async (dir) => {
    const repo = join(dir, "kit");
    cpSync(join(ROOT, KIT), repo, { recursive: true });
    writeFileSync(join(dir, "victim.json"), '{"traces":["trace-0.itf.json"]}\n');
    for (const name of ["trace-1.itf.json", "manifest.json"]) {
      const link = join(repo, "test/traces/door", name);
      const before = readFileSync(link, "utf8");
      rmSync(link);
      symlinkSync(join(dir, "victim.json"), link);
      const linked = await tracesChecks({ repo, id: "door", n: 3, steps: 12, seed: "0x5eed" });
      assert(linked.checks.some((check) => check.status === "error" && check.detail.startsWith(`test/traces/door/${name} resolves outside the repository; no traces were written`)) && readFileSync(join(dir, "victim.json"), "utf8") === '{"traces":["trace-0.itf.json"]}\n' && existsSync(join(repo, "test/traces/door/trace-0.itf.json")), `traces wrote through a symlink out of the repository: ${JSON.stringify(linked.checks)}`);
      rmSync(link);
      writeFileSync(link, before);
    }
  });

  await withKitCopy("traces", async (repo) => {
    // Usage errors exit 2; a missing Quint is an error that says what to install.
    assert(kitCli(repo, ["traces"]).exitCode === 2 && kitCli(repo, ["traces", "--id", "door", "--n", "0"]).exitCode === 2, "traces accepted a missing --id or --n 0");
    const missing = kitCli(repo, ["traces", "--id", "door", "--json"], { PATH: bareBin() });
    assert(missing.exitCode === 1 && JSON.parse(missing.stdout).checks.some((check: Check) => check.detail.includes("@informalsystems/quint@0.34.0")), `traces without quint did not fail clearly: ${missing.stdout}`);
    const badSeed = await tracesChecks({ repo, id: "door", seed: "--x" });
    assert(badSeed.checks.some((check) => check.status === "error" && check.detail.includes("is not a decimal or 0x hex number")), "a bad seed was accepted");
    if (testQuint() === undefined) {
      skipped.push("spec traces against Quint (quint is not installed)");
      return;
    }
    // Same seed, same Quint: the same files. A planted bug stops the run and writes nothing.
    rmSync(join(repo, "test/traces/door"), { recursive: true });
    const again = await tracesChecks({ repo, id: "door", n: 3, steps: 12, seed: "0x5eed" });
    assert(again.checks.every((check) => check.status !== "error"), `traces failed: ${JSON.stringify(again.checks)}`);
    for (const name of ["manifest.json", "trace-0.itf.json", "trace-1.itf.json", "trace-2.itf.json"]) {
      assert(readFileSync(join(repo, "test/traces/door", name), "utf8") === readText(`${KIT}/test/traces/door/${name}`), `seeded traces are not reproducible: ${name}`);
    }
    // An observation of the model that no sampled run reaches is a warning, not a failure:
    // three steps can never use up three openings.
    const few = await tracesChecks({ repo, id: "door", n: 2, steps: 3, seed: "0x1" });
    const fewById = new Map(few.checks.map((check) => [check.id, check]));
    assert(fewById.get("traces.door")?.status === "ok" && fewById.get("traces.door.observation")?.status === "warn" && String(fewById.get("traces.door.observation")?.detail).includes("no trace reached limitReached") && few.manifest?.result === "[warning] No violation found, but no trace reached limitReached" && !existsSync(join(repo, "test/traces/door/trace-2.itf.json")), `traces failed on an unreached observation: ${JSON.stringify(few.checks)}`);
    // A model that never steps writes no trace: a trace of the initial state alone tests nothing.
    const before = readFileSync(join(repo, "test/traces/door/manifest.json"), "utf8");
    writeFileSync(join(repo, "spec/door.qnt"), readText(`${KIT}/bugs/door-stuck.qnt`));
    const stuck = await tracesChecks({ repo, id: "door", n: 3, steps: 12, seed: "0x5eed" });
    assert(stuck.checks.some((check) => check.status === "error" && check.detail.startsWith("no step was taken: all 3 traces hold the initial state alone")) && readFileSync(join(repo, "test/traces/door/manifest.json"), "utf8") === before, `traces of a model that never steps were written: ${JSON.stringify(stuck.checks)}`);
    writeFileSync(join(repo, "spec/door.qnt"), readText(`${KIT}/bugs/door-unbounded.qnt`));
    rmSync(join(repo, "test/traces/door"), { recursive: true });
    const violated = await tracesChecks({ repo, id: "door", n: 3, steps: 12, seed: "0x5eed", samples: 2000 });
    assert(violated.checks.some((check) => check.status === "error" && check.detail.startsWith("quint run --mbt [violation] Found an issue; no traces were written")) && !existsSync(join(repo, "test/traces/door")), `traces of a broken model were written: ${JSON.stringify(violated.checks)}`);
  });
}

async function indexCommandChecks(): Promise<void> {
  const committed = indexChecks(join(ROOT, KIT), "check");
  assert(committed.checks.every((check) => check.status !== "error"), `the fixture registry is out of date: ${JSON.stringify(committed.checks)}`);
  const decoded = parseRegistry(readText(`${KIT}/.agent-configs/specs.toml`));
  const door = decoded.ok ? decoded.registry.spec?.find((entry) => entry.id === "door") : undefined;
  assert(door !== undefined && isDeepStrictEqual(door.requires, ["node", "quint", "java", "lemmascript", "dafny"]) && isDeepStrictEqual(door.check, ["agentctl", "spec", "verify", "--only", "door"]) && door.notes?.startsWith("Generated by agentctl spec index from spec/door.md"), "a generated entry lost its requires, default check or generated note");
  assert(isDeepStrictEqual(door.artefacts, ["spec/door.md", "spec/door.qnt", "gen/door.ts", "gen/door.effect.ts", "gen/door.react.ts", "gen/door.replay.ts", "gen/itf.ts"]) && door.properties?.length === 7, "a generated entry lost its artefacts or properties");
  // The default check gets room for verify's own limits: 300 s, 120 s per TLC rule, 600 s for the proof.
  const jobsEntry = decoded.ok ? decoded.registry.spec?.find((entry) => entry.id === "jobs") : undefined;
  assert(door.timeout_seconds === 300 + 2 * 120 + 600 && jobsEntry?.timeout_seconds === 300 + 120, `a generated entry has the wrong timeout: ${door.timeout_seconds}, ${jobsEntry?.timeout_seconds}`);

  await withKitCopy("index", async (repo) => {
    const registry = join(repo, ".agent-configs/specs.toml");
    const before = readFileSync(registry, "utf8");
    const handWritten = before.slice(0, before.indexOf(INDEX_BEGIN));
    writeFileSync(join(repo, "spec/jobs.md"), readFileSync(join(repo, "spec/jobs.md"), "utf8").replace("title: Job board with owners, limits and a finished set", "title: Job board, renamed"));
    const drift = indexChecks(repo, "check");
    assert(drift.checks.some((check) => check.id === "index" && check.status === "error" && check.detail.includes("out of date")) && readFileSync(registry, "utf8") === before, "index --check missed drift or wrote");
    assert(indexChecks(repo, "apply").checks.some((check) => check.id === "index" && check.status === "ok"), "index --apply failed");
    const after = readFileSync(registry, "utf8");
    assert(after.startsWith(handWritten) && after.includes('title = "Job board, renamed"') && after.endsWith(`${INDEX_END}\n`), "index --apply changed a hand-written entry or lost the region");
    // timeout_seconds in the frontmatter is the entry's timeout.
    writeFileSync(join(repo, "spec/jobs.md"), readFileSync(join(repo, "spec/jobs.md"), "utf8").replace("\nproof: false\n", "\nproof: false\ntimeout_seconds: 1800\n"));
    assert(indexChecks(repo, "apply").checks.some((check) => check.id === "index" && check.status === "ok") && readFileSync(registry, "utf8").includes('check = ["agentctl", "spec", "verify", "--only", "jobs"]\ntimeout_seconds = 1800\n'), "timeout_seconds in the frontmatter did not reach the entry");
    writeFileSync(join(repo, "spec/jobs.md"), readFileSync(join(repo, "spec/jobs.md"), "utf8").replace("\ntimeout_seconds: 1800\n", "\n"));
    assert(indexChecks(repo, "apply").checks.some((check) => check.id === "index" && check.status === "ok") && readFileSync(registry, "utf8") === after, "index --apply did not restore the entry");
    assert(indexChecks(repo, "check").checks.every((check) => check.status !== "error") && indexChecks(repo, "apply").checks.some((check) => check.detail.startsWith("already up to date")), "index is not idempotent");
    // A generated id that a hand-written entry already uses is refused, and nothing is written.
    writeFileSync(registry, after.replace('id = "door-ui"', 'id = "door"'));
    const clash = indexChecks(repo, "apply");
    assert(clash.checks.some((check) => check.status === "error" && check.detail.includes('duplicate id "door"')) && readFileSync(registry, "utf8") === after.replace('id = "door-ui"', 'id = "door"'), "a clashing id was written");
    // Without markers the region is appended; with two begin markers it is refused.
    writeFileSync(registry, handWritten);
    assert(indexChecks(repo, "apply").checks.some((check) => check.id === "index" && check.status === "ok") && readFileSync(registry, "utf8").startsWith(handWritten), "index --apply did not append the region");
    writeFileSync(registry, `${handWritten}${INDEX_BEGIN}\n${INDEX_BEGIN}\n${INDEX_END}\n`);
    assert(indexChecks(repo, "apply").checks.some((check) => check.status === "error" && check.detail.includes("2 begin and 1 end markers")), "duplicate markers were accepted");
    rmSync(registry);
    assert(indexChecks(repo, "check").checks.some((check) => check.status === "error" && check.detail.includes("run agentctl spec init")) && indexChecks(repo, "print").region?.startsWith(INDEX_BEGIN), "a missing registry was not reported, or print failed");
    // A registry that is a link, or sits in a linked folder, is not written: what the link
    // points at stays as it was, and the link stays a link.
    const elsewhere = join(repo, "config", "registry.toml");
    mkdirSync(dirname(elsewhere), { recursive: true });
    writeFileSync(elsewhere, handWritten);
    symlinkSync("../config/registry.toml", registry);
    const linkedFile = indexChecks(repo, "apply");
    assert(linkedFile.checks.some((check) => check.id === "index" && check.status === "error" && check.detail === "could not write .agent-configs/specs.toml: .agent-configs/specs.toml is a symbolic link") && readFileSync(elsewhere, "utf8") === handWritten && lstatSync(registry).isSymbolicLink(), `index --apply wrote through a linked registry: ${JSON.stringify(linkedFile.checks)}`);
    rmSync(registry);
    cpSync(join(repo, ".agent-configs"), join(repo, "config", "agent-configs"), { recursive: true });
    writeFileSync(join(repo, "config", "agent-configs", "specs.toml"), handWritten);
    rmSync(join(repo, ".agent-configs"), { recursive: true });
    symlinkSync("config/agent-configs", join(repo, ".agent-configs"));
    const linkedFolder = indexChecks(repo, "apply");
    assert(linkedFolder.checks.some((check) => check.id === "index" && check.status === "error" && check.detail === "could not write .agent-configs/specs.toml: .agent-configs is a symbolic link") && readFileSync(join(repo, "config", "agent-configs", "specs.toml"), "utf8") === handWritten, `index --apply wrote into a linked .agent-configs: ${JSON.stringify(linkedFolder.checks)}`);
  });
}

/** Replace the ## Rules list of a spec file with `rules`, keeping everything else. */
function setRules(file: string, rules: string[]): void {
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(/## Rules\n\n[\s\S]*?\n\n## Notes/u, `## Rules\n\n${rules.join("\n")}\n\n## Notes`));
}

async function checkingVerbChecks(): Promise<void> {
  assert(isDeepStrictEqual(dafnySummary("Running dafny verify...\n\nDafny program verifier finished with 15 verified, 0 errors\n"), { verified: 15, errors: 0 }) && dafnySummary("nothing") === undefined && dafnySummary("finished with 13 verified, 2 errors")?.errors === undefined, "the Dafny summary line was misread");
  assert(dafnySummary("Dafny program verifier finished with 13 verified, 2 errors")?.errors === 2 && dafnySummary("Dafny program verifier finished with 1 verified, 1 error")?.errors === 1, "the Dafny error count was misread");
  await withKitCopy("verbs", async (repo) => {
    // Without the tools, every verb is an error that names the missing tool, never a pass.
    const bare = { PATH: bareBin() };
    for (const verb of ["model", "always", "sometimes", "proof", "verify"]) {
      const run = kitCli(repo, [verb, "--only", "door", "--json"], bare);
      const payload = JSON.parse(run.stdout || "{}");
      assert(run.exitCode === 1 && payload.summary?.error > 0 && !payload.checks.some((check: Check) => check.status === "ok" && /^(model|always|sometimes|proof)\./u.test(check.id)), `spec ${verb} without the tools did not fail: ${run.stdout}${run.stderr}`);
    }
    assert(kitCli(repo, ["always", "--seed", "x"]).exitCode === 2 && kitCli(repo, ["always", "--samples", "0"]).exitCode === 2, "a bad --seed or --samples was accepted");
    // AGENT_SYNC_SPEC_REPORTS: each verb also writes its envelope to a new file in that
    // directory, so chained verbs leave one report each.
    const reports = join(repo, "..", "reports");
    mkdirSync(reports);
    const reported = kitCli(repo, ["model", "--only", "door", "--json"], { ...bare, [REPORT_ENV]: reports });
    const firstReports = readdirSync(reports);
    assert(reported.exitCode === 1 && firstReports.length === 1 && firstReports[0].startsWith("model-") && isDeepStrictEqual(JSON.parse(readFileSync(join(reports, firstReports[0]), "utf8")), JSON.parse(reported.stdout)), `the report is not the --json envelope: ${reported.stderr}`);
    kitCli(repo, ["stories", "--only", "door"], { ...bare, [REPORT_ENV]: reports });
    assert(readdirSync(reports).length === 2 && readdirSync(reports).some((name) => name.startsWith("stories-")), "a second verb did not leave its own report");
    const relative = kitCli(repo, ["model", "--only", "door"], { ...bare, [REPORT_ENV]: "reports" });
    assert(relative.stderr.includes("the report was not written: it is not an absolute path") && readdirSync(reports).length === 2, "a relative report directory was used");

    // proof: true with no contract to prove is not a pass: a warning here, an error for a
    // required entry. The IR has countBounded as a plain val, and the spec names no always
    // rule and no law.
    const noContracts: IrProvider = async (spec) => {
      const run = await fixtureIr(repo)(spec);
      if (!run.ok || spec.id !== "door") return run;
      const ir = structuredClone(run.ir);
      ir.modules[0].declarations.find((declaration: any) => declaration.name === "countBounded").qualifier = "val";
      return { ok: true, ir };
    };
    setRules(join(repo, "spec/door.md"), ["- **sometimes** `limitReached`: x", "- **sometimes** `lockedOnce`: y"]);
    assert((await genChecks({ repo, only: ["door"], irProvider: noContracts })).checks.every((check) => check.status !== "error"), "gen failed for the spec without contracts");
    const empty = (await proofChecks({ repo, only: ["door"], irProvider: noContracts })).find((check) => check.id === "proof.door");
    assert(empty?.status === "warn" && empty.detail.includes("carries no //@ ensures contract"), `a proof with nothing to prove passed: ${JSON.stringify(empty)}`);
    writeFileSync(join(repo, "spec/door.md"), readFileSync(join(repo, "spec/door.md"), "utf8").replace("gate: advisory", "gate: required"));
    assert((await proofChecks({ repo, only: ["door"], irProvider: noContracts })).some((check) => check.id === "proof.door" && check.status === "error"), "a required proof with nothing to prove was not an error");
    writeFileSync(join(repo, "spec/door.md"), readText(`${KIT}/spec/door.md`));
    await genChecks({ repo, only: ["door"], irProvider: fixtureIr(repo) });
    assert(readFileSync(join(repo, "gen/door.ts"), "utf8") === readText(`${KIT}/gen/door.ts`), "the door core was not restored");

    const quint = testQuint();
    if (quint === undefined) {
      skipped.push("spec model, always and sometimes against Quint, and the planted model bugs (quint is not installed)");
    } else {
      const fast = { repo, samples: 2_000, steps: 12, seed: "0x5eed" };
      const always = await alwaysChecks({ ...fast, only: ["door"] });
      const status = (checks: Check[], id: string) => checks.find((check) => check.id === id)?.status;
      const byId = (checks: Check[], id: string) => checks.find((check) => check.id === id);
      assert(status(always, "door.always.countBounded") === "ok" && status(always, "door.always.codeKnown") === "ok" && always.some((check) => check.id === "door.deadlock" && check.status === "info"), `always failed on the worked example: ${JSON.stringify(always.filter((check) => check.status !== "ok"))}`);
      assert(isDeepStrictEqual(byId(always, "door.always.countBounded")?.trace_steps, { min: 12, max: 12, average: 12 }) && byId(always, "door.always.countBounded")?.detail.startsWith("holds in 2000 samples of 12 steps each"), `always did not report the steps it took: ${JSON.stringify(byId(always, "door.always.countBounded"))}`);
      if (commandPath("java") !== null) assert(status(always, "door.step.openingsNeverDrop") === "ok" && status(always, "door.leadsTo.lockedLeadsToClosed") === "ok" && byId(always, "door.step.openingsNeverDrop")?.tlc_depth === 8, "TLC failed on the worked example, or lost its state count");
      else skipped.push("TLC step and leadsTo rules (java is not installed)");
      const sometimes = await sometimesChecks({ ...fast, only: ["door"] });
      assert(status(sometimes, "door.sometimes.limitReached") === "ok" && status(sometimes, "door.sometimes.lockedOnce") === "ok" && ((byId(sometimes, "door.sometimes.limitReached")?.witness as any)?.steps ?? 0) >= 5, `sometimes failed on the worked example, or lost its witness: ${JSON.stringify(sometimes)}`);
      assert((await modelChecks({ repo, only: ["door"] })).some((check) => check.id === "model.door" && check.status === "ok"), "model failed on the worked example");
      // Planted bugs: each one is caught by the verb that owns the rule.
      const planted: Array<[string, string[], "always" | "sometimes", string, string]> = [
        ["door-unbounded", ["- **always** `countBounded`: x"], "always", "door.always.countBounded", "[violation]"],
        ["door-anycode", ["- **always** `codeKnown`: x"], "always", "door.always.codeKnown", "[violation]"],
        ["door-unreachable", ["- **sometimes** `limitReached`: x"], "sometimes", "door.sometimes.limitReached", "[not observed]"],
        ...(commandPath("java") !== null ? [["door-reset", ["- **step** `openingsNeverDrop`: x"], "always", "door.step.openingsNeverDrop", "[violation]"] as [string, string[], "always", string, string]] : []),
      ];
      const original = readFileSync(join(repo, "spec/door.qnt"), "utf8");
      for (const [bug, rules, verb, id, line] of planted) {
        writeFileSync(join(repo, "spec/door.qnt"), readText(`${KIT}/bugs/${bug}.qnt`));
        setRules(join(repo, "spec/door.md"), rules);
        const checks = verb === "always" ? await alwaysChecks({ ...fast, only: ["door"] }) : await sometimesChecks({ ...fast, only: ["door"] });
        const found = checks.find((check) => check.id === id);
        assert(found?.status === "error" && found.detail.startsWith(line), `the planted bug ${bug} was not caught: ${JSON.stringify(found)}`);
        // A violation carries its counterexample, in the detail and for --json.
        if (line === "[violation]") assert(found.detail.includes("\nCounterexample, ") && ((found.counterexample as any)?.states?.length ?? 0) > 1, `the planted bug ${bug} lost its counterexample: ${JSON.stringify(found)}`);
      }
      // A model that never steps: every rule would hold on the initial state alone, so each is an error.
      writeFileSync(join(repo, "spec/door.qnt"), readText(`${KIT}/bugs/door-stuck.qnt`));
      setRules(join(repo, "spec/door.md"), ["- **always** `countBounded`: x", ...(commandPath("java") !== null ? ["- **step** `openingsNeverDrop`: y"] : [])]);
      const stuck = await alwaysChecks({ ...fast, only: ["door"] });
      assert(status(stuck, "door.always.countBounded") === "error" && String(byId(stuck, "door.always.countBounded")?.detail).startsWith("no step was taken in 2000 samples"), `a model that never steps passed always: ${JSON.stringify(stuck)}`);
      if (commandPath("java") !== null) assert(status(stuck, "door.step.openingsNeverDrop") === "error" && String(byId(stuck, "door.step.openingsNeverDrop")?.detail).includes("(1 distinct, depth 1)"), `a model that never steps passed TLC: ${JSON.stringify(stuck)}`);
      // A model that can deadlock: after an open nothing is enabled. The rule holds, with a warning.
      writeFileSync(join(repo, "spec/door.qnt"), original.replace("  action close = all {\n    mode == Open,", "  action close = all {\n    mode == Open and false,"));
      setRules(join(repo, "spec/door.md"), ["- **always** `countBounded`: x"]);
      const deadlocking = byId(await alwaysChecks({ ...fast, only: ["door"] }), "door.always.countBounded");
      assert(deadlocking?.status === "warn" && deadlocking.detail.includes("some runs stopped early") && (deadlocking.trace_steps as any)?.min < 12, `a deadlocking model was not a warning: ${JSON.stringify(deadlocking)}`);
      // A witness that is the initial state is a warning: reaching it takes no step.
      writeFileSync(join(repo, "spec/door.qnt"), original);
      setRules(join(repo, "spec/door.md"), ["- **sometimes** `codeKnown`: x"]);
      const initial = byId(await sometimesChecks({ ...fast, only: ["door"] }), "door.sometimes.codeKnown");
      assert(initial?.status === "warn" && initial.detail.startsWith("holds in the initial state"), `a witness in the initial state passed: ${JSON.stringify(initial)}`);
      writeFileSync(join(repo, "spec/door.qnt"), original);
      writeFileSync(join(repo, "spec/door.md"), readText(`${KIT}/spec/door.md`));
    }

    const lsc = resolveProbeCommand(["lsc"], ROOT);
    if (lsc === undefined) {
      skipped.push("spec proof with LemmaScript and Dafny (lsc is not installed)");
      return;
    }
    // proofChecks looks for lsc from the kit copy. verify.sh runs this file with node alone,
    // so node_modules/.bin is not on PATH: lend the copy this checkout's node_modules.
    symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
    // The committed IR stands in for Quint, so the proof is tested where Quint is not installed.
    const committed = { repo, only: ["door"], irProvider: fixtureIr(repo) };
    // Without a recorded install of the pinned Dafny nothing is proved, whatever PATH holds.
    const cache = process.env.CI_AGENT_SYNC_TOOLCHAINS;
    const named = process.env.DAFNY;
    process.env.CI_AGENT_SYNC_TOOLCHAINS = join(repo, ".no-toolchains");
    delete process.env.DAFNY;
    try {
      const unrecorded = (await proofChecks(committed)).find((check) => check.id === "proof.door");
      assert(unrecorded?.status === "error" && unrecorded.detail.startsWith("not run: no recorded install of Dafny"), `spec proof ran without a recorded Dafny: ${JSON.stringify(unrecorded)}`);
    } finally {
      if (cache === undefined) delete process.env.CI_AGENT_SYNC_TOOLCHAINS;
      else process.env.CI_AGENT_SYNC_TOOLCHAINS = cache;
      if (named !== undefined) process.env.DAFNY = named;
    }
    if ("reason" in findDafny()) {
      skipped.push("spec proof with LemmaScript and Dafny (no recorded install of the pinned Dafny)");
      return;
    }
    const proved = await proofChecks(committed);
    const proof = proved.find((check) => check.id === "proof.door");
    assert(proof?.status === "ok" && /^\d+ verified, 0 errors for 7 ensures contracts/u.test(proof.detail), `the worked example did not prove: ${JSON.stringify(proved)}`);
    // The gate: hand additions next to the core, a flags column, drift and a false invariant all fail.
    const core = readFileSync(join(repo, "gen/door.ts"), "utf8");
    writeFileSync(join(repo, "gen/door.dfy"), 'include "helper.dfy"\nlemma {:axiom} Anything() ensures false\n');
    const cheated = (await proofChecks(committed)).find((check) => check.id === "proof.door");
    assert(cheated?.status === "error" && cheated.detail.includes("including an include"), `a hand-written .dfy with an include passed: ${JSON.stringify(cheated)}`);
    rmSync(join(repo, "gen/door.dfy"));
    writeFileSync(join(repo, "LemmaScript-files.txt"), "gen/door.ts 60 --filter-symbol=NoSuchSymbol\n");
    const flagged = (await proofChecks(committed)).find((check) => check.id === "proof.door");
    assert(flagged?.status === "error" && flagged.detail.includes("passes flags"), "a flags column passed");
    rmSync(join(repo, "LemmaScript-files.txt"));
    writeFileSync(join(repo, "gen/door.ts"), core.replace("openings: state.openings + 1", "openings: state.openings + 2"));
    const drifted = (await proofChecks(committed)).find((check) => check.id === "proof.door");
    assert(drifted?.status === "error" && drifted.detail.includes("differs from the generator output"), "a hand-edited core was proved");
    if (quint === undefined) {
      skipped.push("spec proof on a core that breaks its invariant (quint is not installed)");
      return;
    }
    writeFileSync(join(repo, "spec/door.qnt"), readText(`${KIT}/bugs/door-unbounded.qnt`));
    await genChecks({ repo, only: ["door"] });
    const broken = (await proofChecks({ repo, only: ["door"] })).find((check) => check.id === "proof.door");
    assert(broken?.status === "error" && /\d+ verified, [1-9]\d* errors?/u.test(broken.detail) && broken.detail.includes("postcondition could not be proved"), `a core that breaks its invariant was proved: ${JSON.stringify(broken)}`);
  });
}

async function acceptanceChecks(): Promise<void> {
  const fakes = ["node", "quint", "java", "lemmascript", "dafny"].map((id) => fakeToolchain({ id, kind: "runtime", ring: "adopt", minimum: "1", probe: { kind: "command", commands: [process.execPath], args: ["--version"], stream: "stdout", pattern: "^v(\\d+\\.\\d+\\.\\d+)" } }));
  await withKitCopy("accept", async (repo) => {
    const node = JSON.stringify(process.execPath);
    const setCheck = (file: string, code: number) => {
      const text = readFileSync(join(repo, file), "utf8").replace(/^check: .*\n/mu, "");
      writeFileSync(join(repo, file), text.replace("\nowner:", `\ncheck: [${node}, -e, "process.exit(${code})"]\nowner:`).replace("\nproof: false\n", `\nproof: false\ncheck: [${node}, -e, "process.exit(${code})"]\n`));
    };
    setCheck("spec/door.md", 0);
    // door's check stands in for agentctl spec verify: it writes two kit reports where accept asks.
    writeFileSync(join(repo, "report.cjs"), [
      `const { writeFileSync } = require("node:fs"); const { join } = require("node:path"); const dir = process.env.${REPORT_ENV};`,
      'writeFileSync(join(dir, "always-1.json"), JSON.stringify({ schema_version: 1, checks: [{ id: "door.always.countBounded", status: "ok", detail: "holds in 100 samples of 5 steps each", seed: "0x5eed", samples: 100, steps: 5, trace_steps: { min: 5, max: 5, average: 5 }, command: ["quint", "run"] }, { id: "jobs.always.other", status: "ok", detail: "not door" }, { id: "door.rule.countBounded", status: "ok", detail: "a format check" }] }), { flag: "wx" });',
      'writeFileSync(join(dir, "proof-2.json"), JSON.stringify({ schema_version: 1, checks: [{ id: "proof.door", status: "ok", detail: "15 verified, 0 errors for 7 ensures contracts", command: ["lsc", "check"] }] }), { flag: "wx" });',
      "",
    ].join("\n"));
    writeFileSync(join(repo, "spec/door.md"), readFileSync(join(repo, "spec/door.md"), "utf8").replace(/^check: .*$/mu, `check: [${node}, report.cjs]`));
    writeFileSync(join(repo, "spec/door.md"), readFileSync(join(repo, "spec/door.md"), "utf8").replace("gate: advisory", "gate: required"));
    setCheck("spec/jobs.md", 1);
    assert(indexChecks(repo, "apply").checks.some((check) => check.id === "index" && check.status === "ok"), "index --apply failed in the accept test");
    const git = (...args: string[]) => runCommand("git", ["-C", repo, "-c", "user.email=test@example.invalid", ...args], { timeoutMs: 30_000 });
    assert(git("init", "-q", "-b", "main").exitCode === 0 && git("config", "user.name", "Test Person").exitCode === 0 && git("add", "-A").exitCode === 0 && git("commit", "-qm", "kit").exitCode === 0, "could not commit the kit copy");
    const now = () => new Date("2026-11-26T12:00:00.000Z");

    // Dry run: what would be recorded, and nothing written.
    const dry = await acceptChecks({ repo, only: ["door"], apply: false, toolchains: fakes, now });
    assert(dry.checks.some((check) => check.id === "accept.door" && check.status === "info") && !existsSync(join(repo, ".agent-configs/acceptance")), `accept without --apply wrote or failed: ${JSON.stringify(dry.checks)}`);
    // A dirty tree and a failing check are refused.
    writeFileSync(join(repo, "scratch.txt"), "not committed\n");
    const dirty = await acceptChecks({ repo, only: ["door"], apply: true, toolchains: fakes, now });
    assert(dirty.checks.some((check) => check.id === "accept" && check.status === "error" && check.detail.startsWith("the tree is not clean")) && !existsSync(join(repo, ".agent-configs/acceptance")), "accept took a dirty tree");
    rmSync(join(repo, "scratch.txt"));
    const failing = await acceptChecks({ repo, only: ["jobs"], apply: true, toolchains: fakes, now });
    assert(failing.checks.some((check) => check.id === "accept.jobs" && check.status === "error" && check.detail.includes("did not pass at HEAD")) && !existsSync(join(repo, ".agent-configs/acceptance/jobs.json")), "accept took a failing check");

    // Accepted: the hashes of the .md, the .qnt and the generated files, the commit, the checks.
    const accepted = await acceptChecks({ repo, only: ["door"], apply: true, toolchains: fakes, now });
    assert(accepted.checks.some((check) => check.id === "accept.door" && check.status === "ok"), `accept failed: ${JSON.stringify(accepted.checks)}`);
    const record = JSON.parse(readFileSync(join(repo, ".agent-configs/acceptance/door.json"), "utf8"));
    const head = git("rev-parse", "HEAD").stdout.trim();
    assert(record.commit === head && record.accepted_by === "Test Person" && record.accepted_at === "2026-11-26T12:00:00.000Z" && !JSON.stringify(record).includes("example.invalid"), "the acceptance lost its commit or author, or recorded an email");
    assert(isDeepStrictEqual(Object.keys(record.files), ["gen/door.effect.ts", "gen/door.react.ts", "gen/door.replay.ts", "gen/door.ts", "gen/itf.ts", "spec/door.md", "spec/door.qnt", "test/traces/door/manifest.json"]) && record.files["spec/door.md"] === sha256(readFileSync(join(repo, "spec/door.md"))), `the acceptance hashes the wrong files: ${Object.keys(record.files).join(", ")}`);
    assert(record.checks.some((check: any) => check.id === "spec.door" && check.status === "ok" && Array.isArray(check.command)), "the acceptance lost its check summary");
    assert(isDeepStrictEqual(record.runs, [{ id: "door.always.countBounded", status: "ok", detail: "holds in 100 samples of 5 steps each", seed: "0x5eed", samples: 100, steps: 5, trace_steps: { min: 5, max: 5, average: 5 }, command: ["quint", "run"] }, { id: "proof.door", status: "ok", detail: "15 verified, 0 errors for 7 ensures contracts", command: ["lsc", "check"] }]), `the acceptance lost the seeds of its runs: ${JSON.stringify(record.runs)}`);
    assert(git("add", "-A").exitCode === 0 && git("commit", "-qm", "accept door").exitCode === 0, "could not commit the acceptance");
    const fresh = await checkEntries({ repo, only: ["door"], toolchains: fakes });
    assert(fresh.checks.some((check) => check.id === "acceptance.door" && check.status === "ok"), "a fresh acceptance was not ok");
    assert(reviewChecks({ repo, only: ["door"] }).checks.some((check) => check.id === "review.door" && check.status === "ok" && check.detail.includes("nothing changed")), "review of a fresh acceptance was not ok");

    // A changed .md makes it stale: an error for this required entry, with a diff to review.
    writeFileSync(join(repo, "spec/door.md"), readFileSync(join(repo, "spec/door.md"), "utf8").replace("- **S2** As a resident, I can close an open door.", "- **S2** As a resident, I can close an open door quietly."));
    const stale = await checkEntries({ repo, only: ["door"], toolchains: fakes });
    const staleCheck = stale.checks.find((check) => check.id === "acceptance.door");
    assert(staleCheck?.status === "error" && staleCheck.detail.startsWith(`stale: accepted at ${head.slice(0, 12)} by Test Person, since then changed: spec/door.md`), `a changed .md did not make the acceptance stale: ${JSON.stringify(staleCheck)}`);
    const review = reviewChecks({ repo, only: ["door"] });
    assert(review.checks.some((check) => check.id === "review.door" && check.status === "error") && review.diffs.some((item) => item.file === "spec/door.md" && item.diff.includes("+- **S2** As a resident, I can close an open door quietly.")), `review did not show the change: ${JSON.stringify(review)}`);
    // An advisory entry's stale acceptance is a warning.
    writeFileSync(join(repo, ".agent-configs/acceptance/jobs.json"), JSON.stringify({ ...record, id: "jobs", files: { "spec/jobs.md": "0".repeat(64) } }));
    const advisory = await checkEntries({ repo, only: ["jobs"], toolchains: fakes });
    assert(advisory.checks.some((check) => check.id === "acceptance.jobs" && check.status === "warn" && check.detail.includes("changed: spec/jobs.md")), "an advisory stale acceptance was not a warning");
    // accepted_by is a name, never an email.
    rmSync(join(repo, ".agent-configs/acceptance/jobs.json"));
    git("checkout", "--", "spec/door.md");
    git("config", "user.name", "someone@example.invalid");
    const email = await acceptChecks({ repo, only: ["door"], apply: true, toolchains: fakes, now });
    assert(email.checks.some((check) => check.id === "accept" && check.status === "error" && check.detail.includes("looks like an email address")), "accept recorded an email as accepted_by");

    // A record that is a link is not written: what it points at stays as it was.
    git("config", "user.name", "Test Person");
    const kept = '{"keep":"not an acceptance record"}\n';
    const recordPath = join(repo, ".agent-configs/acceptance/door.json");
    writeFileSync(join(repo, "victim.json"), kept);
    rmSync(recordPath);
    symlinkSync("../../victim.json", recordPath);
    assert(git("add", "-A").exitCode === 0 && git("commit", "-qm", "link the record").exitCode === 0, "could not commit the linked record");
    const linked = await acceptChecks({ repo, only: ["door"], apply: true, toolchains: fakes, now });
    assert(linked.checks.some((check) => check.id === "accept.door" && check.status === "error" && check.detail === "could not write .agent-configs/acceptance/door.json: .agent-configs/acceptance/door.json is a symbolic link") && readFileSync(join(repo, "victim.json"), "utf8") === kept && lstatSync(recordPath).isSymbolicLink(), `accept wrote through a linked record: ${JSON.stringify(linked.checks)}`);
  });
}

type DoorState = doorCore.State;
type JobsState = jobsCore.State;
type DoorEffectService = DoorService["Service"];

async function replayChecks(): Promise<void> {
  const traceText = (id: string, index: number) => readText(`${KIT}/test/traces/${id}/trace-${index}.itf.json`);
  // The committed traces replay against the generated cores, 12 steps each.
  for (const index of [0, 1, 2]) {
    const door = replayDoor(traceText("door", index));
    const jobs = replayJobs(traceText("jobs", index));
    assert(isDeepStrictEqual(door, { ok: true, steps: 12 }) && isDeepStrictEqual(jobs, { ok: true, steps: 12 }), `a committed trace did not replay: ${JSON.stringify([door, jobs])}`);
  }
  assert(replayDoor(parseItfTrace(traceText("door", 0))).ok, "replay refused an already-parsed trace");

  // A planted implementation bug: open counts twice. Replay stops at the first open, names
  // the variable and shows both states.
  const doubleCount: DoorAdapter<DoorState> = { init: () => doorCore.initial, apply: (state, event) => (event.type === "open" ? (doorCore.open(state) === undefined ? undefined : { ...doorCore.open(state)!, openings: state.openings + 2 }) : doorCore.step(state, event)), project: (state) => state };
  const caught = [0, 1, 2].map((index) => replayDoor(traceText("door", index), doubleCount)).find((result) => !result.ok);
  assert(caught !== undefined && !caught.ok && caught.failure.field === "openings" && caught.failure.action === "open" && caught.failure.reason === "openings differs after open" && caught.failure.expected?.openings === caught.failure.actual!.openings - 1, `replay missed a planted bug: ${JSON.stringify(caught)}`);
  // An implementation that refuses what the model took, and one that starts wrong.
  const strictLock: DoorAdapter<DoorState> = { init: () => doorCore.initial, apply: (state, event) => (event.type === "lock" && event.code === 2 ? undefined : doorCore.step(state, event)), project: (state) => state };
  const refusedResults = [0, 1, 2].map((index) => replayDoor(traceText("door", index), strictLock));
  assert(refusedResults.some((result) => !result.ok && result.failure.reason === "the implementation refused lock, which the model took" && isDeepStrictEqual(result.failure.event, { type: "lock", code: 2 })), `a refused event was not reported: ${JSON.stringify(refusedResults)}`);
  const wrongStart = replayDoor(traceText("door", 0), { ...doorAdapter, init: () => ({ ...doorCore.initial, openings: 1 }) });
  assert(!wrongStart.ok && wrongStart.failure.index === 0 && wrongStart.failure.field === "openings", "a wrong initial state was not reported");
  // jobs: finish forgets the finished set.
  const forgetful: JobsAdapter<JobsState> = { init: () => jobsCore.initial, apply: (state, event) => (event.type === "finish" ? (jobsCore.finish(state, event.id) === undefined ? undefined : { ...jobsCore.finish(state, event.id)!, done: state.done }) : jobsCore.step(state, event)), project: (state) => state };
  const jobsCaught = [0, 1, 2].map((index) => replayJobs(traceText("jobs", index), forgetful)).find((result) => !result.ok);
  assert(jobsCaught !== undefined && !jobsCaught.ok && jobsCaught.failure.field === "done" && jobsCaught.failure.action === "finish", `replay missed the jobs bug: ${JSON.stringify(jobsCaught)}`);
  // Broken input is a structured failure, never an exception.
  const notItf = replayDoor("{ nope");
  const unknown = replayDoor(traceText("door", 0).replace('"mbt::actionTaken":"lock"', '"mbt::actionTaken":"kick"'));
  assert(!notItf.ok && notItf.failure.reason.startsWith("not an ITF trace") && !unknown.ok && unknown.failure.reason.includes("kick is not an event of door"), "broken traces were not reported as failures");

  // The Effect 4 adapter at run time, driven through replayAsync: the same 12 steps.
  const service: DoorAsyncAdapter<DoorEffectService> = {
    init: () => Effect.runPromise(makeDoor()),
    apply: (door, event) => Effect.runPromise(Effect.match(door.dispatch(event), { onFailure: () => undefined, onSuccess: () => door })),
    project: (door) => Effect.runPromise(door.get),
  };
  const viaEffect = await replayDoorAsync(traceText("door", 1), service);
  assert(isDeepStrictEqual(viaEffect, { ok: true, steps: 12 }), `the Effect adapter did not follow the trace: ${JSON.stringify(viaEffect)}`);
  const door = await Effect.runPromise(makeDoor());
  const rejected = await Effect.runPromise(Effect.flip(door.dispatch({ type: "close" })));
  assert(rejected._tag === "DoorRejected" && isDeepStrictEqual(rejected.event, { type: "close" }) && isDeepStrictEqual(rejected.state, doorCore.initial) && isDeepStrictEqual(await Effect.runPromise(door.get), doorCore.initial), "a refused event was not a DoorRejected that leaves the state alone");
}

function withTempDirSync(prefix: string, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), `agent-sync-${prefix}-`));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function encodingChecks(): void {
  // Ruby must read the store's UTF-8 files as UTF-8 even when the caller has no UTF-8 locale.
  const probe = runCommand("ruby", ["-e", "print Encoding.default_external.name"], { env: { LANG: "", LC_ALL: "", LC_CTYPE: "" } });
  assert(probe.exitCode === 0 && probe.stdout.trim() === "UTF-8", `ruby reads files as ${probe.stdout.trim() || probe.stderr.trim()}, not UTF-8`);
}

function containmentChecks(): void {
  // The verified core: a separator must follow the base.
  assert(childWithin("/a/b", "/a/b", "/") && childWithin("/a/b", "/a/b/c", "/"), "the base and paths under it must be inside the base");
  assert(!childWithin("/a/b", "/a/bc", "/"), "a sibling that shares the base's prefix must not be inside it");
  assert(!childWithin("/a/b", "/a", "/") && !childWithin("/a/b", "/b/a/b", "/"), "a parent or an unrelated path must not be inside the base");
  assert(childWithin("C:\\a", "C:\\a\\b", "\\") && !childWithin("C:\\a", "C:\\ab", "\\"), "the separator must come from the caller");

  // Render's hard stops hold even with --force, and compare folders by identity, not by spelling.
  assert(protectedOutputReason(sep) !== null && protectedOutputReason(HOME) !== null && protectedOutputReason(dirname(ROOT)) !== null, "render must never replace the file-system root or a folder that holds the home folder or this checkout");
  const shouted = dirname(ROOT).toUpperCase();
  const sameFolder = (a: string, b: string): boolean => { try { const x = statSync(a), y = statSync(b); return x.dev === y.dev && x.ino === y.ino; } catch { return false; } };
  if (shouted !== dirname(ROOT) && sameFolder(shouted, dirname(ROOT))) assert(protectedOutputReason(shouted) !== null, "on a case-insensitive volume, another spelling of a folder that holds this checkout must be refused too");

  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "agent-sync-containment-")));
  try {
    // The wizard's file guard: paths above the root, a sibling sharing its prefix, and a symbolic link out.
    const web = join(scratch, "web");
    mkdirSync(web);
    mkdirSync(join(scratch, "webx"));
    writeFileSync(join(web, "inside.txt"), "inside\n");
    writeFileSync(join(scratch, "webx", "sibling.txt"), "sibling\n");
    writeFileSync(join(scratch, "outside.txt"), "outside\n");
    symlinkSync(join(scratch, "outside.txt"), join(web, "link.txt"));
    assert(safeChildPath(web, "/inside.txt") === join(web, "inside.txt"), "a file inside the root must be served");
    assert(safeChildPath(web, "/../outside.txt") === null, "a path above the root must be refused");
    assert(safeChildPath(web, "/../webx/sibling.txt") === null, "a folder that shares the root's prefix must be refused");
    assert(safeChildPath(web, "/link.txt") === null, "a symbolic link that leads out of the root must be refused");

    // The wizard's /docs/ route checks against docs/, so a link there cannot lead elsewhere in the checkout.
    const checkout = join(scratch, "checkout");
    mkdirSync(join(checkout, "docs"), { recursive: true });
    mkdirSync(join(checkout, "local"));
    writeFileSync(join(checkout, "docs", "guide.md"), "guide\n");
    writeFileSync(join(checkout, "local", "backup.json"), "{}\n");
    symlinkSync(join("..", "local", "backup.json"), join(checkout, "docs", "notes.md"));
    assert(docsPath(checkout, "/docs/guide.md") === join(checkout, "docs", "guide.md"), "the docs route must serve a file under docs/");
    assert(docsPath(checkout, "/docs/notes.md") === null, "the docs route must refuse a link under docs/ that leads elsewhere in the checkout");

    // Render's output guard: it replaces only folders it made, marks them, and needs --force otherwise.
    assert(protectedOutputReason(scratch) === null, "a scratch folder holds neither the home folder nor this checkout");
    const rendered = join(scratch, "rendered");
    assert(renderArtifacts({ agent: "vscode", output: rendered }).outputs.length > 0 && existsSync(join(rendered, RENDER_MARKER)), "render must mark the folder it creates");
    renderArtifacts({ agent: "vscode", output: rendered });
    writeFileSync(join(rendered, "my-notes.txt"), "mine\n");
    writeFileSync(join(rendered, "vscode", "stale.json"), "{}\n");
    renderArtifacts({ agent: "all", output: rendered });
    assert(existsSync(join(rendered, "my-notes.txt")) && existsSync(join(rendered, "vscode", "settings.json")) && !existsSync(join(rendered, "vscode", "stale.json")), "render must replace its own entries in its folder and keep a file the user added there");
    const legacy = join(scratch, "legacy");
    mkdirSync(join(legacy, "vscode"), { recursive: true });
    writeFileSync(join(legacy, "manifest.json"), JSON.stringify({ schema_version: 1, generated_at: "2026-01-01T00:00:00.000Z", machine: "macos-laptop", agent: "vscode", source_commit: null, outputs: ["vscode/settings.json"] }));
    writeFileSync(join(legacy, ".DS_Store"), "");
    renderArtifacts({ agent: "vscode", output: legacy });
    assert(existsSync(join(legacy, RENDER_MARKER)) && existsSync(join(legacy, ".DS_Store")), "a folder an earlier render wrote must be recognised by its manifest, also with a file browser's .DS_Store in it");
    const browsed = join(scratch, "browsed");
    mkdirSync(browsed);
    writeFileSync(join(browsed, ".DS_Store"), "");
    renderArtifacts({ agent: "vscode", output: browsed });
    assert(existsSync(join(browsed, RENDER_MARKER)), "a folder that holds only a file browser's .DS_Store must count as empty");
    const kept = join(scratch, "kept");
    mkdirSync(kept);
    writeFileSync(join(kept, "keep.txt"), "keep\n");
    symlinkSync(kept, join(scratch, "link-to-kept"));
    const refused = (output: string): boolean => {
      try {
        renderArtifacts({ agent: "all", output });
        return false;
      } catch (error) {
        return String(error).includes("--force");
      }
    };
    assert(refused(kept) && readdirSync(kept).join() === "keep.txt", "render must not replace a folder with files it did not create");
    assert(refused(join(scratch, "link-to-kept")) && readdirSync(kept).join() === "keep.txt", "render must not replace such a folder through a symbolic link");
    renderArtifacts({ agent: "vscode", output: kept, force: true });
    assert(existsSync(join(kept, "keep.txt")) && !existsSync(join(kept, RENDER_MARKER)) && refused(kept), "a forced render of one agent must not make a folder with other files render's own");
    renderArtifacts({ agent: "all", output: kept, force: true });
    assert(!existsSync(join(kept, "keep.txt")) && existsSync(join(kept, RENDER_MARKER)), "--force must let render replace the folder, and render must then mark it");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// mulberry32: a small generator with a fixed seed, so a failing case reproduces.
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// The reference compares whole segments, a different method from the core's prefix test.
function referenceWithin(base: string, candidate: string, separator: string): boolean {
  const baseSegments = base.split(separator);
  const candidateSegments = candidate.split(separator);
  return candidateSegments.length >= baseSegments.length && baseSegments.every((segment, index) => segment === candidateSegments[index]);
}

function containmentPropertyChecks(): void {
  const seed = 20_261_126;
  const random = seededRandom(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
  const segments = ["a", "b", "ab", "ba", "a.b", "b-c", "..a", "a..", ".hidden", "é", "e\u0301", "😀", "x y"];
  const suffixes = ["c", "-x", ".bak", "😀", "a", " "];
  const pathOf = (separator: string, prefix: string, depth: number): string => prefix + Array.from({ length: depth }, () => pick(segments)).join(separator);
  const cases: Array<[string, string, string]> = [];

  // Every pair of short strings over "a", "b" and the separator.
  const alphabet = ["a", "b", "/"];
  const words = [""];
  for (let length = 1; length <= 4; length += 1) for (const word of words.filter((item) => item.length === length - 1)) for (const letter of alphabet) words.push(word + letter);
  for (const base of words) for (const candidate of words) cases.push([base, candidate, "/"]);

  // Generated absolute paths with near misses: the base, children, prefix-sharing siblings,
  // parents, renamed last segments, cut-off prefixes, doubled separators and unrelated paths.
  for (let index = 0; index < 20_000; index += 1) {
    const separator = random() < 0.8 ? "/" : "\\";
    const prefix = separator === "/" ? "/" : "C:\\";
    const base = pathOf(separator, prefix, 1 + Math.floor(random() * 4));
    const parts = base.slice(prefix.length).split(separator);
    const candidate = pick([
      () => base,
      () => `${base}${separator}${pathOf(separator, "", 1 + Math.floor(random() * 3))}`,
      () => `${base}${pick(suffixes)}`,
      () => `${base}${pick(suffixes)}${separator}${pick(segments)}`,
      () => prefix + parts.slice(0, -1).join(separator),
      () => prefix + [...parts.slice(0, -1), pick(segments)].join(separator),
      // Cut whole code points, so no case holds half a surrogate pair (Ruby's JSON rejects those).
      () => Array.from(base).slice(0, Math.floor(random() * Array.from(base).length)).join(""),
      () => `${base}${separator}${separator}${pick(segments)}`,
      () => `${base}${separator}`,
      () => pathOf(separator, prefix, 1 + Math.floor(random() * 4)),
    ])();
    cases.push([base, candidate, separator]);
  }
  for (const [base, candidate, separator] of cases) {
    assert(childWithin(base, candidate, separator) === referenceWithin(base, candidate, separator), `containment core disagrees with the reference (seed ${seed}): ${JSON.stringify([base, candidate, separator])}`);
  }
  const inside = cases.filter(([base, candidate, separator]) => childWithin(base, candidate, separator)).length;
  assert(inside > 2_000 && cases.length - inside > 2_000, `the generated cases are lopsided: ${inside} of ${cases.length} inside`);

  // sync's Ruby copy must make the same decision on the same cases.
  const ruby = spawnSync("ruby", ["-Eutf-8", "-rjson", "-e", "require ARGV[0]; cases = JSON.parse($stdin.read); print JSON.generate(cases.map { |base, candidate, separator| PathContainment.within?(base, candidate, separator) })", join(ROOT, "scripts", "path_containment.rb")], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  assert(ruby.status === 0, `the Ruby containment check did not run: ${ruby.stderr || ruby.error}`);
  const rubyResults = JSON.parse(ruby.stdout) as boolean[];
  cases.forEach(([base, candidate, separator], index) => {
    assert(rubyResults[index] === childWithin(base, candidate, separator), `scripts/path_containment.rb disagrees with the core (seed ${seed}): ${JSON.stringify([base, candidate, separator])}`);
  });

  // The wizard's guard resolves a request first; a relative-path reference must agree with it.
  // `..` followed by the root's own name plus "x" reaches a sibling that shares the root's
  // prefix, and one request in five starts that way.
  const root = join(tmpdir(), `agent-sync-no-such-root-${process.pid}`);
  const sibling = `${basename(root)}x`;
  const requestSegments = ["a", "b", "..", ".", "", "..a", "a..", "%2e%2e", "webx", sibling];
  let siblings = 0;
  for (let index = 0; index < 5_000; index += 1) {
    const segments = Array.from({ length: 1 + Math.floor(random() * 5) }, () => pick(requestSegments));
    const request = `/${(random() < 0.2 ? ["..", sibling, ...segments] : segments).join("/")}`;
    const resolved = resolve(root, request.replace(/^\/+/, ""));
    const rel = relative(resolve(root), resolved);
    const expected = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    if (!expected && resolved.startsWith(resolve(root))) siblings += 1;
    assert((safeChildPath(root, request) !== null) === expected, `safeChildPath disagrees with the relative-path reference (seed ${seed}): ${request}`);
  }
  assert(siblings >= 500, `only ${siblings} generated wizard requests reached a sibling that shares the root's prefix`);
}

// The wizard serves only its own page. This enumerates request shapes and compares
// refusal() with the rule written out as plain sets, not with the same parsing.
function atlasBoundaryChecks(): void {
  const token = "T0k3n-for-tests-only_0123456789abcdefghijk";
  const loopback: Boundary = { port: 4321, bind: "127.0.0.1", allowRemote: false, token };
  const own = ["127.0.0.1:4321", "localhost:4321", "LocalHost:4321", "[::1]:4321"];
  const foreign = [undefined, "", "127.0.0.1", "127.0.0.1:4322", "localhost.:4321", "127.0.0.1.attacker.test:4321", "attacker.test:4321", "attacker.test@127.0.0.1:4321", "127.0.0.1:4321.attacker.test", "[::ffff:127.0.0.1]:4321", "0.0.0.0:4321", "192.168.1.20:4321"];
  const origins = ["absent", "same", "same-upper", "https", "other", "other-port", "null"] as const;
  const sites = [undefined, "same-origin", "none", "same-site", "cross-site"];
  const jsonTypes = ["application/json", "application/json; charset=utf-8"];
  const types = [undefined, ...jsonTypes, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp"];
  const tokens = [undefined, token, `${token}x`, token.slice(1), ""];
  const requests = [["POST", "/api/action/backup"], ["POST", "/api/action/render"], ["GET", "/api/overview"], ["GET", "/api/check/fleet"], ["GET", "/api/console/simulate"], ["GET", "/api/console/replay"], ["OPTIONS", "/api/action/backup"], ["GET", "/"], ["GET", "/docs/agent-atlas.md"]];
  let served = 0;
  let refused = 0;
  for (const host of [...own, ...foreign]) {
    for (const kind of origins) {
      const origin = { absent: undefined, same: `http://${host}`, "same-upper": `HTTP://${String(host).toUpperCase()}`, https: `https://${host}`, other: "http://attacker.test", "other-port": "http://127.0.0.1:1", null: "null" }[kind];
      const originOwn = kind === "same" || kind === "same-upper";
      for (const site of sites) for (const type of types) for (const sent of tokens) for (const [method, path] of requests) {
        const headers = Object.fromEntries(Object.entries({ host, origin, "sec-fetch-site": site, "content-type": type, [TOKEN_HEADER]: sent }).filter(([, value]) => value !== undefined)) as Record<string, string>;
        const notCrossOrigin = (kind === "absent" || originOwn) && (site === undefined || site === "same-origin" || site === "none");
        const action = method === "POST" && path.startsWith("/api/action/");
        const proof = (originOwn || site === "same-origin") && jsonTypes.includes(type ?? "") && sent === token;
        // The simulator and a replay run Quint on a read, so they need the page token as an action does.
        const tokenRead = path === "/api/console/simulate" || path === "/api/console/replay";
        const expected = host !== undefined && own.includes(host) && (!path.startsWith("/api/") || (notCrossOrigin && (!action || proof) && (!tokenRead || sent === token)));
        const allowed = refusal(method, path, headers, loopback) === null;
        assert(allowed === expected, `the wizard ${allowed ? "serves" : "refuses"} ${method} ${path} with ${JSON.stringify(headers)}`);
        if (allowed) served += 1;
        else refused += 1;
      }
    }
  }
  assert(served > 1_000 && refused > 100_000, `the request enumeration is lopsided: ${served} served, ${refused} refused`);
  const remote: Boundary = { port: 4321, bind: "atlas.example", allowRemote: true, token };
  for (const host of ["127.0.0.1:4321", "192.168.1.20:4321", "[fd7a:115c:a1e0::1]:4321", "atlas.example:4321"]) assert(refusal("GET", "/", { host }, remote) === null, `--allow-remote refused ${host}`);
  for (const host of ["attacker.test:4321", "192.168.1.20:4322", "atlas.example.attacker.test:4321"]) assert(refusal("GET", "/", { host }, remote) !== null, `--allow-remote served ${host}`);
  assert(refusal("GET", "/", { host: "localhost" }, { ...loopback, port: 80 }) === null, "a Host without a port means port 80");
}

type RawRequest = { method?: string; path: string; headers?: Record<string, string>; body?: string };

// node:http, not fetch: a test must be able to send any Host and Origin.
function rawRequest(port: number, { method = "GET", path, headers = {}, body }: RawRequest): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }), ...headers } }, (response) => {
      response.resume();
      response.on("end", () => resolveStatus(response.statusCode ?? 0));
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

/** The console at / and its JSON routes: reads are open to the page, writes keep every guard. */
async function consoleRouteChecks(port: number, origin: string, token: string): Promise<void> {
  // Read every body. Node's fetch (undici) leaves its parser paused on an unread body larger
  // than its buffer, and newer releases assert, crashing the run, when the server then ends
  // that socket.
  const get = async (path: string): Promise<{ status: number; text: string }> => {
    const response = await fetch(`${origin}${path}`);
    return { status: response.status, text: await response.text() };
  };
  const page = await get("/");
  assert(page.status === 200 && page.text.includes("/console/console.js") && page.text.includes("CI Agent Sync"), "/ does not serve the console");
  const setup = await get("/setup");
  assert(setup.status === 200 && /<meta name="agent-atlas-token" content="[A-Za-z0-9_-]{43}" \/>/.test(setup.text), "/setup does not serve the wizard with its token");
  for (const asset of ["/console/console.js", "/console/console.css"]) {
    const served = await get(asset);
    assert(served.status === 200 && served.text.length > 0, `${asset} is not served`);
  }
  const catalog = await fetch(`${origin}/api/console/catalog`);
  const body = await catalog.json() as any;
  assert(catalog.status === 200 && body.stages?.length === 10 && body.phases?.length === 8, "console catalog lost its stages or phases");
  assert(body.skills?.first_party?.some((skill: any) => skill.id === "make-it-secure"), "console catalog lost the hardening skills");
  assert(body.blueprints?.some((blueprint: any) => blueprint.id === "local-first-app"), "console catalog lost the local-first blueprint");
  const repos = await fetch(`${origin}/api/console/repos`);
  const repoBody = await repos.json() as any;
  assert(repos.status === 200 && repoBody.repos?.[0]?.id === "self" && repoBody.repos.every((repo: any) => !("path" in repo)), "console repos leak paths or lost the store itself");
  for (const traversal of ["../etc", "..", "a/b", "%2e%2e"]) {
    const response = await get(`/api/console/specs?repo=${encodeURIComponent(traversal)}`);
    assert(response.status === 404, `console specs answered ${response.status} for repo ${traversal}`);
  }
  assert((await get("/api/console/nothing")).status === 404, "an unknown console payload did not 404");
  // No agent ticked, or one the store does not know, links nothing instead of the defaults.
  for (const [agents, why] of [["", "no agent named"], ["claud", "unknown agent: claud"]]) {
    const plan = await get(`/api/console/link-plan?repo=self&agents=${agents}&guardrails=0`);
    assert(plan.status === 400 && plan.text.includes(why), `the link plan for agents "${agents}" answered ${plan.status}: ${plan.text.slice(0, 200)}`);
  }
  const fromPage ={ "content-type": "application/json", origin, [TOKEN_HEADER]: token };
  const action = (name: string, headers: Record<string, string>, body: unknown) => rawRequest(port, { method: "POST", path: `/api/action/${name}`, headers, body: JSON.stringify(body) });
  for (const name of ["spec-check", "spec-new", "spec-save", "spec-accept", "skills-link", "scaffold"]) {
    assert(await action(name, { "content-type": "application/json", origin }, { repo: "self", confirm: true }) === 403, `${name} ran without the page token`);
    assert(await action(name, fromPage, { repo: "self" }) === 400, `${name} ran without confirmation`);
    assert(await action(name, { ...fromPage, origin: "http://attacker.test" }, { repo: "self", confirm: true }) === 403, `${name} accepted a cross-origin request`);
  }
  assert(await action("spec-save", fromPage, { repo: "self", file: "../package.json", content: "{}", confirm: true }) === 400, "spec-save wrote outside the spec folder");
  assert(await action("scaffold", fromPage, { blueprint: "local-first-app", name: "../escape", confirm: true }) === 400, "scaffold accepted a path for a name");
}

/** The rules of a stylesheet (at-rule blocks skipped, the rules inside them kept): selectors and declarations. */
function styleRules(css: string): { selectors: string[]; declarations: Map<string, string> }[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//gu, " ");
  const rules: { selectors: string[]; declarations: Map<string, string> }[] = [];
  const open: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "{") {
      open.push(text.slice(start, index).trim());
      start = index + 1;
    } else if (text[index] === "}") {
      const prelude = open.pop() ?? "";
      if (!prelude.startsWith("@")) {
        const declarations = new Map<string, string>();
        for (const item of text.slice(start, index).split(/;(?![^(]*\))/u)) {
          const colon = item.indexOf(":");
          if (colon > 0) declarations.set(item.slice(0, colon).trim(), item.slice(colon + 1).trim());
        }
        rules.push({ selectors: prelude.split(",").map((selector) => selector.trim().replace(/\s+/gu, " ")), declarations });
      }
      start = index + 1;
    }
  }
  return rules;
}

/** Console CSS that the contrast gate and the bundle checks cannot see: layout, wrapping, and which rule uses which token. */
function consoleStyleChecks(): void {
  const rules = styleRules(readText("web/console/console.css"));
  const declared = (selector: string, property: string) => rules.filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.declarations.get(property)).filter((value) => value !== undefined);
  // The view's one column may shrink: a wide table or command scrolls in its own box, never the page.
  assert(declared(".view", "grid-template-columns").includes("minmax(0, 1fr)"), `.view does not give its items one column that may shrink: ${JSON.stringify(declared(".view", "grid-template-columns"))}`);
  // A dialog's one column may shrink too, and its names and next steps wrap: a long path there
  // never pushes the title and the buttons out of view.
  assert(declared(".dialog", "flex-direction").includes("column"), `.dialog does not stack its title, body and buttons: ${JSON.stringify(declared(".dialog", "flex-direction"))}`);
  assert(declared(".dialog-body", "grid-template-columns").includes("minmax(0, 1fr)"), `.dialog-body does not give its items one column that may shrink: ${JSON.stringify(declared(".dialog-body", "grid-template-columns"))}`);
  // A long body (a sign-off with many changes) scrolls on its own: the dialog opens at its title,
  // and the focused confirm button stays in view.
  assert(declared(".dialog-body", "min-height").includes("0") && declared(".dialog-body", "overflow-y").includes("auto"), "a long dialog body pushes the title or the buttons out of view");
  assert(declared(".dialog-body", "overflow-wrap").includes("anywhere"), "long names in a dialog do not wrap");
  assert(declared(".dialog .command pre", "white-space").includes("pre-wrap") && declared(".dialog .command pre", "overflow-wrap").includes("anywhere"), "a dialog's commands do not wrap");
  // A folder, spec or rule name with no break in it wraps, and the box around it may shrink.
  for (const selector of [".view-head h1", ".view-head p", ".drawer-head h2", ".section-lede", ".setup-title p", ".setup-scope", ".panel-head h3", ".next-row p", ".spec-row-words strong", ".story > header h3", ".spec-intro summary", ".finding-list li.finding", ".toast"]) assert(declared(selector, "overflow-wrap").includes("anywhere"), `a long unbroken name in ${selector} does not wrap`);
  for (const selector of [".view-head > div", ".drawer-head > div", ".setup-title > *", ".story > header h3", ".finding-list li.finding > *"]) assert(declared(selector, "min-width").includes("0"), `${selector} cannot shrink below a long name`);
  // A diff line wraps, indentation kept, so a change at the end of a long line is in view.
  assert(declared(".diff-line", "grid-template-columns").includes("2.6rem 2.6rem 1.2rem minmax(0, 1fr)"), `a diff line's text column grows past the box: ${JSON.stringify(declared(".diff-line", "grid-template-columns"))}`);
  assert(declared(".diff-text", "white-space").includes("pre-wrap") && declared(".diff-text", "overflow-wrap").includes("anywhere"), "diff lines do not wrap");

  // Every text field draws its edge in --field-edge: CI-Common's --border is a hairline, and the
  // token pairs cannot see which rule uses which token. The textareas are found by their class
  // in the console sources; selects and inputs by their tag. Focus and hover states may differ.
  const sourceDir = join(ROOT, "web", "console", "src");
  const sources = readdirSync(sourceDir, { recursive: true }).map(String).filter((file) => file.endsWith(".ts")).map((file) => readFileSync(join(sourceDir, file), "utf8")).join("\n");
  const textareas = [...new Set([...sources.matchAll(/h\("textarea",\s*\{\s*class:\s*"([^"]+)"/gu)].flatMap((match) => match[1].split(/\s+/u)))];
  for (const expected of ["source-editor", "rule-source", "proto-comment"]) assert(textareas.includes(expected), `the console sources no longer make a textarea with class ${expected}; found ${textareas.join(", ")}`);
  const subject = (selector: string) => selector.split(" ").pop() ?? "";
  const fieldRules = (field: (compound: string) => boolean) => rules.filter((rule) => rule.selectors.some((selector) => !selector.includes(":") && field(subject(selector))));
  const fields: [string, (compound: string) => boolean][] = [
    ...textareas.map((name): [string, (compound: string) => boolean] => [`textarea .${name}`, (compound) => compound.split(/(?=[.#[])/u).includes(`.${name}`)]),
    ["select", (compound) => /^select(?![\w-])/u.test(compound)],
    ["text input", (compound) => /^input(?![\w-])/u.test(compound) && !/type="(checkbox|radio)"/u.test(compound)],
  ];
  for (const [name, field] of fields) {
    const edges = fieldRules(field).flatMap((rule) => [...rule.declarations].filter(([property]) => /^border(-(top|right|bottom|left|block|inline))?(-color)?$/u.test(property)));
    assert(edges.some(([, value]) => value.includes("var(--field-edge)")), `no rule draws the edge of the ${name} fields in --field-edge`);
    const other = edges.filter(([, value]) => !value.includes("var(--field-edge)") && !/^(0|none)$/u.test(value));
    assert(other.length === 0, `the ${name} fields draw an edge in something other than --field-edge: ${other.map(([property, value]) => `${property}: ${value}`).join("; ")}`);
  }
}

async function main(): Promise<void> {
  // The checks the tests run log to a fresh throwaway state folder, never the user's run log.
  const runState = mkdtempSync(join(tmpdir(), "agent-sync-run-state-"));
  process.env.CI_AGENT_SYNC_STATE = runState;
  process.on("exit", () => rmSync(runState, { recursive: true, force: true }));
  // npm test puts this store's node_modules/.bin first on PATH. Do the same when this file runs
  // directly, as scripts/verify.sh runs it, so a check on a copied fixture finds the same Quint.
  process.env.PATH = [join(ROOT, "node_modules", ".bin"), process.env.PATH].filter(Boolean).join(process.platform === "win32" ? ";" : ":");
  for (const file of ["web/index.html", "web/styles.css", "web/app.js", "web/console/index.html", "web/console/console.css", "web/console/console.js", "web/assets/ci-common/tokens.css", "web/assets/ci-common/logo-mark.svg"]) assert(fileExists(file), `missing asset: ${file}`);
  assert(readText("web/index.html").includes("CI Agent Sync"), "wizard name is stale");
  assert(readText("web/console/index.html").includes('<meta name="agent-atlas-token" content="" />'), "the console page lost its token placeholder");
  assert(readText("web/console/console.css").includes("--primary"), "console does not use CI-Common semantic tokens");
  assert(readText("web/styles.css").includes("--primary"), "wizard does not use CI-Common semantic tokens");
  consoleStyleChecks();
  await consoleShellChecks();
  const validation = runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "check"], { cwd: ROOT, timeoutMs: 60_000 });
  assert(validation.exitCode === 0, `store validation failed: ${validation.stderr || validation.stdout}`);

  const timeoutProbe = await runCommandAsync(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { cwd: ROOT, timeoutMs: 100 });
  assert(timeoutProbe.timedOut && timeoutProbe.exitCode === null && timeoutProbe.errorCode === "ETIMEDOUT", "async command timeout did not fail closed");
  const outputProbe = await runCommandAsync(process.execPath, ["-e", "process.stdout.write('x'.repeat(70000))"], { cwd: ROOT, timeoutMs: 2_000, maxBuffer: 1_024 });
  assert(outputProbe.outputTruncated && outputProbe.exitCode === null && outputProbe.errorCode === "MAX_BUFFER", "async command output cap did not fail closed");
  if (process.platform !== "win32") await heldOutputChecks();
  await skillsApplyChecks();
  await recommendationChecks();
  await skillLinkChecks();
  kvmChecks();
  itfChecks();
  specRegistryChecks();
  storeVerificationChecks();
  argumentAndPathChecks();
  await probeChecks();
  await workspaceProbeChecks();
  await checkRunnerChecks();
  await blockAndInitChecks();
  specCliChecks();
  specFormatChecks();
  await storiesCrossChecks();
  await generatorChecks();
  await tracesCommandChecks();
  await indexCommandChecks();
  await checkingVerbChecks();
  await acceptanceChecks();
  await replayChecks();
  encodingChecks();
  await redactionChecks();
  containmentChecks();
  containmentPropertyChecks();
  atlasBoundaryChecks();
  credentialScanChecks();
  redactConfigChecks();
  installedBuildChecks();
  await changeChecks();
  await recoveryChecks();
  await consoleRecoveryChecks();
  await endpointUrlChecks();
  storeCommandChecks();
  phoneToolChecks();
  contrastGateChecks();
  docsCheckChecks();
  await setupWizardChecks();
  skipped.push(...(await liveChecks()));
  skipped.push(...(await worktreeChecks()));
  skipped.push(...(await toolchainSetupChecks()));
  skipped.push(...(await managedFileChecks()));
  skipped.push(...(await ciTemplateChecks()));
  skipped.push(...(await blueprintChecks()));
  skipped.push(...(await hubModeChecks()));
  assert(!safeDetail('{"apiKey":"not-for-output"}').includes("not-for-output"), "structured secret detail was not redacted");
  assert((redactSecrets({ apiKey: "not-for-output", status: "ok" }) as any).apiKey === "<redacted>", "structured payload secret was not redacted");
  const tailnet = summarizeTailscaleStatus({
    Self: { HostName: "laptop", DNSName: "laptop.example.ts.net.", Online: true, TailscaleIPs: ["100.64.0.1"] },
    Peer: { one: { HostName: "core-1", Online: true, OS: "linux", TailscaleIPs: ["100.64.0.2"] }, two: { HostName: "retired", Online: false, OS: "linux", TailscaleIPs: [] } },
  });
  assert(tailnet.available && tailnet.summary.online === 2 && tailnet.summary.offline === 1, "Tailscale evidence summary is incorrect");

  const child = spawn("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "atlas", "--port", "0"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const started = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("TypeScript wizard did not start within 5 seconds")), 5_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
  });
  try {
    const port = await started;
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert(health.status === 200, `health status ${health.status}`);
    const overview = await fetch(`http://127.0.0.1:${port}/api/overview`);
    const payload = await overview.json() as any;
    assert(overview.status === 200 && payload.app?.name === "CI Agent Sync", "overview payload is stale");
    const tokens = await fetch(`http://127.0.0.1:${port}/assets/ci-common/tokens.css`);
    assert(tokens.status === 200 && (await tokens.text()).includes("--background"), "vendored token asset is not served");
    const page = await fetch(`http://127.0.0.1:${port}/`);
    const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/.exec(await page.text())?.[1] ?? "";
    assert(token !== "", "the wizard page carries no token");
    assert(page.headers.get("x-frame-options") === "DENY" && page.headers.get("content-security-policy") === "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'self'", "the wizard loads from another origin, runs inline script, or can be framed, or a frame in it can leave the console's origin");
    const origin = `http://127.0.0.1:${port}`;
    const fromPage = { "content-type": "application/json", origin, [TOKEN_HEADER]: token };
    const backup = (headers: Record<string, string>, body = "{}") => rawRequest(port, { method: "POST", path: "/api/action/backup", headers, body });
    assert(await backup(fromPage) === 400, "backup action lost its confirmation guard");
    assert(await backup({ "content-type": "application/json", "sec-fetch-site": "same-origin", [TOKEN_HEADER]: token }) === 400, "Sec-Fetch-Site: same-origin was not accepted in place of Origin");
    // Each refused action sends confirm false, so a missing guard still runs nothing.
    const unconfirmed = JSON.stringify({ confirm: false });
    const attacks: Array<[string, number, Promise<number>]> = [
      ["a foreign Host", 403, rawRequest(port, { path: "/api/overview", headers: { host: `attacker.test:${port}` } })],
      ["a foreign Host for the page", 403, rawRequest(port, { path: "/", headers: { host: `attacker.test:${port}` } })],
      ["a cross-origin text/plain POST", 403, backup({ origin: "http://attacker.test", "content-type": "text/plain" }, unconfirmed)],
      ["a same-origin text/plain POST", 415, backup({ ...fromPage, "content-type": "text/plain" }, unconfirmed)],
      ["a POST without Origin or Sec-Fetch-Site", 403, backup({ "content-type": "application/json", [TOKEN_HEADER]: token }, unconfirmed)],
      ["a POST without the token", 403, backup({ "content-type": "application/json", origin }, unconfirmed)],
      ["a POST with a wrong token", 403, backup({ ...fromPage, [TOKEN_HEADER]: "0".repeat(43) }, unconfirmed)],
      ["a cross-site check", 403, rawRequest(port, { path: "/api/check/backup-plan", headers: { "sec-fetch-site": "cross-site" } })],
      ["a cross-origin preflight", 403, rawRequest(port, { method: "OPTIONS", path: "/api/action/backup", headers: { origin: "http://attacker.test" } })],
    ];
    for (const [name, expected, status] of attacks) assert(await status === expected, `${name} got ${await status}, not ${expected}`);
    const unknownCheck = await fetch(`http://127.0.0.1:${port}/api/check/unknown`);
    const unknownPayload = await unknownCheck.json() as any;
    assert(unknownCheck.status === 503 && unknownPayload.status === "error", "failed checks did not return a failing HTTP status");
    // fetch, because it reads an early 413 while the body is still being sent.
    const oversized = await fetch(`${origin}/api/action/backup`, { method: "POST", headers: fromPage, body: JSON.stringify({ confirm: true, padding: "x".repeat(70_000) }) });
    assert(oversized.status === 413, "action body limit did not fail closed");
    await consoleRouteChecks(port, origin, token);
  } finally {
    child.kill("SIGTERM");
  }
  await specLiterateChecks();
  // The repository status, and the Spec screen's rule editors, review diffs and prototype notes.
  await lineDiffChecks();
  skipped.push(...(await repoStatusChecks()));
  skipped.push(...(await repoAccessChecks()));
  await specRuleEditChecks();
  await reviewDiffChecks();
  await prototypeChecks();
  await specConsoleRouteChecks();
  await specConsoleViewChecks();
  skipped.push(...(await specSimulateChecks()));
  await consoleSpecChecks();
  await dafnyChecks();
  skillPackChecks();
  if (bareBinDir !== undefined) rmSync(bareBinDir, { recursive: true, force: true });
  rmSync(runState, { recursive: true, force: true });
  // On stderr, which verify.sh shows for a passing check (it drops a passing check's stdout).
  for (const note of skipped) console.error(`skipped: ${note}`);
  console.log("CI Agent Sync TypeScript checks passed");
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
