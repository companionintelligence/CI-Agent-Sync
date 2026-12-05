// What the console shows about a repository's literate specs: the specs with their state
// graphs, the parse issues and the pending lock review. Nothing here listens or writes.

import { extractStateGraph, loadLiterateSpecs, type StateGraph } from "./spec-literate.ts";
import { diffAgainstLock } from "./spec-lock.ts";

export function buildStudioPayload(repo: string): {
  repo: string;
  config: unknown;
  specs: ReadonlyArray<{
    file: string;
    moduleName: string;
    owner?: string;
    title: string;
    intro: string;
    stories: unknown;
    rules: unknown;
    raw: string;
    graph: StateGraph;
  }>;
  issues: unknown;
  review: unknown;
} {
  const loaded = loadLiterateSpecs(repo);
  const diff = diffAgainstLock(repo);
  return {
    repo,
    config: loaded.config,
    specs: loaded.specs.map((spec) => ({
      file: spec.file,
      moduleName: spec.moduleName,
      ...(spec.owner ? { owner: spec.owner } : {}),
      title: spec.title,
      intro: spec.intro,
      stories: spec.stories,
      rules: spec.rules,
      raw: spec.raw,
      graph: extractStateGraph(spec),
    })),
    issues: loaded.issues,
    review: diff,
  };
}
