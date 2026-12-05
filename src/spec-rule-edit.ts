// The rule editor's server side: hand the console one rule's section of a literate spec with
// a hash of it, and write an edited section back. A save is refused when the section changed
// since the editor loaded it (409), when the new text would reshape the file's headings, and
// when the spec would gain a parse issue (400). Only the section's bytes change.

import { readFileSync } from "node:fs";
import { readOnlyReason, repoPath } from "./console-api.ts";
import { SPEC_CONFIG_FILES, unreadable } from "./repo-paths.ts";
import { replaceFile, specTarget } from "./spec-paths.ts";
import { lineEnding, replaceRuleSection, sectionHash, specSections } from "./spec-sections.ts";

type Reply = { status: number; body: Record<string, unknown> };
type Issue = { readonly path: string; readonly message: string; readonly line?: number };
type SpecFile = {
  readonly real: string;
  readonly file: string;
  readonly bytes: Buffer;
  readonly text: string;
  readonly options: { specDir: string; exclude: ReadonlyArray<string>; owner?: string };
};

const NO_REPO: Reply = { status: 404, body: { status: "error", message: "Pick a repository from the workspace list" } };
const MAX_RULE_CHARS = 200_000;

function refuse(status: number, message: string, extra: Record<string, unknown> = {}): Reply {
  return { status, body: { kind: "spec-rule-save", status: "error", message, ...extra } };
}

/** An error's code (EACCES, ENOENT), never its message: the message names a path of this machine. */
function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,20}$/u.test(code) ? ` (${code})` : "";
}

/** `file` when it is one of the repo's loaded literate specs, read from disk now. */
async function specFile(repo: string, file: unknown): Promise<SpecFile | Reply> {
  const settings = unreadable(repo, SPEC_CONFIG_FILES);
  if (settings) return refuse(403, `${settings.reason}, so no spec here is read`);
  const [{ loadLiterateSpecs }, { resolveInsideRepo }] = await Promise.all([import("./spec-literate.ts"), import("./verification.ts")]);
  const loaded = loadLiterateSpecs(repo);
  const spec = typeof file === "string" ? loaded.specs.find((item) => item.file === file) : undefined;
  if (!spec) return refuse(404, "Name one of this repository's literate spec files");
  const resolved = resolveInsideRepo(repo, spec.file);
  if ("error" in resolved) return refuse(403, resolved.error);
  if (!resolved.exists) return refuse(404, `${spec.file} no longer exists`);
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolved.real);
  } catch (error) {
    return refuse(403, `${spec.file} cannot be read${errorCode(error)}`);
  }
  const text = bytes.toString("utf8");
  // Decoding and encoding again must give the same bytes, or a save would change bytes
  // outside the rule.
  if (!Buffer.from(text, "utf8").equals(bytes)) return refuse(400, `${spec.file} is not valid UTF-8, so the rule editor will not write it`);
  return { real: resolved.real, file: spec.file, bytes, text, options: { specDir: loaded.config.specDir, exclude: loaded.config.exclude, ...(spec.owner ? { owner: spec.owner } : {}) } };
}

/** Issues in `after` beyond those already in `before`, counted by path and message. */
function addedIssues(before: ReadonlyArray<Issue>, after: ReadonlyArray<Issue>): Issue[] {
  const key = (issue: Issue) => `${issue.path}\u0000${issue.message}`;
  const seen = new Map<string, number>();
  for (const issue of before) seen.set(key(issue), (seen.get(key(issue)) ?? 0) + 1);
  return after.filter((issue) => {
    const left = seen.get(key(issue)) ?? 0;
    if (left === 0) return true;
    seen.set(key(issue), left - 1);
    return false;
  });
}

/** One rule's section of a spec in `repo`, with line endings shown as LF, and its hash. */
export async function ruleSourceAt(repo: string, file: unknown, rule: unknown): Promise<Reply> {
  const found = await specFile(repo, file);
  if ("status" in found) return found;
  const matches = specSections(found.text).filter((item) => item.kind === "rule" && item.key === rule);
  if (matches.length !== 1) {
    return { status: matches.length ? 409 : 404, body: { status: "error", message: matches.length ? `Two rules are keyed "${String(rule)}"; rename one in Edit source first` : `No rule "${String(rule).slice(0, 200)}" in ${found.file}; reload the spec` } };
  }
  const raw = found.text.slice(matches[0].start, matches[0].end);
  return {
    status: 200,
    body: {
      status: "ok",
      file: found.file,
      rule: matches[0].key,
      line: matches[0].line,
      base: sectionHash(raw),
      content: raw.replace(/\r\n?/gu, "\n"),
      eol: lineEnding(raw.includes("\n") ? raw : found.text) === "\r\n" ? "crlf" : "lf",
    },
  };
}

/** Save one rule's section in `repo`. The caller has confirmed it. */
export async function saveRuleAt(repo: string, file: unknown, rule: unknown, base: unknown, content: unknown): Promise<Reply> {
  if (typeof rule !== "string" || typeof base !== "string" || typeof content !== "string") return refuse(400, "Send the rule's key, the hash it was loaded with and its new text");
  if (content.length > MAX_RULE_CHARS) return refuse(400, `A rule's text can be at most ${MAX_RULE_CHARS} characters`);
  const found = await specFile(repo, file);
  if ("status" in found) return found;
  // 403, as for the other saves: a 409 here means the rule changed since it was loaded.
  const readOnly = readOnlyReason(repo, found.real);
  if (readOnly) return refuse(403, readOnly);
  const target = specTarget(repo, found.options.specDir, found.file);
  if ("refused" in target) return refuse(403, `${found.file} was not saved: ${target.refused}`);
  const edit = replaceRuleSection(found.text, rule, base, content);
  if (!edit.ok) return refuse(edit.status, edit.message);
  const { parseLiterateSpec } = await import("./spec-literate.ts");
  const fresh = addedIssues(parseLiterateSpec(found.text, found.file, found.options).issues, parseLiterateSpec(edit.text, found.file, found.options).issues);
  if (fresh.length) {
    const first = fresh[0];
    return refuse(400, `The spec would no longer parse: ${first.message}${first.line ? ` (line ${first.line})` : ""}`, {
      issues: fresh.slice(0, 20).map((issue) => ({ path: issue.path, message: issue.message, ...(issue.line ? { line: issue.line } : {}) })),
    });
  }
  // Compare and swap: the file must still hold the bytes this edit was made against.
  try {
    if (!readFileSync(found.real).equals(found.bytes)) return refuse(409, `${found.file} changed while the rule was being saved. Reload the rule and try again.`);
    replaceFile(target, edit.text);
  } catch (error) {
    return refuse(500, `${found.file} could not be written${errorCode(error)}`);
  }
  return { status: 200, body: { kind: "spec-rule-save", status: "ok", message: `Saved "${edit.key}" in ${found.file}`, file: found.file, rule: edit.key, base: sectionHash(edit.section) } };
}

/** GET /api/console/spec-rule: the rule editor's text, for a repo named by its scan id. */
export async function specRule(id: string | null, file: unknown, rule: unknown): Promise<Reply> {
  const path = repoPath(id);
  return path ? ruleSourceAt(path, file, rule) : NO_REPO;
}

/** POST /api/action/spec-rule-save. */
export async function saveSpecRule(id: string | null, file: unknown, rule: unknown, base: unknown, content: unknown): Promise<Reply> {
  const path = repoPath(id);
  return path ? saveRuleAt(path, file, rule, base, content) : NO_REPO;
}
