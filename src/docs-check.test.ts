import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ROOT, runCommand } from "./core.ts";
import { checkDocs, cliCommands, docFiles, docsCommand, githubSlug, parseMarkdown, type DocsProblem } from "./docs-check.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function write(root: string, file: string, text: string): void {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}

const CLI_FIXTURE = `async function agentctlCommand(args: string[]): Promise<number> {
  const target = args.shift();
  switch (target) {
    case "check": return 0;
    case "docs": return 0;
    default: return 2;
  }
}
`;

// Each line of the guide is numbered in the comment beside it, so the expected problems below
// can name it. Lines 3 to 15 hold only references that must pass.
const GUIDE = [
  "# Guide", //                                                                                1
  "", //                                                                                       2
  "See [the other page](other.md), [its hub section](other.md#set-up-the-hub), [the second](other.md#set-up-the-hub-1) and [a custom anchor](other.md#custom).", // 3
  "Jump to [usage](#usage), [the scripts folder](../scripts/), [the root readme](/README.md) or a [line](../scripts/run.sh#L2).", // 4
  "![logo](../assets/logo.svg) <img src=\"../assets/logo.svg\" alt=\"\"> [encoded](other%20page.md) [ref]", // 5
  "External links are not fetched: [site](https://example.com/missing), [mail](mailto:someone@example.com).", // 6
  "<!-- [hidden](hidden.md) -->", //                                                           7
  "", //                                                                                       8
  "## Usage", //                                                                               9
  "", //                                                                                       10
  "Run `npm run build`, `npm test`, `npm run --silent build` and `./bin/agentctl check`; edit `scripts/run.sh`, `src/cli.ts:12` or `docs/`.", // 11
  "Skipped: `docs/<name>.md`, `scripts/*.sh`, `$HOME/x`, `~/.config/x`, `src/gen/door.ts`, `blueprints/api/node_modules/x`, `[x](nowhere.md)`, `pnpm run lint`.", // 12
  "`profiles/machines/local.yaml` is per-machine, and .gitignore covers it.", //               13
  "", //                                                                                       14
  "[ref]: other.md#custom", //                                                                 15
  "", //                                                                                       16
  "## Broken", //                                                                              17
  "", //                                                                                       18
  "A [missing page](nope.md), a [missing anchor](other.md#nowhere) and [a local one](#nowhere-here).", // 19
  "Missing `scripts/gone.sh`, `docs/guide.md/` and `docs/missing/`; `npm run deploy`, `agentctl launch` and `./bin/ghost`.", // 20
  "A [line anchor on a page](other.md#L3) and an [escape](../../outside.md).", //               21
  "", //                                                                                       22
  "```sh", //                                                                                  23
  "npm run lint", //                                                                           24
  "./bin/agentctl docs check", //                                                              25
  "agentctl frobnicate --now", //                                                              26
  "[not a link](nowhere.md)", //                                                               27
  "```", //                                                                                    28
  "", //                                                                                       29
  "`profiles/machines/other.yaml` is not ignored.", //                                         30
  "", //                                                                                       31
  "```sh", //                                                                                  32
  "cp scripts/missing.sh /tmp/x   # a broken script path", //                                  33
  "node src/gone.ts && node scripts/run.sh", //                                                34
  "```", //                                                                                    35
  "", //                                                                                       36
  "```json", //                                                                                37
  "{ \"script\": \"scripts/absent.sh\" }", //                                                  38
  "```", //                                                                                    39
  "", //                                                                                       40
  "```powershell", //                                                                          41
  "pwsh -File .\\scripts\\missing.ps1 -WhatIf; pwsh -File .\\scripts\\run.sh", //               42
  "```", //                                                                                    43
  "", //                                                                                       44
  "```", //                                                                                    45
  "docs/other.md and scripts/run.sh exist; $HOME/scripts/x and scripts/*.sh are placeholders", // 46
  "```", //                                                                                    47
  "", //                                                                                       48
  "## The `_meta` field", //                                                                   49
  "", //                                                                                       50
  "Code spans keep their underscores: [kept](#the-_meta-field), [dropped](#the-meta-field), [brackets](#id-field).", // 51
  "", //                                                                                       52
  "## `<id>` field", //                                                                        53
  "", //                                                                                       54
  "Ignored as .gitignore reads: `scripts/debug.log`, `src/build/app.js`, `docs/sub/draft-1.md`, `scripts/generated/out.sh`.", // 55
  "Not ignored: `scripts/keep.log` (a ! pattern brings it back).", //                         56
  "", //                                                                                       57
  "```text", //                                                                                58
  "cache/", //                                                                                 59
  "  bin/quint            a folder in a layout, not a command", //                             60
  "./bin/missing-tool", //                                                                     61
  "```", //                                                                                    62
  "",
].join("\n");

const OTHER = [
  "# Other page",
  "",
  "## Set up the hub",
  "",
  "## Set up the hub",
  "",
  "<a id=\"custom\"></a>",
  "",
  "```md",
  "# Not a heading",
  "```",
  "",
  "A sentence with a note.[^1]",
  "",
  "[^1]: A footnote is prose, not a link.",
  "",
].join("\n");

const BLUEPRINT = [
  "# API service",
  "",
  "Start with `npm run dev` and edit `src/index.ts`; see [the guide](../../docs/guide.md#usage).",
  "`npm run build` and `./bin/serve` do not exist in a new API service.",
  "",
].join("\n");

function fixtureChecks(): void {
  const root = mkdtempSync(join(tmpdir(), "docs-check-"));
  try {
    write(root, "package.json", JSON.stringify({ scripts: { build: "tsc", test: "node test.js" } }));
    write(root, "src/cli.ts", CLI_FIXTURE);
    write(root, "bin/agentctl", "#!/bin/sh\n");
    write(root, "scripts/run.sh", "#!/bin/sh\necho run\n");
    write(root, "assets/logo.svg", "<svg/>\n");
    write(root, "profiles/machines/example.yaml", "name: example\n");
    // Patterns that the copy-without-git reader must read as git does: a negation, an anchored
    // folder, a ** glob and a .gitignore in a subfolder.
    write(root, ".gitignore", "profiles/machines/local.yaml\n*.log\n!keep.log\n/src/build/\ndocs/**/draft-*.md\n");
    write(root, "scripts/.gitignore", "generated/\n");
    write(root, "README.md", "# Fixture\n\nSee [the guide](docs/guide.md).\n");
    write(root, "docs/guide.md", GUIDE);
    write(root, "docs/other.md", OTHER);
    write(root, "docs/other page.md", "# Spaced\n");
    write(root, "blueprints/api/README.md", BLUEPRINT);
    write(root, "blueprints/api/package.json", JSON.stringify({ scripts: { dev: "node src/index.ts" } }));
    write(root, "blueprints/api/src/index.ts", "export {};\n");
    const expected = [
      "blueprints/api/README.md:4 script npm run build",
      "blueprints/api/README.md:4 bin ./bin/serve",
      "docs/guide.md:19 link nope.md",
      "docs/guide.md:19 anchor other.md#nowhere",
      "docs/guide.md:19 anchor #nowhere-here",
      "docs/guide.md:20 script npm run deploy",
      "docs/guide.md:20 bin ./bin/ghost",
      "docs/guide.md:20 command agentctl launch",
      "docs/guide.md:20 path docs/guide.md/",
      "docs/guide.md:20 path scripts/gone.sh",
      "docs/guide.md:20 path docs/missing/",
      "docs/guide.md:21 anchor other.md#L3",
      "docs/guide.md:21 link ../../outside.md",
      "docs/guide.md:24 script npm run lint",
      "docs/guide.md:26 command agentctl frobnicate",
      "docs/guide.md:30 path profiles/machines/other.yaml",
      // Paths on the lines of shell and PowerShell code blocks; not in the json block.
      "docs/guide.md:33 path scripts/missing.sh",
      "docs/guide.md:34 path src/gone.ts",
      "docs/guide.md:42 path scripts/missing.ps1",
      "docs/guide.md:51 anchor #the-meta-field",
      "docs/guide.md:56 path scripts/keep.log",
      // In a text block a bare bin/<name> is a folder in a layout; only ./bin/<name> counts.
      "docs/guide.md:61 bin ./bin/missing-tool",
    ];
    const sorted = (items: string[]) => [...items].sort();
    const summary = (problems: DocsProblem[]) => sorted(problems.map((problem) => `${problem.file}:${problem.line} ${problem.rule} ${problem.target}`));
    const same = (found: string[], label: string) => assert(JSON.stringify(found) === JSON.stringify(sorted(expected)), `docs check problems (${label}):\n  got      ${found.join("\n           ")}\n  expected ${sorted(expected).join("\n           ")}`);

    // A copy without git, such as a ZIP or `git archive` export, reads the .gitignore files.
    same(summary(checkDocs({ root }).problems), "no repository");
    same(summary(checkDocs({ root, git: false }).problems), "git not asked");
    const init = runCommand("git", ["init", "-q"], { cwd: root, timeoutMs: 15_000 });
    assert(init.exitCode === 0, `git init failed: ${init.stderr}`);

    assert(JSON.stringify(docFiles(root)) === JSON.stringify(["README.md", "blueprints/api/README.md", "docs/guide.md", "docs/other page.md", "docs/other.md"]), `docFiles: ${JSON.stringify(docFiles(root))}`);
    const report = checkDocs({ root });
    same(summary(report.problems), "git check-ignore");
    const message = (target: string) => report.problems.find((problem) => problem.target === target)?.message;
    assert(message("nope.md") === "no such file: docs/nope.md", `link message: ${message("nope.md")}`);
    assert(message("other.md#nowhere") === "no heading in docs/other.md has the anchor #nowhere", `anchor message: ${message("other.md#nowhere")}`);
    assert(message("npm run deploy") === "no script \"deploy\" in package.json" && message("npm run build") === "no script \"build\" in blueprints/api/package.json", "script messages do not name the package.json");
    assert(message("agentctl launch") === "src/cli.ts dispatches no command \"launch\"", `command message: ${message("agentctl launch")}`);
    assert(message("scripts/gone.sh") === "no such file or folder: scripts/gone.sh" && message("docs/guide.md/") === "docs/guide.md is a file, not a folder", "path messages are wrong");
    assert(message("../../outside.md") === "points outside the repository", `escape message: ${message("../../outside.md")}`);
    assert(report.problems.every((problem, index, all) => index === 0 || all[index - 1].file < problem.file || (all[index - 1].file === problem.file && all[index - 1].line <= problem.line)), "problems are not sorted by file and line");
    assert(report.references >= 40, `only ${report.references} references were counted`);
    const fixed = checkDocs({ root, files: ["README.md", "docs/other.md"] });
    assert(fixed.problems.length === 0 && fixed.files.length === 2, `a valid page reported problems: ${JSON.stringify(fixed.problems)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function markdownChecks(): void {
  const slugs: Array<[string, string]> = [
    ["Set up the hub", "set-up-the-hub"],
    ["What's new in v2.0?", "whats-new-in-v20"],
    ["`agentctl docs check`", "agentctl-docs-check"],
    ["API & CLI", "api--cli"],
    ["[Linked](x.md) heading", "linked-heading"],
    ["Émoji ✓ check", "émoji--check"],
    ["snake_case_name", "snake_case_name"],
    ["_Emphasis_ and **bold**", "emphasis-and-bold"],
    // A code span renders verbatim: its underscores stay, its brackets go with the punctuation.
    ["The `_meta` field", "the-_meta-field"],
    ["`__dirname` and `_id`", "__dirname-and-_id"],
    ["`<id>` field", "id-field"],
    ["`a &amp; b`", "a-amp-b"],
  ];
  for (const [heading, slug] of slugs) assert(githubSlug(heading) === slug, `githubSlug(${heading}) is ${githubSlug(heading)}, not ${slug}`);
  const doc = parseMarkdown("# A\n\n## A\n\nTitle\n=====\n\n```\n# Not a heading\n```\n\n## A #\n\nUse ``a `tick` b`` and `c`.\n");
  assert(JSON.stringify([...doc.ids].sort()) === JSON.stringify(["a", "a-1", "a-2", "title"]), `heading ids: ${JSON.stringify([...doc.ids])}`);
  assert(JSON.stringify(doc.spans.map((span) => [span.content, span.line])) === JSON.stringify([["a `tick` b", 14], ["c", 14]]), `code spans: ${JSON.stringify(doc.spans)}`);
  assert(doc.fences.length === 1 && doc.fences[0].line === 8 && doc.fences[0].text === "# Not a heading", `fences: ${JSON.stringify(doc.fences)}`);
}

/** Nothing outside the repository is read, through a symbolic link either; anchors there stay unknown. */
function symlinkChecks(): string | undefined {
  const scratch = mkdtempSync(join(tmpdir(), "docs-check-links-"));
  try {
    const root = join(scratch, "repo");
    const outside = join(scratch, "outside");
    write(outside, "private.md", "# Private\n\n## Quarterly numbers\n\n## Salary review\n");
    write(root, "src/cli.ts", CLI_FIXTURE);
    write(root, "docs/guide.md", "# Guide\n\n[a](notes.md#salary-review) [b](notes.md#bonus) [c](shared/private.md#quarterly-numbers) [d](inside.md#target)\n\nRead `docs/shared/private.md` and `docs/inside.md`.\n");
    write(root, "docs/target.md", "# Target\n");
    try {
      symlinkSync(join(outside, "private.md"), join(root, "docs", "notes.md"));
      symlinkSync(outside, join(root, "docs", "shared"));
      // A link that stays inside is followed as before.
      symlinkSync("target.md", join(root, "docs", "inside.md"));
    } catch (error) {
      return `skipped: symbolic links cannot be made here (${(error as NodeJS.ErrnoException).code})`;
    }
    const report = checkDocs({ root, git: false });
    const found = report.problems.map((problem) => `${problem.file}:${problem.line} ${problem.rule} ${problem.target}: ${problem.message}`).sort();
    const expected = [
      "docs/guide.md:3 link notes.md#bonus: points outside the repository",
      "docs/guide.md:3 link notes.md#salary-review: points outside the repository",
      "docs/guide.md:3 link shared/private.md#quarterly-numbers: points outside the repository",
      "docs/guide.md:5 path docs/shared/private.md: leads outside the repository through a symbolic link",
      "docs/notes.md:1 link docs/notes.md: leads outside the repository through a symbolic link",
    ];
    assert(JSON.stringify(found) === JSON.stringify(expected), `symbolic links:\n  got      ${found.join("\n           ")}\n  expected ${expected.join("\n           ")}`);
    assert(JSON.stringify(report.files) === JSON.stringify(["docs/guide.md", "docs/inside.md", "docs/notes.md", "docs/target.md"]), `a symbolic link to a folder was followed: ${JSON.stringify(report.files)}`);
    return undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Outside a source checkout (an installed package has dist/, not src/), the command says so instead of crashing. */
function packageChecks(): void {
  const root = mkdtempSync(join(tmpdir(), "docs-check-package-"));
  const errors: string[] = [];
  const original = console.error;
  try {
    write(root, "package.json", JSON.stringify({ scripts: {} }));
    write(root, "README.md", "# Package\n");
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    const status = docsCommand(["check"], root);
    console.error = original;
    assert(status === 1 && errors.some((line) => line.startsWith("docs: src/cli.ts is missing: the docs check runs in a source checkout")), `docs check outside a source checkout: ${status} ${errors.join(" | ")}`);
  } finally {
    console.error = original;
    rmSync(root, { recursive: true, force: true });
  }
}

function repositoryChecks(): void {
  const commands = cliCommands(readFileSync(join(ROOT, "src", "cli.ts"), "utf8"));
  for (const command of ["check", "docs", "contrast", "spec", "skills", "help"]) assert(commands.has(command), `cliCommands missed ${command}`);
  assert(!commands.has("frobnicate") && !commands.has("store"), "cliCommands read a case outside the agentctl dispatcher");
  const report = checkDocs();
  assert(report.problems.length === 0, `the docs reference missing targets:\n${report.problems.map((problem) => `  ${problem.file}:${problem.line}: ${problem.rule} ${problem.target}: ${problem.message}`).join("\n")}`);
  for (const file of ["README.md", "docs/agent-atlas.md", "docs/verification.md", "skills/README.md"]) assert(report.files.includes(file), `the docs check skipped ${file}`);
  const json = runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "docs", "check", "--json"], { cwd: ROOT, timeoutMs: 60_000 });
  assert(json.exitCode === 0, `agentctl docs check --json failed: ${json.stderr || json.stdout.slice(-500)}`);
  const payload = JSON.parse(json.stdout);
  assert(payload.schema_version === 1 && payload.summary.problems === 0 && payload.summary.files === report.files.length, `docs JSON: ${JSON.stringify(payload.summary)}`);
  const usage = runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "docs", "lint"], { cwd: ROOT, timeoutMs: 60_000 });
  assert(usage.exitCode === 2 && usage.stderr.includes("usage: agentctl docs check [--json]"), "an unknown docs verb was not a usage error");
}

/** The docs check: each rule on a fixture repository, GitHub slugs, and this checkout's docs. */
export function docsCheckChecks(): void {
  fixtureChecks();
  markdownChecks();
  const skipped = symlinkChecks();
  if (skipped) console.log(`docs check symbolic links ${skipped}`);
  packageChecks();
  repositoryChecks();
}
