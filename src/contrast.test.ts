import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT, readText, readYaml, runCommand } from "./core.ts";
import {
  ColourError,
  PAIRS_FILE,
  checkPair,
  colourLiterals,
  composite,
  contrastChecks,
  contrastRatio,
  contrastReport,
  evaluateColour,
  formatRatio,
  hex,
  parseColour,
  readPairs,
  readTokenSheet,
  repositoryContrastReport,
  tokenProblems,
  type PairSpec,
  type PairsDocument,
} from "./contrast.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function colourError(run: () => unknown, pattern: RegExp): string | undefined {
  try {
    run();
    return "no error";
  } catch (error) {
    return error instanceof ColourError && pattern.test(error.message) ? undefined : String(error);
  }
}

function parsingChecks(): void {
  const cases: Array<[string, string]> = [
    ["#fff", "#ffffff"],
    ["#0f08", "#00ff0088"],
    ["#1A2b3C", "#1a2b3c"],
    ["#11223380", "#11223380"],
    ["rgb(255, 0, 0)", "#ff0000"],
    ["rgba(0 0 255 / 50%)", "#0000ff80"],
    ["rgb(100% 50% 0%)", "#ff8000"],
    ["hsl(120, 100%, 25%)", "#008000"],
    ["hsl(0deg 100 50)", "#ff0000"],
    ["hsla(240, 100%, 50%, 0.25)", "#0000ff40"],
    ["WHITE", "#ffffff"],
    ["black", "#000000"],
    ["transparent", "#00000000"],
    ["color-mix(in srgb, #ff0000 50%, #0000ff)", "#800080"],
    ["color-mix(in srgb, 25% #000, #fff)", "#bfbfbf"],
    ["color-mix(in srgb, rgb(100% 0% 0%) 50%, #0000ff)", "#800080"],
    // Mixing with transparent keeps the colour and scales its alpha (premultiplied).
    ["color-mix(in srgb, #00ff00 11%, transparent)", "#00ff001c"],
    // Percentages that sum to less than 100% leave the result that much transparent.
    ["color-mix(in srgb, #000 20%, #fff 30%)", "#99999980"],
  ];
  for (const [input, expected] of cases) assert(hex(parseColour(input)) === expected, `${input} parsed as ${hex(parseColour(input))}, not ${expected}`);
  const unsupported: Array<[string, RegExp]> = [
    ["oklch(0.7 0.1 200)", /unsupported colour function oklch\(\)/u],
    ["linear-gradient(#fff, #000)", /is a gradient/u],
    ["#12345", /not a hex colour/u],
    ["rebeccapurple", /unsupported colour syntax "rebeccapurple"/u],
    ["rgb(1, 2)", /three channels/u],
    ["color-mix(in oklch, #fff, #000)", /srgb only/u],
    ["color-mix(in srgb, #fff 10% 20%, #000)", /more than one percentage/u],
    ["#fff #000", /not a hex colour/u],
  ];
  for (const [input, pattern] of unsupported) {
    const problem = colourError(() => parseColour(input), pattern);
    assert(problem === undefined, `${input} was not refused clearly: ${problem}`);
  }
  assert(Math.abs(contrastRatio(parseColour("#000"), parseColour("#fff")) - 21) < 1e-9, "black on white is not 21:1");
  assert(contrastRatio(parseColour("#767676"), parseColour("#fff")) >= 4.5 && contrastRatio(parseColour("#777777"), parseColour("#fff")) < 4.5, "the WCAG grey threshold on white moved");
  assert(formatRatio(4.4999) === "4.49:1" && formatRatio(21) === "21.00:1", "ratios must be truncated, never rounded up past a minimum");
  assert(hex(composite(parseColour("rgb(0 0 0 / 50%)"), parseColour("#fff"))) === "#808080", "half black over white is not mid grey");
  // Two written percentages that add up to 100% mix to an opaque colour, whatever the rounding.
  const translucent: string[] = [];
  for (let tenths = 0; tenths <= 1000; tenths += 1) {
    const first = (tenths / 10).toFixed(1);
    const second = ((1000 - tenths) / 10).toFixed(1);
    if (parseColour(`color-mix(in srgb, #0272ad ${first}%, #f0f9f5 ${second}%)`).a !== 1) translucent.push(`${first}%/${second}%`);
  }
  assert(translucent.length === 0, `opaque mixes came out translucent: ${translucent.slice(0, 5).join(", ")}`);
  assert(composite(parseColour("color-mix(in srgb, #fff 7.7%, transparent)"), parseColour("color-mix(in srgb, #0272ad 7.7%, #f0f9f5 92.3%)")).a === 1, "a layer over an opaque mix is not opaque");
}

function cascadeChecks(): void {
  const sheet = readTokenSheet([
    {
      file: "tokens.css",
      text: [
        ":root { --white: #fff; --ink: #111; --fg: var(--ink); --bg: var(--white); --chain: var(--fg);",
        "  --loop-a: var(--loop-b); --loop-b: var(--loop-a); --fallback: var(--missing, #00f); --late: #111; --imp: #123456 !important; }",
        ".dark { --fg: var(--white); --bg: #000; --imp: #654321; }",
        "@media (max-width: 900px) { :root { --fg: #f00; } }",
        "/* :root { --fg: #00f; } */",
      ].join("\n"),
    },
    { file: "console.css", text: ":root { --accent: #0a0; --late: #222; }\n:root.dark { --accent: #0f0; }\nhtml { --bg: #333; }\n.other { --fg: #f0f; }\n" },
  ]);
  const colour = (theme: "light" | "dark", expression: string) => hex(evaluateColour(sheet, theme, expression));
  assert(colour("light", "--fg") === "#111111", "an @media, a comment or another selector changed a root token");
  assert(colour("dark", "--fg") === "#ffffff" && colour("dark", "--bg") === "#000000", ".dark did not override :root in the dark theme");
  assert(colour("light", "--bg") === "#ffffff", "html outranked :root");
  assert(colour("light", "--accent") === "#00aa00" && colour("dark", "--accent") === "#00ff00", ":root.dark in a later source was not applied");
  assert(colour("light", "--chain") === "#111111" && colour("light", "var(--chain)") === "#111111", "a var() chain did not resolve");
  assert(colour("light", "--fallback") === "#0000ff", "a var() fallback was not used");
  assert(colour("light", "--late") === "#222222", "the later source did not win");
  assert(colour("dark", "--imp") === "#123456", "!important did not win over a more specific rule");
  assert(sheet.light.get("--accent")?.file === "console.css" && sheet.light.get("--accent")?.line === 1 && sheet.dark.get("--imp")?.line === 2, "a token lost its source line");
  for (const [expression, pattern] of [["--loop-a", /var\(\) cycle: --loop-a -> --loop-b -> --loop-a/u], ["--nope", /--nope is not defined in the light theme/u], ["var(nope)", /does not name a custom property/u]] as const) {
    const problem = colourError(() => evaluateColour(sheet, "light", expression), pattern);
    assert(problem === undefined, `${expression} was not refused clearly: ${problem}`);
  }

  const pair = (spec: Partial<PairSpec>): PairSpec => ({ id: "sample", role: "Sample text", kind: "text", fg: "--fg", bg: "--bg", ...spec });
  const ok = checkPair(sheet, pair({}), "light");
  assert(ok.status === "ok" && ok.fgColour === "#111111" && ok.bgColour === "#ffffff" && ok.ratio! > 18, `a passing pair: ${JSON.stringify(ok)}`);
  const failing = checkPair(sheet, pair({ id: "faint", fg: "#777777", bg: "--white" }), "light");
  assert(failing.status === "error" && failing.detail === "#777777 #777777 on --white #ffffff: 4.47:1, text needs 4.5:1", `a failing pair: ${failing.detail}`);
  assert(checkPair(sheet, pair({ kind: "ui", fg: "#777777" }), "light").status === "ok" && checkPair(sheet, pair({ kind: "large-text", fg: "#777777" }), "light").status === "ok", "ui and large text need 3:1, not 4.5:1");
  const excepted = pair({ fg: "#777777", exception: { themes: ["light"], reason: "a reason that is long enough" } });
  const warned = checkPair(sheet, excepted, "light");
  assert(warned.status === "warn" && warned.detail.endsWith("below AA by exception: a reason that is long enough"), `an exception did not warn: ${warned.detail}`);
  assert(checkPair(sheet, excepted, "dark").status === "ok", "an exception for light applied in dark");
  const stale = checkPair(sheet, pair({ exception: { themes: ["light"], reason: "a reason that is long enough" } }), "light");
  assert(stale.status === "warn" && stale.detail.endsWith("it passes now, so remove the light exception"), `a stale exception was not reported: ${stale.detail}`);
  const tint = checkPair(sheet, pair({ fg: "--ink", bg: "color-mix(in srgb, #000 50%, transparent)" }), "light");
  assert(tint.status === "error" && tint.detail.includes("is not opaque; list the surface it sits on"), `a translucent background was measured alone: ${tint.detail}`);
  const layered = checkPair(sheet, pair({ fg: "--ink", bg: ["color-mix(in srgb, #000 50%, transparent)", "--white"] }), "light");
  assert(layered.bgColour === "#808080" && layered.bg === "color-mix(in srgb, #000 50%, transparent) over --white", `layers were not composited: ${JSON.stringify(layered)}`);
  const translucent = checkPair(sheet, pair({ fg: "rgb(0 0 0 / 50%)", bg: "--white" }), "light");
  assert(translucent.fgColour === "#808080", "a translucent foreground was not composited on its surface");
  const toned = checkPair(sheet, pair({ fg: "--tone", set: { "--tone": "--accent" } }), "dark");
  assert(toned.fgColour === "#00ff00", `set did not override --tone: ${JSON.stringify(toned)}`);
  assert(checkPair(sheet, pair({ fg: "--tone", set: { "--tone": "#123456" } }), "light").fgColour === "#123456", "set did not take a literal value");
  const unknown = checkPair(sheet, pair({ fg: "oklch(0.5 0.1 200)" }), "light");
  assert(unknown.status === "error" && unknown.detail === "cannot evaluate: unsupported colour function oklch() in \"oklch(0.5 0.1 200)\"", `an unsupported colour: ${unknown.detail}`);
  const mixed = checkPair(sheet, pair({ fg: "--ink", bg: "color-mix(in srgb, #0272ad 7.7%, #f0f9f5 92.3%)" }), "light");
  assert(mixed.status === "ok", `an opaque mix with written percentages was refused: ${mixed.detail}`);
}

/** Token sources the sheet cannot read fully fail the gate instead of passing it with the light colours. */
function tokenSourceChecks(): void {
  const pairs: PairSpec[] = [
    { id: "ink", role: "Body text", kind: "text", fg: "--fg", bg: "--bg" },
    { id: "tone", role: "Toned text", kind: "text", fg: "--tone-ink", bg: "--bg", set: { "--tone": "--ok" } },
  ];
  const problemsFor = (text: string) => {
    const sources = [{ file: "tokens.css", text }];
    return tokenProblems(sources, readTokenSheet(sources), pairs);
  };
  const base = ":root { --fg: #111; --bg: #fff; --ok: #060; --tone: var(--fg); --tone-ink: color-mix(in srgb, var(--tone) 75%, var(--fg)); }";
  // Understood: a dark set, grid tokens no pair uses in an @media block, a property a pair
  // models with set, and a rule that also names <html>.
  const fine = problemsFor([
    base,
    ".dark { --fg: #eee; --bg: #000; }",
    "@media (max-width: 900px) { :root { --gutter: 16px; } }",
    ".tone-ok { --tone: var(--ok); }",
    ":root, .tone-ok { --tone-ink: color-mix(in srgb, var(--tone) 75%, var(--fg)); }",
  ].join("\n"));
  assert(fine.length === 0, `an understood token source failed: ${fine.join("; ")}`);
  const moved = problemsFor(`${base}\n[data-theme="dark"] { --fg: #eee; --bg: #000; }\n`);
  assert(moved.some((problem) => problem === "the token sources set nothing under .dark, :root.dark or html.dark, so the dark theme would be measured with the light colours"), `a token source without a dark set passed: ${moved.join("; ")}`);
  assert(moved.some((problem) => problem.startsWith("tokens.css:2: [data-theme=\"dark\"] sets --fg, --bg, which pairs use, where the gate does not read custom properties")), `a dark set under another selector passed: ${moved.join("; ")}`);
  const media = problemsFor(`${base}\n.dark { --ok: #0f0; }\n@media (prefers-color-scheme: dark) {\n  :root { --fg: #eee; --bg: #000; }\n}\n`);
  assert(media.length === 1 && media[0].startsWith("tokens.css:4: @media (prefers-color-scheme: dark) { :root } sets --fg, --bg"), `a dark set inside @media passed: ${media.join("; ")}`);
  const layered = problemsFor(`@layer tokens {\n${base}\n.dark { --fg: #eee; }\n}\n`);
  assert(layered.some((problem) => problem.startsWith("tokens.css:2: @layer tokens { :root } sets --fg, --bg, --ok, --tone-ink, which pairs use")) && layered.some((problem) => problem.startsWith("tokens.css:3: @layer tokens { .dark } sets --fg")), `tokens inside @layer passed: ${layered.join("; ")}`);
  const scoped = problemsFor(`${base}\n.dark { --fg: #eee; }\n.card { --bg: #f0f0f0; }\n`);
  assert(scoped.length === 1 && scoped[0].startsWith("tokens.css:3: .card sets --bg"), `an element's own value for a pair colour passed: ${scoped.join("; ")}`);

  // This checkout's tokens with the dark set moved to another selector: the gate fails and names it.
  const document = readYaml<PairsDocument>(join(ROOT, PAIRS_FILE));
  const relocated = contrastReport(document, (file) => {
    const text = readText(join(ROOT, file));
    return file.endsWith("tokens.css") ? text.replace(/^\.dark \{$/mu, "[data-theme=\"dark\"] {") : text;
  });
  const failures = contrastChecks(relocated).filter((check) => check.id === "contrast.tokens" && check.status === "error");
  assert(failures.some((check) => /^web\/assets\/ci-common\/tokens\.css:\d+: \[data-theme="dark"\] sets --background, --foreground, --card and \d+ more/u.test(check.detail)), `moving CI-Common's dark set did not fail the gate: ${JSON.stringify(failures)}`);
}

function pairsFileChecks(): void {
  assert(readPairs({ pairs: [] }).problems[0] === "pairs must be a non-empty list", "an empty pairs list passed");
  const good = { id: "a", role: "Text", kind: "text", fg: "--x", bg: "--y" };
  const { pairs, problems } = readPairs({
    pairs: [
      { id: "Bad_Id", role: " ", kind: "huge", fg: "", bg: [], set: { tone: "--x" }, exception: { themes: ["sepia"], reason: "short" } },
      good,
      good,
    ],
  });
  for (const expected of ["id must be kebab case", "role must say", "kind must be one of text, large-text, ui", "fg must be", "bg must be", "set must map", "exception.themes must list", "exception.reason must say"]) {
    assert(problems.some((problem) => problem.startsWith("pairs[0]") && problem.includes(expected)), `pairs file validation missed: ${expected}`);
  }
  assert(problems.includes("pairs[2] (a): duplicate id") && pairs.length === 1 && pairs[0].id === "a", `duplicate ids: ${problems.join("; ")}`);
}

function literalChecks(): void {
  const css = [
    ":root { --brand: #123456; --shadow: rgb(0 0 0 / 20%); }",
    ".a { color: #fff; background: rgba(0, 0, 0, .5); }",
    ".b { border-color: Red; outline: 1px solid currentColor; background: transparent; }",
    ".c { background: url(\"data:image/svg+xml,%23fff\") no-repeat, url(#tint); content: \"#abc red\"; }",
    ".d { color: var(--brand); font: 12px/1.4 system-ui, sans-serif; transition: color .2s linear; }",
    "@media (min-width: 1px) { .e { color: oklch(0.5 0.1 200); } }",
    "/* .f { color: blue; } */",
    // Token definitions are custom properties on <html>; an element's own custom property is not one.
    ":root.dark, html { --night: #000; }",
    ".card { --c: #ff0000; color: var(--c); }",
    ".pill { --tone: red; }",
    "@media (prefers-color-scheme: dark) { :root { --late: #111; } }",
    // System colours count where a colour goes, not as a transition or a system font.
    ".sys { color: CanvasText; background: Canvas; border-color: GrayText; transition: background 1s; font: menu; }",
  ].join("\n");
  const found = colourLiterals("app.css", css).map((literal) => `${literal.line} ${literal.property}: ${literal.literal}`);
  const expected = [
    "2 color: #fff", "2 background: rgba()", "3 border-color: Red", "6 color: oklch()",
    "9 --c: #ff0000", "10 --tone: red", "11 --late: #111",
    "12 color: CanvasText", "12 background: Canvas", "12 border-color: GrayText",
  ];
  assert(JSON.stringify(found) === JSON.stringify(expected), `colour literals: ${JSON.stringify(found)}`);
}

function reportChecks(): void {
  const files: Record<string, string> = {
    "tokens.css": ":root { --fg: #111; --bg: #fff; --faint: #999; }\n.dark { --fg: #eee; --bg: #000; --faint: #555; }\n",
    "app.css": ".x { color: var(--fg); }\n.y { color: #f00; }\n",
  };
  const read = (file: string) => {
    if (!(file in files)) throw new Error(`no ${file}`);
    return files[file];
  };
  const pairs = [
    { id: "ink", role: "Body text", kind: "text", fg: "--fg", bg: "--bg" },
    { id: "faint", role: "Faint text", kind: "text", fg: "--faint", bg: "--bg" },
  ];
  const checks = contrastChecks(contrastReport({ sources: ["tokens.css"], literal_scan: ["app.css"], pairs }, read));
  const byId = new Map(checks.map((check) => [check.id, check]));
  assert(byId.get("contrast.light")?.status === "ok" && byId.get("contrast.light")!.detail.startsWith("1 of 2 pairs meet WCAG AA; the closest is ink at "), `the theme line: ${JSON.stringify(byId.get("contrast.light"))}`);
  // A failure names the pair, the theme (in the id), both colours and the ratio.
  assert(byId.get("contrast.light.faint")?.status === "error" && byId.get("contrast.light.faint")!.detail === "Faint text: --faint #999999 on --bg #ffffff: 2.84:1, text needs 4.5:1", `the light failure: ${JSON.stringify(byId.get("contrast.light.faint"))}`);
  assert(byId.get("contrast.dark.faint")?.status === "error" && byId.get("contrast.dark.faint")!.detail.includes("--faint #555555 on --bg #000000: 2.81:1"), `the dark failure: ${JSON.stringify(byId.get("contrast.dark.faint"))}`);
  assert(byId.get("contrast.literals.app.css")?.detail.endsWith("line 2 color: #f00") === true, `the literal: ${JSON.stringify(byId.get("contrast.literals.app.css"))}`);
  const unreadable = contrastChecks(contrastReport({ sources: ["missing.css"], literal_scan: ["app.css"], pairs }, read));
  assert(unreadable.some((check) => check.id === "contrast.pairs" && check.status === "error" && check.detail.endsWith("missing.css cannot be read")) && !unreadable.some((check) => check.id === "contrast.light"), "an unreadable source was not an error");
  const malformed = contrastChecks(contrastReport({ pairs }, read));
  assert(malformed.some((check) => check.detail.endsWith("sources must list repo-relative files")) && malformed.some((check) => check.detail.endsWith("literal_scan must list repo-relative files")), "a pairs file without sources passed");

  // A token change that drops a pair below AA fails the gate.
  const document = readYaml<PairsDocument>(join(ROOT, PAIRS_FILE));
  const dimmed = contrastChecks(contrastReport(document, (file) => readText(join(ROOT, file)) + (file.endsWith("tokens.css") ? "\n:root { --muted-foreground: #a8a8a8; }\n" : "")));
  assert(dimmed.some((check) => check.id === "contrast.light.muted-text" && check.status === "error"), "a dimmed --muted-foreground did not fail the gate");
}

/** The sources and the scanned stylesheets are files of the repository, symbolic links included. */
function containmentChecks(): void {
  const files: Record<string, string> = { "tokens.css": ":root { --fg: #111; --bg: #fff; }\n.dark { --fg: #eee; --bg: #000; }\n", "app.css": ".x { color: var(--fg); }\n" };
  const asked: string[] = [];
  const read = (file: string) => {
    asked.push(file);
    if (!(file in files)) throw new Error(`no ${file}`);
    return files[file];
  };
  const pairs = [{ id: "ink", role: "Body text", kind: "text", fg: "--fg", bg: "--bg" }];
  const escaped = contrastReport({ sources: ["tokens.css", "../outside.css"], literal_scan: ["app.css", "/etc/hosts", "web\\..\\..\\x.css", "~/x.css"], pairs }, read);
  for (const expected of ["sources: ../outside.css is outside the repository", "literal_scan: /etc/hosts is outside the repository", "literal_scan: web\\..\\..\\x.css is outside the repository", "literal_scan: ~/x.css is outside the repository"]) {
    assert(escaped.problems.includes(expected), `an entry outside the repository was not refused: ${expected} (${escaped.problems.join("; ")})`);
  }
  assert(asked.every((file) => file === "tokens.css" || file === "app.css") && escaped.results.length === 0, `a file outside the repository was read or measured: ${asked.join(", ")}`);

  const scratch = mkdtempSync(join(tmpdir(), "contrast-links-"));
  try {
    const root = join(scratch, "repo");
    mkdirSync(join(root, "integrations"), { recursive: true });
    writeFileSync(join(scratch, "secret.css"), ".secret { color: #c0ffee; }\n");
    writeFileSync(join(root, "tokens.css"), files["tokens.css"]);
    writeFileSync(join(root, PAIRS_FILE), `sources: [tokens.css]\nliteral_scan: [link.css]\npairs:\n  - { id: ink, role: Body text, kind: text, fg: --fg, bg: --bg }\n`);
    try {
      symlinkSync(join(scratch, "secret.css"), join(root, "link.css"));
    } catch (error) {
      console.log(`contrast symbolic links skipped: symbolic links cannot be made here (${(error as NodeJS.ErrnoException).code})`);
      return;
    }
    const report = repositoryContrastReport(root);
    assert(report.problems.includes("literal_scan: link.css is outside the repository") && report.literals.length === 0, `a symbolic link out of the repository was read: ${JSON.stringify(report.problems)} ${JSON.stringify(report.literals)}`);
    assert(report.results.length === 2 && report.results.every((result) => result.status === "ok"), "the sources inside the repository were not measured");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** `agentctl check` and `validate` run the gate: both themes, and a warning per exception. */
function validateChecks(): void {
  const run = runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "validate", "--json"], { cwd: ROOT, timeoutMs: 60_000 });
  assert(run.exitCode === 0, `agentctl validate --json failed: ${run.stderr || run.stdout.slice(-500)}`);
  const payload = JSON.parse(run.stdout) as { summary: { ok: number; warn: number; error: number }; checks: Array<{ id: string; status: string }> };
  const ids = new Set(payload.checks.map((check) => check.id));
  assert(ids.has("contrast.light") && ids.has("contrast.dark"), "agentctl validate does not run the contrast gate");
  const { pairs } = readPairs(readYaml(join(ROOT, PAIRS_FILE)));
  const exceptions = pairs.reduce((total, pair) => total + (pair.exception?.themes.length ?? 0), 0);
  const warned = payload.checks.filter((check) => check.id.startsWith("contrast.") && check.status === "warn").length;
  assert(warned === exceptions, `validate reports ${warned} contrast warnings for ${exceptions} excepted pair-themes`);
  assert(payload.summary.warn === payload.checks.filter((check) => check.status === "warn").length && payload.summary.error === 0, `the validate summary does not count its warnings: ${JSON.stringify(payload.summary)}`);
}

function repositoryChecks(): void {
  const report = repositoryContrastReport();
  const checks = contrastChecks(report);
  const errors = checks.filter((check) => check.status === "error");
  assert(errors.length === 0, `the contrast gate fails on this checkout: ${errors.map((check) => `${check.id}: ${check.detail}`).join("; ")}`);
  assert(report.problems.length === 0 && report.literals.length === 0 && report.results.length >= 2 * 60, "the pairs file lost its pairs");
  const { pairs } = readPairs(readYaml(join(ROOT, PAIRS_FILE)));
  const excepted = new Set(pairs.filter((pair) => pair.exception).map((pair) => pair.id));
  const warned = report.results.filter((result) => result.status === "warn");
  assert(warned.every((result) => excepted.has(result.id)), `a pair warned without an exception: ${warned.map((result) => result.id).join(", ")}`);
  for (const args of [["check"], ["check", "--json"]]) {
    const run = runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "contrast", ...args], { cwd: ROOT, timeoutMs: 60_000 });
    assert(run.exitCode === 0, `agentctl contrast ${args.join(" ")} failed: ${run.stderr || run.stdout}`);
    if (args.includes("--json")) {
      const payload = JSON.parse(run.stdout);
      assert(payload.schema_version === 1 && payload.summary.error === 0 && payload.summary.pairs === pairs.length, `contrast JSON: ${JSON.stringify(payload.summary)}`);
    } else assert(/Contrast: \d+ pairs in 2 themes, 0 error\(s\)/u.test(run.stdout), `contrast output: ${run.stdout.slice(-300)}`);
  }
  const usage = runCommand("node", ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "contrast", "list"], { cwd: ROOT, timeoutMs: 60_000 });
  assert(usage.exitCode === 2 && usage.stderr.includes("usage: agentctl contrast check [--json]"), "an unknown contrast verb was not a usage error");
}

/** The WCAG AA gate: colour parsing, the token cascade, pairs, literals and this checkout's tokens. */
export function contrastGateChecks(): void {
  parsingChecks();
  cascadeChecks();
  tokenSourceChecks();
  pairsFileChecks();
  literalChecks();
  reportChecks();
  containmentChecks();
  repositoryChecks();
  validateChecks();
}
