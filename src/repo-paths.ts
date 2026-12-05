// Where a path in a repository really is. Spec folders and owners come from the repository's own
// configuration, and CI Agent Sync reads and writes files at fixed places in it; any of them may
// pass through a symbolic link. These checks follow the links before anything is read or written.

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, posix, relative, sep } from "node:path";
import { childWithin } from "./path-containment.ts";

/** Code points that HFS+ leaves out when it compares names. */
const IGNORED_IN_NAMES = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;

/** Whether some file system would take this part of a path for `.git`: any case, with trailing dots or spaces, as its short name, with an NTFS stream suffix, or with code points HFS+ ignores. */
export function isGitName(part: string): boolean {
  // NTFS reads what follows a colon as a stream of the name before it, and drops trailing dots and spaces.
  const name = part.replace(IGNORED_IN_NAMES, "").replace(/:.*$/su, "").replace(/[. ]+$/u, "").toLowerCase();
  return name === ".git" || name === "git~1";
}

/** Whether a path is inside .git, which belongs to Git. */
export function insideGit(path: string): boolean {
  return path.split(/[\\/]/u).some(isGitName);
}

/** Why a path is not where it says: outside the repository, in .git, or through a dangling link. */
export type Misplaced = "outside" | "git" | "dangling";

export const MISPLACED_WHY: Readonly<Record<Misplaced, string>> = {
  outside: "leads outside the repository",
  git: "leads into .git",
  dangling: "goes through a link that leads nowhere",
};

/**
 * Why `rel`, a path from the repository root, must not be used, or undefined when it may be.
 * Joined to the root as the readers join it, it is followed through every symbolic link on the
 * way. From the first part that is not there, the rest is where it would be made.
 */
export function misplaced(repo: string, rel: string): Misplaced | undefined {
  const normal = posix.normalize(rel.split(sep).join("/")).replace(/^\/+/u, "");
  if (normal === ".." || normal.startsWith("../")) return "outside";
  if (insideGit(normal)) return "git";
  let root: string;
  try {
    root = realpathSync(repo);
  } catch {
    return undefined;
  }
  let at = root;
  for (const part of normal.split("/")) {
    if (part === "" || part === ".") continue;
    const next = join(at, part);
    let link: boolean;
    try {
      link = lstatSync(next).isSymbolicLink();
    } catch {
      // Not there, or not to be looked at: reading or writing it fails by itself.
      return undefined;
    }
    if (!link) {
      at = next;
      continue;
    }
    try {
      at = realpathSync(next);
    } catch {
      return "dangling";
    }
    if (!childWithin(root, at, sep)) return "outside";
    if (insideGit(relative(root, at))) return "git";
  }
  return undefined;
}

/** The files loadXConfig reads a repository's spec settings from. */
export const SPEC_CONFIG_FILES: ReadonlyArray<string> = ["x.json", "package.json"];

/** A file that is not opened, and why: `x.json leads outside the repository`. */
export type Unreadable = { readonly file: string; readonly reason: string };

/**
 * The first of `files` that, followed through its links, is outside the repository or in .git,
 * or undefined when all may be read. Behind a link that leads nowhere there is nothing to read.
 */
export function unreadable(repo: string, files: ReadonlyArray<string>): Unreadable | undefined {
  for (const file of files) {
    const why = misplaced(repo, file);
    if (why === "outside" || why === "git") return { file, reason: `${file} ${MISPLACED_WHY[why]}` };
  }
  return undefined;
}

/**
 * Whether `rel`, followed through its links as far as it exists, is in `folder`; both are paths
 * from the repository root. True when the folder is not there yet, so writing makes it.
 */
export function staysIn(repo: string, folder: string, rel: string): boolean {
  const base = join(repo, folder);
  if (!existsSync(base)) return true;
  let probe = join(repo, rel);
  while (!existsSync(probe) && probe !== dirname(probe)) probe = dirname(probe);
  try {
    return childWithin(realpathSync(base), realpathSync(probe), sep);
  } catch {
    return false;
  }
}
