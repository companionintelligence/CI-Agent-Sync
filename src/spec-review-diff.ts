// Review diffs: for each finding the review ledger reports (a story, rule or contract changed
// since spec/lock.json), the text a person signed off and the text now, as a line diff. The
// signed-off text comes from git: the file as it was in the commit that last changed the lock
// file, cut down to the same story or rule. Without that commit (not a git checkout, a lock
// file that is not committed, a file added later) the current text shows as added, with the
// reason. When a section's own text did not change, the diff says why the ledger lists it
// anyway: a rule its model depends on changed, or a link elsewhere in the file did. git runs
// without a shell, bounded in time and output, on paths inside the repo only.

import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { commandPath, runCommandAsync } from "./core.ts";
import { repoPath } from "./console-api.ts";
import { diffStats, lineDiff, splitLines, type DiffLine } from "./line-diff.ts";
import { SPEC_CONFIG_FILES, unreadable } from "./repo-paths.ts";
import { contractLines, sectionText } from "./spec-sections.ts";

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_OUTPUT = 4 * 1024 * 1024;
/** At most this many files are read from git for one payload. */
const MAX_FILES = 200;
/** Each side of a diff keeps at most this many lines. */
const MAX_SIDE_LINES = 1_000;

/** The rule whose model changed, for a rule whose model changed only through it. */
export type ReviewDependency = { readonly symbol: string; readonly spec: string; readonly key: string };

export type ReviewDiff = {
  /** The spec file of a spec finding; absent for a `//@` contract. */
  readonly spec?: string;
  readonly key: string;
  /** The repository-relative file both sides were read from. */
  readonly path: string;
  readonly section: "document" | "story" | "rule" | "contract";
  /** Every kind of finding the ledger reports for this section, in its order. */
  readonly kinds: ReadonlyArray<string>;
  readonly lines: ReadonlyArray<DiffLine>;
  readonly added: number;
  readonly removed: number;
  /** Why the diff shows less than the finding suggests: no signed-off text, or no changed line. */
  readonly reason?: string;
  /** Set for a model that changed through another rule; that rule has a diff of its own. */
  readonly dependency?: ReviewDependency;
  /** "links" when the lines are the file's links rather than the section's text. */
  readonly compares?: "links";
  readonly truncated?: boolean;
};

export type ReviewDiffPayload = {
  readonly status: "ok";
  readonly repo: string;
  readonly lock: { readonly file: string; readonly commit?: string; readonly date?: string; readonly subject?: string };
  /** Set when no signed-off text is available for any file. */
  readonly reason?: string;
  readonly diffs: ReadonlyArray<ReviewDiff>;
};

type Finding = { readonly kind: string; readonly specFile?: string; readonly key: string; readonly detail: string };
type SignedOff = { readonly commit: string; readonly date: string; readonly subject: string } | { readonly reason: string };
type Section = { readonly finding: Finding; readonly kinds: string[]; readonly details: string[] };
type LoadedSpec = { readonly file: string; readonly raw: string; readonly rules: ReadonlyArray<{ readonly key: string }>; readonly links: ReadonlyArray<{ readonly label: string; readonly href: string }> };

/** A repository-relative path that cannot name anything outside the repository. */
export function insideRelative(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && !value.startsWith("/")
    && !/[\\\u0000-\u001f]/u.test(value)
    && !/^[A-Za-z]:/u.test(value)
    && posix.normalize(value) === value
    && !value.split("/").includes("..");
}

async function git(repo: string, args: string[]): Promise<{ ok: boolean; stdout: string; truncated: boolean }> {
  const result = await runCommandAsync(commandPath("git") ?? "git", ["--no-pager", ...args], {
    cwd: repo,
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_OUTPUT,
    // No prompts, no optional index lock that could get in another git command's way.
    env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
  return { ok: result.exitCode === 0, stdout: result.stdout, truncated: result.outputTruncated === true };
}

/** The file at `rel` in `commit`, null when the commit has no such file. */
async function blobAt(repo: string, commit: string, rel: string): Promise<string | null> {
  const result = await git(repo, ["cat-file", "blob", `${commit}:./${rel}`]);
  return result.ok && !result.truncated ? result.stdout : null;
}

function normalized(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}

/** An error's code (EACCES, ENOENT), never its message: the message names a path of this machine. */
function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,20}$/u.test(code) ? ` (${code})` : "";
}

/** The commit that last changed the lock file, or why the signed-off text is unknown. */
async function signedOffCommit(repo: string, lockRel: string): Promise<SignedOff> {
  if (!insideRelative(lockRel)) return { reason: "The spec folder is outside the repository, so its sign-off cannot be read from git." };
  if (!existsSync(join(repo, lockRel))) return { reason: `There is no ${lockRel} yet, so nothing has been signed off: all of it is new.` };
  if (!commandPath("git")) return { reason: "git is not installed, so the signed-off text cannot be read." };
  const inside = await git(repo, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") return { reason: "This checkout is not a git repository, so the signed-off text cannot be read." };
  const log = await git(repo, ["log", "-1", "--format=%H%x1f%cI%x1f%s", "--", lockRel]);
  const [commit = "", date = "", subject = ""] = log.ok ? log.stdout.trim().split("\u001f") : [];
  if (!/^[0-9a-f]{40,64}$/u.test(commit)) return { reason: `${lockRel} has never been committed, so the signed-off text cannot be read from git.` };
  let onDisk: string;
  try {
    onDisk = readFileSync(join(repo, lockRel), "utf8");
  } catch (error) {
    return { reason: `${lockRel} cannot be read${errorCode(error)}, so the signed-off text is unknown.` };
  }
  // The commit only holds the sign-off when the lock file on disk is the committed one.
  const head = await blobAt(repo, "HEAD", lockRel);
  if (head === null || normalized(head) !== normalized(onDisk)) {
    return { reason: `${lockRel} has changes that are not committed, so the text it signs off is not in git. Commit the sign-off to compare against it.` };
  }
  return { commit, date, subject: subject.slice(0, 200) };
}

function sectionOf(finding: Finding): ReviewDiff["section"] {
  if (finding.specFile === undefined) return "contract";
  if (finding.key === "@document") return "document";
  return finding.key.startsWith("## ") ? "story" : "rule";
}

/** The part of a file a finding is about: a section of a spec, or a file's contract lines. */
function cut(text: string | null | undefined, finding: Finding, whole: boolean): string {
  if (text === null || text === undefined) return "";
  if (finding.specFile === undefined) return contractLines(text);
  if (whole) return text;
  return sectionText(text, finding.key) ?? "";
}

function capped(text: string): { text: string; truncated: boolean } {
  const lines = normalized(text).split("\n");
  return lines.length > MAX_SIDE_LINES ? { text: lines.slice(0, MAX_SIDE_LINES).join("\n"), truncated: true } : { text, truncated: false };
}

async function readInside(repo: string, rel: string): Promise<string | null> {
  // A key of the ledger names the file.
  if (unreadable(repo, [rel])) return null;
  const { resolveInsideRepo } = await import("./verification.ts");
  const resolved = resolveInsideRepo(repo, rel);
  if ("error" in resolved || !resolved.exists) return null;
  try {
    return readFileSync(resolved.real, "utf8");
  } catch {
    return null;
  }
}

/** The findings by section: one entry per spec file and key, with every kind reported for it. */
function bySection(findings: ReadonlyArray<Finding>): Section[] {
  const sections = new Map<string, Section>();
  for (const finding of findings) {
    if (finding.kind === "obsolete-exception") continue;
    const id = `${finding.specFile ?? ""}\u0000${finding.key}`;
    const known = sections.get(id);
    if (!known) {
      sections.set(id, { finding, kinds: [finding.kind], details: [finding.detail] });
      continue;
    }
    if (!known.kinds.includes(finding.kind)) known.kinds.push(finding.kind);
    known.details.push(finding.detail);
  }
  return [...sections.values()];
}

/**
 * The rule a transitive finding names. spec-lock.ts writes its detail as
 * `<file>: <key> model changed through <symbol> (<rule key>)`, with `<spec file>: ` before the
 * rule key when that rule is in another spec; the rule keys of the loaded specs settle where
 * the symbol ends.
 */
export function dependencyOf(detail: string, file: string, key: string, specs: ReadonlyArray<Pick<LoadedSpec, "file" | "rules">>): ReviewDependency | { readonly label: string } | undefined {
  const prefix = `${file}: ${key} model changed through `;
  if (!detail.startsWith(prefix)) return undefined;
  const label = detail.slice(prefix.length);
  for (const spec of specs) {
    for (const rule of spec.rules) {
      const tail = spec.file === file ? ` (${rule.key})` : ` (${spec.file}: ${rule.key})`;
      if (label.length > tail.length && label.endsWith(tail)) return { symbol: label.slice(0, -tail.length), spec: spec.file, key: rule.key };
    }
  }
  return { label };
}

function linkLines(links: ReadonlyArray<{ readonly label: string; readonly href: string }> | undefined): string[] {
  return (links ?? []).map((link) => `[${link.label}](${link.href})`);
}

/** The review diffs of one checkout, by path. */
export async function reviewDiffAt(repo: string, id = "self"): Promise<{ status: number; body: ReviewDiffPayload }> {
  const [{ loadLiterateSpecs, parseLiterateSpec }, { diffAgainstLock, lockFilePath }] = await Promise.all([import("./spec-literate.ts"), import("./spec-lock.ts")]);
  const loaded = loadLiterateSpecs(repo);
  const specs: ReadonlyArray<LoadedSpec> = loaded.specs;
  const lockRel = lockFilePath(repo, loaded.config);
  const { findings } = diffAgainstLock(repo);
  const signed = await signedOffCommit(repo, lockRel);
  const current = new Map<string, LoadedSpec>(specs.map((spec) => [spec.file, spec]));
  const accepted = new Map<string, string | null>();
  const diffs: ReviewDiff[] = [];

  for (const { finding, kinds, details } of bySection(findings as ReadonlyArray<Finding>)) {
    const path = finding.specFile ?? finding.key;
    // Keys in an old lock file are data; one that is not a plain path inside the repo is skipped.
    if (!insideRelative(path)) continue;
    const section = sectionOf(finding);
    const wholeFile = section === "document" && !current.has(path);

    const now = finding.specFile === undefined ? cut(await readInside(repo, path), finding, false) : cut(current.get(path)?.raw, finding, false);
    let before = "";
    let blob: string | null = null;
    let reason: string | undefined;
    if ("commit" in signed) {
      if (accepted.has(path)) {
        blob = accepted.get(path) ?? null;
      } else if (accepted.size < MAX_FILES) {
        blob = await blobAt(repo, signed.commit, path);
        accepted.set(path, blob);
      } else {
        reason = `Too many changed files to read from git, so ${path} shows as new.`;
      }
      if (blob !== null) before = cut(blob, finding, wholeFile);
      else if (kinds.every((kind) => kind === "removed")) reason ??= `${path} is not in the sign-off commit either, so its signed-off text is not in git.`;
      else reason ??= `${path} is not in the sign-off commit, so all of it is new.`;
    }
    const left = capped(before);
    const right = capped(now);
    let lines = lineDiff(left.text, right.text);
    let compares: ReviewDiff["compares"];
    let dependency: ReviewDependency | undefined;

    const transitive = finding.specFile === undefined ? undefined : details.map((detail) => dependencyOf(detail, path, finding.key, specs)).find((item) => item !== undefined);
    if (transitive && "spec" in transitive) dependency = transitive;

    // The section's own lines are the same as at sign-off (all of them, not only the lines
    // shown): say why the ledger lists it.
    const unchanged = splitLines(before).join("\n") === splitLines(now).join("\n");
    if ("commit" in signed && blob !== null && reason === undefined && unchanged) {
      const commit = signed.commit.slice(0, 12);
      if (transitive && "spec" in transitive) {
        reason = `The text of this rule is the same as at sign-off. Its model uses ${transitive.symbol} from "${transitive.key}"${transitive.spec === path ? "" : ` in ${transitive.spec}`}, and that rule's model changed: its diff shows what changed.`;
      } else if (transitive) {
        reason = `The text of this rule is the same as at sign-off. Its model depends on ${transitive.label}, which changed since.`;
      } else if (section === "document") {
        const options = { specDir: loaded.config.specDir, exclude: loaded.config.exclude };
        const then = linkLines(parseLiterateSpec(blob, path, options).spec?.links);
        const nowLinks = linkLines(current.get(path)?.links);
        if (then.join("\n") !== nowLinks.join("\n")) {
          lines = lineDiff(then, nowLinks);
          compares = "links";
          reason = "The title and introduction are the same as at sign-off. The document's fingerprint also covers every link in the file, and links elsewhere in it changed; the diff lists the file's links.";
        }
      }
      reason ??= before === "" && now === ""
        ? `Neither ${path} as committed in ${commit} nor the file now has this section, so the sign-off recorded text that was never committed.`
        : `No line of this section differs from ${path} as committed in ${commit}. The fingerprint differs all the same, so the file most likely changed between the sign-off and that commit.`;
    }

    diffs.push({
      ...(finding.specFile !== undefined ? { spec: finding.specFile } : {}),
      key: finding.key,
      path,
      section,
      kinds,
      lines,
      ...diffStats(lines),
      ...(reason ? { reason } : {}),
      ...(dependency ? { dependency } : {}),
      ...(compares ? { compares } : {}),
      ...(left.truncated || right.truncated ? { truncated: true } : {}),
    });
  }

  return {
    status: 200,
    body: {
      status: "ok",
      repo: id,
      lock: { file: lockRel, ...("commit" in signed ? { commit: signed.commit.slice(0, 12), date: signed.date, subject: signed.subject } : {}) },
      ...("reason" in signed ? { reason: signed.reason } : {}),
      diffs,
    },
  };
}

/** The review diffs of one checkout, unless the settings or the ledger are not in it. */
export async function checkedReviewDiff(repo: string, id = "self"): Promise<{ status: number; body: Record<string, unknown> }> {
  const [{ loadXConfig }, { lockFilePath }] = await Promise.all([import("./spec-literate.ts"), import("./spec-lock.ts")]);
  const refused = unreadable(repo, SPEC_CONFIG_FILES) ?? unreadable(repo, [lockFilePath(repo, loadXConfig(repo).config)]);
  if (refused) return { status: 403, body: { status: "error", message: `${refused.reason}, so the review is not read` } };
  return reviewDiffAt(repo, id);
}

/** GET /api/console/review-diff, for a repo named by its scan id. */
export async function reviewDiff(id: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
  const path = repoPath(id);
  if (!path) return { status: 404, body: { status: "error", message: "Pick a repository from the workspace list" } };
  return checkedReviewDiff(path, id || "self");
}
