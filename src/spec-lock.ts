// Review ledger (`spec/lock.json`) for literate `spec/**/*.md` specs, `//@` contracts,
// and transitive dependency fingerprints.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { randomBytes } from "node:crypto";
import {
  loadLiterateSpecs,
  sha256Hex,
  type LiterateRule,
  type LiterateSpec,
  type XConfig,
} from "./spec-literate.ts";
import { misplaced } from "./repo-paths.ts";
import { resolveInsideRepo } from "./verification.ts";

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
  readonly mentions: ReadonlyArray<string>;
};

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
export function computeSpecSnapshot(
  repo: string,
  unproved: Readonly<Record<string, string>> = {},
): { lock: SpecLockFile; specs: ReadonlyArray<LiterateSpec>; defIndex: Map<string, DefLocation>; depSources: Map<string, ReadonlyMap<string, DepSource>> } {
  const loaded = loadLiterateSpecs(repo);
  const defIndex = new Map<string, DefLocation>();
  const ruleQuintHashes = new Map<string, string>();
  /** Where each dependency of a rule is defined, by `<file>\n<rule key>` and the dependency's label. */
  const depSources = new Map<string, ReadonlyMap<string, DepSource>>();

  for (const spec of loaded.specs) {
    for (const rule of spec.rules) {
      const qHash = sha256Hex(ruleQuintText(rule));
      ruleQuintHashes.set(`${spec.file}::${rule.key}`, qHash);
      for (const decl of rule.declarations) {
        if (decl.role === "import") continue;
        const entry: DefLocation = {
          symbol: decl.name,
          specFile: spec.file,
          ruleKey: rule.key,
          quintHash: qHash,
          mentions: rule.mentions,
        };
        defIndex.set(`${spec.moduleName}::${decl.name}`, entry);
        if (!defIndex.has(decl.name)) defIndex.set(decl.name, entry);
        if ((decl.role === "type" || decl.role === "secret-type") && decl.raw.includes("|")) {
          const rhs = decl.raw.split("=").slice(1).join("=");
          for (const variant of rhs.split("|").map((v) => v.trim().split("(")[0].trim()).filter(Boolean)) {
            const vEntry: DefLocation = { ...entry, symbol: variant };
            defIndex.set(`${spec.moduleName}::${variant}`, vEntry);
            if (!defIndex.has(variant)) defIndex.set(variant, vEntry);
          }
        }
      }
    }
  }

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
        const queue = [...rule.mentions];
        while (queue.length > 0) {
          const sym = queue.shift()!;
          if (visited.has(sym)) continue;
          visited.add(sym);
          const loc = defIndex.get(`${spec.moduleName}::${sym}`) ?? defIndex.get(sym);
          if (!loc) continue;
          if (loc.specFile === spec.file && loc.ruleKey === rule.key) continue;
          const label = loc.specFile === spec.file ? `${loc.symbol} (${loc.ruleKey})` : `${loc.symbol} (${loc.specFile}: ${loc.ruleKey})`;
          deps[label] = loc.quintHash;
          sources.set(label, { specFile: loc.specFile, ruleKey: loc.ruleKey });
          for (const nextSym of loc.mentions) {
            if (!visited.has(nextSym)) queue.push(nextSym);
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
    defIndex,
    depSources,
  };
}

export function lockFilePath(repo: string, config: XConfig): string {
  return posix.join(config.specDir, "lock.json");
}

export function readLockFile(repo: string): SpecLockFile | undefined {
  const { config } = loadLiterateSpecs(repo);
  const abs = join(repo, lockFilePath(repo, config));
  if (!existsSync(abs)) return undefined;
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
): { lockPresent: boolean; findings: ReviewFinding[] } {
  const existing = readLockFile(repo);
  const { lock: current, specs, depSources } = computeSpecSnapshot(repo);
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
    return { lockPresent: false, findings };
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
          const changedDep = Object.keys({ ...curDeps, ...prevDeps }).find((d) => curDeps[d] !== prevDeps[d] && !(prevDeps[d] === undefined && signed(d)));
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
    if (options.provedUnits?.has(unit)) {
      findings.push({ kind: "obsolete-exception", key: unit, detail: `unproved exception "${unit}" is now proved or obsolete` });
    }
  }

  return { lockPresent: true, findings };
}

/** Write `spec/lock.json` atomically inside `repo`. */
export function writeLockFile(
  repo: string,
  options: { allowUnproved?: boolean; unprovedUnits?: Readonly<Record<string, string>> } = {},
): { ok: boolean; path?: string; error?: string; lock?: SpecLockFile } {
  const loaded = loadLiterateSpecs(repo);
  if (loaded.issues.length > 0) {
    return { ok: false, error: loaded.issues[0].message };
  }
  const existing = readLockFile(repo);
  const unproved = options.allowUnproved
    ? { ...(existing?.unproved ?? {}), ...(options.unprovedUnits ?? {}) }
    : {};
  const { lock } = computeSpecSnapshot(repo, unproved);
  const rel = lockFilePath(repo, loaded.config);
  const resolved = resolveInsideRepo(repo, rel);
  if ("error" in resolved) return { ok: false, error: resolved.error };
  mkdirSync(dirname(resolved.real), { recursive: true });
  const tmp = `${resolved.real}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
  renameSync(tmp, resolved.real);
  return { ok: true, path: rel, lock };
}
