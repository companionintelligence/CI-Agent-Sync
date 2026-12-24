import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

// A restore only adds keys to a configuration file, and rules to its lists. These edits add them
// to the file as it is written, so its comments and layout stay. They work on the text, so the
// caller reads the result back and keeps it only when it holds exactly what the restore meant to
// write.

type Table = Record<string, unknown>;
// With no key, the value goes on the end of the list at that place.
type Addition = { at: string[]; key?: string; value: unknown };

export function addToText(text: string, existing: Table, merged: Table, format: "toml" | "json"): string | undefined {
  try {
    const added = additions(existing, merged);
    return format === "toml" ? addToToml(text, added) : addToJson(text, added);
  } catch {
    return undefined;
  }
}

function isTable(value: unknown): value is Table {
  const proto = value !== null && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  return proto === Object.prototype || proto === null;
}

function additions(existing: Table, merged: Table, at: string[] = []): Addition[] {
  return Object.entries(merged).flatMap(([key, value]): Addition[] => {
    if (!Object.hasOwn(existing, key)) return [{ at, key, value }];
    const old = existing[key];
    if (Array.isArray(old) && Array.isArray(value)) return value.slice(old.length).map((item) => ({ at: [...at, key], value: item }));
    return isTable(old) && isTable(value) ? additions(old, value, [...at, key]) : [];
  });
}

function nest(path: string[], value: unknown): Table {
  return path.reduceRight((inner, key) => ({ [key]: inner }), value) as Table;
}

/** The table a `[a.b]` header line names, or undefined for any other line. */
function headerPath(line: string): string[] | undefined {
  if (!/^\s*\[(?!\[)/.test(line)) return undefined;
  try {
    let value: unknown = parseToml(line);
    const path: string[] = [];
    while (isTable(value) && Object.keys(value).length === 1) {
      const [key] = Object.keys(value);
      path.push(key);
      value = value[key];
    }
    return path.length && isTable(value) && !Object.keys(value).length ? path : undefined;
  } catch {
    return undefined;
  }
}

/** Whether each line starts outside every multi-line string and array, where a table header can be. */
function outsideValues(lines: string[]): boolean[] {
  let quote = "";
  let depth = 0;
  return lines.map((line) => {
    const outside = !quote && depth === 0;
    for (const [token] of line.matchAll(/\\.|"""|'''|"(?:[^"\\]|\\.)*"|'[^']*'|#.*|[[\]{}]/g)) {
      if (quote) { if (token === quote) quote = ""; }
      else if (token === '"""' || token === "'''") quote = token;
      else if (token === "[" || token === "{") depth += 1;
      else if (token === "]" || token === "}") depth -= 1;
    }
    return outside;
  });
}

function addToToml(text: string, added: Addition[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const root: string[] = [];
  const inside = new Map<string, { at: string[]; lines: string[] }>();
  const sections: string[] = [];
  for (const { at, key, value } of added) {
    // Lists in TOML can span lines in many ways, so one that grows is left to a rewrite.
    if (key === undefined) throw new Error("A list cannot be added to here.");
    if (isTable(value) || (Array.isArray(value) && value.length > 0 && value.every(isTable))) {
      sections.push(stringifyToml(nest(at, { [key]: value })).trimEnd());
      continue;
    }
    const line = stringifyToml({ [key]: value }).trimEnd();
    if (!at.length) root.push(line);
    else {
      const id = JSON.stringify(at);
      if (!inside.has(id)) inside.set(id, { at, lines: [] });
      inside.get(id)!.lines.push(line);
    }
  }
  for (const [id, group] of inside) {
    const outside = outsideValues(lines);
    const header = lines.findIndex((line, index) => outside[index] && JSON.stringify(headerPath(line)) === id);
    if (header >= 0) lines.splice(header + 1, 0, ...group.lines);
    // A table with no header of its own, only sub-tables, takes one here.
    else sections.push([stringifyToml(nest(group.at, {})).trimEnd(), ...group.lines].join("\n"));
  }
  if (root.length) {
    // Root keys go before the first table, and before the comment that sits on top of it.
    const outside = outsideValues(lines);
    let position = lines.findIndex((line, index) => outside[index] && (headerPath(line) !== undefined || /^\s*\[\[/.test(line)));
    if (position < 0) position = lines.length;
    else while (position > 0 && lines[position - 1].trimStart().startsWith("#")) position -= 1;
    while (position > 0 && !lines[position - 1].trim()) position -= 1;
    lines.splice(position, 0, ...root);
  }
  let result = lines.join(eol).replace(/\s+$/, "");
  for (const section of sections) result += `${result ? `${eol}${eol}` : ""}${section.replaceAll("\n", eol)}`;
  return `${result}${eol}`;
}

type ObjectEnd = { open: number; close: number; last: number; comma: boolean };

/** For each object and list in a JSON or JSONC text: where it opens and closes, and where its last member ends. */
function objectEnds(text: string): Map<string, ObjectEnd> {
  type Frame = { array: boolean; path: string[]; key?: string; open: number; last: number; comma: boolean };
  const ends = new Map<string, ObjectEnd>();
  const stack: Frame[] = [];
  for (const match of text.matchAll(/\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"/]+/g)) {
    const token = match[0];
    if (/^(?:\s|\/\/|\/\*)/.test(token)) continue;
    const frame = stack.at(-1);
    const end = match.index + token.length;
    if (token === "{" || token === "[") {
      const path = frame ? [...frame.path, frame.array ? "[]" : frame.key ?? ""] : [];
      stack.push({ array: token === "[", path, open: match.index, last: end, comma: false });
    } else if (token === "}" || token === "]") {
      const closed = stack.pop();
      if (closed) ends.set(JSON.stringify(closed.path), { open: closed.open, close: match.index, last: closed.last, comma: closed.comma });
      const parent = stack.at(-1);
      if (parent) Object.assign(parent, { last: end, comma: false });
    } else if (frame) {
      if (token === ",") Object.assign(frame, { key: undefined, comma: true });
      else frame.comma = false;
      if (!frame.array && frame.key === undefined && token.startsWith('"')) frame.key = JSON.parse(token) as string;
      frame.last = end;
    }
  }
  return ends;
}

function addToJson(text: string, added: Addition[]): string | undefined {
  const ends = objectEnds(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
  const groups = new Map<string, Addition[]>();
  for (const item of added) {
    const id = JSON.stringify(item.at);
    groups.set(id, [...(groups.get(id) ?? []), item]);
  }
  const edits: { at: number; insert: string }[] = [];
  for (const [id, group] of groups) {
    const object = ends.get(id);
    if (!object) return undefined;
    const lineStart = text.lastIndexOf("\n", object.close) + 1;
    const before = text.slice(lineStart, object.close);
    const empty = object.last === object.open + 1;
    const separator = !empty && !object.comma ? "," : "";
    const name = (key?: string) => (key === undefined ? "" : `${JSON.stringify(key)}: `);
    const member = (indent: string, { key, value }: Addition) =>
      `${indent}${name(key)}${JSON.stringify(value, null, unit).replaceAll("\n", `${eol}${indent}`)}`;
    if (before.trim()) {
      // The closing bracket shares its line, so the new members join that line.
      edits.push({ at: object.last, insert: `${separator} ${group.map(({ key, value }) => `${name(key)}${JSON.stringify(value)}`).join(", ")}` });
      continue;
    }
    const indent = `${before}${unit}`;
    if (separator) edits.push({ at: object.last, insert: separator });
    edits.push({ at: lineStart, insert: `${group.map((item) => member(indent, item)).join(`,${eol}`)}${eol}` });
  }
  return edits.sort((a, b) => b.at - a.at).reduce((result, edit) => `${result.slice(0, edit.at)}${edit.insert}${result.slice(edit.at)}`, text);
}
