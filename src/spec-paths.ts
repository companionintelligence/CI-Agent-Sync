// Where a repository's literate specs are read from and written to. What x.json or
// package.json names stays inside the repository. A write lands only in a regular file
// inside the real spec folder: no part of its path is a symbolic link or a `.git` folder,
// and the file is replaced by renaming a finished temporary file over it. The spec
// registry and the acceptance records in .agent-configs/, and the counterexamples in
// test/counterexamples/ and test/traces/<id>/, are written the same way.

import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { isGitName } from "./repo-paths.ts";
import { resolveInsideRepo } from "./verification.ts";

/** Why `path`, from the repository root, may not be read, or undefined when it may. */
export function repoReadProblem(repo: string, path: string): string | undefined {
  let root: string;
  try {
    root = realpathSync(repo);
  } catch {
    return undefined; // There is nothing to read.
  }
  const resolved = resolveInsideRepo(root, path);
  if ("error" in resolved) return "resolves outside the repository";
  return relative(root, resolved.real).split(sep).some(isGitName) ? "resolves into a .git folder" : undefined;
}

/** Why a folder named by x.json or package.json cannot be used, or undefined when it can. */
export function configPathProblem(repo: string, value: string): string | undefined {
  if (posix.isAbsolute(value) || win32.isAbsolute(value)) return "must be relative to the repository, not absolute";
  const path = posix.normalize(value);
  if (path === ".." || path.startsWith("../")) return "must stay inside the repository";
  if (path.split("/").some(isGitName)) return "must not name a .git folder";
  return repoReadProblem(repo, path);
}

export type SpecTarget = { readonly path: string; readonly exists: boolean; readonly mode?: number };

/** Where `file`, a path from the repository root inside `specDir`, is written, or why it may not be. */
export function specTarget(repo: string, specDir: string, file: string): SpecTarget | { readonly refused: string } {
  const parts = file.split("/");
  const named = specDir === "." || file.startsWith(`${specDir}/`);
  if (!named || file.includes("\\") || parts.some((part) => part === "" || part === "." || part === "..")) return { refused: `${file} is not a file inside ${specDir}/` };
  if (parts.some(isGitName)) return { refused: `${file} is in a .git folder` };
  let root: string;
  try {
    root = realpathSync(repo);
  } catch {
    return { refused: "the repository folder does not exist" };
  }
  let path = root;
  let found: Stats | undefined;
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const shown = parts.slice(0, index + 1).join("/");
    try {
      found = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { refused: `${shown} cannot be read` };
      found = undefined;
      break;
    }
    if (found.isSymbolicLink()) return { refused: `${shown} is a symbolic link` };
    if (index < parts.length - 1 && !found.isDirectory()) return { refused: `${shown} is not a folder` };
    if (index === parts.length - 1 && !found.isFile()) return { refused: `${shown} is not a regular file` };
  }
  const target = join(root, ...parts);
  const spec = join(root, specDir);
  if (existsSync(spec)) {
    let folder = dirname(target);
    while (!existsSync(folder)) folder = dirname(folder);
    const from = relative(realpathSync(spec), realpathSync(folder));
    if (from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from)) return { refused: `${file} is outside ${specDir}/` };
  }
  return { path: target, exists: found !== undefined, ...(found ? { mode: found.mode & 0o777 } : {}) };
}

/**
 * Put `content` at a target `specTarget` returned, by renaming a finished temporary file over
 * it. A file shut against writing is left as it is: the rename alone would get past that.
 */
export function replaceFile(target: SpecTarget, content: string): void {
  if (target.exists) accessSync(target.path, constants.W_OK);
  mkdirSync(dirname(target.path), { recursive: true });
  const temporary = join(dirname(target.path), `.${basename(target.path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = openSync(temporary, "wx", target.mode ?? 0o666);
    try {
      if (target.mode !== undefined) fchmodSync(handle, target.mode);
      writeFileSync(handle, content, "utf8");
    } finally {
      closeSync(handle);
    }
    renameSync(temporary, target.path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
