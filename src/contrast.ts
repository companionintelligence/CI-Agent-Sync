// WCAG 2.x AA contrast gate for the CI-Common tokens. integrations/contrast-pairs.yaml names
// the foreground and background pairs the console and the setup wizard paint; each is
// evaluated in the light and the dark theme from the vendored tokens.css, so a token change
// that drops a pair below AA fails `agentctl check`, and so does a token the gate cannot read
// where a pair needs it. The gate also flags colour literals in the two stylesheets: outside
// the token definitions on <html>, every colour comes from a token.

import { isAbsolute, join } from "node:path";
import { ROOT, parseArgs, readText, readYaml, safeChildPath } from "./core.ts";

export type Theme = "light" | "dark";
export const THEMES: readonly Theme[] = ["light", "dark"];
/** sRGB channels 0 to 255 and alpha 0 to 1, unrounded. */
export type Rgba = { r: number; g: number; b: number; a: number };
export type PairKind = "text" | "large-text" | "ui";
/** WCAG 2.x AA: 1.4.3 for text (3:1 for large text) and 1.4.11 for UI components and graphics. */
export const MINIMUM: Record<PairKind, number> = { text: 4.5, "large-text": 3, ui: 3 };
export const PAIRS_FILE = "integrations/contrast-pairs.yaml";

export type ContrastCheck = { id: string; status: "ok" | "warn" | "error"; detail: string };

export class ColourError extends Error {}

// ---- CSS reading ----------------------------------------------------------------------------

/** `at` is the offset of the rule's `{`; `parents` are the preludes of the at-rules or rules around it. */
type CssRule = { prelude: string; body: string; offset: number; at: number; parents: string[] };
type CssDeclaration = { name: string; value: string; offset: number; important: boolean };

/** Comments become spaces, newlines kept, so offsets and line numbers still match the file. */
function blankComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\n]/gu, " "));
}

function skipString(css: string, start: number): number {
  const quote = css[start];
  for (let index = start + 1; index < css.length; index += 1) {
    if (css[index] === "\\") index += 1;
    else if (css[index] === quote || css[index] === "\n") return index;
  }
  return css.length;
}

/** Every rule with its prelude and body, including the rules inside an at-rule or another rule. */
function cssRules(css: string): CssRule[] {
  const rules: CssRule[] = [];
  const open: { prelude: string; at: number }[] = [];
  let preludeStart = 0;
  for (let index = 0; index < css.length; index += 1) {
    const char = css[index];
    if (char === "\"" || char === "'") index = skipString(css, index);
    else if (char === "{") {
      open.push({ prelude: css.slice(preludeStart, index).trim(), at: index });
      preludeStart = index + 1;
    } else if (char === "}") {
      const rule = open.pop();
      if (rule) rules.push({ prelude: rule.prelude, body: css.slice(rule.at + 1, index), offset: rule.at + 1, at: rule.at, parents: open.map((item) => item.prelude) });
      preludeStart = index + 1;
    } else if (char === ";") preludeStart = index + 1;
  }
  return rules;
}

/**
 * A rule body without the rules nested in it (an at-rule's, or CSS nesting), so only the
 * rule's own declarations remain. The length stays the same, so offsets still match.
 */
function ownBody(body: string): string {
  const blankText = (text: string) => text.replace(/[^\n]/gu, " ");
  let out = "";
  let depth = 0;
  // Where the current statement starts in `out`, so a nested rule's prelude goes with it.
  let statement = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\"" || char === "'") {
      const end = Math.min(skipString(body, index), body.length - 1);
      const text = body.slice(index, end + 1);
      out += depth === 0 ? text : blankText(text);
      index = end;
    } else if (char === "{") {
      if (depth === 0) out = out.slice(0, statement) + blankText(out.slice(statement));
      out += " ";
      depth += 1;
    } else if (char === "}") {
      out += " ";
      depth = Math.max(0, depth - 1);
      if (depth === 0) statement = out.length;
    } else {
      out += depth === 0 || char === "\n" ? char : " ";
      if (depth === 0 && char === ";") statement = out.length;
    }
  }
  return out;
}

function selectorList(prelude: string): string[] {
  return prelude.split(",").map((selector) => selector.trim().replace(/\s+/gu, " ").toLowerCase());
}

/** Where a rule sits, as `@media (...) { :root }` for one inside an at-rule. */
function ruleContext(rule: CssRule): string {
  return [...rule.parents, rule.prelude].join(" { ") + " }".repeat(rule.parents.length);
}

/** The declarations of a rule body that holds no nested rule; values may span lines. */
function cssDeclarations(body: string, offset: number): CssDeclaration[] {
  const declarations: CssDeclaration[] = [];
  let start = 0;
  let depth = 0;
  const flush = (end: number) => {
    const text = body.slice(start, end);
    const colon = text.indexOf(":");
    const lead = text.length - text.trimStart().length;
    if (colon > 0) {
      const raw = text.slice(colon + 1).trim();
      const important = /!\s*important$/iu.test(raw);
      declarations.push({ name: text.slice(0, colon).trim(), value: raw.replace(/!\s*important$/iu, "").trim(), offset: offset + start + lead, important });
    }
    start = end + 1;
  };
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "\"" || char === "'") index = skipString(body, index);
    else if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (char === ";" && depth === 0) flush(index);
  }
  flush(body.length);
  return declarations;
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < text.length; index += 1) if (text[index] === "\n") line += 1;
  return line;
}

// ---- token sheets ---------------------------------------------------------------------------

export type TokenSource = { file: string; text: string };
export type TokenDeclaration = { value: string; file: string; line: number };
export type TokenSheet = Record<Theme, Map<string, TokenDeclaration>>;

/**
 * The selectors that set custom properties on <html>, with the themes they apply in and their
 * specificity. tokens.css writes the dark set as `.dark`; the console and the wizard write
 * `:root.dark`. Rules inside an at-rule (the responsive grid tokens in an @media block) are
 * not read; tokenProblems() fails the gate when such a rule sets a colour a pair uses.
 */
const HTML_SELECTORS: Record<string, { themes: readonly Theme[]; specificity: number }> = {
  ":root": { themes: THEMES, specificity: 10 },
  html: { themes: THEMES, specificity: 1 },
  ".dark": { themes: ["dark"], specificity: 10 },
  ":root.dark": { themes: ["dark"], specificity: 20 },
  "html.dark": { themes: ["dark"], specificity: 11 },
};

function htmlSelector(selector: string): { themes: readonly Theme[]; specificity: number } | undefined {
  return Object.hasOwn(HTML_SELECTORS, selector) ? HTML_SELECTORS[selector] : undefined;
}

/** A top-level rule whose every selector is <html>'s: the token definitions the sheet reads. */
function definesTokens(rule: CssRule): boolean {
  return rule.parents.length === 0 && selectorList(rule.prelude).every((selector) => htmlSelector(selector) !== undefined);
}

/**
 * Custom properties per theme, resolved the way the cascade resolves them on <html>:
 * `!important` first, then the higher specificity, then the later declaration, with later
 * sources after earlier ones.
 */
export function readTokenSheet(sources: ReadonlyArray<TokenSource>): TokenSheet {
  type Candidate = TokenDeclaration & { rank: number[] };
  const best: Record<Theme, Map<string, Candidate>> = { light: new Map(), dark: new Map() };
  let order = 0;
  for (const source of sources) {
    const css = blankComments(source.text);
    for (const rule of cssRules(css)) {
      if (rule.parents.length > 0) continue;
      const selectors = selectorList(rule.prelude);
      for (const declaration of cssDeclarations(ownBody(rule.body), rule.offset)) {
        if (!declaration.name.startsWith("--")) continue;
        order += 1;
        for (const theme of THEMES) {
          const specificity = Math.max(-1, ...selectors.map((selector) => (htmlSelector(selector)?.themes.includes(theme) ? htmlSelector(selector)!.specificity : -1)));
          if (specificity < 0) continue;
          const rank = [declaration.important ? 1 : 0, specificity, order];
          const current = best[theme].get(declaration.name);
          if (current && compareRank(current.rank, rank) > 0) continue;
          best[theme].set(declaration.name, { value: declaration.value, file: source.file, line: lineAt(css, declaration.offset), rank });
        }
      }
    }
  }
  const strip = (map: Map<string, Candidate>) => new Map([...map].map(([name, { value, file, line }]) => [name, { value, file, line }]));
  return { light: strip(best.light), dark: strip(best.dark) };
}

function compareRank(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < a.length; index += 1) if (a[index] !== b[index]) return a[index] - b[index];
  return 0;
}

/** A custom property that a token source sets where the sheet does not read it. */
type UnreadDeclaration = { file: string; line: number; context: string; name: string; onHtml: boolean };

/**
 * What the sheet leaves out: custom properties set inside an at-rule or under a selector that
 * is not <html>'s (`onHtml` when the same rule also names <html>, so the sheet holds the same
 * declaration), and how many declarations apply to the dark theme alone.
 */
function tokenCoverage(sources: ReadonlyArray<TokenSource>): { unread: UnreadDeclaration[]; darkOnly: number } {
  const unread: UnreadDeclaration[] = [];
  let darkOnly = 0;
  for (const source of sources) {
    const css = blankComments(source.text);
    for (const rule of cssRules(css)) {
      const names = cssDeclarations(ownBody(rule.body), rule.offset).map((declaration) => declaration.name).filter((name) => name.startsWith("--"));
      if (!names.length) continue;
      const html = rule.parents.length === 0 ? selectorList(rule.prelude).map(htmlSelector) : [];
      if (html.some((entry) => entry !== undefined && !entry.themes.includes("light"))) darkOnly += names.length;
      if (definesTokens(rule)) continue;
      const onHtml = html.some((entry) => entry !== undefined);
      for (const name of names) unread.push({ file: source.file, line: lineAt(css, rule.at), context: ruleContext(rule), name, onHtml });
    }
  }
  return { unread, darkOnly };
}

/** Index of the parenthesis that closes the one at `open`. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")" && --depth === 0) return index;
  }
  throw new ColourError(`unbalanced parentheses in "${text}"`);
}

/** Split on a separator that is not inside parentheses. */
function topLevelSplit(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")") depth -= 1;
    else if (text[index] === separator && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** Replace every var() with its value in the theme, following chains and fallbacks. */
export function substituteVars(sheet: TokenSheet, theme: Theme, text: string, chain: readonly string[] = []): string {
  let out = "";
  let index = 0;
  for (;;) {
    const found = text.slice(index).search(/var\(/iu);
    if (found < 0) return out + text.slice(index);
    const start = index + found;
    const open = start + 3;
    const close = closingParen(text, open);
    const [name, ...rest] = topLevelSplit(text.slice(open + 1, close), ",");
    if (!/^--[\w-]+$/u.test(name)) throw new ColourError(`var(${name}) does not name a custom property`);
    if (chain.includes(name)) throw new ColourError(`var() cycle: ${[...chain, name].join(" -> ")}`);
    const declared = sheet[theme].get(name);
    let value: string;
    if (declared) value = substituteVars(sheet, theme, declared.value, [...chain, name]);
    else if (rest.length) value = substituteVars(sheet, theme, rest.join(","), chain);
    else throw new ColourError(`${name} is not defined in the ${theme} theme`);
    out += text.slice(index, start) + value;
    index = close + 1;
  }
}

// ---- colours --------------------------------------------------------------------------------

const KEYWORDS: Record<string, Rgba> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  black: { r: 0, g: 0, b: 0, a: 1 },
};

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * Floating point leaves an opaque mix such as `#0272ad 7.7%, #f0f9f5 92.3%` at an alpha of
 * 0.9999999999999999, so alpha within this of 0 or 1 is that value.
 */
const ALPHA_EPSILON = 1e-9;

function snapAlpha(alpha: number): number {
  if (alpha > 1 - ALPHA_EPSILON) return 1;
  if (alpha < ALPHA_EPSILON) return 0;
  return alpha;
}

function numberIn(token: string, context: string): number {
  if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?%?$/iu.test(token)) throw new ColourError(`"${token}" is not a number in ${context}`);
  return Number.parseFloat(token);
}

/** A channel or an alpha: a plain number is on the given scale, a percentage of it. */
function component(token: string, scale: number, context: string): number {
  const value = numberIn(token, context);
  return token.endsWith("%") ? (value / 100) * scale : value;
}

/** rgb() and hsl() arguments in the comma or the space syntax, alpha optional. */
function colourArguments(args: string, context: string): string[] {
  const commas = topLevelSplit(args, ",");
  if (commas.length > 1) return commas;
  const [channels, alpha, extra] = args.split("/").map((part) => part.trim());
  if (extra !== undefined) throw new ColourError(`too many "/" in ${context}`);
  const parts = channels.split(/\s+/u).filter(Boolean);
  return alpha === undefined ? parts : [...parts, alpha];
}

function hslToRgb(hue: number, saturation: number, lightness: number): [number, number, number] {
  const h = (((hue % 360) + 360) % 360) / 360;
  const s = clamp(saturation, 0, 1);
  const l = clamp(lightness, 0, 1);
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t: number) => {
    const x = ((t % 1) + 1) % 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [channel(h + 1 / 3) * 255, channel(h) * 255, channel(h - 1 / 3) * 255];
}

/** One color-mix() argument: a colour and an optional percentage, before or after it. */
function mixArgument(item: string): { colour: Rgba; weight?: number } {
  // Only a percentage outside parentheses weighs the colour; rgb(10% 20% 30%) holds its own.
  const words: string[] = [];
  let depth = 0;
  let word = "";
  for (const char of item) {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (depth === 0 && /\s/u.test(char)) { if (word) words.push(word); word = ""; }
    else word += char;
  }
  if (word) words.push(word);
  const percents = words.filter((part) => /^[+-]?(\d+\.?\d*|\.\d+)%$/u.test(part));
  if (percents.length > 1) throw new ColourError(`color-mix() argument "${item}" has more than one percentage`);
  const colour = words.filter((part) => !percents.includes(part)).join(" ");
  return { colour: parseColour(colour), weight: percents.length ? Number.parseFloat(percents[0]) / 100 : undefined };
}

/** color-mix() in srgb, with premultiplied alpha and the CSS Color 5 percentage rules. */
function colorMix(args: string): Rgba {
  const [space, ...colours] = topLevelSplit(args, ",");
  if (space.replace(/\s+/gu, " ").toLowerCase() !== "in srgb") throw new ColourError(`color-mix(${space}, ...) is not supported; the gate mixes in srgb only`);
  if (colours.length !== 2) throw new ColourError(`color-mix() takes two colours, got ${colours.length}`);
  const parsed = colours.map(mixArgument);
  const [given1, given2] = parsed.map((item) => item.weight);
  const w1 = given1 ?? (given2 === undefined ? 0.5 : 1 - given2);
  const w2 = given2 ?? 1 - w1;
  const sum = w1 + w2;
  if (w1 < 0 || w2 < 0 || sum <= 0) throw new ColourError("color-mix() percentages must not be negative or both zero");
  const [p, q] = [w1 / sum, w2 / sum];
  const [a, b] = parsed.map((item) => item.colour);
  const alpha = a.a * p + b.a * q;
  if (snapAlpha(alpha) === 0) return { ...KEYWORDS.transparent };
  const mix = (x: number, y: number) => (x * a.a * p + y * b.a * q) / alpha;
  // Percentages that sum to less than 100% make the result that much more transparent.
  return { r: mix(a.r, b.r), g: mix(a.g, b.g), b: mix(a.b, b.b), a: snapAlpha(alpha * Math.min(1, sum)) };
}

/**
 * One colour from var-free CSS: #rgb, #rgba, #rrggbb, #rrggbbaa, rgb()/rgba() and
 * hsl()/hsla() in either syntax, color-mix() in srgb, and transparent, white and black. Any
 * other syntax is an error that names it, never a guess.
 */
export function parseColour(input: string): Rgba {
  const text = input.trim();
  const lower = text.toLowerCase();
  if (lower in KEYWORDS) return { ...KEYWORDS[lower] };
  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.exec(text);
  if (hexMatch) {
    const digits = hexMatch[1].length <= 4 ? [...hexMatch[1]].map((digit) => digit + digit).join("") : hexMatch[1];
    const byte = (index: number) => Number.parseInt(digits.slice(index * 2, index * 2 + 2), 16);
    return { r: byte(0), g: byte(1), b: byte(2), a: digits.length === 8 ? byte(3) / 255 : 1 };
  }
  if (text.startsWith("#")) throw new ColourError(`"${text}" is not a hex colour`);
  const call = /^([a-z-]+)\(/iu.exec(text);
  if (!call) throw new ColourError(`unsupported colour syntax "${text}"`);
  const name = call[1].toLowerCase();
  if (name.endsWith("-gradient")) throw new ColourError(`${name}() is a gradient, not one colour`);
  const close = closingParen(text, call[0].length - 1);
  if (close !== text.length - 1) throw new ColourError(`"${text}" is more than one colour`);
  const args = text.slice(call[0].length, close).trim();
  const context = `${name}()`;
  if (name === "rgb" || name === "rgba") {
    const parts = colourArguments(args, context);
    if (parts.length < 3 || parts.length > 4) throw new ColourError(`${context} takes three channels and an optional alpha: "${text}"`);
    const [r, g, b] = parts.slice(0, 3).map((part) => clamp(component(part, 255, context), 0, 255));
    return { r, g, b, a: parts[3] === undefined ? 1 : clamp(component(parts[3], 1, context), 0, 1) };
  }
  if (name === "hsl" || name === "hsla") {
    const parts = colourArguments(args, context);
    if (parts.length < 3 || parts.length > 4) throw new ColourError(`${context} takes hue, saturation, lightness and an optional alpha: "${text}"`);
    // Saturation and lightness are percentages; the space syntax may drop the % sign.
    const [r, g, b] = hslToRgb(numberIn(parts[0].replace(/deg$/iu, ""), context), numberIn(parts[1], context) / 100, numberIn(parts[2], context) / 100);
    return { r, g, b, a: parts[3] === undefined ? 1 : clamp(component(parts[3], 1, context), 0, 1) };
  }
  if (name === "color-mix") return colorMix(args);
  throw new ColourError(`unsupported colour function ${name}() in "${text}"`);
}

/** Paint `top` over `bottom` the way a browser composites sRGB colours. */
export function composite(top: Rgba, bottom: Rgba): Rgba {
  const a = top.a + bottom.a * (1 - top.a);
  if (snapAlpha(a) === 0) return { ...KEYWORDS.transparent };
  const mix = (x: number, y: number) => (x * top.a + y * bottom.a * (1 - top.a)) / a;
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: snapAlpha(a) };
}

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance of an opaque sRGB colour. */
export function relativeLuminance(colour: Rgba): number {
  return 0.2126 * linear(colour.r) + 0.7152 * linear(colour.g) + 0.0722 * linear(colour.b);
}

/** WCAG 2.x contrast ratio, 1 to 21. */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const [high, low] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

export function hex(colour: Rgba): string {
  const byte = (value: number) => Math.round(clamp(value, 0, 255)).toString(16).padStart(2, "0");
  const alpha = Math.round(clamp(colour.a, 0, 1) * 255);
  return `#${byte(colour.r)}${byte(colour.g)}${byte(colour.b)}${alpha === 255 ? "" : byte(alpha)}`;
}

/** Truncated, never rounded up: WCAG treats 4.499:1 as below 4.5:1. */
export function formatRatio(ratio: number): string {
  return `${(Math.floor(ratio * 100) / 100).toFixed(2)}:1`;
}

/** A token name (`--card`) or any CSS colour expression, evaluated in one theme. */
export function evaluateColour(sheet: TokenSheet, theme: Theme, expression: string): Rgba {
  const trimmed = expression.trim();
  return parseColour(substituteVars(sheet, theme, /^--[\w-]+$/u.test(trimmed) ? `var(${trimmed})` : trimmed));
}

// ---- pairs ----------------------------------------------------------------------------------

export type PairSpec = {
  id: string;
  role: string;
  kind: PairKind;
  fg: string;
  /** One colour, or layers from the top down that end on an opaque surface. */
  bg: string | string[];
  /** Custom properties the painted element sets, such as `--tone` on `.tone-error`. */
  set?: Record<string, string>;
  exception?: { themes: Theme[]; reason: string };
};

export type PairResult = {
  id: string;
  role: string;
  kind: PairKind;
  theme: Theme;
  status: "ok" | "warn" | "error";
  fg: string;
  bg: string;
  fgColour?: string;
  bgColour?: string;
  ratio?: number;
  minimum: number;
  detail: string;
};

/** The `pairs` list of the pairs file, with every malformed entry reported at its index. */
export function readPairs(raw: unknown): { pairs: PairSpec[]; problems: string[] } {
  const list = (raw as { pairs?: unknown } | null)?.pairs;
  if (!Array.isArray(list) || list.length === 0) return { pairs: [], problems: ["pairs must be a non-empty list"] };
  const problems: string[] = [];
  const seen = new Set<string>();
  const pairs: PairSpec[] = [];
  list.forEach((item: any, index) => {
    const at = `pairs[${index}]${typeof item?.id === "string" ? ` (${item.id})` : ""}`;
    const before = problems.length;
    const bad = (message: string) => problems.push(`${at}: ${message}`);
    if (typeof item?.id !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/u.test(item.id)) bad("id must be kebab case");
    else if (seen.has(item.id)) bad("duplicate id");
    else seen.add(item.id);
    if (typeof item?.role !== "string" || !item.role.trim()) bad("role must say what the pair paints");
    if (!Object.hasOwn(MINIMUM, String(item?.kind))) bad(`kind must be one of ${Object.keys(MINIMUM).join(", ")}`);
    if (typeof item?.fg !== "string" || !item.fg.trim()) bad("fg must be a token or a CSS colour");
    const layers: unknown[] = Array.isArray(item?.bg) ? item.bg : [item?.bg];
    if (layers.length === 0 || layers.some((layer) => typeof layer !== "string" || !layer.trim())) bad("bg must be a token, a CSS colour or a list of them");
    const set: unknown = item?.set;
    if (set !== undefined && (typeof set !== "object" || set === null || Array.isArray(set) || Object.entries(set).some(([name, value]) => !/^--[\w-]+$/u.test(name) || typeof value !== "string" || !value.trim()))) bad("set must map custom properties to tokens or CSS values");
    const exception = item?.exception;
    if (exception !== undefined) {
      const themes: unknown = exception?.themes;
      if (!Array.isArray(themes) || themes.length === 0 || themes.some((theme) => !THEMES.includes(theme as Theme))) bad("exception.themes must list light, dark or both");
      if (typeof exception?.reason !== "string" || exception.reason.trim().length < 20) bad("exception.reason must say why the pair may stay below AA");
    }
    if (problems.length > before) return;
    pairs.push({
      id: item.id,
      role: item.role.trim(),
      kind: item.kind,
      fg: item.fg.trim(),
      bg: Array.isArray(item.bg) ? item.bg.map((layer: string) => layer.trim()) : item.bg.trim(),
      set: set === undefined ? undefined : Object.fromEntries(Object.entries(set as Record<string, string>).map(([name, value]) => [name, value.trim()])),
      exception: exception === undefined ? undefined : { themes: exception.themes, reason: exception.reason.trim() },
    });
  });
  return { pairs, problems };
}

function describeBackground(bg: string | string[]): string {
  return Array.isArray(bg) ? bg.join(" over ") : bg;
}

/** The sheet as an element sees it after setting some custom properties of its own. */
function withProperties(sheet: TokenSheet, theme: Theme, set: Record<string, string> | undefined): TokenSheet {
  if (!set) return sheet;
  const own = new Map(sheet[theme]);
  for (const [name, value] of Object.entries(set)) own.set(name, { value: /^--[\w-]+$/u.test(value) ? `var(${value})` : value, file: PAIRS_FILE, line: 0 });
  return { ...sheet, [theme]: own };
}

/** One pair in one theme: the ratio of the foreground, composited, on the composited surface. */
export function checkPair(tokens: TokenSheet, pair: PairSpec, theme: Theme): PairResult {
  const minimum = MINIMUM[pair.kind];
  const base = { id: pair.id, role: pair.role, kind: pair.kind, theme, fg: pair.fg, bg: describeBackground(pair.bg), minimum };
  const excepted = pair.exception?.themes.includes(theme) ?? false;
  const sheet = withProperties(tokens, theme, pair.set);
  try {
    const layers = (Array.isArray(pair.bg) ? pair.bg : [pair.bg]).map((layer) => evaluateColour(sheet, theme, layer));
    const surface = layers.reduceRight((below, layer) => composite(layer, below));
    if (surface.a < 1 - ALPHA_EPSILON) throw new ColourError(`the background ${base.bg} is not opaque; list the surface it sits on`);
    const fg = composite(evaluateColour(sheet, theme, pair.fg), surface);
    const ratio = contrastRatio(fg, surface);
    const colours = `${pair.fg} ${hex(fg)} on ${base.bg} ${hex(surface)}`;
    const measured = `${formatRatio(ratio)}, ${pair.kind} needs ${minimum}:1`;
    const result = { ...base, fgColour: hex(fg), bgColour: hex(surface), ratio };
    if (ratio >= minimum && !excepted) return { ...result, status: "ok", detail: `${colours}: ${measured}` };
    if (ratio >= minimum) return { ...result, status: "warn", detail: `${colours}: ${measured}; it passes now, so remove the ${theme} exception` };
    if (excepted) return { ...result, status: "warn", detail: `${colours}: ${measured}; below AA by exception: ${pair.exception!.reason}` };
    return { ...result, status: "error", detail: `${colours}: ${measured}` };
  } catch (error) {
    if (!(error instanceof ColourError)) throw error;
    return { ...base, status: "error", detail: `cannot evaluate: ${error.message}` };
  }
}

/** The custom properties a pair's colours read, followed through var() in both themes. */
function pairDependencies(sheet: TokenSheet, pairs: ReadonlyArray<PairSpec>): Set<string> {
  const names = new Set<string>();
  const pending: string[] = [];
  const add = (name: string) => {
    if (names.has(name)) return;
    names.add(name);
    pending.push(name);
  };
  const references = (value: string) => { for (const match of value.matchAll(/var\(\s*(--[\w-]+)/giu)) add(match[1]); };
  for (const pair of pairs) {
    // The pairs file may name a token bare (--card); a stylesheet value only through var().
    for (const expression of [pair.fg, ...(Array.isArray(pair.bg) ? pair.bg : [pair.bg]), ...Object.values(pair.set ?? {})]) {
      if (/^--[\w-]+$/u.test(expression)) add(expression);
      else references(expression);
    }
  }
  while (pending.length) {
    const name = pending.pop()!;
    for (const theme of THEMES) {
      const declared = sheet[theme].get(name);
      if (declared) references(declared.value);
    }
  }
  return names;
}

/**
 * What the sheet cannot see fails the gate instead of passing it with the wrong colours: a
 * colour a pair uses that a token source sets inside an at-rule (@media
 * (prefers-color-scheme: dark), @layer) or under a selector that is not <html>'s
 * ([data-theme="dark"]), and token sources that set nothing for the dark theme. A property a
 * pair models with `set` may differ per element, and so may one whose rule also names <html>,
 * because the sheet then holds the same declaration.
 */
export function tokenProblems(sources: ReadonlyArray<TokenSource>, sheet: TokenSheet, pairs: ReadonlyArray<PairSpec>): string[] {
  const { unread, darkOnly } = tokenCoverage(sources);
  const problems: string[] = [];
  if (sources.length > 0 && darkOnly === 0) problems.push("the token sources set nothing under .dark, :root.dark or html.dark, so the dark theme would be measured with the light colours");
  const used = pairDependencies(sheet, pairs);
  const scoped = new Set(pairs.flatMap((pair) => Object.keys(pair.set ?? {})));
  const rules = new Map<string, { where: string; context: string; names: string[] }>();
  for (const item of unread) {
    if (!used.has(item.name) || scoped.has(item.name) || item.onHtml) continue;
    const where = `${item.file}:${item.line}`;
    const rule = rules.get(`${where} ${item.context}`) ?? { where, context: item.context, names: [] };
    if (!rule.names.includes(item.name)) rule.names.push(item.name);
    rules.set(`${where} ${item.context}`, rule);
  }
  for (const { where, context, names } of rules.values()) {
    const shown = names.length > 4 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
    problems.push(`${where}: ${context} sets ${shown}, which pairs use, where the gate does not read custom properties: it reads only top-level :root, html, .dark, :root.dark and html.dark rules. Teach src/contrast.ts this selector or at-rule`);
  }
  return problems;
}

// ---- colour literals in stylesheets -------------------------------------------------------

const NAMED_COLOURS = new Set(("aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood " +
  "cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey " +
  "darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey " +
  "darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite " +
  "gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon " +
  "lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue " +
  "lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid " +
  "mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin " +
  "navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff " +
  "peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver " +
  "skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow " +
  "yellowgreen").split(" "));

/**
 * CSS system colours, current and deprecated. Several are also ordinary words (`background`
 * in a transition, `menu` as a system font), so they count only in a property that takes a
 * colour.
 */
const SYSTEM_COLOURS = new Set(("accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext field " +
  "fieldtext graytext highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext activeborder " +
  "activecaption appworkspace background buttonhighlight buttonshadow captiontext inactiveborder inactivecaption " +
  "inactivecaptiontext infobackground infotext menu menutext scrollbar threeddarkshadow threedface threedhighlight " +
  "threedlightshadow threedshadow window windowframe windowtext").split(" "));
const COLOUR_PROPERTY = /^--|color|background|border|outline|shadow|fill|stroke|column-rule|text-decoration|text-emphasis/iu;

export type ColourLiteral = { file: string; line: number; property: string; literal: string };

/**
 * Colour literals outside the token definitions on <html> (custom properties in a top-level
 * :root, html or .dark rule): hex values, colour functions such as rgb() or oklch(), named
 * colours, and system colours such as CanvasText. A literal in a custom property that an
 * element sets for itself is one too. `transparent` and `currentColor` carry no palette value
 * and are allowed, as is anything inside url() or a string.
 */
export function colourLiterals(file: string, text: string): ColourLiteral[] {
  const css = blankComments(text);
  const found: ColourLiteral[] = [];
  for (const rule of cssRules(css)) {
    const tokens = definesTokens(rule);
    for (const declaration of cssDeclarations(ownBody(rule.body), rule.offset)) {
      if (tokens && declaration.name.startsWith("--")) continue;
      const value = declaration.value.replace(/url\([^)]*\)/giu, "url()").replace(/"[^"]*"|'[^']*'/gu, "\"\"");
      const colourProperty = COLOUR_PROPERTY.test(declaration.name);
      const literals = [
        ...(value.match(/#[0-9a-f]{3,8}\b/giu) ?? []),
        ...(value.match(/(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/giu) ?? []).map((call) => `${call.toLowerCase()})`),
        ...(value.match(/(?<![\w-])[a-z]+(?![\w(-])/giu) ?? []).filter((word) => NAMED_COLOURS.has(word.toLowerCase()) || (colourProperty && SYSTEM_COLOURS.has(word.toLowerCase()))),
      ];
      for (const literal of literals) found.push({ file, line: lineAt(css, declaration.offset), property: declaration.name, literal });
    }
  }
  return found;
}

// ---- the gate -------------------------------------------------------------------------------

/**
 * `problems` are about the pairs file; `tokenProblems` about token sources the gate cannot
 * read fully (see tokenProblems()).
 */
export type ContrastReport = { sources: string[]; results: PairResult[]; literals: ColourLiteral[]; problems: string[]; tokenProblems: string[] };

export type PairsDocument = { sources?: unknown; literal_scan?: unknown; pairs?: unknown };

/** Thrown by a reader for a file that resolves outside the repository, through a symbolic link for one. */
export class OutsideRepositoryError extends Error {}

/** A path that stays in the repository as written: relative, and without a `..` segment. */
function repoRelative(file: string): boolean {
  return !isAbsolute(file) && !/^(?:[a-z]:|[\\/~])/iu.test(file) && !file.split(/[\\/]/u).includes("..");
}

/** Run the gate over a pairs document; `read` returns the text of a repo-relative file. */
export function contrastReport(document: PairsDocument, read: (file: string) => string): ContrastReport {
  const problems: string[] = [];
  /** The listed files, or undefined when the list is malformed or names a file outside the repository. */
  const files = (value: unknown, key: string): string[] | undefined => {
    if (!(Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim()))) {
      problems.push(`${key} must list repo-relative files`);
      return undefined;
    }
    const outside = value.filter((file: string) => !repoRelative(file));
    for (const file of outside) problems.push(`${key}: ${file} is outside the repository`);
    return outside.length ? undefined : value;
  };
  const readable = (file: string, key: string): string | undefined => {
    try {
      return read(file);
    } catch (error) {
      problems.push(error instanceof OutsideRepositoryError ? `${key}: ${file} is outside the repository` : `${file} cannot be read`);
      return undefined;
    }
  };
  const sources = files(document.sources, "sources");
  const scanned = files(document.literal_scan, "literal_scan") ?? [];
  const texts = (sources ?? []).flatMap((file) => { const text = readable(file, "sources"); return text === undefined ? [] : [{ file, text }]; });
  const { pairs, problems: pairProblems } = readPairs(document);
  problems.push(...pairProblems);
  // Pairs are measured only against every listed source; a partial sheet would mislead.
  const complete = sources !== undefined && texts.length === sources.length;
  const sheet = readTokenSheet(texts);
  const results = complete ? pairs.flatMap((pair) => THEMES.map((theme) => checkPair(sheet, pair, theme))) : [];
  const tokens = complete ? tokenProblems(texts, sheet, pairs) : [];
  const literals = scanned.flatMap((file) => { const text = readable(file, "literal_scan"); return text === undefined ? [] : colourLiterals(file, text); });
  return { sources: sources ?? [], results, literals, problems, tokenProblems: tokens };
}

/** The gate over this checkout. A listed file must resolve inside `root`, symbolic links included. */
export function repositoryContrastReport(root = ROOT): ContrastReport {
  return contrastReport(readYaml<PairsDocument>(join(root, PAIRS_FILE)), (file) => {
    const path = safeChildPath(root, file);
    if (path === null) throw new OutsideRepositoryError(file);
    return readText(path);
  });
}

/** The gate as `agentctl check` prints it: a line per theme, and one per pair or file that needs attention. */
export function contrastChecks(report: ContrastReport): ContrastCheck[] {
  const checks: ContrastCheck[] = report.problems.map((problem) => ({ id: "contrast.pairs", status: "error", detail: `${PAIRS_FILE}: ${problem}` }));
  for (const problem of report.tokenProblems) checks.push({ id: "contrast.tokens", status: "error", detail: problem });
  for (const theme of THEMES) {
    const results = report.results.filter((result) => result.theme === theme);
    if (!results.length) continue;
    const passing = results.filter((result) => result.status === "ok");
    const closest = [...passing].sort((a, b) => a.ratio! / a.minimum - b.ratio! / b.minimum)[0];
    checks.push({ id: `contrast.${theme}`, status: "ok", detail: `${passing.length} of ${results.length} pairs meet WCAG AA${closest ? `; the closest is ${closest.id} at ${formatRatio(closest.ratio!)} (${closest.kind} needs ${closest.minimum}:1)` : ""}` });
    for (const result of results) if (result.status !== "ok") checks.push({ id: `contrast.${theme}.${result.id}`, status: result.status, detail: `${result.role}: ${result.detail}` });
  }
  const files = [...new Set(report.literals.map((literal) => literal.file))];
  for (const file of files) {
    const lines = report.literals.filter((literal) => literal.file === file).map((literal) => `line ${literal.line} ${literal.property}: ${literal.literal}`);
    checks.push({ id: `contrast.literals.${file}`, status: "error", detail: `colour literals outside a token definition; use a token: ${lines.join("; ")}` });
  }
  return checks;
}

/** `agentctl contrast check [--json]`: every pair with its ratio in both themes. */
export function contrastCommand(args: string[]): number {
  const parsed = parseArgs(args);
  if (parsed.positional[0] !== "check" || parsed.positional.length > 1 || [...parsed.flags].some((flag) => flag !== "--json") || parsed.values.size > 0) {
    console.error("usage: agentctl contrast check [--json]");
    return 2;
  }
  let report: ContrastReport;
  try {
    report = repositoryContrastReport();
  } catch (error) {
    console.error(`contrast: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const errors = report.problems.length + report.tokenProblems.length + report.literals.length + report.results.filter((result) => result.status === "error").length;
  const warnings = report.results.filter((result) => result.status === "warn").length;
  if (parsed.flags.has("--json")) {
    process.stdout.write(`${JSON.stringify({ schema_version: 1, summary: { pairs: report.results.length / THEMES.length, error: errors, warn: warnings }, ...report }, null, 2)}\n`);
    return errors ? 1 : 0;
  }
  for (const problem of report.problems) console.log(`✗ ${PAIRS_FILE}: ${problem}`);
  for (const problem of report.tokenProblems) console.log(`✗ ${problem}`);
  for (const theme of THEMES) {
    console.log(`${theme} theme`);
    for (const result of report.results.filter((item) => item.theme === theme)) {
      const mark = result.status === "ok" ? "✓" : result.status === "warn" ? "!" : "✗";
      const ratio = result.ratio === undefined ? "--" : formatRatio(result.ratio);
      console.log(`  ${mark} ${ratio.padStart(8)}  ${result.id}: ${result.status === "ok" ? `${result.fg} ${result.fgColour} on ${result.bg} ${result.bgColour}` : result.detail}`);
    }
  }
  for (const literal of report.literals) console.log(`✗ ${literal.file}:${literal.line}: colour literal ${literal.literal} in ${literal.property}; use a token`);
  console.log(`Contrast: ${report.results.length / THEMES.length} pairs in ${THEMES.length} themes, ${errors} error(s), ${warnings} warning(s)`);
  return errors ? 1 : 0;
}
