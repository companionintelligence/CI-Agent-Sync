// The colours in public/styles.css keep WCAG AA contrast against the page in light and dark
// mode: 4.5:1 for text (1.4.3) and 3:1 for the outline that shows where each form field and
// quiet button is (1.4.11). Change a colour and this says whether the phone app stays readable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Rgb = [number, number, number];

const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const light = /^:root \{([^}]*)\}/mu.exec(css)?.[1] ?? "";
const dark = /@media \(prefers-color-scheme: dark\) \{ :root \{([^}]*)\}/u.exec(css)?.[1] ?? "";

function hex(block: string, name: string): Rgb {
  const value = new RegExp(`${name}:\\s*#([0-9a-f]{6})\\s*;`, "iu").exec(block)?.[1];
  assert.ok(value, `${name} is not set to a #rrggbb colour`);
  return [0, 2, 4].map((at) => Number.parseInt(value.slice(at, at + 2), 16)) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

/** A colour at some opacity, drawn over another (how the browser shows color-mix with transparent). */
const over = (top: Rgb, alpha: number, bottom: Rgb): Rgb => top.map((channel, index) => channel * alpha + bottom[index] * (1 - alpha)) as Rgb;

test("text and the outlines of form fields keep AA contrast in light and dark mode", () => {
  const share = Number(/--control-line: color-mix\(in srgb, var\(--ink\) (\d+)%, transparent\)/u.exec(light)?.[1] ?? 0);
  assert.ok(share > 0, "--control-line is no longer a share of --ink");
  for (const [mode, block] of [["light", light], ["dark", dark]] as const) {
    const surface = hex(block, "--surface");
    const ink = hex(block, "--ink");
    assert.ok(contrast(ink, surface) >= 4.5, `${mode}: text is ${contrast(ink, surface).toFixed(2)}:1 against the page, under 4.5:1`);
    const outline = contrast(over(ink, share / 100, surface), surface);
    assert.ok(outline >= 3, `${mode}: a form field's outline is ${outline.toFixed(2)}:1 against the page, under 3:1`);
  }
  for (const [selector, pattern] of [["input, textarea", /input, textarea \{[^}]*border: 1px solid var\(--control-line\)/u], ["button.quiet", /button\.quiet \{[^}]*border-color: var\(--control-line\)/u]] as const) {
    assert.match(css, pattern, `${selector} is no longer outlined with --control-line`);
  }
});
