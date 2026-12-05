// Literate `spec/**/*.md` parser, `x.json` configuration loader, and state-graph extractor.
//
// Supports the v2 literate format ("Build formally verified full-stack applications in English"):
//   - `# Title` and introduction with navigation links (`[Payments](./payments/)`, etc.)
//   - `## ...` stories or rule groups, each requiring at least one `###` rule
//   - `### ...` rules, keyed `<story> / <heading>`, unique in the spec, each requiring a ```quint block
//   - `pure val initial`, transitions, `can<Event>` guards, `always*`, `step*`, `sometimes*`,
//     `leadsTo*`, `law*`, `refines*`, `const` opaque functions, `Secret*` / `declassify*`,
//     `by` sender, `{ state, out }` effects, `eval_witness_*`, `eval_refuse_*`, `weight_*`,
//     `fair_*`, `within_*`, relative imports and `std/net`.
//
// Coexists with v1 frontmatter+sibling `.qnt` specs (`src/spec-format.ts`).

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { DefinitionTypes } from "./quint-ir.ts";
import { configPathProblem, replaceFile, repoReadProblem, specTarget } from "./spec-paths.ts";

export type ToolchainMode = "vibelang" | "typescript" | "specs-only";

export type XConfig = {
  readonly specDir: string;
  readonly exclude: ReadonlyArray<string>;
  readonly owners: Readonly<Record<string, string>>;
  readonly mode: ToolchainMode;
  readonly cacheDir: string;
  readonly stages: Readonly<Record<string, unknown>>;
  readonly source: "x.json" | "package.json" | "default";
};

export type LiterateIssue = {
  readonly file: string;
  readonly path: string;
  readonly line?: number;
  readonly column?: number;
  readonly message: string;
};

export type QuintRole =
  | "type"
  | "secret-type"
  | "initial"
  | "transition"
  | "guard"
  | "always"
  | "step"
  | "sometimes"
  | "leadsTo"
  | "law"
  | "refines"
  | "opaque"
  | "declassify"
  | "values"
  | "weight"
  | "eval-witness"
  | "eval-refuse"
  | "fair"
  | "within"
  | "import"
  | "helper";

export type QuintDecl = {
  readonly name: string;
  readonly role: QuintRole;
  readonly line: number;
  readonly column: number;
  readonly signature: string;
  readonly params: ReadonlyArray<{ readonly name: string; readonly type: string }>;
  readonly returnType?: string;
  readonly target?: string;
  readonly raw: string;
};

export type LiterateRule = {
  readonly story: string;
  readonly heading: string;
  readonly key: string;
  readonly prose: string;
  readonly quintBlocks: ReadonlyArray<{ readonly code: string; readonly startLine: number }>;
  readonly declarations: ReadonlyArray<QuintDecl>;
  readonly mentions: ReadonlyArray<string>;
  readonly line: number;
};

export type LiterateStory = {
  readonly title: string;
  readonly text: string;
  readonly line: number;
  readonly rules: ReadonlyArray<LiterateRule>;
};

export type LiterateLink = {
  readonly label: string;
  readonly href: string;
  readonly line: number;
  readonly resolvedPath?: string;
  readonly isExcluded?: boolean;
};

export type LiterateSpec = {
  readonly file: string;
  readonly moduleName: string;
  readonly owner?: string;
  readonly title: string;
  readonly intro: string;
  readonly links: ReadonlyArray<LiterateLink>;
  readonly stories: ReadonlyArray<LiterateStory>;
  readonly rules: ReadonlyArray<LiterateRule>;
  readonly declarations: ReadonlyArray<QuintDecl>;
  readonly imports: ReadonlyArray<{ readonly module: string; readonly from: string; readonly alias?: string; readonly line: number }>;
  readonly stateType?: string;
  readonly hasSender: boolean;
  readonly hasEffects: boolean;
  readonly secrets: ReadonlyArray<string>;
  readonly declassifiers: ReadonlyArray<string>;
  readonly raw: string;
};

export type StateGraphNode = {
  readonly id: string;
  readonly label: string;
  readonly kind: "initial" | "mode" | "goal" | "rule";
  readonly ruleKey?: string;
};

export type StateGraphEdge = {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label: string;
  readonly guard?: string;
  readonly ruleKey: string;
  readonly hasEffects: boolean;
  readonly hasSender: boolean;
};

export type StateGraph = {
  readonly moduleName: string;
  readonly file: string;
  readonly stateType?: string;
  readonly nodes: ReadonlyArray<StateGraphNode>;
  readonly edges: ReadonlyArray<StateGraphEdge>;
  readonly invariants: ReadonlyArray<{ readonly name: string; readonly ruleKey: string }>;
  readonly goals: ReadonlyArray<{ readonly name: string; readonly kind: "sometimes" | "leadsTo"; readonly ruleKey: string }>;
};

const SEGMENT_RE = /^[a-z][A-Za-z0-9]*$/u;

const RESERVED_NAMES = new Set([
  "init",
  "step",
  "inv",
  "enabled",
  "parseEvent",
  "parseState",
  "Event",
  "current",
  "event",
  "state",
  "ProofLib",
  "Number",
  "String",
  "Boolean",
  "Object",
  "Array",
  "Map",
  "Set",
  "Error",
  "RangeError",
  "delete",
  "function",
  "return",
  "const",
  "let",
  "var",
  "class",
  "to",
  "next",
  "all",
  "any",
  "size",
  "oneOf",
  "Rejected",
  "NotAnEvent",
  "NotAState",
  "NotASender",
  "Machine",
  "machine",
  "machineOver",
  "stored",
  "apply",
  "decodeEvent",
  "decodeState",
  "decodeSender",
  "__proto__",
]);

const RESERVED_PREFIXES = ["std_", "nth_", "get_"];

const NEAR_MISS_RE = /^(?:alwayspaid|always[a-z]|can[a-z]|step[a-z]|sometimes[a-z]|leadsto[A-Za-z]|law[a-z]|refines[a-z]|declassify[a-z]|Can[A-Z]|Always[A-Z]|Sometimes[A-Z]|LeadsTo[A-Z]|Law[A-Z]|Refines[A-Z]|Declassify[A-Z])/u;

/** A folder x.json or package.json names that is not used, and `configPathProblem`'s reason. */
type RefusedFolder = { readonly file: string; readonly field: string; readonly value: string; readonly problem: string };

/** Reasons told once for all the folders that share them, and how each such clause reads. */
const GROUPED: ReadonlyArray<{ readonly problems: ReadonlyArray<string>; readonly where: (one: boolean) => string }> = [
  { problems: ["must stay inside the repository", "resolves outside the repository"], where: (one) => `${one ? "leaves" : "leave"} the repository` },
  { problems: ["must not name a .git folder", "resolves into a .git folder"], where: (one) => `${one ? "is" : "are"} inside .git` },
];

/** What the issue for one config file says about the folders it names that are left out. */
function leftOut(refused: ReadonlyArray<RefusedFolder>): string {
  const entry = (item: RefusedFolder): string => `${item.field} ${JSON.stringify(item.value)}`;
  const grouped = GROUPED.flatMap(({ problems, where }) => {
    const entries = refused.filter((item) => problems.includes(item.problem)).map(entry);
    const one = entries.length === 1;
    return entries.length === 0 ? [] : [`${entries.join(" and ")} ${where(one)} and ${one ? "is" : "are"} ignored`];
  });
  const others = refused.filter((item) => !GROUPED.some(({ problems }) => problems.includes(item.problem)));
  return [...grouped, ...others.map((item) => `${entry(item)} is ignored: it ${item.problem}`)].join("; ");
}

/** Load `x.json` or `package.json#x` (plus `package.json#specOwners`) from a repo. */
export function loadXConfig(repo: string): { config: XConfig; issues: LiterateIssue[]; specDirRefused?: string } {
  const issues: LiterateIssue[] = [];
  let rawX: Record<string, unknown> | undefined;
  let source: XConfig["source"] = "default";
  /** Whether `name` may be read; a link that leads out of the repository becomes an issue. */
  const inside = (name: string): boolean => {
    const problem = repoReadProblem(repo, name);
    if (problem) issues.push({ file: name, path: "", message: `${name} ${problem} and is not read` });
    return !problem;
  };

  const xPath = join(repo, "x.json");
  if (existsSync(xPath) && inside("x.json")) {
    try {
      const parsed = JSON.parse(readFileSync(xPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rawX = parsed as Record<string, unknown>;
        source = "x.json";
      } else {
        issues.push({ file: "x.json", path: "", message: "x.json must be a JSON object" });
      }
    } catch (error) {
      issues.push({ file: "x.json", path: "", message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  let pkgJson: Record<string, unknown> | undefined;
  const pkgPath = join(repo, "package.json");
  if (existsSync(pkgPath) && inside("package.json")) {
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        pkgJson = parsed as Record<string, unknown>;
        if (!rawX && pkgJson.x && typeof pkgJson.x === "object" && !Array.isArray(pkgJson.x)) {
          rawX = pkgJson.x as Record<string, unknown>;
          source = "package.json";
        }
      }
    } catch {
      // Ignore malformed package.json here; other tooling validates it.
    }
  }

  const specSection = rawX?.spec && typeof rawX.spec === "object" && !Array.isArray(rawX.spec)
    ? (rawX.spec as Record<string, unknown>)
    : {};

  const tidy = (value: string): string => posix.normalize(value.trim().replace(/\\/gu, "/")).replace(/\/+$/u, "");
  const configFile = source === "package.json" ? "package.json" : "x.json";
  // A folder that is absolute, or that as written or through a symbolic link is outside the
  // repository or inside .git, is reported and left out: the status reads these folders on
  // every request.
  const refused: RefusedFolder[] = [];
  /** Whether a folder named by `field` may be used; when not, it is noted. */
  const usable = (file: string, field: string, value: string): boolean => {
    const problem = configPathProblem(repo, value.trim().replace(/\\/gu, "/"));
    if (problem) refused.push({ file, field, value: value.trim(), problem });
    return !problem;
  };

  // Only a folder that x.json or package.json names is checked here. The default `spec` is
  // walked only when it is a folder and not a link, and each write checks the path again.
  const configuredDir = typeof specSection.dir === "string" && specSection.dir.trim().length > 0 ? specSection.dir.trim() : undefined;
  const specDir = configuredDir !== undefined && usable(configFile, "spec.dir", configuredDir) ? tidy(configuredDir) : "spec";

  const exclude: string[] = [];
  if (Array.isArray(specSection.exclude)) {
    for (const item of specSection.exclude) {
      if (typeof item === "string" && item.trim().length > 0) {
        exclude.push(posix.normalize(item.trim().replace(/\\/gu, "/")).replace(/\/+$/u, ""));
      }
    }
  }

  const owners: Record<string, string> = {};
  const addOwners = (listed: unknown, file: string, key: string): void => {
    if (!listed || typeof listed !== "object" || Array.isArray(listed)) return;
    for (const [area, val] of Object.entries(listed as Record<string, unknown>)) {
      if (typeof val === "string" && val.trim().length > 0 && usable(file, `${key}.${area}`, val)) owners[area] = tidy(val);
    }
  };
  addOwners(pkgJson?.specOwners, "package.json", "specOwners");
  addOwners(specSection.owners, configFile, "spec.owners");

  const modeRaw = rawX?.mode;
  let mode: ToolchainMode = "typescript";
  if (modeRaw === "vibelang" || modeRaw === "typescript" || modeRaw === "specs-only") {
    mode = modeRaw;
  } else if (modeRaw !== undefined) {
    issues.push({ file: source === "package.json" ? "package.json" : "x.json", path: "mode", message: `expected "vibelang" | "typescript" | "specs-only", got ${JSON.stringify(modeRaw)}` });
  }

  const cacheDirRaw = typeof rawX?.cacheDir === "string" ? rawX.cacheDir.trim() : "";
  const cacheDir = cacheDirRaw && usable(configFile, "cacheDir", cacheDirRaw) ? cacheDirRaw : ".spec-cache";
  // One issue per file: its id in the status is the file.
  for (const file of new Set(refused.map((item) => item.file))) {
    issues.push({ file, path: "", message: leftOut(refused.filter((item) => item.file === file)) });
  }
  const stages = rawX?.stages && typeof rawX.stages === "object" && !Array.isArray(rawX.stages)
    ? (rawX.stages as Record<string, unknown>)
    : {};

  // Nothing is created while spec.dir is refused: `spec` stands in for it, for reading only.
  const badDir = refused.find((item) => item.field === "spec.dir");
  return {
    config: { specDir, exclude, owners, mode, cacheDir, stages, source },
    issues,
    ...(badDir ? { specDirRefused: `${badDir.file}: ${leftOut([badDir])}` } : {}),
  };
}

/** Whether a spec file uses v1 YAML frontmatter (`---` on line 1). */
export function isFrontmatterSpec(content: string): boolean {
  const first = content.split(/\r?\n/u, 1)[0]?.trim();
  return first === "---";
}

function isExcludedRel(relUnderSpec: string, exclude: ReadonlyArray<string>): boolean {
  const normalized = posix.normalize(relUnderSpec).replace(/^\.\//u, "");
  return exclude.some((ex) => normalized === ex || normalized.startsWith(`${ex}/`));
}

/** Walk `specDir` for non-excluded literate `.md` files (excluding frontmatter v1 files and README.md). */
export function findLiterateSpecFiles(repo: string, config: XConfig = loadXConfig(repo).config): string[] {
  const baseAbs = join(repo, config.specDir);
  try {
    if (!lstatSync(baseAbs).isDirectory()) return [];
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(join(repo, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = posix.join(relDir, entry.name);
      const underSpec = posix.relative(config.specDir, child);
      if (isExcludedRel(underSpec, config.exclude)) continue;
      if (entry.isDirectory()) {
        walk(child);
      } else if (entry.isFile() && entry.name.endsWith(".md") && entry.name.toLowerCase() !== "readme.md") {
        try {
          const text = readFileSync(join(repo, child), "utf8");
          if (!isFrontmatterSpec(text)) out.push(child);
        } catch {
          out.push(child);
        }
      }
    }
  };
  walk(config.specDir);
  return out.sort();
}

/** Convert `spec/billing/payments.md` -> `billing__payments`, `spec/index.md` -> `index`, `spec/billing/index.md` -> `billing`. */
export function deriveModuleName(file: string, specDir = "spec"): { moduleName?: string; error?: string } {
  const rel = posix.relative(specDir, file);
  if (rel.startsWith("..")) return { error: `${file} is outside ${specDir}/` };
  let stripped = rel.replace(/\.md$/u, "");
  if (stripped === "index") {
    return { moduleName: "index" };
  }
  if (stripped.endsWith("/index")) {
    stripped = stripped.slice(0, -"/index".length);
  }
  const parts = stripped.split("/").filter(Boolean);
  if (parts.length === 0) return { moduleName: "index" };
  for (const part of parts) {
    if (!SEGMENT_RE.test(part)) {
      return { error: `path component "${part}" in ${file} must match [a-z][A-Za-z0-9]*` };
    }
  }
  return { moduleName: parts.join("__") };
}

/** Resolve the owning package directory for `spec/<area>/...`, if an owner exists. */
export function resolveSpecOwner(repo: string, file: string, config: XConfig): string | undefined {
  const rel = posix.relative(config.specDir, file);
  const parts = rel.split("/");
  if (parts.length < 2) return undefined;
  const area = parts[0];
  if (config.owners[area]) return config.owners[area];
  const appCandidate = join(repo, "apps", area);
  if (existsSync(appCandidate) && !existsSync(join(appCandidate, config.specDir))) {
    return `apps/${area}`;
  }
  const pkgCandidate = join(repo, "packages", area);
  if (existsSync(pkgCandidate) && !existsSync(join(pkgCandidate, config.specDir))) {
    return `packages/${area}`;
  }
  return undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/** The parts of `raw` between the commas that stand outside every bracket, empty ones left out. */
function atCommas(raw: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of raw) {
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  return [...parts, current].map((part) => part.trim()).filter(Boolean);
}

const splitParams = (raw: string): Array<{ name: string; type: string }> => atCommas(raw).map(parseParam);

function parseParam(part: string): { name: string; type: string } {
  const idx = part.indexOf(":");
  if (idx === -1) return { name: part.trim(), type: "unknown" };
  return { name: part.slice(0, idx).trim(), type: part.slice(idx + 1).trim() };
}

function checkReservedName(name: string, file: string, line: number, column: number, issues: LiterateIssue[]): void {
  if (RESERVED_NAMES.has(name)) {
    issues.push({ file, path: `quint.${name}`, line, column, message: `reserved identifier "${name}" cannot be defined in a spec` });
    return;
  }
  for (const prefix of RESERVED_PREFIXES) {
    if (name.startsWith(prefix)) {
      issues.push({ file, path: `quint.${name}`, line, column, message: `reserved prefix "${prefix}" in "${name}" is reserved for generated code` });
      return;
    }
  }
  if (/^lookup\d+_/u.test(name)) {
    issues.push({ file, path: `quint.${name}`, line, column, message: `reserved prefix "lookup<n>_" in "${name}" is reserved for generated code` });
    return;
  }
  if (NEAR_MISS_RE.test(name) && !/^(?:always|can|step|sometimes|leadsTo|law|refines|declassify)[A-Z0-9_]/u.test(name)) {
    issues.push({ file, path: `quint.${name}`, line, column, message: `"${name}" looks like a near-miss of a spec naming convention (e.g. alwaysX, canX, stepX, sometimesX, leadsToX, lawX, refinesX, declassifyX)` });
  }
}

/** Quint source with each comment blanked and every line kept, so no bracket or `=` in one is read as code. */
export function blankComments(code: string): string {
  return code.replace(/("(?:[^"\\\n]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/gu, (found: string, text: string | undefined) => text ?? found.replace(/[^\n]/gu, " "));
}

/** The first index from `from` where `stop` holds, given how many brackets are open before it; strings are skipped. */
function scanTo(text: string, from: number, stop: (index: number, depth: number) => boolean): number {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\"") {
      const end = text.indexOf("\"", i + 1);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (stop(i, depth)) return i;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
  }
  return -1;
}

/** Whether the `=` at `index` opens a body: part of no `=>`, `==`, `<=`, `>=` or `!=`. */
const opensBody = (text: string, index: number): boolean => text[index] === "=" && !/[<>!=]/u.test(text[index - 1] ?? "") && !/[>=]/u.test(text[index + 1] ?? "");

/** A definition up to the `=` that opens its body. */
type DefinitionHead = {
  readonly keyword: "val" | "def" | "temporal" | "run";
  readonly name: string;
  /** What stands between its parentheses, when it has any. */
  readonly params?: string;
  readonly returnType?: string;
  /** What follows the `=` in the text read. */
  readonly body: string;
};

const HEAD_RE = /^(?:pure\s+)?(val|def|temporal|run)\s+([A-Za-z_][A-Za-z0-9_]*)/u;

/**
 * The definition that comment-free `text` opens with, or undefined when it does not hold the
 * whole head. Brackets may nest in the parameters and in the types.
 */
function definitionHead(text: string): DefinitionHead | undefined {
  const match = HEAD_RE.exec(text);
  if (!match) return undefined;
  const keyword = match[1] as DefinitionHead["keyword"];
  const name = match[2];
  let at = match[0].length;
  const skipSpace = (): void => {
    while (/\s/u.test(text[at] ?? "")) at += 1;
  };
  skipSpace();
  let params: string | undefined;
  if (text[at] === "(") {
    const end = scanTo(text, at, (index, depth) => text[index] === ")" && depth === 1);
    if (end < 0) return undefined;
    params = text.slice(at + 1, end);
    at = end + 1;
    skipSpace();
  }
  const head = { keyword, name, ...(params === undefined ? {} : { params }) };
  if (text[at] !== ":") return opensBody(text, at) ? { ...head, body: text.slice(at + 1).trim() } : undefined;
  const equals = scanTo(text, at + 1, (index, depth) => depth === 0 && opensBody(text, index));
  if (equals < 0) return undefined;
  const returnType = text.slice(at + 1, equals).trim();
  return { ...head, ...(returnType ? { returnType } : {}), body: text.slice(equals + 1).trim() };
}

type NamedRole = { readonly role: QuintRole; readonly target?: string };

const BOOL: ReadonlySet<string> = new Set(["bool"]);

/** The role a name's prefix gives a definition, when it gives one. A guard returns one of `truths`. */
function prefixRole(name: string, returnType: string | undefined, truths: ReadonlySet<string> = BOOL): NamedRole | undefined {
  if (/^always[A-Z0-9_]/u.test(name)) return { role: "always" };
  if (/^step[A-Z0-9_]/u.test(name)) return { role: "step" };
  if (/^sometimes[A-Z0-9_]/u.test(name)) return { role: "sometimes" };
  if (/^leadsTo[A-Z0-9_]/u.test(name)) return { role: "leadsTo" };
  if (/^law[A-Z0-9_]/u.test(name)) return { role: "law" };
  if (/^refines[A-Z0-9_]/u.test(name)) return { role: "refines", target: name.slice("refines".length) };
  if (/^declassify[A-Z0-9_]/u.test(name)) return { role: "declassify" };
  if (/^can[A-Z]/u.test(name) && returnType !== undefined && truths.has(returnType)) {
    const rest = name.slice(3);
    return { role: "guard", target: rest.charAt(0).toLowerCase() + rest.slice(1) };
  }
  return undefined;
}

/** The roles that state a rule: each is run, or listed as not run. */
const RULE_ROLES: ReadonlySet<QuintRole> = new Set<QuintRole>(["always", "step", "sometimes", "leadsTo", "law", "refines"]);

/** The rule a definition's name says it states, when it names one. */
function ruleNamed(name: string): NamedRole | undefined {
  const named = prefixRole(name, undefined);
  return named && RULE_ROLES.has(named.role) ? named : undefined;
}

/** The role of a value, by its name. */
function valueRole(name: string): NamedRole {
  if (name === "initial") return { role: "initial" };
  if (name.endsWith("Values") && name.length > "Values".length) return { role: "values", target: name.slice(0, -"Values".length) };
  if (name.startsWith("weight_")) return { role: "weight", target: name.slice("weight_".length) };
  if (name.startsWith("eval_witness_")) return { role: "eval-witness", target: name.slice("eval_witness_".length) };
  if (name.startsWith("eval_refuse_")) return { role: "eval-refuse", target: name.slice("eval_refuse_".length) };
  if (name.startsWith("fair_")) return { role: "fair", target: name.slice("fair_".length) };
  if (name.startsWith("within_")) return { role: "within", target: name.slice("within_".length) };
  return { role: "helper" };
}

/** The index of the bracket that closes the one at `open`, or -1. */
const closing = (text: string, open: number): number => scanTo(text, open, (index, depth) => depth === 1 && /[)\]}]/u.test(text[index]));

/** What a function type takes and returns, when `type` is one: `(A, B) => R` or `A => R`. */
function functionType(type: string): { readonly takes: string[]; readonly returns: string } | undefined {
  const text = type.trim();
  const arrow = scanTo(text, 0, (index, depth) => depth === 0 && text.startsWith("=>", index));
  if (arrow < 0) return undefined;
  const taken = text.slice(0, arrow).trim();
  const bracketed = taken.startsWith("(") && closing(taken, 0) === taken.length - 1;
  return { takes: atCommas(bracketed ? taken.slice(1, -1) : taken), returns: text.slice(arrow + 2).trim() };
}

/** Whether `type` is a truth value's, or a function's to one. */
const answers = (type: string, truths: ReadonlySet<string>): boolean => truths.has(functionType(type)?.returns ?? type);

/** `bool`, and the names the blocks' types give it, one through another. */
function truthTypes(blocks: ReadonlyArray<string>): ReadonlySet<string> {
  const aliases = blocks.flatMap((code) => [...blankComments(code).matchAll(/^[ \t]*type[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t\r]*$/gmu)].map((match) => ({ name: match[1], of: match[2] })));
  const truths = new Set(BOOL);
  for (let size = 0; size < truths.size; ) {
    size = truths.size;
    for (const alias of aliases) if (truths.has(alias.of)) truths.add(alias.name);
  }
  return truths;
}

/** The definitions that are truth values, by name: those written as one, and those called for one. */
type TruthNames = { readonly values: ReadonlySet<string>; readonly calls: ReadonlySet<string> };

/** A definition written without a type, with the names of its parameters when it has any. */
type Untyped = { readonly name: string; readonly params?: ReadonlySet<string>; readonly body: string };

/**
 * The names the blocks declare `bool`, or a function to it, and those of the definitions written
 * without a type at the top of a block whose bodies can only be truth values. One such body may
 * name another, so they are read again until none is added.
 */
function truthNames(blocks: ReadonlyArray<string>, truths: ReadonlySet<string>): TruthNames {
  const values = new Set<string>();
  const calls = new Set<string>();
  const untyped: Untyped[] = [];
  for (const code of blocks) {
    const lines = blankComments(code).split(/\r?\n/u);
    const depths = openBrackets(lines);
    // Only the block's own definitions name truth values: not one inside braces, and not one
    // indented under the definition before it, such as a `val` in a body written without braces.
    let top: number | undefined;
    lines.forEach((line, index) => {
      if (!/^\s*(?:pure\s+)?(?:val|def)\b/u.test(line) || depths[index] !== 0) return;
      const indent = line.length - line.trimStart().length;
      if (top !== undefined && indent > top) return;
      top = indent;
      const head = definitionHead(lines.slice(index, index + HEAD_LINES).map((each) => each.trim()).join(" "));
      if (head?.returnType !== undefined && answers(head.returnType, truths)) (head.params !== undefined || functionType(head.returnType) ? calls : values).add(head.name);
      const found = head && head.returnType === undefined ? definitionAt(lines, 0, index) : undefined;
      if (found === undefined || found.head.returnType !== undefined) return;
      const params = splitParams(found.head.params ?? "").map((param) => param.name);
      untyped.push({ name: found.head.name, ...(params.length ? { params: new Set(params) } : {}), body: wholeBody(lines, depths, index, found.last, found.head.body) });
    });
  }
  for (let added = true; added; ) {
    added = false;
    for (const { name, params, body } of untyped) {
      const into = params ? calls : values;
      // A parameter hides the definition it is named like.
      if (into.has(name) || !alwaysTruth(body, params ? without({ values, calls }, params) : { values, calls })) continue;
      into.add(name);
      added = true;
    }
  }
  return { values, calls };
}

/** `names` without those `hidden` by a parameter or by what a pattern binds. */
const without = (names: TruthNames, hidden: ReadonlySet<string>): TruthNames => ({ values: new Set([...names.values].filter((name) => !hidden.has(name))), calls: new Set([...names.calls].filter((name) => !hidden.has(name))) });

/** `text` with its strings emptied and without what stands inside brackets. */
function outsideBrackets(text: string): string {
  let depth = 0;
  let outside = "";
  for (const ch of text.replace(/"(?:[^"\\]|\\.)*"/gu, "\"\"")) {
    if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    if (depth === 0) outside += ch;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
  }
  return outside;
}

/** A body ending in a method that answers yes or no, as `outsideBrackets` leaves it. */
const ASKS_LAST = /\.\s*(?:forall|exists|contains|in|subseteq|and|or|iff|implies|not)\s*\(\)$/u;

/** `if` or `else` as a word, read where it starts. */
const BRANCH_WORD = /(?:if|else)(?![A-Za-z0-9_])/uy;

/** The two branches of the `if (...) ... else ...` that `text` is as a whole, or undefined when it is none. */
function ifBranches(text: string): readonly [string, string] | undefined {
  const opened = /^if\s*\(/u.exec(text);
  if (!opened) return undefined;
  const condition = closing(text, opened[0].length - 1);
  if (condition < 0) return undefined;
  // Each `if` in the first branch takes the next `else` outside every bracket for its own.
  let open = 0;
  const otherwise = scanTo(text, condition + 1, (index, depth) => {
    BRANCH_WORD.lastIndex = index;
    const word = depth === 0 && !/[A-Za-z0-9_.]/u.test(text[index - 1] ?? "") ? BRANCH_WORD.exec(text)?.[0] : undefined;
    if (word === "if") open += 1;
    if (word !== "else") return false;
    open -= 1;
    return open < 0;
  });
  return otherwise < 0 ? undefined : [text.slice(condition + 1, otherwise).trim(), text.slice(otherwise + "else".length).trim()];
}

/** The arms of the `match ... { | ... => ... }` that `text` is as a whole, each with the names its pattern binds, or undefined when it is none. */
function matchArms(text: string): Array<{ readonly binds: ReadonlySet<string>; readonly value: string }> | undefined {
  if (!/^match\b/u.test(text)) return undefined;
  const open = scanTo(text, "match".length, (index, depth) => depth === 0 && text[index] === "{");
  if (open < 0 || closing(text, open) !== text.length - 1) return undefined;
  const inner = text.slice(open + 1, -1);
  const arms: Array<{ readonly binds: ReadonlySet<string>; readonly value: string }> = [];
  for (let from = 0; from <= inner.length; ) {
    const bar = scanTo(inner, from, (index, depth) => depth === 0 && inner[index] === "|");
    const arm = inner.slice(from, bar < 0 ? inner.length : bar).trim();
    from = bar < 0 ? inner.length + 1 : bar + 1;
    if (!arm) continue;
    const arrow = scanTo(arm, 0, (index, depth) => depth === 0 && arm.startsWith("=>", index));
    if (arrow < 0) return undefined;
    // Past the variant's name, a pattern names what it binds.
    const binds = arm.slice(0, arrow).trim().replace(/^[A-Za-z_][A-Za-z0-9_]*/u, "").match(/[A-Za-z_][A-Za-z0-9_]*/gu) ?? [];
    arms.push({ binds: new Set(binds), value: arm.slice(arrow + "=>".length).trim() });
  }
  return arms.length ? arms : undefined;
}

/**
 * Whether comment-free `body` can only be a truth value, whatever its other names stand for:
 * written as one or as the name of one, compared or joined by an operator outside every bracket,
 * ending in a call that answers yes or no, or an `if` or `match` whose every branch can only be
 * one. A body that opens with a definition of its own is not read.
 */
function alwaysTruth(body: string, names: TruthNames): boolean {
  let text = body.trim();
  while (text.startsWith("(") && closing(text, 0) === text.length - 1 && atCommas(text.slice(1, -1)).length === 1) text = text.slice(1, -1).trim();
  if (text === "true" || text === "false" || names.values.has(text)) return true;
  const branches = ifBranches(text);
  if (branches) return branches.every((branch) => alwaysTruth(branch, names));
  const arms = matchArms(text);
  if (arms) return arms.every((arm) => alwaysTruth(arm.value, arm.binds.size ? without(names, arm.binds) : names));
  // What these words open goes on past any operator in it.
  if (/^(?:if|match|val|def|pure|nondet)\b/u.test(text)) return false;
  const outside = outsideBrackets(text);
  if (/=>|->/u.test(outside)) return false;
  if (/==|!=|<|>|(?<![A-Za-z0-9_.])(?:and|or|iff|implies)(?![A-Za-z0-9_])/u.test(outside) || /^not\s*\(/u.test(text)) return true;
  const called = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(\)$/u.exec(outside)?.[1];
  return ASKS_LAST.test(outside) || (called !== undefined && names.calls.has(called));
}

/**
 * The rule a definition without parameters states, when its name names one and it is a truth
 * value, or a function to one: declared so, or, with no type written and no value's name, with a
 * body that can only be one. Such a definition is run or listed as that rule, and never holds by
 * definition.
 */
function claimRole(head: DefinitionHead, truths: ReadonlySet<string>, names: TruthNames): NamedRole | undefined {
  const named = ruleNamed(head.name);
  if (!named) return undefined;
  if (head.returnType !== undefined) return answers(head.returnType, truths) ? named : undefined;
  return valueRole(head.name).role === "helper" && alwaysTruth(head.body, names) ? named : undefined;
}

/**
 * The role of a definition: one with parameters by its name's prefix first; one without them
 * states a rule only as a truth value, and a `val` is otherwise read by its name as a value.
 */
function definitionRole(head: DefinitionHead, truths: ReadonlySet<string>, names: TruthNames): NamedRole {
  if (head.params !== undefined) return prefixRole(head.name, head.returnType, truths) ?? { role: "helper" };
  if (head.name === "initial") return { role: "initial" };
  if (ruleNamed(head.name)) return claimRole(head, truths, names) ?? valueRole(head.name);
  if (head.keyword === "val") return valueRole(head.name);
  return prefixRole(head.name, head.returnType, truths) ?? valueRole(head.name);
}

/** A helper that takes the state first and returns it, alone or with effects, is a transition. */
function isTransition(params: ReadonlyArray<{ readonly type: string }>, returnType: string | undefined, stateType: string | undefined): boolean {
  const returned = returnType ?? "";
  return Boolean(stateType) && params.length >= 1 && params[0].type === stateType && (returned === stateType || (returned.includes(`state: ${stateType}`) && returned.includes("out:")));
}

/** A name whose prefix keeps a definition out of the step, whatever it takes and returns. */
const NOT_AN_EVENT = /^(?:always|step|sometimes|leadsTo|law|refines|declassify|can)[A-Z0-9_]/u;

/** Whether the step takes `decl` as an event. */
export function isStepTransition(decl: QuintDecl, stateType: string | undefined): boolean {
  return !NOT_AN_EVENT.test(decl.name) && (decl.role === "transition" || (decl.role === "helper" && isTransition(decl.params, decl.returnType, stateType)));
}

/** How many lines a definition's head may run over. */
const HEAD_LINES = 64;

const NEXT_DECLARATION = /^(?:pure|def|val|type|const|import|var|action|run|temporal|assume|module)\b/u;

type FoundDefinition = { readonly head: DefinitionHead; readonly text: string; readonly last: number };

/**
 * The `val` or `def`, `pure` or not, that starts line `start` of comment-free lines, with the
 * last line of its head. Outside every bracket, a head may run over several lines.
 */
function definitionAt(lines: ReadonlyArray<string>, depth: number, start: number): FoundDefinition | undefined {
  let text = lines[start].trim();
  if (!/^(?:pure|val|def)\b/u.test(text)) return undefined;
  let head = definitionHead(text);
  let last = start;
  while (!head && depth === 0 && last + 1 < lines.length && last + 1 - start < HEAD_LINES) {
    const next = lines[last + 1].trim();
    if (NEXT_DECLARATION.test(next)) break;
    text = `${text} ${next}`.trim();
    last += 1;
    head = definitionHead(text);
  }
  return head && /^(?:pure\s+)?(?:val|def)\b/u.test(text) ? { head, text, last } : undefined;
}

/** The `pure val` or `pure def` that starts line `start` of comment-free lines, as `definitionAt` reads it. */
function pureDefinition(lines: ReadonlyArray<string>, depth: number, start: number): FoundDefinition | undefined {
  const found = /^pure\b/u.test(lines[start].trim()) ? definitionAt(lines, depth, start) : undefined;
  return found && /^pure\s+(?:val|def)\b/u.test(found.text) ? found : undefined;
}

/** How many lines of a body are read to tell what it is. */
const BODY_LINES = 256;

/** The body of the definition on line `start` whose head ends on line `last`: up to the next declaration at its depth, or the end of what holds it. */
function wholeBody(lines: ReadonlyArray<string>, depths: ReadonlyArray<number>, start: number, last: number, first: string): string {
  const body = [first];
  for (let k = last + 1; k < lines.length && k - last <= BODY_LINES; k += 1) {
    const text = lines[k].trim();
    if (depths[k] < depths[start] || (depths[k] === depths[start] && NEXT_DECLARATION.test(text))) break;
    body.push(text);
  }
  return body.join(" ").trim();
}

/** How many brackets are open at the start of each line of comment-free Quint. */
function openBrackets(lines: ReadonlyArray<string>): number[] {
  let depth = 0;
  return lines.map((line) => {
    const before = depth;
    for (const ch of line.replace(/"(?:[^"\\]|\\.)*"/gu, "")) {
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    }
    return before;
  });
}

function extractQuintDeclarations(
  code: string,
  startLine: number,
  file: string,
  issues: LiterateIssue[],
  truths: ReadonlySet<string>,
  names: TruthNames,
): {
  declarations: QuintDecl[];
  imports: Array<{ module: string; from: string; alias?: string; line: number }>;
  mentions: string[];
} {
  const declarations: QuintDecl[] = [];
  const imports: Array<{ module: string; from: string; alias?: string; line: number }> = [];
  const mentionSet = new Set<string>();
  const mention = (text: string): void => {
    for (const tok of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/gu)) mentionSet.add(tok[1]);
  };
  const lines = code.split(/\r?\n/u);
  const uncommented = blankComments(code).split(/\r?\n/u);
  const depths = openBrackets(uncommented);

  // Strip comments and check for disallowed Quint top-level keywords (`var`, `action`, `init`, `step`).
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lineNo = startLine + i;
    const stripped = rawLine.replace(/\/\/.*$/u, "").trim();
    if (!stripped) continue;

    if (/^(?:var|action)\s+/u.test(stripped)) {
      const kw = stripped.split(/\s+/u)[0];
      issues.push({ file, path: "quint", line: lineNo, column: 1, message: `"${kw}" is not allowed in literate specs; write pure val / pure def and the state machine is synthesized` });
      continue;
    }

    // import <mod>.* from "./..." or import <mod> as <Alias> from "./..."
    const importMatch = /^import\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s*\.\s*\*|\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?\s+from\s+"([^"]+)"/u.exec(stripped);
    if (importMatch) {
      const [, mod, alias, from] = importMatch;
      imports.push({ module: mod, from, ...(alias ? { alias } : {}), line: lineNo });
      declarations.push({
        name: alias ?? mod,
        role: "import",
        line: lineNo,
        column: 1,
        signature: stripped,
        params: [],
        raw: rawLine,
      });
      continue;
    }

    // type Name = ...
    const typeMatch = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/u.exec(stripped);
    if (typeMatch) {
      const [, name, rhs] = typeMatch;
      const col = rawLine.indexOf(name) + 1;
      checkReservedName(name, file, lineNo, col, issues);
      if (/\btag\s*:/u.test(rhs)) {
        issues.push({ file, path: `quint.${name}`, line: lineNo, column: col, message: `variant or record field cannot be named "tag"` });
      }
      declarations.push({
        name,
        role: name.startsWith("Secret") ? "secret-type" : "type",
        line: lineNo,
        column: col,
        signature: stripped,
        params: [],
        raw: rawLine,
      });
      for (const tok of rhs.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/gu)) mentionSet.add(tok[1]);
      continue;
    }

    // const name: (A, B) => R
    const constMatch = /^const\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/u.exec(stripped);
    if (constMatch) {
      const [, name, sig] = constMatch;
      const col = rawLine.indexOf(name) + 1;
      checkReservedName(name, file, lineNo, col, issues);
      declarations.push({
        name,
        role: "opaque",
        line: lineNo,
        column: col,
        signature: sig,
        params: [],
        raw: rawLine,
      });
      continue;
    }

    // pure val name(: Type)? = ... and pure def name(params)(: Type)? = ..., read without comments
    const found = pureDefinition(uncommented, depths[i], i);
    if (found) {
      const { head, last } = found;
      const name = head.name;
      const col = Math.max(0, rawLine.indexOf(name)) + 1;
      checkReservedName(name, file, lineNo, col, issues);
      const returnType = head.returnType;
      // Without parameters or a type, only the whole body says whether a rule is stated.
      const untyped = head.params === undefined && returnType === undefined && ruleNamed(name) !== undefined;
      const { role, target } = definitionRole(untyped ? { ...head, body: wholeBody(uncommented, depths, i, last, head.body) } : head, truths, names);
      // A rule written as a function is read with the parameters and the result its type gives.
      const asFunction = head.params === undefined && returnType !== undefined && RULE_ROLES.has(role) ? functionType(returnType) : undefined;
      const params = asFunction ? asFunction.takes.map((type, index) => ({ name: `arg${index + 1}`, type })) : splitParams(head.params ?? "");
      const returns = asFunction ? asFunction.returns : returnType;
      const typed = returnType ? `: ${returnType}` : "";
      declarations.push({
        name,
        role,
        line: lineNo,
        column: col,
        signature: head.params !== undefined ? `${name}(${head.params})${typed}` : head.keyword === "val" ? (last === i ? stripped : found.text) : `${name}${typed}`,
        params,
        ...(returns ? { returnType: returns } : {}),
        ...(target ? { target } : {}),
        raw: lines.slice(i, last + 1).join("\n"),
      });
      // A rule mentions what its lines name; a head on one line, without its own keyword and name.
      if (last === i) mention(stripped.replace(new RegExp(`^(?:pure\\s+)?(?:val|def)\\s+${name}\\b`, "u"), ""));
      else for (let k = i; k <= last; k += 1) mention(lines[k].replace(/\/\/.*$/u, ""));
      i = last;
      continue;
    }

    mention(stripped);
  }

  return { declarations, imports, mentions: [...mentionSet] };
}

// Parse a single literate `spec/**/*.md` file.
export function parseLiterateSpec(
  content: string,
  file: string,
  options: { specDir?: string; exclude?: ReadonlyArray<string>; owner?: string } = {},
): { ok: boolean; spec?: LiterateSpec; issues: LiterateIssue[] } {
  const specDir = options.specDir ?? "spec";
  const exclude = options.exclude ?? [];
  const issues: LiterateIssue[] = [];

  const modInfo = deriveModuleName(file, specDir);
  if (modInfo.error) {
    issues.push({ file, path: "path", line: 1, message: modInfo.error });
  }
  const moduleName = modInfo.moduleName ?? posix.basename(file, ".md");

  const lines = content.split(/\r?\n/u);
  let title = "";
  const introLines: string[] = [];
  const links: LiterateLink[] = [];

  type MutableRule = {
    story: string;
    heading: string;
    key: string;
    line: number;
    proseLines: string[];
    quintBlocks: Array<{ code: string; startLine: number }>;
  };
  type MutableStory = {
    title: string;
    line: number;
    textLines: string[];
    rules: MutableRule[];
  };

  const stories: MutableStory[] = [];
  let currentStory: MutableStory | undefined;
  let currentRule: MutableRule | undefined;

  let fenceChar: "`" | "~" | undefined;
  let fenceLen = 0;
  let fenceInfo = "";
  let fenceStartLine = 0;
  let fenceLines: string[] = [];

  const extractLinks = (lineText: string, lineNo: number): void => {
    for (const match of lineText.matchAll(/\[([^\]]+)\]\(([^)]+)\)/gu)) {
      const label = match[1];
      const href = match[2].trim();
      if (/^[a-z]+:/iu.test(href) || href.startsWith("#")) continue;
      const noAnchor = href.split("#")[0];
      if (!noAnchor) continue;
      let targetRel = posix.normalize(posix.join(posix.dirname(file), noAnchor));
      if (noAnchor.endsWith("/") || (!posix.extname(targetRel) && !targetRel.endsWith(".md"))) {
        targetRel = posix.join(targetRel, "index.md");
      }
      const underSpec = posix.relative(specDir, targetRel);
      const isExcluded = isExcludedRel(underSpec, exclude);
      if (targetRel === ".." || targetRel.startsWith("../") || (!targetRel.startsWith(`${specDir}/`) && targetRel !== specDir)) {
        issues.push({ file, path: "links", line: lineNo, message: `link "${href}" leaves ${specDir}/` });
        // Without a resolved path nothing looks for the file, so the checks say nothing about
        // what is outside the spec folder.
        links.push({ label, href, line: lineNo, isExcluded });
        continue;
      }
      links.push({ label, href, line: lineNo, resolvedPath: targetRel, isExcluded });
    }
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;

    if (fenceChar !== undefined) {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`, "u");
      if (closeRe.test(line)) {
        const firstWord = fenceInfo.trim().split(/\s+/u)[0] ?? "";
        if (firstWord === "quint") {
          if (!currentRule) {
            issues.push({ file, path: "quint", line: fenceStartLine, message: "```quint block is only allowed under a ### rule heading" });
          } else {
            currentRule.quintBlocks.push({ code: fenceLines.join("\n"), startLine: fenceStartLine + 1 });
          }
        } else if (currentRule) {
          currentRule.proseLines.push(`\`\`\`${fenceInfo}\n${fenceLines.join("\n")}\n\`\`\``);
        } else if (currentStory) {
          currentStory.textLines.push(line);
        } else {
          introLines.push(line);
        }
        fenceChar = undefined;
        fenceLen = 0;
        fenceInfo = "";
        fenceLines = [];
      } else {
        fenceLines.push(line);
      }
      continue;
    }

    const openMatch = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
    if (openMatch) {
      fenceChar = openMatch[1][0] as "`" | "~";
      fenceLen = openMatch[1].length;
      fenceInfo = openMatch[2].trim();
      fenceStartLine = lineNo;
      fenceLines = [];
      continue;
    }

    if (line.startsWith("# ") && !title && !currentStory && !currentRule) {
      title = line.slice(2).trim();
      continue;
    }

    if (line.startsWith("## ")) {
      const storyTitle = line.slice(3).trim();
      currentRule = undefined;
      currentStory = { title: storyTitle, line: lineNo, textLines: [], rules: [] };
      stories.push(currentStory);
      extractLinks(line, lineNo);
      continue;
    }

    if (line.startsWith("### ")) {
      const ruleHeading = line.slice(4).trim();
      if (!currentStory) {
        issues.push({ file, path: "rules", line: lineNo, message: `rule "### ${ruleHeading}" must be under a ## story heading` });
        continue;
      }
      const key = `${currentStory.title} / ${ruleHeading}`;
      currentRule = { story: currentStory.title, heading: ruleHeading, key, line: lineNo, proseLines: [], quintBlocks: [] };
      currentStory.rules.push(currentRule);
      extractLinks(line, lineNo);
      continue;
    }

    extractLinks(line, lineNo);
    if (currentRule) currentRule.proseLines.push(line);
    else if (currentStory) currentStory.textLines.push(line);
    else introLines.push(line);
  }

  if (fenceChar !== undefined) {
    issues.push({ file, path: "quint", line: fenceStartLine, message: "unclosed code fence" });
  }

  const seenRuleKeys = new Set<string>();
  const allBlocks = stories.flatMap((story) => story.rules.flatMap((rule) => rule.quintBlocks.map((block) => block.code)));
  const truths = truthTypes(allBlocks);
  const names = truthNames(allBlocks, truths);
  const allRules: LiterateRule[] = [];
  const allDecls: QuintDecl[] = [];
  const allImports: Array<{ module: string; from: string; alias?: string; line: number }> = [];

  for (const story of stories) {
    if (story.rules.length === 0) {
      issues.push({ file, path: `stories.${story.title}`, line: story.line, message: `story "## ${story.title}" needs at least one ### rule` });
    }
    for (const rule of story.rules) {
      if (seenRuleKeys.has(rule.key)) {
        issues.push({ file, path: `rules.${rule.key}`, line: rule.line, message: `duplicate rule "${rule.key}"` });
      }
      seenRuleKeys.add(rule.key);
      if (rule.quintBlocks.length === 0) {
        issues.push({ file, path: `rules.${rule.key}`, line: rule.line, message: `rule "### ${rule.heading}" needs a \`\`\`quint block` });
      }
      const ruleDecls: QuintDecl[] = [];
      const mentionSet = new Set<string>();
      for (const block of rule.quintBlocks) {
        const extracted = extractQuintDeclarations(block.code, block.startLine, file, issues, truths, names);
        ruleDecls.push(...extracted.declarations);
        allImports.push(...extracted.imports);
        for (const m of extracted.mentions) mentionSet.add(m);
      }
      allDecls.push(...ruleDecls);
      allRules.push({
        story: rule.story,
        heading: rule.heading,
        key: rule.key,
        prose: collapseWhitespace(rule.proseLines.join("\n")),
        quintBlocks: rule.quintBlocks,
        declarations: ruleDecls,
        mentions: [...mentionSet],
        line: rule.line,
      });
    }
  }

  // Determine stateType from `pure val initial: State = ...` and classify transitions (first param === stateType, return === stateType or `{ state: StateType, out: ... }`).
  const initialDecl = allDecls.find((d) => d.role === "initial");
  const stateType = initialDecl?.returnType;
  const classifiedDecls = allDecls.map((decl) => (decl.role === "helper" && isTransition(decl.params, decl.returnType, stateType) ? { ...decl, role: "transition" as const } : decl));

  const classifiedRules = allRules.map((rule) => ({
    ...rule,
    declarations: rule.declarations.map((d) => classifiedDecls.find((c) => c.name === d.name && c.line === d.line) ?? d),
  }));

  const hasSender = classifiedDecls.some((d) => d.role === "transition" && d.params.some((p) => p.name === "by"));
  const hasEffects = classifiedDecls.some((d) => d.role === "transition" && (d.returnType ?? "").includes("out:"));
  const secrets = classifiedDecls.filter((d) => d.role === "secret-type").map((d) => d.name);
  const declassifiers = classifiedDecls.filter((d) => d.role === "declassify").map((d) => d.name);

  // Build finalized stories
  let cursor = 0;
  const finalStories: LiterateStory[] = stories.map((story) => {
    const storyRules = classifiedRules.slice(cursor, cursor + story.rules.length);
    cursor += story.rules.length;
    return {
      title: story.title,
      text: collapseWhitespace(story.textLines.join("\n")),
      line: story.line,
      rules: storyRules,
    };
  });

  const spec: LiterateSpec = {
    file,
    moduleName,
    ...(options.owner ? { owner: options.owner } : {}),
    title,
    intro: collapseWhitespace(introLines.join("\n")),
    links,
    stories: finalStories,
    rules: classifiedRules,
    declarations: classifiedDecls,
    imports: allImports,
    ...(stateType ? { stateType } : {}),
    hasSender,
    hasEffects,
    secrets,
    declassifiers,
    raw: content,
  };

  return { ok: issues.length === 0, spec, issues };
}

/** A definition Quint reads at the top of a spec's module, as it types it. */
export type QuintDefinition = {
  readonly name: string;
  /** The spec's line its name stands on. */
  readonly line: number;
  /** Its text from `val`, `def`, `temporal` or `run` on, with the lines after it. */
  readonly text: string;
  readonly types: DefinitionTypes;
  /** The model names it (modelHelpers): an event, a guard, `initial`, or a helper one of them names. */
  readonly named: boolean;
};

/** A definition Quint reads in a spec's module, with that module's name. */
export type ModuleDefinition = { readonly module: string; readonly def: Omit<QuintDefinition, "named"> };

/**
 * The definitions without written types that take the state and return it, and are helpers: an
 * event, a guard, `initial`, another value the model reads or a helper names one, and no guard
 * `can<Event>` is written for it. A rule or a law naming one does not make it a helper, and
 * neither does a helper that only rules and laws name, so a rule never takes an event out of
 * the step. Each definition as its module's name and its own, with a space between; `names`
 * holds what each names.
 */
export function modelHelpers(defined: ReadonlyArray<ModuleDefinition>, names: ReadonlyMap<string, ReadonlySet<string>>): Set<string> {
  const keyOf = (item: ModuleDefinition): string => `${item.module} ${item.def.name}`;
  const byKey = new Map(defined.map((item) => [keyOf(item), item]));
  const callers = new Map<string, string[]>();
  for (const [from, targets] of names) for (const to of targets) if (to !== from) callers.set(to, [...(callers.get(to) ?? []), from]);
  const guards = new Set(defined.filter((item) => /^can[A-Z]/u.test(item.def.name)).map(keyOf));
  const guarded = (item: ModuleDefinition): boolean => guards.has(`${item.module} can${item.def.name.charAt(0).toUpperCase()}${item.def.name.slice(1)}`);
  const moves = (item: ModuleDefinition): boolean => item.def.types.movesState && !prefixRole(item.def.name, undefined) && !/^can[A-Z]/u.test(item.def.name) && valueRole(item.def.name).role === "helper";
  // Rules and laws are not the model. An event, a guard, `initial` and the other values the
  // model reads are, and so is a helper, unless only rules and laws name it.
  const modelValue = (name: string): boolean => /^can[A-Z]/u.test(name) || valueRole(name).role !== "helper";
  const known = new Map<string, boolean>();
  const inModel = (key: string, trail: ReadonlySet<string>): boolean => {
    const seen = known.get(key);
    if (seen !== undefined) return seen;
    if (trail.has(key)) return false;
    const item = byKey.get(key);
    const name = item?.def.name ?? key.slice(key.indexOf(" ") + 1);
    const from = callers.get(key) ?? [];
    const result = prefixRole(name, undefined) !== undefined
      ? false
      : (item !== undefined && moves(item)) || modelValue(name) || from.length === 0 || from.some((caller) => inModel(caller, new Set([...trail, key])));
    known.set(key, result);
    return result;
  };
  return new Set(defined.filter((item) => moves(item) && !item.def.types.written && !guarded(item) && (callers.get(keyOf(item)) ?? []).some((caller) => inModel(caller, new Set([keyOf(item)])))).map(keyOf));
}

/**
 * The text of the definition whose name stands at `line` and `column` (1-based) of comment-free
 * `lines`, from its keyword on; undefined when no keyword writes it, as for a variant's
 * constructor.
 */
export function writtenDefinition(lines: ReadonlyArray<string>, line: number, column: number): string | undefined {
  const at = lines[line - 1] ?? "";
  const before = [...lines.slice(Math.max(0, line - 1 - HEAD_LINES), line - 1), at.slice(0, column - 1)].join("\n");
  const keyword = /(?<![A-Za-z0-9_.])((?:pure\s+)?(?:val|def|temporal|run))\s+$/u.exec(before)?.[1];
  if (keyword === undefined) return undefined;
  return `${keyword.replace(/\s+/gu, " ")} ${[at.slice(column - 1), ...lines.slice(line, line + HEAD_LINES)].map((each) => each.trim()).join(" ")}`;
}

/**
 * Whether a definition Quint types as taking the state first and returning it is an event: one
 * with its types written always is, and one without them unless the model names it as a helper
 * (modelHelpers) and no guard is named for it.
 */
function movesAsEvent(def: QuintDefinition, guarded: boolean): boolean {
  return def.types.movesState && (def.types.written || !def.named || guarded);
}

/** What a definition is, by its name and by Quint's types; `guarded` when a guard is named for it. */
function typedRole(def: QuintDefinition, head: DefinitionHead | undefined, truths: ReadonlySet<string>, names: TruthNames, stateType: string | undefined, guarded: boolean): QuintRole {
  const rule = ruleNamed(def.name);
  const value = valueRole(def.name).role;
  if (rule && head?.params !== undefined) return rule.role;
  if (rule) return def.types.truth && (head?.returnType !== undefined || value === "helper") ? rule.role : value;
  const named = prefixRole(def.name, undefined);
  if (!named && /^can[A-Z]/u.test(def.name) && def.types.asksState) return "guard";
  if (!named && value === "helper" && movesAsEvent(def, guarded)) return "transition";
  if (!head) return named?.role ?? value;
  const { role } = definitionRole(head, truths, names);
  return role === "helper" && isTransition(splitParams(head.params ?? ""), head.returnType, stateType) ? "transition" : role;
}

/** Whether the check reads `decl` as the `role` the definition has, `asks` for one Quint types as taking the state first. */
function readsAs(decl: QuintDecl, role: QuintRole, asks: boolean, stateType: string | undefined): boolean {
  if (role === "transition") return isStepTransition(decl, stateType);
  if (role === "guard" && asks) return decl.role === "guard" && decl.params[0]?.type === stateType;
  return decl.role === role;
}

/** A definition Quint reads at the top of a spec's module that the check does not read as what it is. */
export type UnreadDefinition = {
  readonly name: string;
  readonly role: QuintRole;
  readonly line: number;
  /** An event Quint types as returning the state beside `out`, not alone. */
  readonly effects: boolean;
};

/**
 * Those of `defined`, the definitions Quint reads in a spec's module, that the spec's
 * declarations do not hold as the role each has by its name and types, so the check would leave
 * them out. Helpers are not asked for: the check has nothing to run for them.
 */
export function unreadDefinitions(spec: LiterateSpec, defined: ReadonlyArray<QuintDefinition>): UnreadDefinition[] {
  const blocks = spec.rules.flatMap((rule) => rule.quintBlocks.map((block) => block.code));
  const truths = truthTypes(blocks);
  const names = truthNames(blocks, truths);
  const guards = new Set(defined.map((def) => def.name).filter((name) => /^can[A-Z]/u.test(name)));
  return defined.flatMap((def) => {
    const role = typedRole(def, definitionHead(def.text), truths, names, spec.stateType, guards.has(`can${def.name.charAt(0).toUpperCase()}${def.name.slice(1)}`));
    if (role === "helper") return [];
    const held = spec.declarations.some((decl) => decl.name === def.name && def.line >= decl.line && def.line < decl.line + decl.raw.split("\n").length && readsAs(decl, role, def.types.asksState, spec.stateType));
    return held ? [] : [{ name: def.name, role, line: def.line, effects: role === "transition" && def.types.effects }];
  });
}

export type LoadedLiterateSpecs = {
  readonly config: XConfig;
  readonly specs: ReadonlyArray<LiterateSpec>;
  readonly issues: ReadonlyArray<LiterateIssue>;
  readonly files: ReadonlyArray<string>;
};

/**
 * Why `target`, a path from the repository root inside `specDir`, is not a file or folder a
 * spec link may name, or undefined when it is. The walk starts at the spec folder and follows
 * no symbolic link, as the spec walk does not: a link on the way is named, and nothing past it
 * is looked at.
 */
function linkTargetProblem(repo: string, specDir: string, target: string): string | undefined {
  const rest = specDir === "." ? target : posix.relative(specDir, target);
  let at = specDir;
  for (const part of rest.split("/").filter((item) => item !== "" && item !== ".")) {
    at = posix.join(at, part);
    let link: boolean;
    try {
      link = lstatSync(join(repo, at)).isSymbolicLink();
    } catch {
      return "does not exist";
    }
    if (link) return `goes through ${at}, a symbolic link, which spec links do not follow`;
  }
  return undefined;
}

// Load and cross-validate all literate `spec/**/*.md` files in `repo`.
export function loadLiterateSpecs(repo: string): LoadedLiterateSpecs {
  const { config, issues: configIssues } = loadXConfig(repo);
  const issues: LiterateIssue[] = [...configIssues];
  const files = findLiterateSpecFiles(repo, config);
  const specs: LiterateSpec[] = [];
  const moduleOwners = new Map<string, string>();

  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(join(repo, file), "utf8");
    } catch (error) {
      issues.push({ file, path: "", message: `could not read: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const owner = resolveSpecOwner(repo, file, config);
    const parsed = parseLiterateSpec(raw, file, { specDir: config.specDir, exclude: config.exclude, owner });
    issues.push(...parsed.issues);
    if (parsed.spec) {
      const existing = moduleOwners.get(parsed.spec.moduleName);
      if (existing) {
        issues.push({
          file,
          path: "module",
          message: `duplicate module name "${parsed.spec.moduleName}" (already defined by ${existing}); use either <name>.md or <name>/index.md`,
        });
      } else {
        moduleOwners.set(parsed.spec.moduleName, file);
      }
      // Verify non-excluded relative links resolve on disk.
      for (const link of parsed.spec.links) {
        if (link.isExcluded || !link.resolvedPath) continue;
        const problem = linkTargetProblem(repo, config.specDir, link.resolvedPath);
        if (problem !== undefined) issues.push({ file, path: "links", line: link.line, message: `broken spec link "${link.href}" -> ${link.resolvedPath} ${problem}` });
      }
      specs.push(parsed.spec);
    }
  }

  return { config, specs, issues, files };
}

/** Build an interactive state/transition graph from a parsed literate spec (for the console). */
export function extractStateGraph(spec: LiterateSpec): StateGraph {
  const nodes: StateGraphNode[] = [];
  const edges: StateGraphEdge[] = [];
  const nodeIds = new Set<string>();
  const addNode = (node: StateGraphNode): void => {
    if (nodeIds.has(node.id)) return;
    nodeIds.add(node.id);
    nodes.push(node);
  };

  const initialDecl = spec.declarations.find((d) => d.role === "initial");
  if (initialDecl) {
    addNode({ id: "initial", label: `initial : ${spec.stateType ?? "State"}`, kind: "initial" });
  }

  // Look for sum-type variants on Status/Mode/State types to synthesize state nodes when present.
  for (const decl of spec.declarations) {
    if (decl.role === "type" && decl.raw.includes("|")) {
      const rhs = decl.raw.split("=").slice(1).join("=");
      for (const variant of rhs.split("|").map((v) => v.trim().split("(")[0].trim()).filter(Boolean)) {
        addNode({ id: `mode:${variant}`, label: variant, kind: "mode" });
      }
    }
  }

  const guardsByTarget = new Map<string, QuintDecl>();
  for (const decl of spec.declarations) {
    if (decl.role === "guard" && decl.target) guardsByTarget.set(decl.target, decl);
  }

  const ruleByDecl = new Map<string, string>();
  for (const rule of spec.rules) {
    for (const d of rule.declarations) ruleByDecl.set(`${d.name}:${d.line}`, rule.key);
  }

  const transitions = spec.declarations.filter((d) => d.role === "transition");
  if (transitions.length > 0 && !nodeIds.has("state")) {
    addNode({ id: "state", label: spec.stateType ?? "State", kind: "mode" });
    if (initialDecl) {
      edges.push({
        id: "edge:init",
        from: "initial",
        to: "state",
        label: "init",
        ruleKey: ruleByDecl.get(`${initialDecl.name}:${initialDecl.line}`) ?? "initial",
        hasEffects: false,
        hasSender: false,
      });
    }
  }

  for (const t of transitions) {
    const guard = guardsByTarget.get(t.name);
    const ruleKey = ruleByDecl.get(`${t.name}:${t.line}`) ?? t.name;
    // Heuristic: if transition body assigns a known mode variant (`status: Pending` or `mode: Open`), connect to that node.
    const modeHits = [...nodeIds].filter((id) => id.startsWith("mode:") && t.raw.includes(id.slice(5)));
    const toNode = modeHits.at(-1) ?? (nodeIds.has("state") ? "state" : "initial");
    const fromNode = guard
      ? ([...nodeIds].find((id) => id.startsWith("mode:") && guard.raw.includes(id.slice(5))) ?? (nodeIds.has("state") ? "state" : "initial"))
      : (nodeIds.has("state") ? "state" : "initial");
    edges.push({
      id: `edge:${t.name}:${t.line}`,
      from: fromNode,
      to: toNode,
      label: t.name,
      ...(guard ? { guard: guard.name } : {}),
      ruleKey,
      hasEffects: (t.returnType ?? "").includes("out:"),
      hasSender: t.params.some((p) => p.name === "by"),
    });
  }

  const invariants = spec.declarations
    .filter((d) => d.role === "always" || d.role === "step")
    .map((d) => ({ name: d.name, ruleKey: ruleByDecl.get(`${d.name}:${d.line}`) ?? d.name }));

  const goals = spec.declarations
    .filter((d): d is QuintDecl & { role: "sometimes" | "leadsTo" } => d.role === "sometimes" || d.role === "leadsTo")
    .map((d) => ({ name: d.name, kind: d.role, ruleKey: ruleByDecl.get(`${d.name}:${d.line}`) ?? d.name }));

  for (const goal of goals) {
    addNode({ id: `goal:${goal.name}`, label: `${goal.kind}: ${goal.name}`, kind: "goal", ruleKey: goal.ruleKey });
  }

  return { moduleName: spec.moduleName, file: spec.file, stateType: spec.stateType, nodes, edges, invariants, goals };
}

export function starterSpecMarkdown(titleName: string): string {
  const safe = titleName.replace(/[^A-Za-z0-9_-]/gu, " ").trim() || "App";
  const pascal = safe.charAt(0).toUpperCase() + safe.slice(1);
  return `# ${pascal} Specification

## Story: ${pascal} lifecycle

> As a user, I want the ${safe.toLowerCase()} state to start idle and advance safely.

### Starts idle and transitions cleanly

\`\`\`quint
type Status = Idle | Active
type State = { status: Status, count: int }

pure val initial: State = { status: Idle, count: 0 }

pure def canActivate(s: State): bool = s.status == Idle
pure def activate(s: State): State = { status: Active, count: s.count + 1 }

pure def alwaysNonNegative(s: State): bool = s.count >= 0
pure def sometimesActive(s: State): bool = s.status == Active
\`\`\`
`;
}

/**
 * `agentctl spec new [--name AREA] [--apply]`: plan a starter literate spec, or with `apply`
 * write it. A non-empty file is never overwritten, and is refused in the plan as well.
 */
export function scaffoldNewSpec(repo: string, name: string | undefined, options: { readonly apply: boolean }): { ok: boolean; file?: string; message: string } {
  const { config, specDirRefused } = loadXConfig(repo);
  if (specDirRefused) return { ok: false, message: specDirRefused };
  let targetRel: string;
  let titleName: string;
  if (!name || name.trim() === "") {
    targetRel = posix.join(config.specDir, "index.md");
    titleName = "Product";
  } else {
    const clean = name.trim().replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
    const parts = clean.split("/").filter(Boolean);
    for (const part of parts) {
      if (!SEGMENT_RE.test(part)) {
        return { ok: false, message: `path component "${part}" must match [a-z][A-Za-z0-9]*` };
      }
    }
    targetRel = posix.join(config.specDir, ...parts, "index.md");
    titleName = parts.at(-1) ?? "Area";
  }

  const target = specTarget(repo, config.specDir, targetRel);
  if ("refused" in target) return { ok: false, message: target.refused };
  if (target.exists && readFileSync(target.path, "utf8").trim().length > 0) {
    return { ok: false, file: targetRel, message: `${targetRel} already exists and is non-empty` };
  }
  if (!options.apply) return { ok: true, file: targetRel, message: `would write starter spec ${targetRel}, with one story and rule; pass --apply to write it` };
  replaceFile(target, starterSpecMarkdown(titleName));
  return { ok: true, file: targetRel, message: `wrote starter spec ${targetRel}` };
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
