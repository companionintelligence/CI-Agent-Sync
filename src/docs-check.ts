// `agentctl docs check [--json]`: every reference in the Markdown docs points at something
// that exists. It reads docs/**/*.md, README.md, AGENTS.md, skills/README.md and
// blueprints/*/README.md and checks five kinds of reference:
//
//   link     a relative Markdown link or image (or an HTML href/src) names a file that exists,
//            and its #anchor matches a heading there under GitHub's slug rules
//   path     a backticked path that starts with a top-level entry of the repository exists
//   script   `npm run <script>` names a script in package.json
//   bin      ./bin/<name> exists
//   command  `agentctl <command>` names a command the CLI dispatches
//
// External links are not fetched. A blueprint's README describes the project the blueprint
// creates, so its paths, scripts and bin/ resolve inside blueprints/<name>/.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ROOT, parseArgs, runCommand } from "./core.ts";

export type DocsRule = "link" | "anchor" | "path" | "script" | "bin" | "command";
export type DocsProblem = { file: string; line: number; rule: DocsRule; target: string; message: string };
export type DocsReport = { files: string[]; references: number; problems: DocsProblem[] };

/** Folders that hold generated or per-machine files, which a fresh checkout does not have. */
const GENERATED = new Set(["gen", "local", "node_modules", "dist"]);

/** Placeholders and globs in a backticked path: <id>, *, {a,b}, $VAR, ~, [x], ... */
const PLACEHOLDER = /[<>*?{}[\]$~|…]|\.\.\./u;

// ---- which files ----------------------------------------------------------------------------

function markdownUnder(root: string, folder: string): string[] {
  const dir = join(root, folder);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const child = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return markdownUnder(root, child);
    return entry.name.endsWith(".md") ? [child] : [];
  });
}

/** docs/**\/*.md, README.md, AGENTS.md, skills/README.md and blueprints/*\/README.md that exist. */
export function docFiles(root = ROOT): string[] {
  const blueprints = existsSync(join(root, "blueprints"))
    ? readdirSync(join(root, "blueprints"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `blueprints/${entry.name}/README.md`)
    : [];
  const candidates = [...markdownUnder(root, "docs"), "README.md", "AGENTS.md", "skills/README.md", ...blueprints];
  return candidates.filter((file) => existsSync(join(root, file))).sort();
}

// ---- what the repository offers -------------------------------------------------------------

/** Every top-level command the agentctl dispatcher in src/cli.ts handles, plus help. */
export function cliCommands(cliSource: string): Set<string> {
  const start = cliSource.indexOf("function agentctlCommand");
  const body = start < 0 ? "" : cliSource.slice(start, cliSource.indexOf("\n}\n", start));
  const commands = new Set(["help", "--help", "-h"]);
  for (const match of body.matchAll(/\bcase\s+"([^"]+)"\s*:/gu)) commands.add(match[1]);
  return commands;
}

/**
 * The paths among `paths` (repo-relative) that .gitignore covers: per-machine or generated
 * files such as profiles/machines/local.yaml, which a checkout need not have. None when git
 * is unavailable.
 */
function gitIgnored(root: string, paths: string[]): Set<string> {
  if (!paths.length) return new Set();
  const result = runCommand("git", ["check-ignore", "--", ...paths], { cwd: root, timeoutMs: 15_000 });
  return new Set(result.exitCode === 0 ? result.stdout.split("\n").filter(Boolean) : []);
}

/** The first segment of every tracked file under `base`; the directory listing when git is unavailable. */
function topLevelNames(root: string, base: string): Set<string> {
  const prefix = relative(root, base).split(sep).filter(Boolean).join("/");
  const listed = runCommand("git", ["ls-files", "-z", "--", prefix || "."], { cwd: root, timeoutMs: 15_000 });
  if (listed.exitCode === 0 && listed.stdout) {
    const names = new Set<string>();
    for (const file of listed.stdout.split("\0").filter(Boolean)) {
      const rest = prefix ? file.slice(prefix.length + 1) : file;
      names.add(rest.split("/")[0]);
    }
    return names;
  }
  try {
    return new Set(readdirSync(base).filter((name) => name !== ".git" && !GENERATED.has(name)));
  } catch {
    return new Set();
  }
}

type Base = { dir: string; topLevel: Set<string>; scripts: Set<string> | undefined; packageFile: string };

function packageScripts(dir: string): Set<string> | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return new Set(Object.keys(pkg?.scripts ?? {}));
  } catch {
    return undefined;
  }
}

// ---- reading Markdown -----------------------------------------------------------------------

type CodeSpan = { content: string; line: number };
type Fence = { info: string; line: number; text: string };
type Prose = { text: string; line: number };
type ParsedDoc = { prose: Prose[]; spans: CodeSpan[]; fences: Fence[]; headings: string[]; ids: Set<string> };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/u;

/** Blank out `[start, end)` while keeping newlines, so offsets still map to lines. */
function blank(text: string, start: number, end: number): string {
  return text.slice(0, start) + text.slice(start, end).replace(/[^\n]/gu, " ") + text.slice(end);
}

/** CommonMark code spans: a run of n backticks up to the next run of exactly n. */
function codeSpans(block: string): { spans: Array<{ start: number; end: number; content: string }>; masked: string } {
  const spans: Array<{ start: number; end: number; content: string }> = [];
  let index = 0;
  while (index < block.length) {
    if (block[index] === "\\") { index += 2; continue; }
    if (block[index] !== "`") { index += 1; continue; }
    let run = 1;
    while (block[index + run] === "`") run += 1;
    let search = index + run;
    let close = -1;
    while (search < block.length) {
      const next = block.indexOf("`", search);
      if (next < 0) break;
      let length = 1;
      while (block[next + length] === "`") length += 1;
      if (length === run) { close = next; break; }
      search = next + length;
    }
    if (close < 0) { index += run; continue; }
    let content = block.slice(index + run, close).replace(/\n/gu, " ");
    if (/^ .*[^ ].* $/su.test(content)) content = content.slice(1, -1);
    spans.push({ start: index, end: close + run, content });
    index = close + run;
  }
  let masked = block;
  for (const span of spans) masked = blank(masked, span.start, span.end);
  return { spans, masked };
}

/** Rendered heading text, the way GitHub reads it before it makes the slug. */
function headingText(raw: string): string {
  return raw
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/gu, "$1")
    .replace(/<[^>]+>/gu, "")
    .replace(/`+([^`]*)`+/gu, "$1")
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, "$1")
    .replace(/\\([!-/:-@[-`{-~])/gu, "$1")
    .replace(/&amp;/gu, "&").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, "\"").replace(/&#39;/gu, "'")
    .trim();
}

/** GitHub's heading anchor: lowercase, punctuation dropped, spaces to hyphens. */
export function githubSlug(heading: string): string {
  return headingText(heading).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /gu, "-");
}

/** Split a document into prose blocks, code spans, fenced blocks and heading anchors. */
export function parseMarkdown(text: string): ParsedDoc {
  const lines = text.split(/\r?\n/u);
  const prose: Prose[] = [];
  const spans: CodeSpan[] = [];
  const fences: Fence[] = [];
  const headings: string[] = [];
  let fence: { marker: string; info: string; line: number; body: string[] } | undefined;
  let block: { start: number; lines: string[] } | undefined;
  const flush = () => {
    if (!block) return;
    const joined = block.lines.join("\n");
    const { spans: found, masked } = codeSpans(joined);
    const lineOf = (offset: number) => block!.start + (joined.slice(0, offset).match(/\n/gu)?.length ?? 0);
    for (const span of found) spans.push({ content: span.content, line: lineOf(span.start) });
    // HTML comments hide what they hold.
    let visible = masked;
    for (const comment of masked.matchAll(/<!--[\s\S]*?-->/gu)) visible = blank(visible, comment.index, comment.index + comment[0].length);
    prose.push({ text: visible, line: block.start });
    block = undefined;
  };
  lines.forEach((line, index) => {
    const number = index + 1;
    if (fence) {
      const close = new RegExp(`^ {0,3}${fence.marker[0] === "`" ? "`" : "~"}{${fence.marker.length},}\\s*$`, "u");
      if (close.test(line)) { fences.push({ info: fence.info, line: fence.line, text: fence.body.join("\n") }); fence = undefined; }
      else fence.body.push(line);
      return;
    }
    const open = FENCE_OPEN.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      flush();
      fence = { marker: open[1], info: open[2].trim().split(/\s+/u)[0]?.toLowerCase() ?? "", line: number, body: [] };
      return;
    }
    if (!line.trim()) { flush(); return; }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/u.exec(line);
    const setext = /^ {0,3}(=+|-+)[ \t]*$/u.test(line) && block?.lines.length === 1 && !/^ {0,3}([-*+>|]|\d+[.)])\s/u.test(block.lines[0]) && !/^ {0,3}#/u.test(block.lines[0]);
    if (setext) {
      headings.push(block!.lines[0]);
      flush();
      return;
    }
    // A heading, a table row and a list item each start a block of their own.
    if (atx || /^\s*\|/u.test(line) || /^\s*([-*+]|\d+[.)])\s/u.test(line)) flush();
    if (atx) headings.push(atx[2] ?? "");
    if (!block) block = { start: number, lines: [] };
    block.lines.push(line);
    if (atx) flush();
  });
  flush();
  if (fence) fences.push({ info: fence.info, line: fence.line, text: fence.body.join("\n") });
  const ids = new Set<string>();
  const seen = new Map<string, number>();
  for (const heading of headings) {
    const slug = githubSlug(heading);
    const count = seen.get(slug) ?? 0;
    ids.add(count ? `${slug}-${count}` : slug);
    seen.set(slug, count + 1);
  }
  for (const item of prose) for (const match of item.text.matchAll(/<[a-z][^>]*?\s(?:id|name)\s*=\s*["']([^"']+)["']/giu)) ids.add(match[1]);
  return { prose, spans, fences, headings, ids };
}

/** Link destinations in prose: inline links and images, reference definitions, and HTML href/src. */
function linkTargets(prose: Prose): Array<{ target: string; line: number }> {
  const found: Array<{ target: string; line: number }> = [];
  const lineOf = (offset: number) => prose.line + (prose.text.slice(0, offset).match(/\n/gu)?.length ?? 0);
  for (const match of prose.text.matchAll(/\]\(/gu)) {
    let index = match.index + 2;
    while (prose.text[index] === " " || prose.text[index] === "\n") index += 1;
    let target = "";
    if (prose.text[index] === "<") {
      const close = prose.text.indexOf(">", index);
      if (close < 0) continue;
      target = prose.text.slice(index + 1, close);
    } else {
      let depth = 0;
      for (; index < prose.text.length; index += 1) {
        const char = prose.text[index];
        if (/\s/u.test(char)) break;
        if (char === "(") depth += 1;
        if (char === ")" && depth-- === 0) break;
        target += char;
      }
    }
    if (target) found.push({ target, line: lineOf(match.index) });
  }
  // A reference definition, but not a footnote ([^1]: ...), whose text is prose.
  for (const match of prose.text.matchAll(/^ {0,3}\[(?!\^)[^\]]+\]:[ \t]*(<[^>]*>|\S+)/gmu)) found.push({ target: match[1].replace(/^<|>$/gu, ""), line: lineOf(match.index) });
  for (const match of prose.text.matchAll(/<(?:a|img|source)\b[^>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/giu)) found.push({ target: match[1] ?? match[2], line: lineOf(match.index) });
  return found;
}

// ---- the check ------------------------------------------------------------------------------

export type DocsCheckOptions = {
  root?: string;
  /** Repo-relative Markdown files; the default is docFiles(root). */
  files?: string[];
  /** Top-level agentctl commands; the default is read from src/cli.ts under root. */
  commands?: ReadonlySet<string>;
};

export function checkDocs(options: DocsCheckOptions = {}): DocsReport {
  const root = resolve(options.root ?? ROOT);
  const files = options.files ?? docFiles(root);
  const commands = options.commands ?? cliCommands(readFileSync(join(root, "src", "cli.ts"), "utf8"));
  const problems: DocsProblem[] = [];
  const missingPaths: Array<{ problem: DocsProblem; path: string }> = [];
  const bases = new Map<string, Base>();
  const parsed = new Map<string, ParsedDoc | undefined>();
  let references = 0;

  const parse = (absolute: string): ParsedDoc | undefined => {
    if (!parsed.has(absolute)) {
      try { parsed.set(absolute, parseMarkdown(readFileSync(absolute, "utf8"))); }
      catch { parsed.set(absolute, undefined); }
    }
    return parsed.get(absolute);
  };
  const baseFor = (file: string): Base => {
    const blueprint = /^blueprints\/([^/]+)\//u.exec(file);
    const dir = blueprint ? join(root, "blueprints", blueprint[1]) : root;
    if (!bases.has(dir)) bases.set(dir, { dir, topLevel: topLevelNames(root, dir), scripts: packageScripts(dir), packageFile: relative(root, join(dir, "package.json")) });
    return bases.get(dir)!;
  };
  const inside = (path: string) => path === root || path.startsWith(root + sep);

  for (const file of files) {
    const doc = parse(join(root, file));
    if (!doc) { problems.push({ file, line: 1, rule: "link", target: file, message: "cannot be read" }); continue; }
    const base = baseFor(file);
    const report = (line: number, rule: DocsRule, target: string, message: string) => problems.push({ file, line, rule, target, message });

    // (a) links and anchors
    for (const prose of doc.prose) {
      for (const { target, line } of linkTargets(prose)) {
        if (/^[a-z][a-z0-9+.-]*:/iu.test(target) || target.startsWith("//")) continue;
        references += 1;
        const hash = target.indexOf("#");
        const pathPart = (hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/u, "");
        let anchor = hash < 0 ? "" : target.slice(hash + 1);
        let path: string;
        try {
          path = decodeURIComponent(pathPart);
          anchor = decodeURIComponent(anchor);
        } catch {
          report(line, "link", target, "is not valid percent-encoding");
          continue;
        }
        const absolute = path === "" ? join(root, file) : path.startsWith("/") ? join(root, path) : resolve(dirname(join(root, file)), path);
        if (!inside(absolute)) { report(line, "link", target, "points outside the repository"); continue; }
        if (!existsSync(absolute)) { report(line, "link", target, `no such file: ${relative(root, absolute)}`); continue; }
        if (!anchor) continue;
        const page = statSync(absolute).isDirectory() ? join(absolute, "README.md") : absolute;
        if (!/\.(md|markdown)$/iu.test(page)) {
          if (!/^L\d+(-L\d+)?$/u.test(anchor)) report(line, "anchor", target, `#${anchor} is not a line anchor, and ${relative(root, page)} has no headings`);
          continue;
        }
        const targetDoc = existsSync(page) ? parse(page) : undefined;
        if (!targetDoc) report(line, "anchor", target, `#${anchor}: ${relative(root, page)} cannot be read`);
        else if (!targetDoc.ids.has(anchor)) report(line, "anchor", target, `no heading in ${relative(root, page)} has the anchor #${anchor}`);
      }
    }

    // (b) backticked paths, and (c, d) the commands in code spans and fenced blocks
    const code = [...doc.spans.map((span) => ({ text: span.content, line: span.line, inline: true })), ...doc.fences.flatMap((fence) => fence.text.split("\n").map((text, index) => ({ text, line: fence.line + 1 + index, inline: false })))];
    for (const { text, line, inline } of code) {
      if (inline) {
        for (const raw of text.split(/[\s=]+/u)) {
          const token = raw.replace(/^[("'`]+|[)"'`.,;:]+$/gu, "").replace(/^\.\//u, "").replace(/:\d+(?::\d+)?$/u, "").replace(/#.*$/u, "");
          if (!token || token.startsWith("/") || PLACEHOLDER.test(token)) continue;
          const segments = token.split("/");
          if (!base.topLevel.has(segments[0]) || segments[0] === "bin" || segments.some((segment) => GENERATED.has(segment))) continue;
          references += 1;
          const absolute = join(base.dir, token.replace(/\/+$/u, ""));
          if (!inside(absolute)) continue;
          const path = relative(root, absolute) + (token.endsWith("/") ? "/" : "");
          if (!existsSync(absolute)) missingPaths.push({ problem: { file, line, rule: "path", target: token, message: `no such file or folder: ${path}` }, path });
          else if (token.endsWith("/") && !statSync(absolute).isDirectory()) report(line, "path", token, `${relative(root, absolute)} is a file, not a folder`);
        }
      }
      for (const match of text.matchAll(/(?<![\w-])npm\s+(?:(?:run|run-script)((?:\s+-{1,2}[\w-]+)*)\s+([^\s;&|)'"`]+)|(test|start|stop|restart)\b)/gu)) {
        const script = match[2] ?? match[3];
        if (PLACEHOLDER.test(script)) continue;
        references += 1;
        if (!base.scripts) report(line, "script", `npm run ${script}`, `${base.packageFile} does not exist or cannot be read`);
        else if (!base.scripts.has(script)) report(line, "script", `npm run ${script}`, `no script "${script}" in ${base.packageFile}`);
      }
      for (const match of text.matchAll(/(?:^|[\s;&|(`'"=])(?:\.\/)?bin\/([\w.-]+)/gu)) {
        if (PLACEHOLDER.test(match[1])) continue;
        references += 1;
        const target = join(base.dir, "bin", match[1]);
        if (!existsSync(target)) report(line, "bin", `./bin/${match[1]}`, `no such file: ${relative(root, target)}`);
      }
      for (const match of text.matchAll(/(?:^|[\s;&|(`'"/])agentctl[ \t]+([^\s;&|)'"`]+)/gu)) {
        const command = match[1];
        if (PLACEHOLDER.test(command)) continue;
        references += 1;
        if (!commands.has(command)) report(line, "command", `agentctl ${command}`, `src/cli.ts dispatches no command "${command}"`);
      }
    }
  }
  const ignored = gitIgnored(root, [...new Set(missingPaths.map((item) => item.path))]);
  problems.push(...missingPaths.filter((item) => !ignored.has(item.path)).map((item) => item.problem));
  problems.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  return { files, references, problems };
}

/** `agentctl docs check [--json]` */
export function docsCommand(args: string[]): number {
  const parsed = parseArgs(args);
  if (parsed.positional[0] !== "check" || parsed.positional.length > 1 || [...parsed.flags].some((flag) => flag !== "--json") || parsed.values.size > 0) {
    console.error("usage: agentctl docs check [--json]");
    return 2;
  }
  const report = checkDocs();
  if (parsed.flags.has("--json")) {
    process.stdout.write(`${JSON.stringify({ schema_version: 1, summary: { files: report.files.length, references: report.references, problems: report.problems.length }, files: report.files, problems: report.problems }, null, 2)}\n`);
  } else {
    for (const problem of report.problems) console.log(`${problem.file}:${problem.line}: ${problem.rule} ${problem.target}: ${problem.message}`);
    console.log(`Docs: ${report.files.length} files, ${report.references} references, ${report.problems.length} problem(s)`);
  }
  return report.problems.length ? 1 : 0;
}
