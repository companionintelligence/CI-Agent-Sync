// Regenerates the spec-kit fixtures from the committed specs and models. It needs Quint
// 0.34.0 on PATH, with QUINT_HOME pre-seeded as integrations/verification/toolchains.yaml
// describes:
//
//   node --experimental-strip-types --no-warnings src/fixtures/spec-kit/regenerate.ts
//
// It writes ir/<id>.ir.json (the joined Quint IR that the tests load instead of running
// Quint) and the goldens in gen/ (agentctl spec gen).

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSpecs } from "../../spec-format.ts";
import { genChecks, quintIrProvider } from "../../spec-kit.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)));
const provider = quintIrProvider(repo);
let failed = false;
for (const spec of loadSpecs(repo).specs) {
  const run = await provider(spec);
  if (!run.ok) {
    console.error(`${spec.id}: ${run.error}`);
    failed = true;
    continue;
  }
  const file = join(repo, "ir", `${spec.id}.ir.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(run.ir)}\n`);
  console.log(`wrote ir/${spec.id}.ir.json`);
}
const gen = await genChecks({ repo });
for (const check of gen.checks) console.log(`${check.status} ${check.id}: ${check.detail}`);
failed ||= gen.checks.some((check) => check.status === "error");
process.exitCode = failed ? 1 : 0;
