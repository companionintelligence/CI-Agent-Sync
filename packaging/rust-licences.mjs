#!/usr/bin/env node
// Writes the licence texts of the Rust crates in the desktop app, as `cargo metadata` lists them.
//
//   node packaging/rust-licences.mjs CARGO_TOML TARGET_TRIPLE OUTPUT
//
// The texts are the ones each crate ships, copied as they are. A crate that ships none is named
// with the licence it declares and where its source is.

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [manifest, target, output] = process.argv.slice(2);
if (!output) {
  console.error("usage: rust-licences.mjs CARGO_TOML TARGET_TRIPLE OUTPUT");
  process.exit(2);
}

const metadata = JSON.parse(execFileSync("cargo", [
  "metadata", "--format-version", "1", "--locked", "--features", "bundled-engine",
  "--filter-platform", target, "--manifest-path", manifest,
], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));

// Everything the app is built from: its dependencies and theirs, leaving out test-only ones.
const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
const used = new Set();
const queue = [metadata.resolve.root];
while (queue.length) {
  const id = queue.pop();
  if (used.has(id)) continue;
  used.add(id);
  for (const dependency of nodes.get(id).deps) {
    if (dependency.dep_kinds.some((each) => each.kind !== "dev")) queue.push(dependency.pkg);
  }
}
used.delete(metadata.resolve.root);

const crates = metadata.packages
  .filter((crate) => used.has(crate.id))
  .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const listed = [];
const texts = new Map(); // licence text -> the crates that ship it
for (const crate of crates) {
  const folder = dirname(crate.manifest_path);
  const files = readdirSync(folder)
    .filter((name) => /^(licen[cs]e|copying|notice|unlicense)/i.test(name) && statSync(join(folder, name)).isFile())
    .sort();
  if (crate.license_file && !files.includes(crate.license_file)) files.push(crate.license_file);
  const named = `${crate.name} ${crate.version}`;
  listed.push(`${named}: ${crate.license ?? "see its licence text"}`);
  listed.push(`  https://crates.io/crates/${crate.name}/${crate.version}`);
  if (!files.length) listed.push("  ships no licence text");
  for (const file of files) {
    const text = readFileSync(join(folder, file), "utf8").trim();
    texts.set(text, [...(texts.get(text) ?? []), named]);
  }
}

const rule = "-".repeat(78);
writeFileSync(output, [
  "Rust crates compiled into the CI Agent Sync desktop app, each with its licence and where its",
  "source is. The licence texts the crates ship follow the list.",
  "",
  ...listed,
  "",
  ...[...texts].flatMap(([text, names]) => [rule, `From: ${[...new Set(names)].join(", ")}`, "", text, ""]),
].join("\n"));
console.error(`Wrote licences for ${crates.length} Rust crates.`);
