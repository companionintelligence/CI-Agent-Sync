#!/usr/bin/env node
// Exact-match text edits for one upstream SKILL.md, applied by scripts/install-skill-pack.mjs. A replace rule must
// match exactly once in the text it is given, so an upstream change stops the install rather than skipping a line
// silently. After the replacements, any forbidden pattern still in the text stops it too. Nothing here runs anything
// from a skill.
//
//   node scripts/skill-pack-edits.mjs <SKILL.md> <edits.json>    prints the edited text (the tests use this)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function applyTextEdits(text, edits = {}, file = "SKILL.md") {
  const applied = [];
  let out = text;
  for (const rule of edits.replace || []) {
    const find = String(rule.find ?? "");
    if (find === "") throw new Error(`${file}: a replace rule has no find text`);
    const count = out.split(find).length - 1;
    if (count !== 1) throw new Error(`${file}: expected this text once, found ${count}: ${JSON.stringify(find.slice(0, 80))}`);
    out = out.replace(find, () => String(rule.with ?? ""));
    applied.push(`replaced ${JSON.stringify(find.slice(0, 40))}`);
  }
  for (const pattern of edits.forbid || []) {
    if (new RegExp(pattern).test(out)) throw new Error(`${file}: text still matches the forbidden pattern ${pattern}`);
  }
  return { text: out, applied };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [skillPath, editsPath] = process.argv.slice(2);
  if (!skillPath || !editsPath) {
    console.error("usage: node scripts/skill-pack-edits.mjs <SKILL.md> <edits.json>");
    process.exit(2);
  }
  try {
    const result = applyTextEdits(readFileSync(skillPath, "utf8"), JSON.parse(readFileSync(editsPath, "utf8")), skillPath);
    process.stdout.write(result.text);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
