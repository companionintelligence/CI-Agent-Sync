import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseLiterateSpec } from "./spec-literate.ts";
import { replaceRuleSection, sectionHash, sectionText, specSections } from "./spec-sections.ts";
import { ruleSourceAt, saveRuleAt } from "./spec-rule-edit.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function writeRel(root: string, rel: string, data: string | Buffer): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
}

/** A literate spec that parses cleanly: two stories, three rules. */
export const NOTES_SPEC = `# Notes Specification

Keeps a count of notes.

## Story: Writing notes

> As a writer, I want my notes kept.

### Notes start empty

The list is empty at first.

\`\`\`quint
type State = { count: int }
pure val initial: State = { count: 0 }
pure def alwaysNonNegative(s: State): bool = s.count >= 0
\`\`\`

### Adding a note counts it

Each add grows the count by one.

\`\`\`quint
pure def canAdd(s: State): bool = true
pure def add(s: State): State = { count: s.count + 1 }
\`\`\`

## Story: Reading notes

> As a reader, I want to see how many notes there are.

### The count is shown

\`\`\`quint
pure def sometimesSome(s: State): bool = s.count > 0
\`\`\`
`;

export const ADD_RULE = "Story: Writing notes / Adding a note counts it";

type Body = Record<string, any>;

export async function specRuleEditChecks(): Promise<void> {
  // Sections are cut the way the parser reads the file.
  const parsed = parseLiterateSpec(NOTES_SPEC, "spec/notes.md");
  assert(parsed.ok && parsed.spec, `the sample spec does not parse: ${JSON.stringify(parsed.issues)}`);
  const sections = specSections(NOTES_SPEC);
  assert(JSON.stringify(sections.filter((item) => item.kind === "rule").map((item) => item.key)) === JSON.stringify(parsed.spec.rules.map((rule) => rule.key)), "rule sections and the parser's rule keys differ");
  assert(JSON.stringify(sections.map((item) => item.kind)) === JSON.stringify(["document", "story", "rule", "rule", "story", "rule"]), "sections are not document, stories and rules in order");
  assert(sections.every((item, index) => index === 0 || item.start === sections[index - 1].end) && sections.at(-1)?.end === NOTES_SPEC.length && sections[0].start === 0, "sections do not tile the file");
  const addSection = sectionText(NOTES_SPEC, ADD_RULE) ?? "";
  assert(addSection.startsWith("### Adding a note counts it\n") && addSection.endsWith("```\n\n") && !addSection.includes("## Story: Reading"), `a rule section does not run up to the next heading: ${JSON.stringify(addSection)}`);
  assert(sectionText(NOTES_SPEC, "## Story: Writing notes") === "## Story: Writing notes\n\n> As a writer, I want my notes kept.\n\n", "a story's own section does not stop at its first rule");
  const fenced = "## Story: A\n\n### R\n\n```md\n## not a story\n### not a rule\n```\n\n### S\n\n```quint\npure val k = 1\n```\n";
  assert(JSON.stringify(specSections(fenced).map((item) => item.key)) === JSON.stringify(["@document", "## Story: A", "Story: A / R", "Story: A / S"]), "a heading inside a code fence counted as a section");

  const repo = mkdtempSync(join(tmpdir(), "spec-rule-edit-"));
  try {
    writeRel(repo, "spec/notes.md", NOTES_SPEC);
    const file = join(repo, "spec", "notes.md");
    const loaded = await ruleSourceAt(repo, "spec/notes.md", ADD_RULE);
    const source = loaded.body as Body;
    assert(loaded.status === 200 && source.content === addSection && source.base === sectionHash(addSection) && source.eol === "lf" && source.line === 19, `the rule editor got the wrong text: ${JSON.stringify(source)}`);

    // A save changes the section's bytes and no others.
    const original = readFileSync(file);
    const start = Buffer.byteLength(NOTES_SPEC.slice(0, NOTES_SPEC.indexOf("### Adding")));
    const end = Buffer.byteLength(NOTES_SPEC.slice(0, NOTES_SPEC.indexOf("## Story: Reading")));
    const edited = source.content.replace("grows the count by one", "grows the count by exactly one, never more");
    const saved = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, source.base, edited);
    assert(saved.status === 200 && (saved.body as Body).rule === ADD_RULE, `a valid rule save was refused: ${JSON.stringify(saved.body)}`);
    const written = readFileSync(file);
    assert(written.subarray(0, start).equals(original.subarray(0, start)), "bytes before the rule changed");
    assert(written.subarray(written.length - (original.length - end)).equals(original.subarray(end)), "bytes after the rule changed");
    assert(written.toString("utf8").includes("exactly one, never more") && (saved.body as Body).base === sectionHash(sectionText(written.toString("utf8"), ADD_RULE) ?? ""), "the save did not write the new text or return its hash");

    // The hash the editor loaded with is stale now: 409, and nothing is written.
    const stale = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, source.base, `${edited}More.\n`);
    assert(stale.status === 409 && readFileSync(file).equals(written), `a stale base was not refused with 409: ${stale.status}`);
    const gone = await saveRuleAt(repo, "spec/notes.md", "Story: Writing notes / No such rule", source.base, edited);
    assert(gone.status === 409, `a rule that left the file was not a 409: ${gone.status}`);

    // Text that reshapes the file's headings is refused before anything is parsed or written.
    const fresh = (await ruleSourceAt(repo, "spec/notes.md", ADD_RULE)).body as Body;
    const reshape: Array<[string, string]> = [
      ["adds a ## heading", `${fresh.content}## Story: Sneaky\n\n### Sneaky rule\n\n\`\`\`quint\npure val z = 1\n\`\`\`\n`],
      ["changes the heading to ##", fresh.content.replace("### Adding", "## Adding")],
      ["changes the heading to ####", fresh.content.replace("### Adding", "#### Adding")],
      ["drops the heading", fresh.content.replace("### Adding a note counts it\n", "")],
      ["adds a second rule", `${fresh.content}### Another rule\n\n\`\`\`quint\npure val w = 1\n\`\`\`\n`],
      ["leaves a code fence open", `${fresh.content}\`\`\`quint\npure val v = 1\n`],
    ];
    for (const [label, content] of reshape) {
      const refused = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, fresh.base, content);
      assert(refused.status === 400 && readFileSync(file).equals(written), `rule text that ${label} was not refused with 400: ${refused.status} ${JSON.stringify(refused.body)}`);
    }
    // A heading inside a fence is text, not structure.
    const fencedEdit = `${fresh.content.trimEnd()}\n\nAn example:\n\n\`\`\`md\n## Not a story\n\`\`\`\n\n`;
    const fencedSave = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, fresh.base, fencedEdit);
    assert(fencedSave.status === 200, `a ## line inside a fence was refused: ${JSON.stringify(fencedSave.body)}`);

    // An edit that would not parse is refused with the parser's message.
    const current = (await ruleSourceAt(repo, "spec/notes.md", ADD_RULE)).body as Body;
    const beforeParse = readFileSync(file);
    const unparsable = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, current.base, "### Adding a note counts it\n\nNo model any more.\n\n");
    const message = String((unparsable.body as Body).message);
    assert(unparsable.status === 400 && message.includes("needs a ```quint block") && Array.isArray((unparsable.body as Body).issues) && readFileSync(file).equals(beforeParse), `an unparsable rule was not refused with the parser's message: ${unparsable.status} ${message}`);
    const reserved = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, current.base, current.content.replace("pure def add(", "pure def init("));
    assert(reserved.status === 400 && String((reserved.body as Body).message).includes("reserved identifier"), `a reserved name was not refused: ${JSON.stringify(reserved.body)}`);

    // A rule in the middle keeps its line break, so the next heading stays a heading.
    const noBreak = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, current.base, current.content.trimEnd());
    const afterNoBreak = readFileSync(file, "utf8");
    assert(noBreak.status === 200 && afterNoBreak.includes("```\n## Story: Reading notes") && parseLiterateSpec(afterNoBreak, "spec/notes.md").ok, "a rule saved without a final line break joined the next heading");
    // Renaming the heading is allowed, and the reply names the new key.
    const renamed = (await ruleSourceAt(repo, "spec/notes.md", ADD_RULE)).body as Body;
    const rename = await saveRuleAt(repo, "spec/notes.md", ADD_RULE, renamed.base, renamed.content.replace("### Adding a note counts it", "### Adding a note counts it once"));
    assert(rename.status === 200 && (rename.body as Body).rule === `${ADD_RULE} once`, `a renamed rule did not report its new key: ${JSON.stringify(rename.body)}`);

    // CRLF files keep CRLF, inside the section and out.
    const crlfText = NOTES_SPEC.replaceAll("\n", "\r\n");
    writeRel(repo, "spec/crlf.md", crlfText);
    const crlfFile = join(repo, "spec", "crlf.md");
    const crlfSource = (await ruleSourceAt(repo, "spec/crlf.md", ADD_RULE)).body as Body;
    assert(crlfSource.eol === "crlf" && !String(crlfSource.content).includes("\r") && crlfSource.base === sectionHash(sectionText(crlfText, ADD_RULE) ?? ""), "a CRLF rule was not shown with LF line ends and the raw hash");
    const crlfSave = await saveRuleAt(repo, "spec/crlf.md", ADD_RULE, crlfSource.base, String(crlfSource.content).replace("by one", "by one\nand never by two"));
    const crlfAfter = readFileSync(crlfFile, "utf8");
    const crlfStart = crlfText.indexOf("### Adding");
    const crlfEnd = crlfText.indexOf("## Story: Reading");
    assert(crlfSave.status === 200 && crlfAfter.includes("by one\r\nand never by two.\r\n") && !/[^\r]\n/u.test(crlfAfter), "a save into a CRLF file wrote bare LF line ends");
    assert(crlfAfter.startsWith(crlfText.slice(0, crlfStart)) && crlfAfter.endsWith(crlfText.slice(crlfEnd)), "a save into a CRLF file changed bytes outside the rule");

    // Only the repo's literate spec files can be named, and only valid UTF-8 is rewritten.
    writeRel(repo, "README.md", "# Readme\n");
    for (const name of ["spec/../README.md", "README.md", "spec/missing.md", "/etc/hosts", "spec/lock.json", 42]) {
      const refused = await saveRuleAt(repo, name, ADD_RULE, current.base, current.content);
      assert(refused.status === 404, `saving into ${String(name)} answered ${refused.status}`);
    }
    writeRel(repo, "spec/latin.md", Buffer.concat([Buffer.from(NOTES_SPEC), Buffer.from([0xe9, 0x0a])]));
    const latin = (await ruleSourceAt(repo, "spec/latin.md", ADD_RULE));
    assert(latin.status === 400 && String((latin.body as Body).message).includes("UTF-8"), `a file that is not UTF-8 was offered for editing: ${latin.status}`);

    // A parse issue elsewhere in the file does not block a valid edit; a new one does.
    writeRel(repo, "spec/draft.md", NOTES_SPEC.replace("```quint\npure def sometimesSome(s: State): bool = s.count > 0\n```\n", "To be modelled.\n"));
    const draft = (await ruleSourceAt(repo, "spec/draft.md", ADD_RULE)).body as Body;
    const draftSave = await saveRuleAt(repo, "spec/draft.md", ADD_RULE, draft.base, String(draft.content).replace("by one", "by one, always"));
    assert(draftSave.status === 200, `an issue in another rule blocked a valid edit: ${JSON.stringify(draftSave.body)}`);

    // The pure function, directly: the base is checked before the text.
    const direct = replaceRuleSection(NOTES_SPEC, ADD_RULE, "0".repeat(64), addSection);
    assert(!direct.ok && direct.status === 409, "replaceRuleSection accepted a wrong base");
    const same = replaceRuleSection(NOTES_SPEC, ADD_RULE, sectionHash(addSection), addSection);
    assert(same.ok && same.text === NOTES_SPEC, "saving the loaded text unchanged changed the file");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}
