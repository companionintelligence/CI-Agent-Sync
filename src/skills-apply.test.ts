import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySkills, type DefaultSkill } from "./skills.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export async function skillsApplyChecks(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "skills-apply-"));
  const bytes = Buffer.from("# reviewed skill\n");
  const skill: DefaultSkill = {
    id: "sample",
    repository: "example/sample",
    pinned_commit: "0".repeat(40),
    skill_sha256: createHash("sha256").update(bytes).digest("hex"),
    copy_targets: { pi: "~/.pi/skills/sample/SKILL.md" },
  };
  const target = join(home, ".pi", "skills", "sample", "SKILL.md");
  let downloads = 0;
  const run = (item: DefaultSkill, confirm: boolean, body = bytes) =>
    applySkills([item], { home, confirm, log: () => {}, download: async () => { downloads += 1; return body; } });
  try {
    assert((await run(skill, false)) && downloads === 0 && !existsSync(target), "a dry run downloaded or wrote");
    assert(!(await run(skill, true, Buffer.from("tampered"))) && !existsSync(target), "a hash mismatch was written");
    assert(!(await run({ ...skill, copy_targets: { pi: "~/../escape/SKILL.md" } }, true)), "a target outside home was accepted");
    assert((await run(skill, true)) && readFileSync(target, "utf8") === bytes.toString(), "the reviewed skill was not written");
    writeFileSync(target, "local edit");
    assert((await run(skill, true)) && readFileSync(target, "utf8") === "local edit", "an existing skill was overwritten");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
