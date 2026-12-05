// Review ledger (`spec/lock.json`) for literate `spec/**/*.md` specs, `//@` contracts,
// and transitive dependency fingerprints.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  blankComments,
  loadLiterateSpecs,
  sha256Hex,
  type LiterateRule,
  type LiterateSpec,
  type XConfig,
} from "./spec-literate.ts";
import { misplaced } from "./repo-paths.ts";
import { replaceFile, repoReadProblem, specTarget } from "./spec-paths.ts";

export const LOCK_FILE = "spec/lock.json";

export type RuleLockEntry = {
  readonly prose: string;
  readonly quint: string;
  readonly deps?: Readonly<Record<string, string>>;
};

export type SpecLockFile = {
  readonly schema_version: 1;
  readonly specs: Readonly<Record<string, Readonly<Record<string, string | RuleLockEntry>>>>;
  readonly contracts: Readonly<Record<string, string>>;
  readonly unproved: Readonly<Record<string, string>>;
};

export type ReviewFinding = {
  readonly kind:
    | "new"
    | "prose-changed"
    | "model-changed"
    | "transitive-changed"
    | "declassify"
    | "removed"
    | "contract-changed"
    | "obsolete-exception";
  readonly specFile?: string;
  readonly key: string;
  readonly detail: string;
};

type DefLocation = {
  readonly symbol: string;
  readonly specFile: string;
  readonly ruleKey: string;
  readonly quintHash: string;
  /** The module that defines it, where the names its rule uses are looked up. */
  readonly module: string;
  readonly refs: ReadonlyArray<Ref>;
};

/** A name a rule's Quint uses: bare, or after the alias or name of the module it comes from, as `M::Money`. */
type Ref = { readonly sym: string; readonly via?: string };

/** What a module names besides its own definitions: the modules it imports, and how, and those it passes on. */
type Imports = {
  /** Modules imported whole, as `import m.* from`. */
  readonly whole: ReadonlyArray<string>;
  /** The modules each name is imported from by itself, as `import m.Name from`. */
  readonly named: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The module each qualifier stands for: an alias, as `import m as M from`, or a module imported by its name, as `import m from`. */
  readonly qualifiers: ReadonlyMap<string, string>;
  /** What it passes on to the modules that import it: modules whole, as `export m.*`, and single names, as `export m.Name`. */
  readonly passes: { readonly whole: ReadonlyArray<string>; readonly named: ReadonlyMap<string, ReadonlyArray<string>> };
};

/** A name that more than one definition could stand for where a module uses it, which Quint reads as a clash. */
export type AmbiguousName = { readonly specFile: string; readonly symbol: string; readonly definedIn: ReadonlyArray<string> };

/** How the check names an ambiguous name, and what to do about it. */
export function ambiguityDetail(item: AmbiguousName): string {
  return `${item.specFile}: \`${item.symbol}\` could be the definition in ${item.definedIn.join(" or in ")}, so the lock counts each as a dependency of the rules that use it; Quint reads two definitions of one name as a clash: rename one, or import only the module that should define it`;
}

/** `import m.* from`, `import m.Name from`, `import m as M from` or `import m from`, of a module or of an instance, as `m(N = 1)`. */
const IMPORT = /^[ \t]*import[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:\([^)]*\)[ \t]*)?(?:\.[ \t]*(\*|[A-Za-z_][A-Za-z0-9_]*))?(?:[ \t]+as[ \t]+([A-Za-z_][A-Za-z0-9_]*))?[ \t]+from[ \t]+"/gmu;
/** `export m.*` or `export m.Name`. */
const EXPORT = /^[ \t]*export[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\.[ \t]*(\*|[A-Za-z_][A-Za-z0-9_]*)/gmu;

/** The imports and exports of a module, from its Quint. */
function importsOf(code: string): Imports {
  const whole: string[] = [];
  const named = new Map<string, string[]>();
  const qualifiers = new Map<string, string>();
  const passes = { whole: [] as string[], named: new Map<string, string[]>() };
  const text = blankComments(code);
  for (const [, module, member, alias] of text.matchAll(IMPORT)) {
    if (member === "*") whole.push(module);
    else if (member !== undefined) named.set(member, [...(named.get(member) ?? []), module]);
    else qualifiers.set(alias ?? module, module);
  }
  for (const [, module, member] of text.matchAll(EXPORT)) {
    if (member === "*") passes.whole.push(module);
    else passes.named.set(member, [...(passes.named.get(member) ?? []), module]);
  }
  return { whole, named, qualifiers, passes };
}

/**
 * The names a rule's Quint uses: those after a module's alias or name, as `M::Money`, and the
 * rule's mentions written bare, none of them in a comment or a string.
 */
function refsOf(rule: LiterateRule): Ref[] {
  const code = blankComments(ruleQuintText(rule)).replace(/"[^"\n]*"/gu, (text) => " ".repeat(text.length));
  const bare = new Set<string>();
  const refs = new Map<string, Ref>();
  for (const [, first, second] of code.matchAll(/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)(?:\s*::\s*([A-Za-z_][A-Za-z0-9_]*))?/gu)) {
    if (second === undefined) bare.add(first);
    else refs.set(`${first}::${second}`, { sym: second, via: first });
  }
  for (const sym of rule.mentions) if (bare.has(sym)) refs.set(`::${sym}`, { sym });
  return [...refs.values()];
}

/** The rule a dependency's label names, as the lock writes it: `<symbol> (<rule>)`, or `<symbol> (<file>: <rule>)` in another spec. */
function labelled(label: string, file: string, specs: SpecLockFile["specs"]): { readonly specFile: string; readonly ruleKey: string; readonly symbol: string } | undefined {
  let found: { specFile: string; ruleKey: string; symbol: string } | undefined;
  for (const [specFile, entries] of Object.entries(specs)) {
    for (const [ruleKey, entry] of Object.entries(entries)) {
      if (typeof entry !== "object") continue;
      const tail = specFile === file ? ` (${ruleKey})` : ` (${specFile}: ${ruleKey})`;
      // The longest tail wins, should one rule's key end another's.
      if (label.length > tail.length && label.endsWith(tail) && (found === undefined || label.length - tail.length < found.symbol.length)) found = { specFile, ruleKey, symbol: label.slice(0, -tail.length) };
    }
  }
  return found;
}

function collapse(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function ruleQuintText(rule: LiterateRule): string {
  return rule.quintBlocks.map((b) => b.code.trim()).join("\n\n");
}

function documentFingerprint(spec: LiterateSpec): string {
  const linkText = spec.links.map((l) => `[${l.label}](${l.href})`).join(" ");
  return sha256Hex(collapse([spec.title, spec.intro, linkText].filter(Boolean).join(" ")));
}

function contractFingerprint(content: string): string | undefined {
  const lines = content.split(/\r?\n/u);
  const relevant: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("//@")) {
      relevant.push(trimmed);
      // Include the next non-empty declaration line for contract-to-signature binding.
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j].trim();
        if (!next || next.startsWith("//")) continue;
        relevant.push(next);
        break;
      }
    }
  }
  if (relevant.length === 0) return undefined;
  return sha256Hex(relevant.join("\n"));
}

function scanContractFiles(repo: string, config: XConfig): Record<string, string> {
  const roots = new Set<string>(["src"]);
  for (const ownerDir of Object.values(config.owners)) {
    roots.add(posix.join(ownerDir, "src"));
  }
  for (const base of ["apps", "packages"]) {
    const abs = join(repo, base);
    if (!existsSync(abs) || misplaced(repo, base)) continue;
    try {
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith(".")) {
          roots.add(posix.join(base, entry.name, "src"));
        }
      }
    } catch {
      // ignore
    }
  }

  const out: Record<string, string> = {};
  const walk = (relDir: string): void => {
    const abs = join(repo, relDir);
    if (!existsSync(abs)) return;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist" || entry.name === "gen") continue;
      const child = posix.join(relDir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && /\.(?:ts|tsx|vibe)$/u.test(entry.name)) {
        try {
          const fp = contractFingerprint(readFileSync(join(repo, child), "utf8"));
          if (fp) out[child] = fp;
        } catch {
          // ignore
        }
      }
    }
  };
  // A source folder reached through a link that leads out of the repository or into .git is not read.
  for (const r of [...roots].sort()) if (!misplaced(repo, r)) walk(r);
  return out;
}

/** The rule that holds a dependency's definition. */
type DepSource = { readonly specFile: string; readonly ruleKey: string };

// Build the current fingerprint snapshot from disk (`spec/**/*.md` + `//@` contracts).
// A name a rule uses stands for its own module's definition, else for the one an import of
// that module brings in, and a dependency's own names are read where it is defined. A name
// more than one definition could stand for counts each, and is listed in `ambiguous`.
export function computeSpecSnapshot(
  repo: string,
  unproved: Readonly<Record<string, string>> = {},
): {
  lock: SpecLockFile;
  specs: ReadonlyArray<LiterateSpec>;
  depSources: Map<string, ReadonlyMap<string, DepSource>>;
  /** Each definition, as `<file>\0<rule key>\0<name>`. */
  defined: ReadonlySet<string>;
  ambiguous: ReadonlyArray<AmbiguousName>;
} {
  const loaded = loadLiterateSpecs(repo);
  /** Each module's definitions by name; a name defined twice has both. */
  const definitions = new Map<string, Map<string, DefLocation[]>>();
  const defined = new Set<string>();
  const ruleQuintHashes = new Map<string, string>();
  const ruleRefs = new Map<LiterateRule, ReadonlyArray<Ref>>();
  /** Where each dependency of a rule is defined, by `<file>\n<rule key>` and the dependency's label. */
  const depSources = new Map<string, ReadonlyMap<string, DepSource>>();
  const codeOf = new Map<string, string[]>();
  const fileOf = new Map<string, string>();

  for (const spec of loaded.specs) {
    if (!fileOf.has(spec.moduleName)) fileOf.set(spec.moduleName, spec.file);
    codeOf.set(spec.moduleName, [...(codeOf.get(spec.moduleName) ?? []), ...spec.rules.map(ruleQuintText)]);
    const own = definitions.get(spec.moduleName) ?? new Map<string, DefLocation[]>();
    definitions.set(spec.moduleName, own);
    const define = (entry: DefLocation): void => {
      own.set(entry.symbol, [...(own.get(entry.symbol) ?? []), entry]);
      defined.add(`${entry.specFile}\0${entry.ruleKey}\0${entry.symbol}`);
    };
    for (const rule of spec.rules) {
      const qHash = sha256Hex(ruleQuintText(rule));
      ruleQuintHashes.set(`${spec.file}::${rule.key}`, qHash);
      const refs = refsOf(rule);
      ruleRefs.set(rule, refs);
      for (const decl of rule.declarations) {
        if (decl.role === "import") continue;
        const entry: DefLocation = { symbol: decl.name, specFile: spec.file, ruleKey: rule.key, quintHash: qHash, module: spec.moduleName, refs };
        define(entry);
        if ((decl.role === "type" || decl.role === "secret-type") && decl.raw.includes("|")) {
          const rhs = decl.raw.split("=").slice(1).join("=");
          for (const variant of rhs.split("|").map((v) => v.trim().split("(")[0].trim()).filter(Boolean)) {
            define({ ...entry, symbol: variant });
          }
        }
      }
    }
  }
  const imports = new Map([...codeOf].map(([module, code]) => [module, importsOf(code.join("\n\n"))]));

  /** The definitions of a name that a module gives those that import it: its own, else those it passes on. */
  const offered = (module: string, sym: string, seen: Set<string> = new Set()): DefLocation[] => {
    const own = definitions.get(module)?.get(sym);
    if (own) return own;
    if (seen.has(module)) return [];
    seen.add(module);
    const passes = imports.get(module)?.passes;
    return [...new Set([...(passes?.whole ?? []), ...(passes?.named.get(sym) ?? [])])].flatMap((other) => offered(other, sym, seen));
  };
  /** The definitions a name used in `module` stands for: the module's own, else those its imports bring in. */
  const resolve = (ref: Ref, module: string): DefLocation[] => {
    const scope = imports.get(module);
    if (ref.via !== undefined) {
      const from = scope?.qualifiers.get(ref.via);
      return from === undefined ? [] : offered(from, ref.sym);
    }
    const own = definitions.get(module)?.get(ref.sym);
    if (own) return own;
    const from = new Set([...(scope?.whole ?? []), ...(scope?.named.get(ref.sym) ?? [])]);
    return [...new Set([...from].filter((other) => other !== module).flatMap((other) => offered(other, ref.sym)))];
  };
  const ambiguous = new Map<string, AmbiguousName>();

  const specsObj: Record<string, Record<string, string | RuleLockEntry>> = {};
  for (const spec of [...loaded.specs].sort((a, b) => a.file.localeCompare(b.file))) {
    const entries: Record<string, string | RuleLockEntry> = {};
    entries["@document"] = documentFingerprint(spec);
    for (const story of spec.stories) {
      entries[`## ${story.title}`] = sha256Hex(collapse(story.text));
      for (const rule of story.rules) {
        const deps: Record<string, string> = {};
        const sources = new Map<string, DepSource>();
        const visited = new Set<string>();
        const queue = (ruleRefs.get(rule) ?? []).map((ref) => ({ ref, module: spec.moduleName }));
        while (queue.length > 0) {
          const { ref, module } = queue.shift()!;
          const seen = `${module}\0${ref.via ?? ""}\0${ref.sym}`;
          if (visited.has(seen)) continue;
          visited.add(seen);
          const found = resolve(ref, module);
          if (found.length > 1 && !ambiguous.has(seen)) {
            ambiguous.set(seen, { specFile: fileOf.get(module) ?? spec.file, symbol: ref.via === undefined ? ref.sym : `${ref.via}::${ref.sym}`, definedIn: found.map((loc) => `${loc.specFile} ("${loc.ruleKey}")`) });
          }
          for (const loc of found) {
            if (loc.specFile === spec.file && loc.ruleKey === rule.key) continue;
            const label = loc.specFile === spec.file ? `${loc.symbol} (${loc.ruleKey})` : `${loc.symbol} (${loc.specFile}: ${loc.ruleKey})`;
            deps[label] = loc.quintHash;
            sources.set(label, { specFile: loc.specFile, ruleKey: loc.ruleKey });
            for (const next of loc.refs) queue.push({ ref: next, module: loc.module });
          }
        }
        depSources.set(`${spec.file}\n${rule.key}`, sources);
        const sortedDeps = Object.keys(deps).length > 0
          ? Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)))
          : undefined;
        entries[rule.key] = {
          prose: sha256Hex(collapse(rule.prose)),
          quint: ruleQuintHashes.get(`${spec.file}::${rule.key}`) ?? sha256Hex(""),
          ...(sortedDeps ? { deps: sortedDeps } : {}),
        };
      }
    }
    specsObj[spec.file] = entries;
  }

  const contracts = scanContractFiles(repo, loaded.config);
  const sortedUnproved = Object.fromEntries(Object.entries(unproved).sort(([a], [b]) => a.localeCompare(b)));

  return {
    lock: {
      schema_version: 1,
      specs: specsObj,
      contracts,
      unproved: sortedUnproved,
    },
    specs: loaded.specs,
    depSources,
    defined,
    ambiguous: [...ambiguous.values()].sort((a, b) => a.specFile.localeCompare(b.specFile) || a.symbol.localeCompare(b.symbol)),
  };
}

export function lockFilePath(repo: string, config: XConfig): string {
  return posix.join(config.specDir, "lock.json");
}

export function readLockFile(repo: string): SpecLockFile | undefined {
  const { config } = loadLiterateSpecs(repo);
  const abs = join(repo, lockFilePath(repo, config));
  if (!existsSync(abs) || repoReadProblem(repo, lockFilePath(repo, config))) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(abs, "utf8")) as SpecLockFile;
    if (parsed && typeof parsed === "object" && parsed.schema_version === 1) return parsed;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Compare current literate specs & `//@` contracts against `spec/lock.json`. */
export function diffAgainstLock(
  repo: string,
  options: { provedUnits?: ReadonlySet<string> } = {},
): { lockPresent: boolean; findings: ReviewFinding[]; ambiguous?: ReadonlyArray<AmbiguousName> } {
  const existing = readLockFile(repo);
  const { lock: current, specs, depSources, defined, ambiguous } = computeSpecSnapshot(repo);
  const unclear = ambiguous.length > 0 ? { ambiguous } : {};
  const findings: ReviewFinding[] = [];
  const specMap = new Map(specs.map((s) => [s.file, s]));

  if (!existing) {
    for (const [file, entries] of Object.entries(current.specs)) {
      const spec = specMap.get(file);
      for (const [key, val] of Object.entries(entries)) {
        findings.push({ kind: "new", specFile: file, key, detail: `${file}: ${key} is new (no ${LOCK_FILE})` });
        if (spec && typeof val === "object") {
          const rule = spec.rules.find((r) => r.key === key);
          for (const decl of rule?.declarations ?? []) {
            if (decl.role === "declassify") {
              findings.push({
                kind: "declassify",
                specFile: file,
                key,
                detail: `${file}: ${key} declassifies a secret through ${decl.name}`,
              });
            }
          }
        }
      }
    }
    for (const file of Object.keys(current.contracts)) {
      findings.push({ kind: "contract-changed", key: file, detail: `contract ${file} is new (no ${LOCK_FILE})` });
    }
    return { lockPresent: false, findings, ...unclear };
  }

  for (const [file, curEntries] of Object.entries(current.specs)) {
    const prevEntries = existing.specs[file];
    const spec = specMap.get(file);
    for (const [key, curVal] of Object.entries(curEntries)) {
      const prevVal = prevEntries?.[key];
      if (prevVal === undefined) {
        findings.push({ kind: "new", specFile: file, key, detail: `${file}: ${key} is new` });
      } else if (typeof curVal === "string" || typeof prevVal === "string") {
        if (curVal !== prevVal) {
          findings.push({ kind: "prose-changed", specFile: file, key, detail: `${file}: ${key} changed` });
        }
      } else {
        if (curVal.prose !== prevVal.prose) {
          findings.push({ kind: "prose-changed", specFile: file, key, detail: `${file}: ${key} prose changed` });
        }
        if (curVal.quint !== prevVal.quint) {
          findings.push({ kind: "model-changed", specFile: file, key, detail: `${file}: ${key} model changed` });
        } else {
          const curDeps = curVal.deps ?? {};
          const prevDeps = prevVal.deps ?? {};
          // A dependency the lock does not list, on a rule whose Quint it records as it is now, was
          // signed off with that rule: the sign-off's reading of the specs listed fewer.
          const signed = (dep: string): boolean => {
            const source = depSources.get(`${file}\n${key}`)?.get(dep);
            const defining = source && existing.specs[source.specFile]?.[source.ruleKey];
            return typeof defining === "object" && defining.quint === curDeps[dep];
          };
          // One the lock lists and this reading does not, on a rule that still defines it as the lock
          // records it: an earlier reading looked its name up in every spec, not only in those the
          // module imports, so the rule did not use it.
          const unused = (dep: string): boolean => {
            const at = curDeps[dep] === undefined ? labelled(dep, file, current.specs) : undefined;
            const defining = at && current.specs[at.specFile]?.[at.ruleKey];
            return at !== undefined && typeof defining === "object" && defining.quint === prevDeps[dep] && defined.has(`${at.specFile}\0${at.ruleKey}\0${at.symbol}`);
          };
          const changedDep = Object.keys({ ...curDeps, ...prevDeps }).find((d) => curDeps[d] !== prevDeps[d] && !(prevDeps[d] === undefined && signed(d)) && !unused(d));
          if (changedDep) {
            findings.push({
              kind: "transitive-changed",
              specFile: file,
              key,
              detail: `${file}: ${key} model changed through ${changedDep}`,
            });
          }
        }
      }
      if (spec && typeof curVal === "object" && (prevVal === undefined || typeof prevVal === "string" || curVal.quint !== prevVal.quint)) {
        const rule = spec.rules.find((r) => r.key === key);
        for (const decl of rule?.declarations ?? []) {
          if (decl.role === "declassify") {
            findings.push({
              kind: "declassify",
              specFile: file,
              key,
              detail: `${file}: ${key} declassifies a secret through ${decl.name}`,
            });
          }
        }
      }
    }
  }

  for (const file of Object.keys(existing.specs)) {
    if (!(file in current.specs)) {
      findings.push({ kind: "removed", specFile: file, key: "@document", detail: `${file}: removed spec pending acceptance` });
    } else {
      for (const key of Object.keys(existing.specs[file])) {
        if (!(key in current.specs[file])) {
          findings.push({ kind: "removed", specFile: file, key, detail: `${file}: ${key} removed` });
        }
      }
    }
  }

  for (const [contractFile, fp] of Object.entries(current.contracts)) {
    if (existing.contracts[contractFile] !== fp) {
      findings.push({ kind: "contract-changed", key: contractFile, detail: `contract ${contractFile} is new or changed` });
    }
  }
  for (const contractFile of Object.keys(existing.contracts)) {
    if (!(contractFile in current.contracts)) {
      findings.push({ kind: "removed", key: contractFile, detail: `contract ${contractFile} removed` });
    }
  }

  for (const unit of Object.keys(existing.unproved ?? {})) {
    const why = exceptionEnded(repo, unit, current.contracts, options.provedUnits);
    if (why) findings.push({ kind: "obsolete-exception", key: unit, detail: `unproved exception "${unit}" ${why}; accept clears it` });
  }

  return { lockPresent: true, findings, ...unclear };
}

/**
 * Why an unproved exception no longer applies, or nothing while it does. Its unit is a file
 * with `//@` contracts, or `<file>#<name>` for one of its functions; one that is proved, or
 * names a file that holds no contract or a name the file no longer has, has ended. Only a
 * caller that ran the proof knows `proved`.
 */
export function exceptionEnded(repo: string, unit: string, contracts: Readonly<Record<string, string>>, proved?: ReadonlySet<string>): string | undefined {
  if (proved?.has(unit)) return "is now proved";
  const hash = unit.indexOf("#");
  const file = hash === -1 ? unit : unit.slice(0, hash);
  const name = hash === -1 ? "" : unit.slice(hash + 1);
  if (file === "") return "names no file";
  if (!Object.hasOwn(contracts, file)) return `names ${file}, which does not exist or holds no \`//@\` contract`;
  if (name === "") return undefined;
  let text = "";
  try {
    text = readFileSync(join(repo, file), "utf8");
  } catch {
    return `names ${file}, which cannot be read`;
  }
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, "u").test(text) ? undefined : `names ${name}, which ${file} does not have`;
}

/** Why one of these new unproved exceptions cannot be recorded, or nothing when each can. */
export function exceptionRefusal(
  repo: string,
  units: Readonly<Record<string, string>>,
  contracts?: Readonly<Record<string, string>>,
  proved?: ReadonlySet<string>,
): string | undefined {
  if (Object.keys(units).length === 0) return undefined;
  const known = contracts ?? computeSpecSnapshot(repo).lock.contracts;
  for (const [unit, reason] of Object.entries(units)) {
    const why = exceptionEnded(repo, unit, known, proved);
    if (why) return `the unproved exception "${unit}" ${why}, so it would cover nothing; name a file with \`//@\` contracts, or <file>#<function> for one function in it`;
    if (!reason.trim()) return `the unproved exception "${unit}" gives no reason`;
  }
  return undefined;
}

/**
 * Write `spec/lock.json` atomically inside `repo`. The unproved exceptions it holds are kept,
 * except those that have ended (see exceptionEnded), which it lists in `cleared`; `unprovedUnits`
 * adds or replaces exceptions, each for a unit that holds a contract now.
 */
export function writeLockFile(
  repo: string,
  options: { unprovedUnits?: Readonly<Record<string, string>>; provedUnits?: ReadonlySet<string> } = {},
): { ok: boolean; path?: string; error?: string; lock?: SpecLockFile; cleared?: ReadonlyArray<{ readonly unit: string; readonly why: string }> } {
  const loaded = loadLiterateSpecs(repo);
  if (loaded.issues.length > 0) {
    return { ok: false, error: loaded.issues[0].message };
  }
  const existing = readLockFile(repo);
  const { lock: current } = computeSpecSnapshot(repo);
  const refused = exceptionRefusal(repo, options.unprovedUnits ?? {}, current.contracts, options.provedUnits);
  if (refused) return { ok: false, error: refused };
  const cleared: Array<{ unit: string; why: string }> = [];
  const kept: Record<string, string> = {};
  for (const [unit, reason] of Object.entries(existing?.unproved ?? {})) {
    const why = exceptionEnded(repo, unit, current.contracts, options.provedUnits);
    if (why) cleared.push({ unit, why });
    else kept[unit] = reason;
  }
  const unproved = { ...kept, ...(options.unprovedUnits ?? {}) };
  const lock: SpecLockFile = { ...current, unproved: Object.fromEntries(Object.entries(unproved).sort(([a], [b]) => a.localeCompare(b))) };
  const rel = lockFilePath(repo, loaded.config);
  const target = specTarget(repo, loaded.config.specDir, rel);
  if ("refused" in target) return { ok: false, error: target.refused };
  try {
    replaceFile(target, `${JSON.stringify(lock, null, 2)}\n`);
  } catch (error) {
    return { ok: false, error: `${rel} could not be written (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  return { ok: true, path: rel, lock, cleared };
}
