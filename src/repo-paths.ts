// Where a path in a repository really is. Spec folders and owners come from the repository's own
// configuration, and CI Agent Sync reads and writes files at fixed places in it; any of them may
// pass through a symbolic link. These checks follow the links before anything is read or written.

import { lstatSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { childWithin } from "./path-containment.ts";

/** .git, and the spellings that reach it on case-insensitive and Windows file systems. */
const GIT_SEGMENT = /^(?:\.git[. ]*|git~1)$/iu;

/** Whether a path is inside .git, which belongs to Git. */
export function insideGit(path: string): boolean {
  return path.split(/[\\/]/u).some((part) => GIT_SEGMENT.test(part));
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
