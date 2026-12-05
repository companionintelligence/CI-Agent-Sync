// The spec Markdown format: spec/**/*.md with YAML frontmatter, user stories and named
// rules, with a formal Quint model next to it.
//
// The frontmatter is an Effect Schema that shares the registry's vocabulary (kinds,
// statuses, gates, path rules) from src/spec-registry.ts, so a spec and the registry
// entry generated from it follow the same rules. Every problem in a file is reported in
// one pass, each at an exact path such as `frontmatter.gen[1]` or `rules[2].kind`, with
// the line it is on. Nothing here runs Quint; src/spec-kit.ts cross-checks the rules
// against the model.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import * as Schema from "effect/Schema";
import { LineCounter, isMap, isScalar, parseDocument } from "yaml";
import {
  Argv,
  DocRef,
  KebabId,
  OneLine,
  SPEC_GATES,
  SPEC_KINDS,
  SPEC_STATUSES,
  TargetId,
  Timeout,
  decodeWithIssues,
  editDistance,
  formatPath,
  isLoose,
  isOneOf,
  repoPath,
  text,
  type RuleIssue,
} from "./spec-registry.ts";

export const SPEC_ROOT = "spec";
export const GEN_TARGETS = ["ts", "effect", "react", "vibe"] as const;
export const RULE_KINDS = ["always", "step", "sometimes", "leadsTo", "law"] as const;
export const SECTION_NAMES = ["Stories", "Rules", "Notes"] as const;
export const DEFAULT_GEN_DIR = "gen";
export const DEFAULT_TRACES_ROOT = "test/traces";
export const FRONTMATTER_KEYS = [
  "id", "title", "kind", "status", "gate", "model", "gen", "gen_dir", "traces", "covers", "docs", "target", "proof", "check", "timeout_seconds", "max_steps", "seed", "owner", "notes",
] as const;

export type GenTarget = (typeof GEN_TARGETS)[number];
export type RuleKind = (typeof RULE_KINDS)[number];

const QUINT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const STORY_ID = /^[A-Za-z][A-Za-z0-9._-]*$/u;

/** Why a model path (relative to the .md) is unusable, or undefined when it is fine. */
export function modelPathProblem(value: string): string | undefined {
  if (/^\//u.test(value) || /^[A-Za-z]:/u.test(value)) return "must be relative to the spec file";
  if (value.includes("\\")) return "must use forward slashes";
  if (!value.endsWith(".qnt")) return "must name a .qnt file";
  return undefined;
}

const ModelPath = Schema.String.annotate({ description: "The Quint model, relative to the .md file." }).check(
  Schema.isMinLength(1),
  Schema.makeFilter((value: string) => {
    const problem = modelPathProblem(value);
    return problem === undefined ? undefined : `${JSON.stringify(value)} ${problem}`;
  }, { expected: "a .qnt path relative to the spec file" }),
);

/** Cross-field rules a field schema cannot express. Each reads only fields that are valid. */
export function frontmatterRuleIssues(frontmatter: Record<string, unknown>): RuleIssue[] {
  const issues: RuleIssue[] = [];
  const status = isOneOf(SPEC_STATUSES, frontmatter.status) ? frontmatter.status : undefined;
  if (frontmatter.gate === "required" && status !== undefined && status !== "checked" && status !== "conformance") {
    issues.push({ path: ["gate"], message: `gate "required" needs status "checked" or "conformance", not "${status}"` });
  }
  if (status !== undefined && status !== "planned" && frontmatter.model === undefined) {
    issues.push({ path: ["model"], message: `model is required unless status is "planned"` });
  }
  if (Array.isArray(frontmatter.gen)) {
    const seen = new Set<unknown>();
    frontmatter.gen.forEach((target, index) => {
      if (seen.has(target)) issues.push({ path: ["gen", index], message: `${JSON.stringify(target)} is listed twice` });
      seen.add(target);
    });
    if (frontmatter.gen.length > 0 && frontmatter.gen.every((target) => isOneOf(GEN_TARGETS, target)) && !frontmatter.gen.includes("ts")) {
      issues.push({ path: ["gen"], message: `gen must list "ts": every other output imports the generated core` });
    }
  }
  return issues;
}

export const SpecFrontmatterSchema = Schema.Struct({
  id: KebabId.annotate({ description: "Kebab case, unique among the repository's specs and registry entries." }),
  title: OneLine.annotate({ description: "One line." }),
  kind: Schema.Literals(SPEC_KINDS).annotate({ description: "What the spec describes; the registry's kinds." }),
  status: Schema.Literals(SPEC_STATUSES).annotate({ description: "planned, draft, checked or conformance; the registry's statuses." }),
  gate: Schema.optionalKey(Schema.Literals(SPEC_GATES).annotate({ description: "advisory (the default) or required. required needs status checked or conformance." })),
  model: Schema.optionalKey(ModelPath),
  gen: Schema.optionalKey(Schema.Array(Schema.Literals(GEN_TARGETS)).annotate({ description: "Outputs to generate: ts, effect, react, vibe. Default [ts]." })),
  gen_dir: Schema.optionalKey(repoPath("Where generated files go, relative to the repository root. Default gen.")),
  traces: Schema.optionalKey(repoPath("Where agentctl spec traces writes ITF traces. Default test/traces/<id>.")),
  covers: Schema.optionalKey(Schema.Array(repoPath()).annotate({ description: "Repo-relative paths or globs of the code the spec constrains." })),
  docs: Schema.optionalKey(Schema.Array(DocRef).annotate({ description: "Documents the spec backs: a repo path, or <Repo>:<path>[#anchor]." })),
  target: Schema.optionalKey(TargetId.annotate({ description: "A target id from the planning catalogue." })),
  proof: Schema.optionalKey(Schema.Boolean.annotate({ description: "Whether <gen_dir>/<id>.ts is proved with LemmaScript. Default false." })),
  check: Schema.optionalKey(Argv.annotate({ description: "The registry check, as an argv. Default: agentctl spec verify --only <id>." })),
  timeout_seconds: Schema.optionalKey(Timeout.annotate({ description: "Seconds before the registry check is stopped, 1 to 86400. Default: a budget for what the default check runs." })),
  max_steps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })).annotate({ description: "Step bound recorded on a required quint registry entry. Default 10." })),
  seed: Schema.optionalKey(Schema.String.annotate({ description: "Seed recorded on a required quint registry entry. Default 1." }).check(Schema.isMinLength(1), Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u, { expected: "a seed of letters, digits, _ or -" }))),
  owner: Schema.optionalKey(text("Who reviews changes to this spec.")),
  notes: Schema.optionalKey(text("Assumptions and limits.")),
}).check(
  Schema.makeFilter((frontmatter) => frontmatterRuleIssues(frontmatter as Record<string, unknown>).map((issue) => ({ path: issue.path, issue: issue.message })), {
    expected: "frontmatter that follows the cross-field rules",
  }),
).annotate({ title: "Spec frontmatter", description: "The YAML frontmatter of a spec/**/*.md file. Format owned by CI-Agent-Sync." });

export type SpecFrontmatter = typeof SpecFrontmatterSchema.Type;

export type SpecStory = { readonly id: string; readonly text: string; readonly line: number };
export type SpecRule = { readonly kind: RuleKind; readonly name: string; readonly text: string; readonly line: number };
/** One problem with a spec file: the repo-relative file, a path, the line when known, a message. */
export type SpecIssue = { readonly file: string; readonly path: string; readonly line?: number; readonly message: string };

export type SpecDocument = {
  /** The .md file, relative to the repository root. */
  readonly file: string;
  readonly frontmatter: SpecFrontmatter;
  readonly id: string;
  /** The first `# ` heading, when there is one. */
  readonly heading?: string;
  readonly stories: ReadonlyArray<SpecStory>;
  readonly rules: ReadonlyArray<SpecRule>;
  readonly notes?: string;
  /** The .qnt model, relative to the repository root. */
  readonly model?: string;
  readonly gen: ReadonlyArray<GenTarget>;
  readonly genDir: string;
  readonly tracesDir: string;
  readonly proof: boolean;
};

export type SpecParse = { readonly ok: true; readonly spec: SpecDocument; readonly issues: readonly [] } | { readonly ok: false; readonly spec?: undefined; readonly issues: ReadonlyArray<SpecIssue> };

/** Format one issue the way the commands print it: `spec/a.md:12: rules[1].kind: message`. */
export function formatSpecIssue(issue: SpecIssue): string {
  return `${issue.file}${issue.line === undefined ? "" : `:${issue.line}`}: ${issue.path ? `${issue.path}: ` : ""}${issue.message}`;
}

function nearest(value: string, known: ReadonlyArray<string>): string | undefined {
  const scored = known.map((candidate) => ({ candidate, distance: editDistance(value.toLowerCase(), candidate.toLowerCase()) })).filter((item) => item.distance <= 2);
  scored.sort((left, right) => left.distance - right.distance);
  return scored[0]?.candidate;
}

type Frontmatter = { ok: true; raw: unknown; lines: Map<string, number>; bodyStart: number } | { ok: false; issues: SpecIssue[]; bodyStart: number };

function splitFrontmatter(textValue: string, file: string): Frontmatter {
  const lines = textValue.split(/\r?\n/u);
  if (lines[0] !== "---") return { ok: false, issues: [{ file, path: "frontmatter", line: 1, message: "a spec starts with a --- line, then YAML frontmatter, then another --- line" }], bodyStart: 0 };
  const end = lines.findIndex((line, index) => index > 0 && line === "---");
  if (end === -1) return { ok: false, issues: [{ file, path: "frontmatter", line: 1, message: "the frontmatter has no closing --- line" }], bodyStart: lines.length };
  const yamlText = lines.slice(1, end).join("\n");
  const lineCounter = new LineCounter();
  const document = parseDocument(yamlText, { lineCounter, prettyErrors: false, uniqueKeys: true });
  if (document.errors.length > 0) {
    return {
      ok: false,
      bodyStart: end + 1,
      issues: document.errors.map((error) => ({ file, path: "frontmatter", line: (error.linePos?.[0]?.line ?? 0) + 1, message: `YAML: ${error.message.split("\n", 1)[0]}` })),
    };
  }
  // File line numbers: the YAML starts on line 2.
  const keyLines = new Map<string, number>();
  if (isMap(document.contents)) {
    for (const item of document.contents.items) {
      if (isScalar(item.key) && typeof item.key.value === "string" && item.key.range) keyLines.set(item.key.value, lineCounter.linePos(item.key.range[0]).line + 1);
    }
  }
  return { ok: true, raw: document.toJS(), lines: keyLines, bodyStart: end + 1 };
}

type BodySection = { name: string; line: number; items: Array<{ line: number; text: string }>; raw: string[] };

function parseBody(lines: ReadonlyArray<string>, offset: number, file: string, issues: SpecIssue[]): { heading?: string; sections: Map<string, BodySection> } {
  const sections = new Map<string, BodySection>();
  let heading: string | undefined;
  let current: BodySection | undefined;
  let item: { line: number; text: string } | undefined;
  lines.forEach((line, index) => {
    const lineNumber = offset + index + 1;
    const sectionMatch = /^##\s+(.+?)\s*$/u.exec(line);
    if (sectionMatch) {
      item = undefined;
      const name = sectionMatch[1];
      if (!(SECTION_NAMES as ReadonlyArray<string>).includes(name)) {
        const suggestion = nearest(name, SECTION_NAMES);
        issues.push({ file, path: "body", line: lineNumber, message: `unknown section "## ${name}"${suggestion ? ` (did you mean "## ${suggestion}"?)` : ""}; a spec has ## Stories, ## Rules and optionally ## Notes` });
        current = { name, line: lineNumber, items: [], raw: [] };
        return;
      }
      if (sections.has(name)) {
        issues.push({ file, path: "body", line: lineNumber, message: `"## ${name}" appears twice; the first is on line ${sections.get(name)!.line}` });
        current = { name: `${name} (again)`, line: lineNumber, items: [], raw: [] };
        return;
      }
      current = { name, line: lineNumber, items: [], raw: [] };
      sections.set(name, current);
      return;
    }
    if (current === undefined) {
      const title = /^#\s+(.+?)\s*$/u.exec(line);
      if (title && heading === undefined) heading = title[1];
      return;
    }
    if (current.name === "Notes" || !(SECTION_NAMES as ReadonlyArray<string>).includes(current.name)) {
      current.raw.push(line);
      return;
    }
    if (line.trim() === "") return;
    const bullet = /^[-*]\s+(.*)$/u.exec(line);
    if (bullet) {
      item = { line: lineNumber, text: bullet[1].trim() };
      current.items.push(item);
      return;
    }
    if (/^\s{2,}\S/u.test(line) && item !== undefined) {
      item.text = `${item.text} ${line.trim()}`;
      return;
    }
    issues.push({ file, path: current.name === "Stories" ? "stories" : "rules", line: lineNumber, message: `only list items belong in ## ${current.name}; start the line with "- "` });
  });
  return { ...(heading !== undefined ? { heading } : {}), sections };
}

function parseStories(section: BodySection | undefined, file: string, issues: SpecIssue[]): SpecStory[] {
  if (section === undefined) {
    issues.push({ file, path: "stories", message: "missing the ## Stories section" });
    return [];
  }
  if (section.items.length === 0) issues.push({ file, path: "stories", line: section.line, message: "## Stories has no stories" });
  const stories: SpecStory[] = [];
  const seen = new Map<string, number>();
  section.items.forEach((entry, index) => {
    const match = /^\*\*([^*]+)\*\*\s+(\S.*)$/u.exec(entry.text);
    if (!match || !STORY_ID.test(match[1])) {
      issues.push({ file, path: `stories[${index}]`, line: entry.line, message: "a story starts with a bold id such as **S1**, then its text" });
      return;
    }
    const [, id, storyText] = match;
    const first = seen.get(id);
    if (first !== undefined) issues.push({ file, path: `stories[${index}].id`, line: entry.line, message: `duplicate story id "${id}": stories[${first}] already uses it` });
    else seen.set(id, index);
    stories.push({ id, text: storyText, line: entry.line });
  });
  return stories;
}

function parseRules(section: BodySection | undefined, planned: boolean, file: string, issues: SpecIssue[]): SpecRule[] {
  if (section === undefined) {
    if (!planned) issues.push({ file, path: "rules", message: `missing the ## Rules section (it may be left out only while status is "planned")` });
    return [];
  }
  if (section.items.length === 0 && !planned) issues.push({ file, path: "rules", line: section.line, message: "## Rules has no rules" });
  const rules: SpecRule[] = [];
  const seen = new Map<string, number>();
  section.items.forEach((entry, index) => {
    const match = /^\*\*([^*]+)\*\*\s+`([^`]+)`\s*:\s*(\S.*)$/u.exec(entry.text);
    if (!match) {
      issues.push({ file, path: `rules[${index}]`, line: entry.line, message: "a rule is written - **<kind>** `<name>`: <sentence>" });
      return;
    }
    const [, kind, name, sentence] = match;
    let valid = true;
    if (!isOneOf(RULE_KINDS, kind)) {
      const suggestion = nearest(kind, RULE_KINDS);
      issues.push({ file, path: `rules[${index}].kind`, line: entry.line, message: `"${kind}" is not a rule kind; use one of ${RULE_KINDS.join(", ")}${suggestion ? ` (did you mean "${suggestion}"?)` : ""}` });
      valid = false;
    }
    if (!QUINT_NAME.test(name)) {
      issues.push({ file, path: `rules[${index}].name`, line: entry.line, message: `"${name}" is not a Quint definition name` });
      valid = false;
    }
    const first = seen.get(name);
    if (first !== undefined) {
      issues.push({ file, path: `rules[${index}].name`, line: entry.line, message: `duplicate rule "${name}": rules[${first}] already names it` });
      valid = false;
    } else seen.set(name, index);
    if (valid) rules.push({ kind: kind as RuleKind, name, text: sentence, line: entry.line });
  });
  return rules;
}

/** Parse and validate one spec file. `file` is its path relative to the repository root. */
export function parseSpecMarkdown(textValue: string, file: string): SpecParse {
  const issues: SpecIssue[] = [];
  const split = splitFrontmatter(textValue, file);
  let frontmatter: SpecFrontmatter | undefined;
  if (!split.ok) issues.push(...split.issues);
  else if (!isLoose(split.raw)) {
    issues.push({ file, path: "frontmatter", line: 2, message: "the frontmatter must be a YAML mapping of keys to values" });
  } else {
    const decoded = decodeWithIssues(SpecFrontmatterSchema, split.raw, {
      keysAt: (path) => (path.length === 1 ? FRONTMATTER_KEYS : []),
      fieldOrder: FRONTMATTER_KEYS,
      rawIssues: frontmatterRuleIssues(split.raw),
    });
    if (decoded.ok) frontmatter = decoded.value;
    else {
      for (const issue of decoded.issues) {
        const top = issue.path.length > 0 ? String(issue.path[0]) : undefined;
        const line = top === undefined ? undefined : split.lines.get(top);
        issues.push({ file, path: issue.path.length > 0 ? `frontmatter.${formatPath(issue.path)}` : "frontmatter", ...(line !== undefined ? { line } : {}), message: issue.message });
      }
    }
  }
  const lines = textValue.split(/\r?\n/u);
  const bodyIssues: SpecIssue[] = [];
  const { heading, sections } = parseBody(lines.slice(split.bodyStart), split.bodyStart, file, bodyIssues);
  const planned = frontmatter?.status === "planned" || (split.ok && isLoose(split.raw) && split.raw.status === "planned");
  const stories = parseStories(sections.get("Stories"), file, bodyIssues);
  const rules = parseRules(sections.get("Rules"), planned, file, bodyIssues);
  // Body problems in reading order; a missing section (no line) comes last.
  bodyIssues.sort((left, right) => (left.line ?? Number.MAX_SAFE_INTEGER) - (right.line ?? Number.MAX_SAFE_INTEGER));
  issues.push(...bodyIssues);
  const notesSection = sections.get("Notes");
  const notes = notesSection?.raw.join("\n").trim();

  let model: string | undefined;
  if (frontmatter?.model !== undefined) {
    model = posix.normalize(posix.join(posix.dirname(file), frontmatter.model));
    if (model === ".." || model.startsWith("../")) {
      const line = split.ok ? split.lines.get("model") : undefined;
      issues.push({ file, path: "frontmatter.model", ...(line !== undefined ? { line } : {}), message: `"${frontmatter.model}" leaves the repository` });
    }
  }
  if (issues.length > 0 || frontmatter === undefined) return { ok: false, issues };
  const gen = frontmatter.gen === undefined || frontmatter.gen.length === 0 ? ["ts" as const] : frontmatter.gen;
  return {
    ok: true,
    issues: [],
    spec: {
      file,
      frontmatter,
      id: frontmatter.id,
      ...(heading !== undefined ? { heading } : {}),
      stories,
      rules,
      ...(notes ? { notes } : {}),
      ...(model !== undefined ? { model } : {}),
      gen,
      genDir: posix.normalize(frontmatter.gen_dir ?? DEFAULT_GEN_DIR).replace(/\/+$/u, ""),
      tracesDir: posix.normalize(frontmatter.traces ?? `${DEFAULT_TRACES_ROOT}/${frontmatter.id}`).replace(/\/+$/u, ""),
      proof: frontmatter.proof === true,
    },
  };
}

function walkMarkdown(root: string, relativeDir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(join(root, relativeDir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const child = posix.join(relativeDir, entry.name);
    if (entry.isDirectory()) walkMarkdown(root, child, out);
    else if (entry.isFile() && entry.name.endsWith(".md") && entry.name.toLowerCase() !== "readme.md") out.push(child);
  }
}

/** The repo-relative spec files under spec/, sorted. README.md files and dot directories are skipped. */
export function findSpecFiles(repo: string): string[] {
  try {
    if (!lstatSync(join(repo, SPEC_ROOT)).isDirectory()) return [];
  } catch {
    return [];
  }
  const out: string[] = [];
  walkMarkdown(repo, SPEC_ROOT, out);
  return out.sort();
}

export type LoadedSpecs = { readonly specs: ReadonlyArray<SpecDocument>; readonly issues: ReadonlyArray<SpecIssue>; readonly files: ReadonlyArray<string> };

/** Parse every spec under `repo`, and check that ids are unique across the files. */
export function loadSpecs(repo: string, files: ReadonlyArray<string> = findSpecFiles(repo)): LoadedSpecs {
  const specs: SpecDocument[] = [];
  const issues: SpecIssue[] = [];
  const owners = new Map<string, string>();
  for (const file of files) {
    let content: string;
    try {
      content = readFileSync(join(repo, file), "utf8");
    } catch (error) {
      issues.push({ file, path: "", message: `could not read: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const parsed = parseSpecMarkdown(content, file);
    if (!parsed.ok) {
      issues.push(...parsed.issues);
      continue;
    }
    const owner = owners.get(parsed.spec.id);
    if (owner !== undefined) {
      issues.push({ file, path: "frontmatter.id", message: `duplicate id "${parsed.spec.id}": ${owner} already uses it` });
      continue;
    }
    owners.set(parsed.spec.id, file);
    specs.push(parsed.spec);
  }
  return { specs, issues, files };
}
