// Sections of a literate spec's Markdown, found the way `parseLiterateSpec` reads the file:
// headings inside a code fence do not count, `## ` starts a story and `### ` under a story
// starts a rule. A rule's section runs from its heading line up to the line before the next
// `###` or `##` heading, or the end of the file; a story's own section stops at its first
// rule. The rule editor and the review diff both cut text this way, so what a person edits
// or reviews is exactly what the ledger fingerprints.

import { createHash } from "node:crypto";

export type SpecSection = {
  readonly kind: "document" | "story" | "rule";
  /** `@document`, `## <story>` or `<story> / <rule>`: the keys spec/lock.json uses. */
  readonly key: string;
  readonly story?: string;
  /** Offsets into the text: the first character of the heading line, and just past the
   * line break that ends the section (or the end of the text). */
  readonly start: number;
  readonly end: number;
  /** 1-based line of the heading; 1 for the document head. */
  readonly line: number;
};

type Line = { readonly text: string; readonly start: number };

function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  const breaks = /\r?\n/gu;
  let start = 0;
  for (let match = breaks.exec(text); match; match = breaks.exec(text)) {
    lines.push({ text: text.slice(start, match.index), start });
    start = match.index + match[0].length;
  }
  lines.push({ text: text.slice(start), start });
  return lines;
}

type Heading = { readonly kind: "story" | "rule"; readonly title: string; readonly story: string; readonly start: number; readonly line: number };

/** The story and rule headings outside code fences, and whether a fence is still open at the end. */
function scanHeadings(text: string): { headings: Heading[]; openFence: boolean } {
  const headings: Heading[] = [];
  let fence: RegExp | undefined;
  let story: string | undefined;
  linesOf(text).forEach((line, index) => {
    if (fence) {
      if (fence.test(line.text)) fence = undefined;
      return;
    }
    const open = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line.text);
    if (open) {
      fence = new RegExp(`^\\s*${open[1][0] === "`" ? "`" : "~"}{${open[1].length},}\\s*$`, "u");
      return;
    }
    if (line.text.startsWith("## ")) {
      story = line.text.slice(3).trim();
      headings.push({ kind: "story", title: story, story, start: line.start, line: index + 1 });
    } else if (line.text.startsWith("### ") && story !== undefined) {
      headings.push({ kind: "rule", title: line.text.slice(4).trim(), story, start: line.start, line: index + 1 });
    }
  });
  return { headings, openFence: fence !== undefined };
}

/** The document head, then each story's own text and each rule, in file order. */
export function specSections(text: string): SpecSection[] {
  const { headings } = scanHeadings(text);
  const sections: SpecSection[] = [{ kind: "document", key: "@document", start: 0, end: headings[0]?.start ?? text.length, line: 1 }];
  headings.forEach((heading, index) => {
    const end = headings[index + 1]?.start ?? text.length;
    sections.push(heading.kind === "story"
      ? { kind: "story", key: `## ${heading.title}`, story: heading.story, start: heading.start, end, line: heading.line }
      : { kind: "rule", key: `${heading.story} / ${heading.title}`, story: heading.story, start: heading.start, end, line: heading.line });
  });
  return sections;
}

/** The text of the section with this key, or undefined (the first one when keys repeat). */
export function sectionText(text: string, key: string): string | undefined {
  const section = specSections(text).find((item) => item.key === key);
  return section ? text.slice(section.start, section.end) : undefined;
}

export function sectionHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The line break a file mostly uses. */
export function lineEnding(text: string): "\r\n" | "\n" {
  const crlf = text.match(/\r\n/gu)?.length ?? 0;
  const lf = (text.match(/\n/gu)?.length ?? 0) - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

/** The lines a `//@` contract fingerprint covers: each contract line and the declaration after it. */
export function contractLines(content: string): string {
  const lines = content.split(/\r?\n/u);
  const relevant: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].trim().startsWith("//@")) continue;
    relevant.push(lines[index]);
    for (let next = index + 1; next < lines.length; next += 1) {
      const trimmed = lines[next].trim();
      if (!trimmed || trimmed.startsWith("//")) continue;
      relevant.push(lines[next]);
      break;
    }
  }
  return relevant.join("\n");
}

export type RuleEdit =
  | { readonly ok: true; readonly text: string; readonly key: string; readonly section: string }
  | { readonly ok: false; readonly status: 400 | 409; readonly message: string };

function counts(sections: ReadonlyArray<SpecSection>): { stories: number; rules: number } {
  return { stories: sections.filter((item) => item.kind === "story").length, rules: sections.filter((item) => item.kind === "rule").length };
}

/**
 * Replace one rule's section. `base` is the hash of the section text the editor loaded; a
 * different hash now means someone changed the rule since (409). The new text must keep the
 * file's structure: it starts with the rule's `###` heading, adds no `##` or `###` heading,
 * and closes every code fence it opens (400). Bytes outside the section are kept as they
 * are, and the new section uses the file's line endings.
 */
export function replaceRuleSection(text: string, key: string, base: string, content: string): RuleEdit {
  const sections = specSections(text);
  const matches = sections.filter((item) => item.kind === "rule" && item.key === key);
  if (matches.length === 0) return { ok: false, status: 409, message: `The rule "${key}" is no longer in the file: it was renamed or removed since the editor opened. Reload the spec.` };
  if (matches.length > 1) return { ok: false, status: 409, message: `Two rules are keyed "${key}"; rename one in the Source lens first.` };
  const rule = matches[0];
  const current = text.slice(rule.start, rule.end);
  if (sectionHash(current) !== base) return { ok: false, status: 409, message: "The rule changed in the file since the editor opened it. Reload the rule to see the new text." };

  const normalized = content.replace(/\r\n?/gu, "\n");
  const first = normalized.split("\n", 1)[0];
  const level = /^(#+)(?:\s|$)/u.exec(first)?.[1].length;
  if (level !== undefined && level !== 3) return { ok: false, status: 400, message: `The rule heading must stay at level ### (the new text starts with ${"#".repeat(level)}).` };
  if (!first.startsWith("### ") || first.slice(4).trim() === "") return { ok: false, status: 400, message: "Start the rule with its ### heading." };
  if (scanHeadings(normalized).openFence) return { ok: false, status: 400, message: "A code fence in the rule is not closed, so it would swallow the rest of the file." };

  const eol = lineEnding(current.includes("\n") ? current : text);
  let section = normalized.split("\n").join(eol);
  if (/\r?\n$/u.test(current) && !section.endsWith("\n")) section += eol;
  const next = text.slice(0, rule.start) + section + text.slice(rule.end);

  const before = counts(sections);
  const after = specSections(next);
  const now = counts(after);
  if (now.stories !== before.stories) return { ok: false, status: 400, message: "The rule text adds a ## heading. Change stories in the Source lens." };
  if (now.rules !== before.rules) return { ok: false, status: 400, message: "The rule text adds another ### heading. Add rules in the Source lens." };
  const index = sections.indexOf(rule);
  const edited = after[index];
  // Every other section keeps its key and place; only the edited rule may be renamed.
  const reshaped = after.some((item, at) => at !== index && item.key !== sections[at].key) || edited.kind !== "rule" || edited.story !== rule.story;
  if (reshaped) return { ok: false, status: 400, message: "The rule text changes the spec's other headings. Make structural changes in the Source lens." };
  return { ok: true, text: next, key: edited.key, section };
}
