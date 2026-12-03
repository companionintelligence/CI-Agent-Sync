// Review diffs: for each finding the review ledger reports (a story, rule or contract changed
// since spec/lock.json), the text a person signed off and the text now, as a line diff. The
// signed-off text comes from git: the file as it was in the commit that last changed the lock
// file, cut down to the same story or rule. Without that commit (not a git checkout, a lock
// file that is not committed, a file added later) the current text shows as added, with the
// reason. git runs without a shell, bounded in time and output, on paths inside the repo only.

import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { commandPath, runCommandAsync } from "./core.ts";
import { repoPath } from "./console-api.ts";
import { diffStats, lineDiff, type DiffLine } from "./line-diff.ts";
import { contractLines, sectionText } from "./spec-sections.ts";

const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_OUTPUT = 4 * 1024 * 1024;
/** At most this many files are read from git for one payload. */
const MAX_FILES = 200;
/** Each side of a diff keeps at most this many lines. */
const MAX_SIDE_LINES = 1_000;

export type ReviewDiff = {
  /** The spec file of a spec finding; absent for a `//@` contract. */
  readonly spec?: string;
  readonly key: string;
  /** The repository-relative file both sides were read from. */
  readonly path: string;
  readonly section: "document" | "story" | "rule" | "contract";
  readonly lines: ReadonlyArray<DiffLine>;
  readonly added: number;
  readonly removed: number;
  /** Why the signed-off side is empty, when it is for a reason other than the finding itself. */
  readonly reason?: string;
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

type Finding = { readonly kind: string; readonly specFile?: string; readonly key: string };
type SignedOff = { readonly commit: string; readonly date: string; readonly subject: string } | { readonly reason: string };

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

/** The commit that last changed the lock file, or why the signed-off text is unknown. */
async function signedOffCommit(repo: string, lockRel: string): Promise<SignedOff> {
  if (!existsSync(join(repo, lockRel))) return { reason: `There is no ${lockRel} yet, so nothing has been signed off: all of it is new.` };
  if (!commandPath("git")) return { reason: "git is not installed, so the signed-off text cannot be read." };
  const inside = await git(repo, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") return { reason: "This checkout is not a git repository, so the signed-off text cannot be read." };
  const log = await git(repo, ["log", "-1", "--format=%H%x1f%cI%x1f%s", "--", lockRel]);
  const [commit = "", date = "", subject = ""] = log.ok ? log.stdout.trim().split("\u001f") : [];
  if (!/^[0-9a-f]{40,64}$/u.test(commit)) return { reason: `${lockRel} has never been committed, so the signed-off text cannot be read from git.` };
  // The commit only holds the sign-off when the lock file on disk is the committed one.
  const head = await blobAt(repo, "HEAD", lockRel);
  if (head === null || normalized(head) !== normalized(readFileSync(join(repo, lockRel), "utf8"))) {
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
  const { resolveInsideRepo } = await import("./verification.ts");
  const resolved = resolveInsideRepo(repo, rel);
  if ("error" in resolved || !resolved.exists) return null;
  try {
    return readFileSync(resolved.real, "utf8");
  } catch {
    return null;
  }
}

/** The review diffs of one checkout, by path. */
export async function reviewDiffAt(repo: string, id = "self"): Promise<{ status: number; body: ReviewDiffPayload }> {
  const [{ loadLiterateSpecs }, { diffAgainstLock, lockFilePath }] = await Promise.all([import("./spec-literate.ts"), import("./spec-lock.ts")]);
  const loaded = loadLiterateSpecs(repo);
  const lockRel = lockFilePath(repo, loaded.config);
  const { findings } = diffAgainstLock(repo);
  const signed = await signedOffCommit(repo, lockRel);
  const current = new Map<string, string>(loaded.specs.map((spec) => [spec.file, spec.raw]));
  const accepted = new Map<string, string | null>();
  const seen = new Set<string>();
  const diffs: ReviewDiff[] = [];

  for (const finding of findings as ReadonlyArray<Finding>) {
    if (finding.kind === "obsolete-exception") continue;
    const findingId = `${finding.specFile ?? ""}\u0000${finding.key}`;
    if (seen.has(findingId)) continue;
    seen.add(findingId);
    const path = finding.specFile ?? finding.key;
    // Keys in an old lock file are data; one that is not a plain path inside the repo is skipped.
    if (!insideRelative(path)) continue;
    const wholeFile = finding.specFile !== undefined && finding.key === "@document" && !current.has(path);

    const now = finding.specFile === undefined ? cut(await readInside(repo, path), finding, false) : cut(current.get(path), finding, false);
    let before = "";
    let reason: string | undefined;
    if ("commit" in signed) {
      let blob: string | null = null;
      if (accepted.has(path)) {
        blob = accepted.get(path) ?? null;
      } else if (accepted.size < MAX_FILES) {
        blob = await blobAt(repo, signed.commit, path);
        accepted.set(path, blob);
      } else {
        reason = `Too many changed files to read from git, so ${path} shows as new.`;
      }
      if (blob !== null) before = cut(blob, finding, wholeFile);
      else reason ??= `${path} is not in the sign-off commit, so all of it is new.`;
    }
    const left = capped(before);
    const right = capped(now);
    const lines = lineDiff(left.text, right.text);
    diffs.push({
      ...(finding.specFile !== undefined ? { spec: finding.specFile } : {}),
      key: finding.key,
      path,
      section: sectionOf(finding),
      lines,
      ...diffStats(lines),
      ...(reason ? { reason } : {}),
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

/** GET /api/console/review-diff, for a repo named by its scan id. */
export async function reviewDiff(id: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
  const path = repoPath(id);
  if (!path) return { status: 404, body: { status: "error", message: "Pick a repository from the workspace list" } };
  return reviewDiffAt(path, id || "self");
}
