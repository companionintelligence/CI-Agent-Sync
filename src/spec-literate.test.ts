import "./run-state.test.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT, commandPath, runCommand } from "./core.ts";
import {
  deriveModuleName,
  extractStateGraph,
  loadLiterateSpecs,
  loadXConfig,
  parseLiterateSpec,
  scaffoldNewSpec,
} from "./spec-literate.ts";
import { signOff } from "./console-api.ts";
import { acceptChecks, alwaysChecks, reviewChecks, verifyChecks } from "./spec-kit.ts";
import { diffAgainstLock, readLockFile, writeLockFile } from "./spec-lock.ts";
import { STAGES, analyzeAndSynthesizeQuintModule, auditTestCitations, freezeStages, nextStep, notPassed, ruleCitations, runSpecPipeline, type StageOutcome, saveCounterexample, synthesizeLiterateQuintModule, unrunForTool, validateJsonlTrace } from "./spec-pipeline.ts";
import { openStudio, sendRaw } from "./console-spec.test.ts";
import { buildStudioPayload } from "./spec-payload.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function writeRel(root: string, rel: string, text: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, "utf8");
}

function withTemp(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "agent-sync-v2-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

const SAMPLE_BILLING_SPEC = `# Billing

## Story: Checkout

> As a shopper, I want to pay an order safely.

### Drafts become paid once authorized

\`\`\`quint
type Status = Draft | Paid
type SecretCard = str
type Order = { status: Status, amount: int, card: SecretCard }

pure val initial: Order = { status: Draft, amount: 0, card: "x" }

pure def canPay(o: Order, by: str, amount: int): bool = o.status == Draft and amount > 0
pure def pay(o: Order, by: str, amount: int): { state: Order, out: List[str] } = { state: { ...o, status: Paid, amount: amount }, out: List("charged") }
pure def declassifyLast4(c: SecretCard): str = c
pure def alwaysNonNegative(o: Order): bool = o.amount >= 0
pure def sometimesPaid(o: Order): bool = o.status == Paid
pure val eval_witness_sometimesPaid = (("pay", "alice", 10))
\`\`\`
`;

export async function specLiterateChecks(): Promise<void> {
  // 1. Module name derivation & path component rules.
  assert(deriveModuleName("spec/index.md").moduleName === "index", "spec/index.md -> index");
  assert(deriveModuleName("spec/billing/index.md").moduleName === "billing", "spec/billing/index.md -> billing");
  assert(deriveModuleName("spec/billing/payments.md").moduleName === "billing__payments", "spec/billing/payments.md -> billing__payments");
  assert(deriveModuleName("spec/BadDir/index.md").error !== undefined, "uppercase path segment must fail");

  // 2. Literate parser: fence nesting, role classification, reserved/near-miss rejections.
  const parsed = parseLiterateSpec(SAMPLE_BILLING_SPEC, "spec/billing/index.md");
  assert(parsed.ok && parsed.spec !== undefined, `valid literate spec failed: ${parsed.issues.map((i) => i.message).join("; ")}`);
  assert(parsed.spec.stateType === "Order", "stateType inferred from initial");
  assert(parsed.spec.hasSender, "by sender detected");
  assert(parsed.spec.hasEffects, "{ state, out } effects detected");
  assert(parsed.spec.secrets.includes("SecretCard"), "SecretCard detected");
  assert(parsed.spec.declassifiers.includes("declassifyLast4"), "declassifyLast4 detected");
  assert(parsed.spec.declarations.some((d) => d.name === "pay" && d.role === "transition"), "pay classified as transition");
  assert(parsed.spec.declarations.some((d) => d.name === "canPay" && d.role === "guard" && d.target === "pay"), "canPay classified as guard for pay");

  const graph = extractStateGraph(parsed.spec);
  assert(graph.nodes.some((n) => n.kind === "initial") && graph.edges.some((e) => e.label === "pay" && e.guard === "canPay"), "state graph extraction missed pay/canPay");

  // Four-backtick prose fence hiding ## and ### and ```quint
  const fencedProse = [
    "# Docs",
    "",
    "````markdown",
    "## Not a story",
    "### Not a rule",
    "```quint",
    "var bad: int",
    "```",
    "````",
    "",
    "## Story: Real",
    "",
    "### Real rule",
    "",
    "```quint",
    "pure val initial: int = 0",
    "```",
  ].join("\n");
  const fencedRes = parseLiterateSpec(fencedProse, "spec/index.md");
  assert(fencedRes.ok && fencedRes.spec?.stories.length === 1, `outer fence failed: ${fencedRes.issues.map((i) => i.message).join("; ")}`);

  const badSpec = `# Bad

## Story: Empty story

## Story: Bad Quint

### Reserved and var

\`\`\`quint
var x: int
pure val step: int = 1
pure def alwayspaid(x: int): bool = true
\`\`\`
`;
  const badRes = parseLiterateSpec(badSpec, "spec/bad.md");
  assert(!badRes.ok, "bad literate spec must fail");
  assert(badRes.issues.some((i) => i.message.includes("needs at least one ### rule")), "empty story not flagged");
  assert(badRes.issues.some((i) => i.message.includes('"var" is not allowed')), "var not flagged");
  assert(badRes.issues.some((i) => i.message.includes('reserved identifier "step"')), "reserved name not flagged");
  assert(badRes.issues.some((i) => i.message.includes("near-miss")), "near-miss alwayspaid not flagged");

  // 3. Temp repo tests: x.json, spec.exclude, spec.owners, spec/lock.json transitive deps, citations, JSONL traces, console.
  await withTemp(async (repo) => {
    writeRel(repo, "x.json", JSON.stringify({
      mode: "typescript",
      spec: { exclude: ["quint", "product"], owners: { billing: "apps/billing" } },
      cacheDir: ".spec-cache",
    }));
    writeRel(repo, "apps/billing/package.json", '{"name":"billing"}\n');
    writeRel(repo, "spec/quint/legacy.md", "# Ignored legacy prose\n");
    writeRel(repo, "spec/index.md", "# Product\n\n- [Billing](./billing/)\n- [Legacy](./quint/legacy.md)\n");
    writeRel(repo, "spec/billing/index.md", SAMPLE_BILLING_SPEC);
    writeRel(repo, "spec/billing/audit.md", `# Billing Audit

## Story: Audit

### Checks paid status

\`\`\`quint
import billing.* from "./index"
pure def alwaysAuditUsesStatus(o: Order): bool = o.status == Draft or o.status == Paid
\`\`\`
`);
    writeRel(repo, "apps/billing/src/policy.ts", `//@ verify\nexport function ok(n: number): boolean { return n >= 0; }\n`);
    writeRel(repo, "test/billing.test.ts", `// spec/billing/index.md, "Drafts become paid once authorized"\nexport const ok = true;\n`);
    writeRel(repo, "test/drivers/billing.ts", `import type { Order } from "../gen/billing.ts";\nexport const driver = {} as unknown as Order;\n`);
    writeRel(repo, "test/traces/billing.jsonl", '{"state":{"status":"Draft","amount":0}}\n{"event":{"type":"pay","amount":10},"state":{"status":"Paid","amount":10}}\n');

    const { config, issues: cfgIssues } = loadXConfig(repo);
    assert(cfgIssues.length === 0 && config.mode === "typescript" && config.owners.billing === "apps/billing", "x.json load failed");

    const loaded = loadLiterateSpecs(repo);
    assert(loaded.issues.length === 0 && loaded.specs.length === 3, `loadLiterateSpecs failed: ${loaded.issues.map((i) => i.message).join("; ")}`);
    assert(loaded.specs.find((s) => s.moduleName === "billing")?.owner === "apps/billing", "owner resolution failed");

    // scaffoldNewSpec refuses non-empty spec/index.md, plans without apply, and writes empty new nested spec
    const refuseNew = scaffoldNewSpec(repo, undefined, { apply: true });
    assert(!refuseNew.ok && !scaffoldNewSpec(repo, undefined, { apply: false }).ok, "spec new must not overwrite non-empty spec/index.md, nor plan to");
    const planNew = scaffoldNewSpec(repo, "billing/refunds", { apply: false });
    assert(planNew.ok && planNew.file === "spec/billing/refunds/index.md" && planNew.message.includes("pass --apply") && !existsSync(join(repo, "spec/billing/refunds")), `spec new without apply wrote or failed: ${JSON.stringify(planNew)}`);
    const okNew = scaffoldNewSpec(repo, "billing/refunds", { apply: true });
    assert(okNew.ok && existsSync(join(repo, "spec/billing/refunds/index.md")), "spec new failed for nested area");
    rmSync(join(repo, "spec/billing/refunds"), { recursive: true, force: true });

    // Lockfile write & transitive dependency diff check
    const initialDiff = diffAgainstLock(repo);
    assert(!initialDiff.lockPresent && initialDiff.findings.some((f) => f.kind === "declassify"), "missing lock diff should flag declassify");
    const written = writeLockFile(repo);
    assert(written.ok && existsSync(join(repo, "spec/lock.json")), `writeLockFile failed: ${written.error}`);
    const cleanDiff = diffAgainstLock(repo);
    assert(cleanDiff.lockPresent && cleanDiff.findings.length === 0, `expected clean lock diff, got: ${cleanDiff.findings.map((f) => f.detail).join("; ")}`);

    // Mutate Order in spec/billing/index.md and verify transitive finding in spec/billing/audit.md
    writeRel(repo, "spec/billing/index.md", SAMPLE_BILLING_SPEC.replace("amount: int", "amount: int, note: str").replace('card: "x" }', 'card: "x", note: "" }'));
    const transDiff = diffAgainstLock(repo);
    assert(
      transDiff.findings.some((f) => f.kind === "transitive-changed" && f.specFile === "spec/billing/audit.md" && (f.detail.includes("Order") || f.detail.includes("Draft"))),
      `transitive dependency change not detected: ${JSON.stringify(transDiff.findings)}`,
    );
    // Restore original for pipeline & console tests
    writeRel(repo, "spec/billing/index.md", SAMPLE_BILLING_SPEC);

    // Driver runtime import rejection & JSONL trace validation & counterexample persistence
    const citationClean = auditTestCitations(repo, loaded.specs);
    assert(citationClean.issues.length === 0 && citationClean.citedFiles === 1, "clean citation audit failed");
    writeRel(repo, "test/drivers/bad.ts", `import { pay } from "../gen/billing.ts";\nexport { pay };\n`);
    const citationBad = auditTestCitations(repo, loaded.specs);
    assert(citationBad.issues.some((i) => i.file === "test/drivers/bad.ts" && i.reason.includes("types only")), "runtime driver import not caught");
    rmSync(join(repo, "test/drivers/bad.ts"));

    // A cited heading is one the cited spec has: its title, a story or a rule, quotes and all. A
    // file named alone is no error, but cites nothing.
    const quoted = parseLiterateSpec(`# Quoted\n\n## Story: Words\n\n### A "draft" stays a draft\n\n\`\`\`quint\npure val lawKept: bool = true\n\`\`\`\n`, "spec/quoted.md").spec!;
    writeRel(repo, "test/headings.test.ts", [
      "// @spec spec/billing/index.md",
      '// spec/billing/audit.md, "Billing Audit"',
      '// spec/billing/audit.md, "Audit"',
      '// spec/billing/audit.md, "Story: Audit"',
      '// spec/billing/audit.md, "Checks paid status", as the story asks',
      'ok(); // spec/quoted.md, "A "draft" stays a draft"',
      "",
    ].join("\n"));
    const cited = auditTestCitations(repo, [...loaded.specs, quoted]);
    assert(cited.issues.length === 0, `headings the specs have read ${JSON.stringify(cited.issues)}`);
    assert(JSON.stringify(cited.fileOnly) === JSON.stringify([{ file: "test/headings.test.ts", spec: "spec/billing/index.md" }]), `a spec file named alone reads ${JSON.stringify(cited.fileOnly)}`);
    writeRel(repo, "test/headings.test.ts", [
      '// spec/billing/index.md, "Drafts become paid once authorized"',
      '// spec/billing/index.md, "Drafts become paid once authorised"',
      '// @spec spec/billing/audit.md, "Drafts become paid once authorized"',
      'ok(); // spec/quoted.md, "A "sent" stays a draft"',
      "",
    ].join("\n"));
    const missing = auditTestCitations(repo, [...loaded.specs, quoted]).issues.map((issue) => `${issue.file}: ${issue.reason}`);
    assert(JSON.stringify(missing) === JSON.stringify([
      'test/headings.test.ts: cites "Drafts become paid once authorised", a heading spec/billing/index.md does not have',
      'test/headings.test.ts: cites "Drafts become paid once authorized", a heading spec/billing/audit.md does not have',
      'test/headings.test.ts: cites "A "sent" stays a draft", a heading spec/quoted.md does not have',
    ]), `headings the specs lack read ${JSON.stringify(missing)}`);
    writeRel(repo, "test/headings.test.ts", '// spec/billing/index.md, "Drafts become paid once authorised"\n');
    const named = (await runSpecPipeline(repo)).stages.find((s) => s.stage === "tests")!;
    assert(named.status === "error" && named.reason.includes('cites "Drafts become paid once authorised"'), `a heading no spec has reads ${JSON.stringify(named)}`);
    // Any heading of the file, at any level and with or without closing hashes; and each further
    // heading quoted after the first, though not words in quotes inside a sentence, nor a quoted
    // list that runs on into one.
    const probe = parseLiterateSpec(`# Probe ###\n\n## Story: Count ##\n\n### Counting up ###\n\n#### Edge cases\n\n\`\`\`quint\npure val lawKept: bool = true\n\`\`\`\n\n\`\`\`text\n#### Fenced\n\`\`\`\n`, "spec/probe.md").spec!;
    writeRel(repo, "test/headings.test.ts", [
      '// spec/probe.md, "Probe", "Count" and "Edge cases"',
      '// spec/probe.md, "Probe ###"',
      '// spec/probe.md, "Counting up", "count" is the field it reads',
      '// spec/probe.md, "Edge cases", "Counting up".',
      '// spec/probe.md, "Counting up", "x" and "y" are the inputs',
      '// spec/probe.md, "Counting up", "count", "total" are the fields',
      "",
    ].join("\n"));
    const found = auditTestCitations(repo, [...loaded.specs, probe]);
    assert(found.issues.length === 0, `headings of any level read ${JSON.stringify(found.issues)}`);
    const rules = ruleCitations(repo, [probe]).cited;
    assert([...rules].map(([rule, files]) => `${rule.heading}: ${files}`).join() === "Counting up ###: test/headings.test.ts", `a rule cited further along reads ${JSON.stringify([...rules])}`);
    writeRel(repo, "test/headings.test.ts", [
      '// spec/probe.md, "Fenced"',
      '// spec/probe.md, "Counting up", "Never negativ"',
      '// spec/probe.md, "Counting up" and "Edge case"',
      '// spec/probe.md, "Counting up", "Edge case", "Probes"; see below',
      '// spec/probe.md, "Counting up", "Edge one", "Counting up" (boundaries)',
      '// spec/probe.md, "Counting up", "Edge two" \u2014 boundaries',
      '// spec/probe.md, "Counting up", "Edge three" - boundaries',
      '// spec/probe.md, "Counting up", "Edge four", "Left open',
      "",
    ].join("\n"));
    const lacking = auditTestCitations(repo, [...loaded.specs, probe]).issues.map((issue) => issue.reason.split(", a heading")[0]);
    assert(JSON.stringify(lacking) === JSON.stringify(['cites "Fenced"', 'cites "Never negativ"', 'cites "Edge case"', 'cites "Edge case"', 'cites "Probes"', 'cites "Edge one"', 'cites "Edge two"', 'cites "Edge three"', 'cites "Edge four"']), `headings the file lacks read ${JSON.stringify(lacking)}`);
    rmSync(join(repo, "test/headings.test.ts"));

    const traceOk = validateJsonlTrace(readFileSync(join(repo, "test/traces/billing.jsonl"), "utf8"), "test/traces/billing.jsonl");
    assert(traceOk.ok && traceOk.steps === 1, "valid jsonl trace rejected");
    assert(!validateJsonlTrace('{"event":{"type":"pay"}}\n', "bad.jsonl").ok, "jsonl without initial state must fail");

    const savedCx = saveCounterexample(repo, "billing", { steps: [{ type: "pay", amount: -1 }] });
    assert(savedCx.ok && savedCx.path && savedCx.path.startsWith("test/counterexamples/billing/"), "saveCounterexample failed");
    // A counterexample folder or file that is a link is not written through.
    const linkedCx = join(repo, "linked-cx");
    mkdirSync(join(linkedCx, "test"), { recursive: true });
    mkdirSync(join(linkedCx, "src"));
    symlinkSync("../src", join(linkedCx, "test", "counterexamples"));
    const throughFolder = saveCounterexample(linkedCx, "billing", { steps: [{ type: "pay", amount: -1 }] });
    assert(!throughFolder.ok && throughFolder.error === "test/counterexamples is a symbolic link" && readdirSync(join(linkedCx, "src")).length === 0, `a counterexample was written through a linked folder: ${JSON.stringify(throughFolder)}`);
    rmSync(join(linkedCx, "test", "counterexamples"));
    writeRel(linkedCx, "src/kept.json", "kept\n");
    mkdirSync(join(linkedCx, "test", "counterexamples", "billing"), { recursive: true });
    symlinkSync("../../../src/kept.json", join(linkedCx, savedCx.path));
    const throughFile = saveCounterexample(linkedCx, "billing", { steps: [{ type: "pay", amount: -1 }] });
    assert(!throughFile.ok && throughFile.error === `${savedCx.path} is a symbolic link` && readFileSync(join(linkedCx, "src", "kept.json"), "utf8") === "kept\n", `a counterexample was written through a linked file: ${JSON.stringify(throughFile)}`);
    rmSync(linkedCx, { recursive: true });

    // 10-stage pipeline
    const pipeline = await runSpecPipeline(repo);
    assert(pipeline.stages.length === STAGES.length, "expected all 10 stages");
    // Without Quint the specs are parsed but not typechecked, and the stage says so instead of passing.
    const modelStage = pipeline.stages.find((s) => s.stage === "model");
    if (commandPath("quint")) assert(modelStage?.status === "ok", `the model stage reads ${JSON.stringify(modelStage)}`);
    else assert(modelStage?.status === "skipped" && modelStage.reason.startsWith("quint is not installed"), `without Quint the model stage reads ${JSON.stringify(modelStage)}`);
    assert(pipeline.stages.find((s) => s.stage === "tests")?.status === "ok", "tests stage failed");
    assert(pipeline.stages.find((s) => s.stage === "traces")?.status === "ok", "traces stage failed");
    assert(pipeline.stages.find((s) => s.stage === "review")?.status === "ok", "review stage failed");
    // The check runs no replay, proof, exploration or tsc, so none of them reads as passed.
    for (const name of ["replay", "types", "proof", "explore"]) {
      const stage = pipeline.stages.find((s) => s.stage === name);
      assert(stage?.status === "skipped" && stage.reason.length > 0, `the ${name} stage does not report skipped: ${JSON.stringify(stage)}`);
    }

    // `spec studio` opens the console on this folder: payload, refused save, check and sign-off.
    assert(buildStudioPayload(repo).specs.length === 3, "the spec payload lost a spec");
    const studio = await openStudio(repo);
    try {
      const repos = JSON.parse((await studio.get("/api/console/repos")).text) as { repos: Array<{ id: string }> };
      assert(repos.repos.some((item) => item.id === studio.id), "spec studio does not list the folder it opened");
      const specs = await studio.get(`/api/console/specs?repo=${studio.id}`);
      assert(specs.status === 200 && (JSON.parse(specs.text) as { specs: unknown[] }).specs.length === 3, "the console does not show the opened folder's specs");

      // A request under a malformed host name is refused, and the console keeps serving.
      const refused = await sendRaw(studio.port, ["GET / HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n"]);
      assert(/^HTTP\/1\.1 [45]\d\d /u.test(refused), `a malformed host name got: ${refused.slice(0, 40)}`);
      assert((await studio.get("/healthz")).status === 200, "the console stopped after a malformed host name");

      const escapeSave = await studio.post("spec-save", { file: "spec/../../outside.md", content: "hack" });
      assert(escapeSave.status === 400 || escapeSave.status === 403, "traversal save must be refused");

      const check = await studio.post("spec-check", {});
      assert(check.status === 200 && check.body.status === "ok" && check.body.stages.length === 10, `console spec check failed: ${JSON.stringify(check.body).slice(0, 400)}`);

      const accept = await studio.post("spec-accept", {});
      // Without Quint nothing was typechecked or run, so there is nothing to sign off.
      if (commandPath("quint")) assert(accept.status === 200 && accept.body.status === "ok" && readLockFile(repo) !== undefined, `console sign-off failed: ${JSON.stringify(accept.body).slice(0, 400)}`);
      else assert(accept.status === 409 && String(accept.body.message).startsWith("Sign-off refused: model, always, sometimes did not run: quint is not installed"), `a sign-off without Quint answered ${accept.status}: ${JSON.stringify(accept.body).slice(0, 400)}`);
    } finally {
      await studio.stop();
    }
  });

  // 4. Synthesized Quint module, real quint typecheck/run (passing + planted failures), monorepo citations & explore targets.
  const synth = synthesizeLiterateQuintModule(parsed.spec);
  assert(synth.includes("module billing {"), "synthesizeLiterateQuintModule missing module header");
  assert(synth.includes("var __state: Order"), "synthesizeLiterateQuintModule missing __state");
  assert(synth.includes("action init = { __state' = initial }"), "synthesizeLiterateQuintModule missing init");
  assert(synth.includes("val __always_alwaysNonNegative: bool = alwaysNonNegative(__state)"), "missing __always_*");
  assert(synth.includes("val __not_sometimes_sometimesPaid: bool = not(sometimesPaid(__state))"), "missing __not_sometimes_*");

  await withTemp(async (repo) => {
    writeRel(repo, "spec/hono/index.md", `# Hono Billing

## Story: Billing counter

### Increments safely

\`\`\`quint
type CounterState = { count: int, active: bool }
pure val initial: CounterState = { count: 0, active: false }
pure def canBump(c: CounterState, delta: int): bool = delta > 0
pure def bump(c: CounterState, delta: int): CounterState = { ...c, count: c.count + delta, active: true }
pure def alwaysNonNegativeCount(c: CounterState): bool = c.count >= 0
pure def sometimesActiveCount(c: CounterState): bool = c.active
\`\`\`
`);
    writeRel(repo, "apps/hono-app/test/billing.spec.ts", "export const ok = true;\n");
    writeRel(repo, "apps/web-app/test/bombadil.ts", "export const explore = true;\n");

    const loadedMono = loadLiterateSpecs(repo);
    const uncitedAudit = auditTestCitations(repo, loadedMono.specs);
    assert(
      uncitedAudit.checkedFiles === 1 && uncitedAudit.citedFiles === 0,
      `monorepo auditTestCitations failed: ${JSON.stringify(uncitedAudit)}`,
    );

    const monoPipeline = await runSpecPipeline(repo);
    const testsStage = monoPipeline.stages.find((s) => s.stage === "tests");
    assert(
      testsStage?.status === "warn" && testsStage.reason.includes("0 of 1 test file(s) cite any spec rule"),
      `expected tests warn when citedFiles===0, got ${JSON.stringify(testsStage)}`,
    );

    const exploreStage = monoPipeline.stages.find((s) => s.stage === "explore");
    assert(
      exploreStage?.reason.includes("apps/web-app/test/bombadil.ts"),
      `expected explore to detect apps/web-app/test/bombadil.ts, got ${JSON.stringify(exploreStage)}`,
    );

    if (commandPath("quint")) {
      assert(
        monoPipeline.stages.find((s) => s.stage === "model")?.status === "ok",
        `expected quint model stage ok, got ${JSON.stringify(monoPipeline.stages.find((s) => s.stage === "model"))}`,
      );
      assert(
        monoPipeline.stages.find((s) => s.stage === "always")?.status === "ok",
        `expected quint always stage ok, got ${JSON.stringify(monoPipeline.stages.find((s) => s.stage === "always"))}`,
      );
      assert(
        monoPipeline.stages.find((s) => s.stage === "sometimes")?.status === "ok",
        `expected quint sometimes stage ok, got ${JSON.stringify(monoPipeline.stages.find((s) => s.stage === "sometimes"))}`,
      );

      // Plant a broken always invariant and verify stage.always fails
      writeRel(repo, "spec/hono/index.md", `# Hono Billing

## Story: Billing counter

### Broken invariant

\`\`\`quint
type CounterState = { count: int }
pure val initial: CounterState = { count: 0 }
pure def inc(c: CounterState): CounterState = { count: c.count + 1 }
pure def alwaysZero(c: CounterState): bool = c.count == 0
pure def sometimesImpossible(c: CounterState): bool = c.count < 0
\`\`\`
`);
      const brokenAlways = await runSpecPipeline(repo);
      const alwaysStage = brokenAlways.stages.find((s) => s.stage === "always");
      assert(
        alwaysStage?.status === "error" && alwaysStage.reason.includes("alwaysZero"),
        `planted broken always invariant must fail stage.always, got ${JSON.stringify(alwaysStage)}`,
      );
      const sometimesStage = brokenAlways.stages.find((s) => s.stage === "sometimes");
      assert(
        sometimesStage?.status === "warn" && sometimesStage.reason.includes("witness sometimesImpossible not reached"),
        `unreached sometimes witness must warn, got ${JSON.stringify(sometimesStage)}`,
      );

      // Plant a Quint type error and verify stage.model fails
      writeRel(repo, "spec/hono/index.md", `# Bad Types

## Story: Bad type

### Type mismatch

\`\`\`quint
type BadState = { count: int }
pure val initial: BadState = { count: "wrong" }
\`\`\`
`);
      const brokenModel = await runSpecPipeline(repo);
      const modelStage = brokenModel.stages.find((s) => s.stage === "model");
      assert(
        modelStage?.status === "error" && modelStage.reason.includes("quint typecheck failed"),
        `broken Quint type must fail stage.model, got ${JSON.stringify(modelStage)}`,
      );
    }
  });

  definitionShapeChecks();
  stepDomainChecks();
  await signedDependencyChecks();
  await importedDependencyChecks();
  await unprovedExceptionChecks();
  await withoutQuintChecks();
  if (commandPath("quint")) await modelRunChecks();
  await idleTraceChecks();
  await citedRuleAndEventChecks();
  nextStepChecks();
  await specCheckCliChecks();
}

/** A definition is read however its head is laid out: over lines, with nested brackets or comments. */
/**
 * The strings the step picks a `str` from are "a", "b" and those the spec writes, compared ones
 * first, but not those of a comment or an import; a transition it cannot take is named, with why.
 */
function stepDomainChecks(): void {
  const synth = (quint: string) => {
    const parsed = parseLiterateSpec(`# Probe\n\n## Story: Count\n\n### Counting\n\n\`\`\`quint\n${quint}\n\`\`\`\n`, "spec/probe/index.md");
    assert(parsed.ok && parsed.spec, `the probe spec did not parse: ${JSON.stringify(parsed.issues)}`);
    return analyzeAndSynthesizeQuintModule(parsed.spec);
  };
  const invited = synth([
    'import other.* from "./other"',
    "type State = { count: int, who: str }",
    'pure val initial: State = { count: 0, who: "nobody" } // "commented"',
    'pure val INVITED: Set[str] = Set("alice", "bob")',
    "pure def canJoin(s: State, name: str): bool = INVITED.contains(name) and name != \"carol\"",
    "pure def join(s: State, name: str): State = { count: s.count + 1, who: name }",
    "pure val NOTE = \"a back\\\\slash\"",
  ].join("\n"));
  assert(JSON.stringify(invited.strDomain) === JSON.stringify(["a", "b", "carol", "nobody", "alice", "bob"]), `the step picks a str from ${JSON.stringify(invited.strDomain)}`);
  assert(invited.code.includes('nondet __p1 = oneOf(Set("a", "b", "carol", "nobody", "alice", "bob"))') && invited.leftOut.length === 0, `the step of join reads ${invited.code}`);
  const many = synth(["type State = { n: int }", "pure val initial: State = { n: 0 }", `pure val NAMES = Set(${Array.from({ length: 14 }, (_, i) => `"n${i}"`).join(", ")})`].join("\n"));
  assert(many.strDomain.length === 12 && many.strDomain.at(-1) === "n9", `a spec with many strings gives the step ${JSON.stringify(many.strDomain)}`);
  const commands = synth(["type State = { n: int }", "type Cmd = Add(int) | Clear", "pure val initial: State = { n: 0 }", "pure def execute(s: State, c: Cmd): State = s", "pure def bump(s: State): State = { n: s.n + 1 }"].join("\n"));
  assert(JSON.stringify(commands.leftOut) === JSON.stringify([{ name: "execute", why: "the step cannot pick its parameter `c: Cmd`" }]) && commands.events.map((event) => event.name).join() === "bump", `the left-out events read ${JSON.stringify(commands.leftOut)}`);
}

function definitionShapeChecks(): void {
  const quint = [
    "type State = { n: int }",
    "pure val initial: State = { n: 0 }",
    "pure def sink(",
    "  s: State",
    "): State = { n: -100 }",
    "pure def alwaysAfter(s: State)",
    "  : bool = s.n >= 0",
    "pure def alwaysNext(s: State): bool",
    "  = s.n >= 0",
    "pure def pick(s: State, p: (int, int)): State = { n: p._1 }",
    "pure def bag(s: State, p: Set[(int, int)]): State = s",
    "pure def record(s: State, p: { a: (int, int), b: str }): State = s",
    "pure def mapN(s: State, f: (int) => int): State = { n: f(s.n) }",
    "pure def noted(s: State /* the (current) state = now */): State = s",
    "  pure def indented(",
    "    s: State",
    "  ): State = s",
    "pure def sometimesTen(",
    "  s: State",
    "): bool = s.n == 10",
    "/* pure def alwaysGone(s: State): bool = false */",
    "pure def alwaysFlag: bool = true",
    "pure def outer(s: State): State = {",
    "  pure def inner(",
    "    x: int",
    "  ): int = x",
    "  { n: inner(s.n) }",
    "}",
  ].join("\n");
  const { spec, issues } = parseLiterateSpec(`# Shapes\n\n## Story: Count\n\n### Shapes\n\n\`\`\`quint\n${quint}\n\`\`\`\n`, "spec/shapes.md");
  assert(spec && issues.length === 0, `the shapes spec does not load: ${JSON.stringify(issues)}`);
  const roles = Object.fromEntries(spec.declarations.map((decl) => [decl.name, decl.role]));
  const expected = { State: "type", initial: "initial", sink: "transition", alwaysAfter: "always", alwaysNext: "always", pick: "transition", bag: "transition", record: "transition", mapN: "transition", noted: "transition", indented: "transition", sometimesTen: "sometimes", alwaysFlag: "always", outer: "transition" };
  assert(JSON.stringify(roles) === JSON.stringify(expected), `the definitions read ${JSON.stringify(roles)}`);
  const params = (name: string) => spec.declarations.find((decl) => decl.name === name)!.params.map((param) => param.type);

  // A truth value named like a rule states that rule; any other constant stays a definition.
  const constants = [
    "type Flag = bool",
    "pure val alwaysDeclared: bool = false",
    "pure val sometimesInferred = 1 > 2",
    "pure val alwaysBelow: bool =",
    "  false",
    "pure val stepAliased: Flag = false",
    "pure val leadsToNowhere: bool = false",
    "pure val lawNever: bool = false",
    "pure val refinesNothing: bool = false",
    "pure val alwaysHasValues: bool = false",
    "pure val stepSize: int = 2",
    "pure val stepCount = 2",
    "pure val lawName = \"commutes\"",
    "pure val alwaysNames = Set(\"a\", \"b\")",
    "pure val stepDefaults = { size: 2 }",
    "pure val amountValues = Set(1, 2)",
  ].join("\n");
  const read = parseLiterateSpec(`# Constants\n\n## Story: Count\n\n### Constants\n\n\`\`\`quint\n${constants}\n\`\`\`\n`, "spec/constants.md").spec!;
  const stated = read.declarations.map((decl) => `${decl.name}:${decl.role}`).join(" ");
  assert(stated === "Flag:type alwaysDeclared:always sometimesInferred:sometimes alwaysBelow:always stepAliased:step leadsToNowhere:leadsTo lawNever:law refinesNothing:refines alwaysHasValues:always stepSize:helper stepCount:helper lawName:helper alwaysNames:helper stepDefaults:helper amountValues:values", `the constants read ${stated}`);
  assert(JSON.stringify([params("pick"), params("mapN"), params("noted")]) === JSON.stringify([["State", "(int, int)"], ["State", "(int) => int"], ["State"]]), `the parameter types read ${JSON.stringify([params("pick"), params("mapN"), params("noted")])}`);

  // Without a type written, only a body that can be nothing but a truth value states a rule; a
  // function from the state typed as one states it over the state.
  const bodies = [
    "pure val alwaysDeclared: bool = true",
    "pure def isOk(x: int): bool = x > 0",
    "pure val alwaysSpread =\n  Set(1, 2)",
    "pure val sometimesListed = [\"a\", \"b\"]",
    "pure val alwaysNested = Set(\n  Set(1),\n)",
    "pure val alwaysRecord = {\n  n: 0\n}",
    "pure val alwaysSum = initial.n + 5",
    "pure val alwaysUnion = Set(1).union(Set(2))",
    "pure val sometimesLimit = 1 + 2",
    "pure val alwaysPair = (1 == 1, 2)",
    "pure val stepSum = 1 + 1",
    "pure val alwaysByIf = if (true) 1 else 2",
    "pure def alwaysTyped: Set[str] = Set(\"a\")",
    "pure def lawTyped: int = 3",
    "pure val alwaysJoined =\n  1 > 0\n    and 2 > 1",
    "pure val sometimesAsked = Set(1).forall(x => x > 0)",
    "pure val alwaysCalled = isOk(1)",
    "pure val lawWrapped = ((alwaysDeclared) or false)",
    "pure def alwaysShaped: (State) => bool = s => s.n >= 0",
    "pure def stepShaped: (State, State) => bool = (a, b) => b.n >= a.n",
  ].join("\n");
  const shaped = parseLiterateSpec(`# Bodies\n\n## Story: Count\n\n### Bodies\n\n\`\`\`quint\n${bodies}\n\`\`\`\n`, "spec/bodies.md").spec!;
  const bodyRoles = shaped.declarations.map((decl) => `${decl.name}:${decl.role}`).join(" ");
  assert(bodyRoles === "alwaysDeclared:always isOk:helper alwaysSpread:helper sometimesListed:helper alwaysNested:helper alwaysRecord:helper alwaysSum:helper alwaysUnion:helper sometimesLimit:helper alwaysPair:helper stepSum:helper alwaysByIf:helper alwaysTyped:helper lawTyped:helper alwaysJoined:always sometimesAsked:sometimes alwaysCalled:always lawWrapped:law alwaysShaped:always stepShaped:step", `the bodies read ${bodyRoles}`);
  const typesOf = (name: string) => shaped.declarations.find((decl) => decl.name === name)!;
  assert(JSON.stringify([typesOf("alwaysShaped").params.map((param) => param.type), typesOf("alwaysShaped").returnType, typesOf("stepShaped").params.map((param) => param.type)]) === JSON.stringify([["State"], "bool", ["State", "State"]]), `the function types read ${JSON.stringify([typesOf("alwaysShaped"), typesOf("stepShaped")])}`);

  // So is an `if` or `match` whose every branch can only be a truth value, and the name of a
  // definition written without a type that can only be one, through others in any order. A name
  // a parameter or a pattern binds is not that definition, and a body that opens with a
  // definition of its own is not read.
  const branched = [
    "type Mode = On | Off(int)",
    "pure val mode: Mode = On",
    "pure val alwaysBegun = begun",
    "pure val begun = started",
    "pure val started = true",
    "pure def isPositive(n) = n > 0",
    "pure def same(started) = started",
    "pure val alwaysChosen = if (1 > 0) false else true",
    "pure val alwaysChained = if (true) if (false) true else false else 1 == 1",
    "pure val alwaysCounted = if (true) 1 else 2",
    "pure val sometimesMatched = match mode {\n  | On => true\n  | Off(n) => n > 0\n}",
    "pure val sometimesBound = match mode { | On => true | Off(started) => started }",
    "pure val alwaysStarted = started",
    "pure val alwaysPositive = isPositive(3)",
    "pure val alwaysSame = same(3)",
    "pure val alwaysLet =\n  val limit = 1\n  limit > 0",
  ].join("\n");
  const chosen = parseLiterateSpec(`# Branches\n\n## Story: Count\n\n### Branches\n\n\`\`\`quint\n${branched}\n\`\`\`\n`, "spec/branches.md").spec!;
  const branchRoles = chosen.declarations.map((decl) => `${decl.name}:${decl.role}`).join(" ");
  assert(branchRoles === "Mode:type mode:helper alwaysBegun:always begun:helper started:helper isPositive:helper same:helper alwaysChosen:always alwaysChained:always alwaysCounted:helper sometimesMatched:sometimes sometimesBound:helper alwaysStarted:always alwaysPositive:always alwaysSame:helper alwaysLet:helper", `the branches read ${branchRoles}`);
}

/** Without Quint nothing typechecks or runs the model, so no stage of it reads as passed. */
async function withoutQuintChecks(): Promise<void> {
  await withTemp(async (repo) => {
    writeRel(repo, "spec/counter.md", "# Counter\n\n## Story: Count\n\n### Counting\n\n```quint\ntype State = { count: int }\npure val initial: State = { count: 0 }\npure def bump(s: State): State = { count: s.count + 1 }\npure def alwaysNotNegative(s: State): bool = s.count >= 0\n```\n");
    const path = process.env.PATH;
    process.env.PATH = join(repo, "no-tools");
    let stages: ReadonlyArray<StageOutcome>;
    try {
      stages = (await runSpecPipeline(repo)).stages;
    } finally {
      process.env.PATH = path;
    }
    for (const name of ["model", "always", "sometimes", "replay"]) {
      const stage = stages.find((s) => s.stage === name);
      assert(stage?.status === "skipped", `without Quint the ${name} stage reads ${JSON.stringify(stage)}`);
    }
    // The unsigned spec waits for review, which comes first; past that, the missing tool does.
    const next = nextStep(stages.map((stage) => (stage.stage === "review" ? { ...stage, status: "ok" as const } : stage)));
    assert(next.stage === "model" && next.action.startsWith("Install the pinned tool to stop skipping model"), `without Quint the next step reads ${JSON.stringify(next)}`);
  });
}

/**
 * A dependency the lock does not list counts as signed off while the lock records the rule that
 * defines it as it reads now; a changed definition, or a listed one that is gone, is a change.
 */
async function signedDependencyChecks(): Promise<void> {
  await withTemp((repo) => {
    const spec = (limit: number) => writeRel(repo, "spec/probe.md", `# Probe\n\n## Story: Count\n\n### Limits\n\n\`\`\`quint\npure val limit: int = ${limit}\n\`\`\`\n\n### Counting\n\n\`\`\`quint\ntype State = { count: int }\npure def below(s: State): bool = s.count < limit\n\`\`\`\n`);
    const counting = "Story: Count / Counting";
    const findings = () => diffAgainstLock(repo).findings.map((finding) => `${finding.kind} ${finding.key}`).join("; ");
    const relist = (deps: Record<string, string> | undefined) => {
      const lock = JSON.parse(readFileSync(join(repo, "spec/lock.json"), "utf8"));
      lock.specs["spec/probe.md"][counting].deps = deps;
      writeRel(repo, "spec/lock.json", `${JSON.stringify(lock)}\n`);
    };
    spec(3);
    assert(writeLockFile(repo).ok, "the probe was not signed off");
    const listed = readLockFile(repo)!.specs["spec/probe.md"][counting];
    assert(typeof listed === "object" && Object.keys(listed.deps ?? {}).join() === "limit (Story: Count / Limits)", `the dependency reads ${JSON.stringify(listed)}`);
    // As an earlier reading of the same specs signed them off, without the dependency.
    relist(undefined);
    assert(findings() === "", `a dependency on an unchanged rule reads as a change: ${findings()}`);
    spec(4);
    assert(findings() === `model-changed Story: Count / Limits; transitive-changed ${counting}`, `a changed definition reads ${findings()}`);
    spec(3);
    relist({ "gone (Story: Count / Limits)": "0".repeat(64) });
    assert(findings() === `transitive-changed ${counting}`, `a listed dependency that is gone reads ${findings() || "as signed off"}`);
  });
}

/** A counter with one transition, `bump`, and one rule, "Counting". */
const COUNTER_SPEC = "# Counter\n\n## Story: Count\n\n### Counting\n\n```quint\ntype State = { count: int }\npure val initial: State = { count: 0 }\npure def bump(s: State): State = { count: s.count + 1 }\n```\n";

/**
 * A name a rule uses stands for its own module's definition, else for the one its module's
 * imports bring in, directly or passed on with `export`, and a dependency's own names are read
 * where it is defined: a definition of the same name in a spec the module does not import is
 * none of the rule's. A name two imports bring in is counted from both, and named.
 */
async function importedDependencyChecks(): Promise<void> {
  await withTemp(async (repo) => {
    const block = (quint: string) => `\`\`\`quint\n${quint}\n\`\`\``;
    writeRel(repo, "spec/alpha.md", `# Alpha\n\n## Story: Alpha\n\n### Alpha cash\n\n${block("type Cents = str\ntype Money = { cents: Cents }")}\n`);
    const money = (cents: string) => writeRel(repo, "spec/money.md", `# Money\n\n## Story: Money\n\n### Cents\n\n${block(`type Cents = ${cents}`)}\n\n### Money holds cents\n\n${block("type Money = { amount: Cents }")}\n`);
    money("int");
    writeRel(repo, "spec/shop.md", `# Shop\n\n## Story: Shop\n\n### The till\n\n${block('import money.* from "./money"\ntype Shop = { till: Money }')}\n`);
    writeRel(repo, "spec/kiosk.md", `# Kiosk\n\n## Story: Kiosk\n\n### The drawer\n\n${block('import money as M from "./money"\ntype Drawer = { cash: M::Money }')}\n`);
    // A module passes on what it imports with `export`.
    writeRel(repo, "spec/relay.md", `# Relay\n\n## Story: Relay\n\n### Passing money on\n\n${block('import money.* from "./money"\nexport money.*')}\n`);
    writeRel(repo, "spec/stall.md", `# Stall\n\n## Story: Stall\n\n### The stall\n\n${block('import relay.* from "./relay"\ntype Stall = { cash: Money }')}\n`);
    assert(writeLockFile(repo).ok, "the shop was not signed off");
    const deps = (file: string, key: string) => {
      const entry = readLockFile(repo)!.specs[file][key];
      return typeof entry === "object" ? Object.keys(entry.deps ?? {}).join("; ") : "";
    };
    const fromMoney = "Cents (spec/money.md: Story: Money / Cents); Money (spec/money.md: Story: Money / Money holds cents)";
    assert(deps("spec/shop.md", "Story: Shop / The till") === fromMoney, `a rule that imports money depends on ${deps("spec/shop.md", "Story: Shop / The till")}`);
    assert(deps("spec/kiosk.md", "Story: Kiosk / The drawer") === fromMoney, `a rule that names money's Money through an alias depends on ${deps("spec/kiosk.md", "Story: Kiosk / The drawer")}`);
    assert(deps("spec/stall.md", "Story: Stall / The stall") === fromMoney, `a rule that imports a module that passes money on depends on ${deps("spec/stall.md", "Story: Stall / The stall")}`);
    const findings = () => diffAgainstLock(repo).findings.map((finding) => `${finding.kind} ${finding.specFile}: ${finding.key}`).sort().join("; ");
    // As an earlier reading signed the till off, with the same names found in the first spec that has them.
    const lock = JSON.parse(readFileSync(join(repo, "spec/lock.json"), "utf8"));
    const alpha = lock.specs["spec/alpha.md"]["Story: Alpha / Alpha cash"].quint;
    lock.specs["spec/shop.md"]["Story: Shop / The till"].deps = { "Cents (spec/alpha.md: Story: Alpha / Alpha cash)": alpha, "Money (spec/alpha.md: Story: Alpha / Alpha cash)": alpha };
    writeRel(repo, "spec/lock.json", `${JSON.stringify(lock)}\n`);
    assert(findings() === "", `a dependency an earlier reading found in a spec the rule does not import reads as a change: ${findings()}`);
    // A change to the imported type is a change to the rules that use it.
    money("bool");
    assert(findings() === "model-changed spec/money.md: Story: Money / Cents; transitive-changed spec/kiosk.md: Story: Kiosk / The drawer; transitive-changed spec/money.md: Story: Money / Money holds cents; transitive-changed spec/shop.md: Story: Shop / The till; transitive-changed spec/stall.md: Story: Stall / The stall", `a changed imported type reads ${findings()}`);
    money("int");
    // A name two imports bring in is counted from both, and named: Quint reads it as a clash.
    writeRel(repo, "spec/both.md", `# Both\n\n## Story: Both\n\n### Either till\n\n${block('import alpha.* from "./alpha"\nimport money.* from "./money"\ntype Till = { till: Money }')}\n`);
    assert(writeLockFile(repo).ok, "the specs were not signed off again");
    assert(deps("spec/both.md", "Story: Both / Either till") === "Cents (spec/alpha.md: Story: Alpha / Alpha cash); Cents (spec/money.md: Story: Money / Cents); Money (spec/alpha.md: Story: Alpha / Alpha cash); Money (spec/money.md: Story: Money / Money holds cents)", `a name two imports bring in is counted as ${deps("spec/both.md", "Story: Both / Either till")}`);
    const unclear = diffAgainstLock(repo).ambiguous ?? [];
    assert(unclear.length === 1 && unclear[0].specFile === "spec/both.md" && unclear[0].symbol === "Money" && unclear[0].definedIn.join() === 'spec/alpha.md ("Story: Alpha / Alpha cash"),spec/money.md ("Story: Money / Money holds cents")', `the ambiguous name reads ${JSON.stringify(unclear)}`);
    const said = (await runSpecPipeline(repo)).checks.filter((check) => check.id.startsWith("review.ambiguous"));
    assert(said.length === 1 && said[0].status === "warn" && said[0].detail.startsWith("spec/both.md: `Money` could be the definition in spec/alpha.md") && said[0].detail.endsWith("import only the module that should define it"), `the check says of the ambiguous name ${JSON.stringify(said)}`);
    const reviewed = reviewChecks({ repo }).checks.filter((check) => check.id === "review.lock.ambiguous");
    assert(reviewed.length === 1 && reviewed[0].status === "warn", `spec review says of the ambiguous name ${JSON.stringify(reviewed)}`);
  });
}

/**
 * A sign-off keeps the unproved exceptions recorded, from the command line or the console.
 * `--unproved UNIT=REASON` records one only for a `//@` contract the repository has, and one
 * whose function is gone is an obsolete exception that the next sign-off clears and names.
 */
async function unprovedExceptionChecks(): Promise<void> {
  await withTemp(async (workspace) => {
    const repo = join(workspace, "pay-app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeRel(repo, "spec/counter.md", COUNTER_SPEC);
    const contract = (name: string) => writeRel(repo, "src/pay.ts", `//@ ensures \\result >= 0\nexport function ${name}(total: number): number {\n  return Math.max(0, total);\n}\n`);
    contract("refund");
    const reason = "the total is checked where it is read";
    const kept = JSON.stringify({ "src/pay.ts#refund": reason });
    const exceptions = () => JSON.stringify(readLockFile(repo)?.unproved ?? {});
    const line = (checks: ReadonlyArray<{ id: string; status: string; detail: string }>, id: string) => checks.find((check) => check.id === id);
    // On the command line the flag takes UNIT=REASON.
    const cli = (...flags: string[]) => runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "spec", "accept", "--repo", repo, ...flags], { cwd: ROOT, timeoutMs: 120_000 });
    const bare = cli("--unproved");
    assert(bare.exitCode === 2 && bare.stderr.includes("--unproved needs a value"), `--unproved without a value exits ${bare.exitCode}: ${bare.stderr}`);
    const unitOnly = cli("--unproved", "src/pay.ts");
    assert(unitOnly.exitCode === 2 && unitOnly.stderr.includes("--unproved src/pay.ts is not UNIT=REASON"), `--unproved without a reason exits ${unitOnly.exitCode}: ${unitOnly.stderr}`);
    let run = await acceptChecks({ repo, apply: true, unproved: { "src/pay.ts#refund": reason } });
    // Without Quint the model did not run, so nothing is signed off, an exception included.
    if (!commandPath("quint")) {
      assert(line(run.checks, "accept.lock")?.detail.startsWith("not signed off: model, always, sometimes did not run: quint is not installed") && exceptions() === "{}", `a sign-off without Quint reads ${JSON.stringify(run.checks)} and left ${exceptions()}`);
      return;
    }
    assert(line(run.checks, "accept.unproved.src/pay.ts#refund")?.detail === `recorded an unproved exception: ${reason}` && exceptions() === kept, `an exception was not recorded: ${exceptions()} ${JSON.stringify(run.checks)}`);
    // A sign-off without the flag keeps it.
    run = await acceptChecks({ repo, apply: true });
    assert(line(run.checks, "accept.lock")?.status === "ok" && exceptions() === kept, `a sign-off without --unproved left ${exceptions()}`);
    // One that names no contract covers nothing, and nothing is written.
    for (const [unit, says] of [["src/pay.ts#payout", "names payout, which src/pay.ts does not have"], ["src/gone.ts", "names src/gone.ts, which does not exist or holds no `//@` contract"]]) {
      run = await acceptChecks({ repo, apply: true, unproved: { [unit]: reason } });
      const refused = line(run.checks, "accept.unproved");
      assert(refused?.status === "error" && refused.detail.startsWith(`the unproved exception "${unit}" ${says}, so it would cover nothing`) && refused.detail.endsWith("; nothing was written") && exceptions() === kept, `an exception for ${unit} reads ${JSON.stringify(run.checks)}`);
    }
    // A function that is gone leaves an obsolete exception: the check names it, and the next sign-off clears it.
    contract("payout");
    const obsolete = diffAgainstLock(repo).findings.filter((finding) => finding.kind === "obsolete-exception").map((finding) => finding.detail);
    assert(obsolete.join() === 'unproved exception "src/pay.ts#refund" names refund, which src/pay.ts does not have; accept clears it', `the obsolete exception reads ${JSON.stringify(obsolete)}`);
    const dry = await acceptChecks({ repo, apply: false });
    assert(line(dry.checks, "accept.unproved.src/pay.ts#refund")?.detail === "would clear the unproved exception: it names refund, which src/pay.ts does not have" && exceptions() === kept, `the dry run reads ${JSON.stringify(dry.checks)}`);
    run = await acceptChecks({ repo, apply: true });
    assert(line(run.checks, "accept.unproved.src/pay.ts#refund")?.detail === "cleared the unproved exception: it names refund, which src/pay.ts does not have" && exceptions() === "{}", `the sign-off of an obsolete exception reads ${JSON.stringify(run.checks)} and left ${exceptions()}`);
    // The console's sign-off keeps an exception that applies, and clears one that does not.
    contract("refund");
    assert((await acceptChecks({ repo, apply: true, unproved: { "src/pay.ts#refund": reason } })).checks.some((check) => check.id === "accept.lock" && check.status === "ok"), "the exception was not recorded again");
    const saved = process.env.CI_ROOT;
    process.env.CI_ROOT = workspace;
    try {
      const signed = await signOff("pay-app");
      assert(signed.status === 200 && exceptions() === kept, `the console's sign-off left ${exceptions()}: ${JSON.stringify(signed)}`);
      contract("payout");
      const cleared = await signOff("pay-app");
      assert(cleared.status === 200 && String(cleared.body.message).includes("; cleared 1 unproved exception(s) that no longer apply: src/pay.ts#refund") && exceptions() === "{}", `the console's sign-off of an obsolete exception answers ${JSON.stringify(cleared)} and left ${exceptions()}`);
    } finally {
      if (saved === undefined) delete process.env.CI_ROOT;
      else process.env.CI_ROOT = saved;
    }
  });
}

/** A trace of the initial state alone shows no behaviour, so the traces stage does not pass on it. */
async function idleTraceChecks(): Promise<void> {
  await withTemp(async (repo) => {
    writeRel(repo, "spec/counter.md", COUNTER_SPEC);
    writeRel(repo, "test/traces/counter.jsonl", '{"state":{"count":0}}\n');
    writeRel(repo, "test/traces/stepped.jsonl", '{"state":{"count":0}}\n{"event":{"type":"bump"},"state":{"count":1}}\n');
    const { stages } = await runSpecPipeline(repo);
    const traces = stages.find((stage) => stage.stage === "traces");
    assert(traces?.status === "warn" && traces.reason === "no step after the initial state in test/traces/counter.jsonl; 2 JSONL trace(s) validated (1 step(s))", `a trace with no step reads ${JSON.stringify(traces)}`);
    assert(nextStep([traces]).action.startsWith("A trace of the initial state alone"), "a trace with no step did not get its own fix");
  });
}

/**
 * A test cites a spec only by a rule or heading after its file; one that names the file alone
 * cites nothing and is named. A trace's events are compared by name with the transitions of
 * the specs, and the traces stage says when they could not be.
 */
async function citedRuleAndEventChecks(): Promise<void> {
  const stageOf = (result: Awaited<ReturnType<typeof runSpecPipeline>>, name: string) => result.stages.find((stage) => stage.stage === name)!;
  await withTemp(async (repo) => {
    writeRel(repo, "spec/counter.md", COUNTER_SPEC);
    writeRel(repo, "test/a.test.ts", "// The counter's behaviour: see spec/counter.md\nexport const a = 1;\n");
    // A path in code or in a link is not a citation, and does not count as one.
    writeRel(repo, "test/b.test.ts", 'export const read = "spec/counter.md";\nexport const link = "https://example.com/spec/counter.md";\n');
    const alone = await runSpecPipeline(repo);
    assert(stageOf(alone, "tests").status === "warn" && stageOf(alone, "tests").reason === "a spec named without a rule in test/a.test.ts (spec/counter.md); 0 of 2 test file(s) cite any spec rule", `a spec file named alone reads ${JSON.stringify(stageOf(alone, "tests"))}`);
    const named = alone.checks.filter((check) => check.id.startsWith("tests."));
    assert(named.length === 1 && named[0].id === "tests.test/a.test.ts" && named[0].status === "warn" && named[0].detail.endsWith('as `// spec/counter.md, "<rule heading>"`'), `the test that names a spec file alone reads ${JSON.stringify(named)}`);
    assert(nextStep([stageOf(alone, "tests")]).action.startsWith("A test that names a spec file but none of its rules"), "a spec file named alone did not get its own fix");
    writeRel(repo, "test/c.test.ts", '// spec/counter.md, "Counting"\nexport const c = 1;\n');
    const mixed = stageOf(await runSpecPipeline(repo), "tests");
    assert(mixed.status === "warn" && mixed.reason === "a spec named without a rule in test/a.test.ts (spec/counter.md); 3 test file(s) audited (1 citing a spec rule)", `a test that cites a rule beside one that names the file reads ${JSON.stringify(mixed)}`);
    writeRel(repo, "test/a.test.ts", '// spec/counter.md, "Count"\nexport const a = 1;\n');
    const cited = stageOf(await runSpecPipeline(repo), "tests");
    assert(cited.status === "ok" && cited.reason === "3 test file(s) audited (2 citing a spec rule)", `tests that cite a rule and a story read ${JSON.stringify(cited)}`);

    // An event is a transition of the specs, by name, as a string or as the "type" of an object.
    writeRel(repo, "test/traces/known.jsonl", '{"state":{"count":0}}\n{"event":{"type":"bump"},"state":{"count":1}}\n{"event":"bump"}\n');
    const known = stageOf(await runSpecPipeline(repo), "traces");
    assert(known.status === "ok" && known.reason === "1 JSONL trace(s) validated (2 step(s))", `a trace of the spec's events reads ${JSON.stringify(known)}`);
    writeRel(repo, "test/traces/bogus.jsonl", '{"state":{"count":0}}\n\n{"event":{"type":"teleport"}}\n{"event":"bump"}\n{"event":{"type":"selfDestruct","at":1}}\n');
    const bogus = await runSpecPipeline(repo);
    assert(stageOf(bogus, "traces").status === "warn" && stageOf(bogus, "traces").reason === "events no spec has as a transition: teleport (test/traces/bogus.jsonl:3), selfDestruct (test/traces/bogus.jsonl:5); 2 JSONL trace(s) validated (5 step(s))", `events no spec has read ${JSON.stringify(stageOf(bogus, "traces"))}`);
    const strange = bogus.checks.find((check) => check.id === "traces.test/traces/bogus.jsonl");
    assert(strange?.status === "warn" && strange.detail === "events no spec has as a transition: teleport (line 3), selfDestruct (line 5)", `the trace with events no spec has reads ${JSON.stringify(strange)}`);
    assert(nextStep([stageOf(bogus, "traces")]).action.startsWith("A trace records an event that no spec has as a transition"), "events no spec has did not get their own fix");
    rmSync(join(repo, "test/traces/bogus.jsonl"));
    // An event that names nothing cannot be compared, and the stage says so.
    writeRel(repo, "test/traces/unnamed.jsonl", '{"state":{"count":0}}\n{"event":{"kind":"bump"}}\n');
    const unnamed = stageOf(await runSpecPipeline(repo), "traces");
    assert(unnamed.status === "ok" && unnamed.reason === '2 JSONL trace(s) validated (3 step(s)); 1 event(s) not compared: no "type" names them, as at test/traces/unnamed.jsonl:2', `an event with no name reads ${JSON.stringify(unnamed)}`);
  });
  // With no literate spec, no event is compared.
  await withTemp(async (repo) => {
    writeRel(repo, "test/traces/known.jsonl", '{"state":{"count":0}}\n{"event":"bump"}\n');
    const traces = (await runSpecPipeline(repo)).stages.find((stage) => stage.stage === "traces")!;
    assert(traces.status === "ok" && traces.reason === "1 JSONL trace(s) validated (1 step(s)); events not compared: no literate spec names a transition", `a trace without a spec reads ${JSON.stringify(traces)}`);
  });
}

/** One spec, `probe`, with these Quint declarations, run through the pipeline. */
async function pipelineOf(quint: string): Promise<Awaited<ReturnType<typeof runSpecPipeline>>> {
  let result!: Awaited<ReturnType<typeof runSpecPipeline>>;
  await withTemp(async (repo) => {
    writeRel(repo, "spec/probe.md", `# Probe\n\n## Story: Count\n\n### Counting\n\n\`\`\`quint\ntype State = { count: int }\npure val initial: State = { count: 0 }\n${quint}\n\`\`\`\n`);
    result = await runSpecPipeline(repo);
  });
  return result;
}

/** A run counts only when it takes a step, and a goal only when a step reaches it. */
async function modelRunChecks(): Promise<void> {
  const stage = (result: Awaited<ReturnType<typeof runSpecPipeline>>, name: string): StageOutcome => result.stages.find((item) => item.stage === name)!;
  const property = (result: Awaited<ReturnType<typeof runSpecPipeline>>, decl: string) => result.properties.find((item) => item.decl === decl)?.status;

  const stuck = await pipelineOf("pure def canBump(s: State): bool = false\npure def bump(s: State): State = { count: s.count + 1 }\npure def alwaysAtMostOne(s: State): bool = s.count <= 1\npure def sometimesBumped(s: State): bool = s.count > 0");
  for (const name of ["always", "sometimes"]) assert(stage(stuck, name).status === "error" && stage(stuck, name).reason.startsWith("no step was taken for probe."), `a model that never steps passes ${name}: ${JSON.stringify(stage(stuck, name))}`);
  assert(property(stuck, "alwaysAtMostOne") === "no-step" && property(stuck, "sometimesBumped") === "no-step", `a model that never steps records ${JSON.stringify(stuck.properties)}`);
  const next = nextStep(stuck.stages);
  assert(next.stage === "always" && next.action.startsWith("No run took a step"), `a model that never steps asks next: ${JSON.stringify(next)}`);

  const atStart = await pipelineOf("pure def canBump(s: State): bool = s.count < 3\npure def bump(s: State): State = { count: s.count + 1 }\npure def alwaysNotNegative(s: State): bool = s.count >= 0\npure def sometimesZero(s: State): bool = s.count == 0\npure def sometimesTwo(s: State): bool = s.count == 2");
  assert(stage(atStart, "always").status === "ok" && stage(atStart, "always").reason.endsWith("some runs stopped early, after as few as 3 step(s)"), `runs that stop early read ${JSON.stringify(stage(atStart, "always"))}`);
  assert(stage(atStart, "sometimes").status === "warn" && stage(atStart, "sometimes").reason === "holds in the initial state: probe.sometimesZero", `a goal that holds at the start reads ${JSON.stringify(stage(atStart, "sometimes"))}`);
  assert(property(atStart, "sometimesZero") === "at-start" && property(atStart, "sometimesTwo") === "holds", `the goals read ${JSON.stringify(atStart.properties)}`);

  // An event no run takes is named: nothing was checked after it.
  const unfired = await pipelineOf("pure def canPromote(s: State, by: int): bool = by > 100\npure def promote(s: State, by: int): State = { count: s.count + 2 }\npure def bump(s: State): State = { count: s.count + 1 }\npure def alwaysNotNegative(s: State): bool = s.count >= 0");
  assert(stage(unfired, "always").status === "warn" && stage(unfired, "always").reason.startsWith("no simulated run fired probe.promote; 1 always invariant(s) held"), `an event no run takes reads ${JSON.stringify(stage(unfired, "always"))}`);

  // A guard that asks for a member of a set of names passes: the step picks the strings the spec writes.
  const invited = await pipelineOf('pure val INVITED: Set[str] = Set("alice", "bob")\npure def canJoin(s: State, name: str): bool = INVITED.contains(name)\npure def join(s: State, name: str): State = { count: s.count + 1 }\npure def alwaysNotNegative(s: State): bool = s.count >= 0');
  assert(stage(invited, "always").status === "ok" && !invited.checks.some((check) => check.id === "event.probe.join"), `an event guarded by a set of names reads ${JSON.stringify([stage(invited, "always"), invited.checks.filter((check) => check.id.startsWith("event."))])}`);

  // An event the step cannot take is named, with the parameter it cannot pick, whatever rules the spec has.
  const commands = "type Cmd = Add(int) | Clear\npure def execute(s: State, c: Cmd): State = match c {\n  | Add(k) => { count: s.count + k }\n  | Clear => { count: 0 }\n}\npure def bump(s: State): State = { count: s.count + 1 }";
  const leftOut = (result: Awaited<ReturnType<typeof runSpecPipeline>>) => result.checks.find((check) => check.id === "event.probe.execute");
  const goalsLeftOut = await pipelineOf(`${commands}\npure def sometimesTwo(s: State): bool = s.count == 2`);
  assert(stage(goalsLeftOut, "sometimes").status === "warn" && stage(goalsLeftOut, "sometimes").reason.startsWith("left out of every run: probe.execute; 1 sometimes witness(es) reached"), `an event left out of a spec with goals alone reads ${JSON.stringify(stage(goalsLeftOut, "sometimes"))}`);
  assert(leftOut(goalsLeftOut)?.status === "warn" && leftOut(goalsLeftOut)!.detail.startsWith("left out of every run: the step cannot pick its parameter `c: Cmd`, so no run takes execute"), `the left-out event reads ${JSON.stringify(leftOut(goalsLeftOut))}`);
  assert(nextStep(goalsLeftOut.stages.map((item) => (item.stage === "review" ? { ...item, status: "ok" as const } : item))).action.startsWith("An event the step leaves out"), "an event the step leaves out did not get its own fix");
  const invariantsLeftOut = await pipelineOf(`${commands}\npure def alwaysNotNegative(s: State): bool = s.count >= -100`);
  assert(stage(invariantsLeftOut, "always").status === "warn" && stage(invariantsLeftOut, "always").reason.startsWith("cannot step the model of spec/probe.md: the step cannot pick `c: Cmd` of `execute`") && leftOut(invariantsLeftOut)?.status === "warn", `an event left out of a spec with invariants reads ${JSON.stringify([stage(invariantsLeftOut, "always"), leftOut(invariantsLeftOut)])}`);

  // A module whose runs all stop at a goal is run once more to the end: events and steps are still judged.
  const goalsOnly = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }\npure def canReset(s: State): bool = s.count > 1000\npure def reset(s: State): State = { count: 0 }\npure def sometimesTwo(s: State): bool = s.count == 2");
  assert(stage(goalsOnly, "sometimes").status === "warn" && stage(goalsOnly, "sometimes").reason.startsWith("no simulated run fired probe.reset; 1 sometimes witness(es) reached") && goalsOnly.checks.some((check) => check.id === "event.probe.reset"), `an event no goal run takes reads ${JSON.stringify(stage(goalsOnly, "sometimes"))}`);
  const stuckGoals = await pipelineOf("pure def canBump(s: State): bool = false\npure def bump(s: State): State = { count: s.count + 1 }\npure def sometimesZero(s: State): bool = s.count == 0");
  assert(stage(stuckGoals, "sometimes").status === "error" && stage(stuckGoals, "sometimes").reason.startsWith("no step was taken for probe") && stuckGoals.checks.some((check) => check.id === "sometimes.probe" && check.status === "error"), `a stuck model with a goal at its start reads ${JSON.stringify(stage(stuckGoals, "sometimes"))}`);
  assert(unfired.checks.some((check) => check.id === "event.probe.promote" && check.status === "warn") && !unfired.checks.some((check) => check.id === "event.probe.bump"), `the events read ${JSON.stringify(unfired.checks.map((check) => check.id))}`);
  assert(nextStep(unfired.stages.map((item) => (item.stage === "review" ? { ...item, status: "ok" as const } : item))).action.startsWith("An event no run takes"), "an event no run takes did not get its own fix");

  // A head over several lines is read, so a transition and an invariant written so are run.
  const wrapped = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }\npure def sink(\n  s: State\n): State = { count: -100 }\npure def alwaysNotNegative(\n  s: State\n): bool = s.count >= 0");
  assert(stage(wrapped, "always").status === "error" && property(wrapped, "alwaysNotNegative") === "broken", `definitions over several lines read ${JSON.stringify([stage(wrapped, "always"), wrapped.properties])}`);

  // A definition the check does not read fails the model, never silently left out; helpers and
  // variant constructors are not asked for.
  const unread = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }\ndef jump(s: State): State = { count: s.count + 2 }\ndef alwaysBelowTwo(s: State): bool = s.count < 2\ndef canBump(s: State): bool = true");
  assert(stage(unread, "model").status === "error" && stage(unread, "model").reason.startsWith("the check does not read `") && stage(unread, "model").reason.endsWith("and 2 more") && !unread.typechecked, `unread definitions read ${JSON.stringify(stage(unread, "model"))}`);
  const named = unread.checks.filter((check) => check.id.startsWith("model.spec/probe.md:")).map((check) => check.detail.split(" written")[0]).sort();
  assert(JSON.stringify(named) === JSON.stringify(["`alwaysBelowTwo` is an invariant", "`canBump` is a guard", "`jump` is an event"]), `the unread definitions are named ${JSON.stringify(named)}`);
  assert(stage(unread, "always").status === "skipped" && nextStep(unread.stages).action.startsWith("Declare each definition the model stage names"), `after unread definitions the stages read ${JSON.stringify([stage(unread, "always"), nextStep(unread.stages)])}`);
  const helpers = await pipelineOf("type Op = Add(int) | Clear\ndef twice(x: int): int = x * 2\ndef same(s) = s\ndef digits(s) = { digit: s.count }\npure def bump(s: State): State = {\n  val after = s.count + 1\n  { count: after }\n}\npure def alwaysNotNegative(s: State): bool = s.count >= 0");
  assert(stage(helpers, "model").status === "ok" && !stage(helpers, "model").reason.includes("not compared"), `helpers and constructors read ${JSON.stringify(stage(helpers, "model"))}`);

  // Quint's types tell an event or a guard however its head is written, and a name nested or
  // quoted somewhere else does not stand in for it.
  const typed = await pipelineOf([
    "type Next = State",
    "pure def bump(s: State): State = {",
    "  pure val sink = 1",
    "  { count: s.count + sink }",
    "}",
    'pure val note = "see def fall for the details"',
    "def sink(s) = { count: -100 }",
    "def fall(s: State): State = { count: -1 }",
    "pure def halve(s) = { count: s.count / 2 }",
    "pure def lower(s: State): Next = { count: -2 }",
    "pure def leap: (State) => State = s => { count: -3 }",
    'def pay(s) = { state: { count: s.count - 1 }, out: List("paid") }',
    "def canBump(s) = s.count < 2",
    "pure def canHalve(s: Next): bool = true",
    "pure def canReset(s: State): State = { count: 0 }",
    "pure def canPayOut(s: State): { state: State, out: int } = { state: s, out: 1 }",
  ].join("\n"));
  const typedNames = typed.checks.filter((check) => check.id.startsWith("model.spec/probe.md:")).map((check) => check.detail.split(" written")[0].replaceAll("`", "")).sort().join("; ");
  assert(typedNames === "canBump is a guard; canHalve is a guard; canPayOut is an event; canReset is an event; fall is an event; halve is an event; leap is an event; lower is an event; pay is an event; sink is an event", `definitions read by their types are named ${typedNames || JSON.stringify(typed.stages[0])}`);
  assert(typed.checks.some((check) => check.detail.endsWith("declare it `pure def sink(s: State, ...): State` at the start of its line")), `an unread event is not told how to be written: ${JSON.stringify(typed.checks)}`);
  // One that returns the state beside `out` is told the form with `out`.
  const advice = (name: string) => typed.checks.find((check) => check.detail.startsWith(`\`${name}\` is`))?.detail.split("; ").slice(1).join("; ");
  assert(advice("pay") === "declare it `pure def pay(s: State, ...): { state: State, out: ... }` at the start of its line", `an unread event with effects is told ${advice("pay")}`);
  assert(advice("canPayOut")?.endsWith("taking `State` and returning `{ state: State, out: ... }`") && advice("canReset")?.endsWith("taking and returning `State`"), `events named like guards are told ${advice("canPayOut")} and ${advice("canReset")}`);
  // One without types that another definition names is a helper, in its own spec or another, and
  // one with a guard named for it is an event wherever it is named.
  const helped = await pipelineOf("pure def clamp(s) = { count: if (s.count > 5) 5 else s.count }\npure def bump(s: State): State = clamp({ count: s.count + 1 })\npure def alwaysAtMostFive(s: State): bool = s.count <= 5");
  assert(stage(helped, "model").status === "ok" && property(helped, "alwaysAtMostFive") === "holds", `a helper without types reads ${JSON.stringify([helped.stages[0], helped.checks])}`);
  await withTemp(async (repo) => {
    writeRel(repo, "spec/counter/index.md", "# Counter\n\n## Story: Count\n\n### Counting\n\n```quint\ntype State = { count: int }\npure val initial: State = { count: 0 }\npure def bump(s: State): State = { count: s.count + 1 }\npure def clamp(s) = { count: if (s.count > 5) 5 else s.count }\npure def sink(s) = { count: -100 }\npure def canSink(s: State): bool = sink(s).count > 0\n```\n");
    writeRel(repo, "spec/counter/limits.md", '# Limits\n\n## Story: Limit\n\n### Limiting\n\n```quint\nimport counter.* from "./index"\npure def leap(s: State): State = clamp({ count: s.count + 10 })\n```\n');
    const { checks } = await runSpecPipeline(repo);
    const unreadHere = checks.filter((check) => check.id.startsWith("model.spec/")).map((check) => `${check.id} ${check.detail.split(" written")[0]}`);
    assert(JSON.stringify(unreadHere) === JSON.stringify(["model.spec/counter/index.md:12 `sink` is an event"]), `a helper another spec calls and a guarded event read ${JSON.stringify(unreadHere)}`);
  });
  // A rule or a law that names an event without types, directly or through a helper, leaves it
  // an event: the model stage names it, and no rule takes it out of the step.
  for (const namer of [
    "pure def alwaysSinkable(s: State): bool = sink(s).count < 100",
    "pure def lawSinkLowers(s: State): bool = sink(s).count < s.count",
    "pure def sinkable(s: State): bool = sink(s).count < 100\npure def alwaysSinkable(s: State): bool = sinkable(s)",
  ]) {
    const named = await pipelineOf(`pure def bump(s: State): State = { count: s.count + 1 }\npure def sink(s) = { count: s.count - 100 }\n${namer}\npure def alwaysNotNegative(s: State): bool = s.count >= 0`);
    const said = named.checks.filter((check) => check.id.startsWith("model.spec/")).map((check) => check.detail.split(" written")[0]);
    assert(stage(named, "model").status === "error" && JSON.stringify(said) === JSON.stringify(["`sink` is an event"]), `an event that ${namer.split("(")[0]} names reads ${JSON.stringify([stage(named, "model"), said])}`);
  }

  // Values named like rules run nothing, and a rule written as a function runs on the state. An
  // `if`, a `match` or a name that can only be a truth value is run without its type; a body
  // that opens with a definition of its own still asks for one.
  const values = await pipelineOf([
    "pure def bump(s: State): State = { count: s.count + 1 }",
    "pure val alwaysSpread =\n  Set(1, 2)",
    "pure val alwaysSum = initial.count + 5",
    "pure val alwaysUnion = Set(1).union(Set(2))",
    "pure val stepSum = 1 + 1",
    'pure def alwaysTyped: Set[str] = Set("a")',
    "pure val alwaysCounted = initial.count == 0",
    "pure def alwaysShaped: (State) => bool = s => s.count >= 0",
    "pure def sometimesShaped: (State) => bool = s => s.count == 3",
    "type Mode = On | Off",
    "pure val mode: Mode = On",
    "pure val started = true",
    "pure val alwaysChosen = if (initial.count > 0) false else true",
    "pure val alwaysStarted = started",
    "pure val alwaysMatched = match mode {\n  | On => true\n  | Off => false\n}",
  ].join("\n"));
  assert(stage(values, "model").status === "ok" && stage(values, "always").status === "ok" && ["alwaysCounted", "alwaysShaped", "sometimesShaped", "alwaysChosen", "alwaysStarted", "alwaysMatched"].every((decl) => property(values, decl) === "holds") && !values.checks.some((check) => check.id.startsWith("unrun.")), `values and function rules read ${JSON.stringify([values.stages, values.properties])}`);
  const chosen = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }\npure val alwaysChosen =\n  val limit = 1\n  limit > 0");
  assert(stage(chosen, "model").status === "error" && chosen.checks.some((check) => check.detail.includes("or `pure val alwaysChosen: bool`")), `a truth value no reading can tell without its type reads ${JSON.stringify([chosen.stages[0], chosen.checks])}`);
  // A `val` in a body written without braces belongs to that body, not to the block.
  const shadowed = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }\npure val level = 3\npure def sometimesHigh(s: State): bool =\n  val level = s.count\n  level > 2\npure val alwaysLevel = level");
  assert(stage(shadowed, "model").status === "ok" && property(shadowed, "alwaysLevel") === undefined && property(shadowed, "sometimesHigh") === "holds", `a val inside a body reads ${JSON.stringify([shadowed.stages, shadowed.properties])}`);

  // A guard whose result is another name for bool is applied.
  const flagged = await pipelineOf("type Flag = bool\ntype Open = Flag\npure def canBump(s: State): Open = s.count < 1\npure def bump(s: State): State = { count: s.count + 1 }\npure def alwaysAtMostOne(s: State): bool = s.count <= 1");
  assert(stage(flagged, "model").status === "ok" && property(flagged, "alwaysAtMostOne") === "holds", `a guard returning an alias of bool reads ${JSON.stringify([flagged.stages[0], flagged.properties])}`);

  // A constant that states a rule is run, or listed, and never held by definition.
  const claims = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }\npure def alwaysNotNegative(s: State): bool = s.count >= 0\npure val alwaysBroken: bool = false\npure val sometimesNever: bool = false\npure val lawNever: bool = false");
  assert(property(claims, "alwaysBroken") === "broken" && property(claims, "alwaysNotNegative") === "holds" && property(claims, "sometimesNever") === "unreached" && claims.checks.some((check) => check.id === "unrun.probe.lawNever"), `false constants read ${JSON.stringify([claims.stages, claims.properties])}`);

  // Without a machine, a rule over nothing is run alone: false fails its stage, true passes it.
  const still = await pipelineOf("pure def double(x: int): int = x * 2\npure val alwaysDoubles: bool = double(2) == 5\npure val sometimesFour: bool = double(2) == 4\npure val sometimesFive: bool = double(2) == 5");
  assert(stage(still, "always").status === "error" && stage(still, "always").reason === "false without a step: probe.alwaysDoubles" && stage(still, "sometimes").status === "warn" && stage(still, "sometimes").reason === "false without a step: probe.sometimesFive", `false constants without a machine read ${JSON.stringify(still.stages)}`);
  // No transition can change it, so the fix is to its definition, not to a transition.
  for (const name of ["always", "sometimes"] as const) assert(nextStep([stage(still, name)]).action.startsWith("A rule that takes nothing is false in every state"), `a false constant without a machine asks next: ${JSON.stringify(nextStep([stage(still, name)]))}`);
  assert(property(still, "alwaysDoubles") === "broken" && property(still, "sometimesFour") === "holds" && property(still, "sometimesFive") === "unreached" && still.properties.every((item) => item.seed === undefined), `constants without a machine are recorded ${JSON.stringify(still.properties)}`);
  assert(still.checks.some((check) => check.id === "always.probe.alwaysDoubles" && check.detail === "invariant alwaysDoubles is false: it takes nothing, so it breaks without a step"), `a false constant says ${JSON.stringify(still.checks)}`);
  // A transition no run can pick blocks no constant, and is named all the same.
  const sure = await pipelineOf("type Op = Add(int) | Clear\npure def perform(s: State, op: Op): State = s\npure val alwaysSure: bool = 1 + 1 == 2");
  assert(stage(sure, "always").status === "ok" && property(sure, "alwaysSure") === "holds", `a true constant beside a transition no run can pick reads ${JSON.stringify(sure.stages)}`);
  assert(sure.checks.some((check) => check.id === "event.probe.perform" && check.status === "warn" && check.detail.includes("`op: Op`")), `a transition no run can pick is not named: ${JSON.stringify(sure.checks)}`);
  // One that reads a `const` with no value cannot be run, so it neither passes nor fails.
  const open = await pipelineOf("const limit: int\npure val alwaysBounded: bool = limit > 0\npure val sometimesBounded: bool = limit > 1");
  for (const name of ["always", "sometimes"]) assert(stage(open, name).status === "warn" && stage(open, name).reason === `no value for a \`const\` read by probe.${name}Bounded`, `a rule over a const with no value reads ${JSON.stringify(stage(open, name))}`);
  assert(open.properties.length === 2 && open.properties.every((item) => item.status === "no-value" && item.detail === "reads `limit`, a `const` with no value") && open.checks.some((check) => check.detail === "alwaysBounded reads `limit`, a `const` with no value, so it is not known whether it holds") && nextStep(open.stages.map((item) => (item.stage === "review" ? { ...item, status: "ok" as const } : item))).action.startsWith("A rule that reads a `const`"), `a rule over a const with no value is recorded ${JSON.stringify(open.properties)}`);

  // Only spec check runs a literate spec: the frontmatter verbs say they ran nothing of it.
  await withTemp(async (repo) => {
    writeRel(repo, "spec/probe.md", "# Probe\n\n## Story: Count\n\n### Counting\n\n```quint\ntype State = { count: int }\npure val initial: State = { count: 0 }\npure def canBump(s: State): bool = false\npure def bump(s: State): State = { count: s.count + 1 }\n```\n");
    const verified = await verifyChecks({ repo, only: ["probe"] });
    assert(verified.find((check) => check.id === "literate.probe")?.status === "skipped" && !verified.some((check) => check.status === "ok") && verified.filter((check) => check.detail.includes("probe")).length === 1, `spec verify of a literate spec reads ${JSON.stringify(verified)}`);
    const run = await alwaysChecks({ repo, only: ["probe"] });
    assert(run.length === 1 && run[0].id === "always.probe" && run[0].status === "skipped", `spec always of a literate spec reads ${JSON.stringify(run)}`);
  });

  // A sign-off names the rules no run checked, beside the stages that did not pass: a line each,
  // and in the console's one sentence where the rest are listed.
  await withTemp(async (workspace) => {
    const repo = join(workspace, "probe-app");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const steps = [1, 2, 3, 4, 5].map((n) => `pure def stepNeverShrinks${n}(old: State, new: State): bool = new.count >= old.count - ${n}`).join("\n");
    writeRel(repo, "spec/probe.md", `# Probe\n\n## Story: Count\n\n### Counting\n\n\`\`\`quint\ntype State = { count: int }\npure val initial: State = { count: 0 }\npure def bump(s: State): State = { count: s.count + 1 }\n${steps}\n\`\`\`\n`);
    const { checks } = await acceptChecks({ repo, apply: false });
    const said = checks.find((check) => check.id === "accept.lock")?.detail;
    assert(said?.includes("; rules not run: probe.stepNeverShrinks1 (step)") && said.includes(" and 1 more"), `a sign-off over step rules reads: ${said ?? JSON.stringify(checks)}`);
    const lines = checks.filter((check) => check.id.startsWith("unrun.")).map((check) => check.id);
    assert(lines.length === 5 && lines.includes("unrun.probe.stepNeverShrinks5"), `a sign-off lists ${JSON.stringify(lines)}`);
    const saved = process.env.CI_ROOT;
    process.env.CI_ROOT = workspace;
    try {
      const answer = await signOff("probe-app");
      assert(answer.status === 200 && String(answer.body.message).endsWith("`agentctl spec check` lists every rule not run"), `the console's sign-off answers ${JSON.stringify(answer)}`);
    } finally {
      if (saved === undefined) delete process.env.CI_ROOT;
      else process.env.CI_ROOT = saved;
    }
  });

  // Nothing to run passes nothing, and the rules no run checks are named.
  const idle = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }");
  for (const name of ["always", "sometimes"]) assert(stage(idle, name).status === "skipped", `with nothing to run ${name} reads ${JSON.stringify(stage(idle, name))}`);
  const unrun = await pipelineOf("pure def bump(s: State): State = { count: s.count + 1 }\npure def alwaysNotNegative(s: State): bool = s.count >= 0\npure def alwaysBounded(s: State, limit: int): bool = s.count <= limit\npure def stepNeverDecreases(a: State, b: State): bool = b.count >= a.count\npure def leadsToTen(s: State): bool = s.count < 10\npure def lawAddCommutes(x: int, y: int): bool = x + y == y + x\npure def refinesCounter(s: State): int = s.count");
  assert(stage(unrun, "always").status === "ok" && stage(unrun, "always").reason.endsWith("not run: probe.alwaysBounded (always over more than the state), probe.stepNeverDecreases (step), probe.leadsToTen (leadsTo), probe.lawAddCommutes (law) and 1 more"), `the rules not run read ${JSON.stringify(stage(unrun, "always"))}`);
  const listed = unrun.checks.filter((check) => check.id.startsWith("unrun.")).map((check) => `${check.id} ${check.status}`);
  assert(listed.length === 5 && listed.every((line) => line.endsWith(" skipped")) && listed.includes("unrun.probe.refinesCounter skipped"), `the check lines of rules not run read ${JSON.stringify(listed)}`);
}

/** The `next:` step names the one thing to do first, and never calls a run with skipped stages passing. */
function nextStepChecks(): void {
  const all = (status: StageOutcome["status"], reason = "fine"): StageOutcome[] => STAGES.map((stage) => ({ stage, status, reason }));
  const set = (stages: StageOutcome[], name: string, status: StageOutcome["status"], reason: string): StageOutcome[] =>
    stages.map((stage) => (stage.stage === name ? { ...stage, status, reason } : stage));
  const green = all("ok");
  assert(nextStep(green).action.startsWith("All ten stages pass"), `an all-green run did not point to the hardening loop: ${nextStep(green).action}`);
  const broken = set(set(green, "tests", "warn", "no citations"), "always", "error", "invariant(s) failed: m.alwaysX");
  assert(nextStep(broken).stage === "always" && nextStep(broken).action.startsWith("An invariant broke"), "an error did not come before a warning");
  assert(nextStep(set(green, "tests", "warn", "no citations")).action.startsWith("No test cites"), "a warning did not use its own fix");
  const missing = set(green, "always", "skipped", "quint is not installed on PATH or node_modules/.bin");
  assert(nextStep(missing).stage === "always" && nextStep(missing).action.includes("never counts as passed"), "a stage skipped for a missing tool was not named");
  // No install makes the check run a proof, so it asks for none.
  const unproved = nextStep(set(green, "proof", "skipped", "this check runs no proof (lsc, dafny not installed)")).action;
  assert(unproved.startsWith("No stage failed; 1 skipped (proof)"), `a missing proof tool was asked for, though none would run: ${unproved}`);
  const empty = all("skipped", "no literate specs in spec/");
  assert(nextStep(empty).action.startsWith("Write the first literate spec"), "a repository without specs was not asked for its first spec");
  const skipped = set(green, "explore", "skipped", "no index.html, src/index.html, or bombadil config");
  const said = nextStep(skipped).action;
  assert(said.startsWith("No stage failed; 1 skipped (explore)") && !said.includes("All ten"), `a run with a skipped stage was called passing: ${said}`);

  // A broken trace is a matter of its form: no check compares a trace with the model.
  const junk = nextStep(set(green, "traces", "error", "test/traces/a.jsonl:2: step line must contain \"event\"")).action;
  assert(junk.startsWith("A recorded JSONL trace is not well formed") && !junk.includes("model"), `a broken trace asks: ${junk}`);

  // A sign-off's answer names what its run did not pass; review is what it settles.
  const review = set(green, "review", "warn", "2 unaccepted change(s)");
  assert(notPassed(green) === undefined && notPassed(review) === undefined, "a sign-off with every other stage passed names one");
  const unpassed = notPassed(set(set(review, "explore", "skipped", "no targets"), "traces", "warn", "no step"));
  assert(unpassed === "not passed in this run: skipped explore; warned traces", `a sign-off over skipped and warned stages reads: ${unpassed}`);
  const lawful = notPassed(green, [{ module: "probe", decl: "lawKept", kind: "law" }]);
  assert(lawful === "not passed in this run: rules not run: probe.lawKept (law)", `a sign-off over a rule no run checked reads: ${lawful}`);
  const frozen = freezeStages(review);
  assert(frozen.find((stage) => stage.stage === "review")?.status === "error" && frozen.filter((stage) => stage.status === "error").length === 1, "--frozen did not turn only the review warning into an error");
  assert(nextStep(frozen).action.startsWith("Unaccepted spec changes in a frozen check"), "a frozen review error did not get its own fix");
  assert(freezeStages(set(green, "tests", "warn", "no citations")).every((stage) => stage.status !== "error"), "--frozen failed a warning other than review");

  // A frozen check fails a stage skipped only because its tool is missing, and a sign-off refuses it.
  // Stages no install would run, and stages with nothing to run, stay skipped.
  const noQuint = set(set(set(green, "model", "skipped", "quint is not installed on PATH or node_modules/.bin (1 spec module(s), 2 rule(s) parsed, none typechecked)"), "always", "skipped", "quint is not installed on PATH or node_modules/.bin"), "sometimes", "skipped", "quint is not installed on PATH or node_modules/.bin");
  const unrunFrozen = freezeStages(set(noQuint, "replay", "skipped", "quint is not installed on PATH or node_modules/.bin"));
  const failedNames = unrunFrozen.filter((stage) => stage.status === "error").map((stage) => stage.stage);
  assert(JSON.stringify(failedNames) === JSON.stringify(["model", "always", "sometimes"]) && unrunFrozen.find((stage) => stage.stage === "replay")?.status === "skipped", `--frozen without Quint fails ${JSON.stringify(failedNames)}`);
  assert(unrunFrozen[0].reason.startsWith("frozen: not run, quint is not installed") && nextStep(unrunFrozen).action.startsWith("Install the pinned tool where this check runs"), `a frozen stage skipped for its tool reads ${JSON.stringify(unrunFrozen[0])}: ${nextStep(unrunFrozen).action}`);
  const nothingToRun = set(set(green, "model", "skipped", "no spec has Quint to typecheck (1 spec module(s), 0 rule(s) parsed)"), "proof", "skipped", "this check runs no proof (lsc, dafny not installed)");
  assert(freezeStages(nothingToRun).every((stage) => stage.status !== "error") && unrunForTool(nothingToRun) === undefined, "--frozen failed a stage with nothing to run, or one no install runs");
  const refusal = unrunForTool(noQuint);
  assert(refusal?.startsWith("model, always, sometimes did not run: quint is not installed") && refusal.includes("a sign-off records only what the check ran"), `a sign-off without Quint reads ${refusal}`);
}

/** `spec check` keeps each per-rule finding next to the stage summaries, and carries `next`. */
async function specCheckCliChecks(): Promise<void> {
  const check = (repo: string, ...flags: string[]) => {
    const run = runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "spec", "check", "--repo", repo, "--json", ...flags], { cwd: ROOT, timeoutMs: 120_000 });
    return { exitCode: run.exitCode, payload: JSON.parse(run.stdout || "{}") as { checks?: Array<{ id: string; status: string }>; stages?: StageOutcome[]; next?: { action?: string }; frozen?: boolean } };
  };
  await withTemp((repo) => {
    writeRel(repo, "spec/notes.md", "# Notes\n\n## Story: Keep notes\n\n> As a person, I want my notes kept.\n\n### Notes stay\n\n```quint\nvar notes: int\n```\n");
    const { exitCode, payload } = check(repo);
    const ids = (payload.checks ?? []).map((item) => item.id);
    assert(exitCode === 1 && ids.some((id) => id.startsWith("model.spec/notes.md")), `spec check dropped the per-rule finding: ${ids.join(", ")}`);
    assert(ids.includes("stage.model") && ids.indexOf("stage.model") > ids.findIndex((id) => id.startsWith("model.")), "the stage summaries did not follow the findings");
    assert(typeof payload.next?.action === "string" && payload.next.action.length > 0 && payload.frozen === false, "spec check --json did not carry next");
  });
  await withTemp((repo) => {
    writeRel(repo, "spec/notes.md", "# Notes\n\n## Story: Keep notes\n\n> As a person, I want my notes kept.\n\n### Notes stay\n\nA saved note is never lost.\n");
    const open = check(repo).payload.stages?.find((stage) => stage.stage === "review");
    const frozen = check(repo, "--frozen");
    const closed = frozen.payload.stages?.find((stage) => stage.stage === "review");
    assert(open?.status === "warn", `an unsigned spec did not wait for review: ${JSON.stringify(open)}`);
    assert(closed?.status === "error" && frozen.exitCode === 1 && frozen.payload.frozen === true, `--frozen did not fail an unsigned spec: ${JSON.stringify(closed)}`);
  });
}
