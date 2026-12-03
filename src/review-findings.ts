// The Review lens's findings by section. The ledger can report several findings for one section
// (prose and model changed, or a model changed directly and through another rule), and the lens
// shows each section once, with every kind and one diff. A sign-off covers the whole repository,
// so the lens also lists what no spec in the list holds: `//@` contracts in the source and spec
// files removed since sign-off. It has no imports: the console bundles it for the browser and
// the tests run it under Node.

export type FindingLike = { readonly kind: string; readonly specFile?: string; readonly key: string; readonly detail: string };

/** One section of the repository the ledger reports on: a spec file's key, or a contract file. */
export type FindingGroup = {
  /** The spec file; absent for a `//@` contract or an unproved exception. */
  readonly spec?: string;
  readonly key: string;
  readonly kinds: string[];
  readonly details: string[];
};

export type GroupedFindings = {
  /** The selected spec's sections, in ledger order. */
  readonly here: FindingGroup[];
  /** The other loaded specs with changes, in the order given, with their number of sections. */
  readonly elsewhere: Array<{ readonly file: string; readonly sections: number }>;
  /** Sections no loaded spec holds: `//@` contracts and spec files removed since sign-off. */
  readonly outside: FindingGroup[];
};

/** Findings grouped by section and split by where they belong. `selected` is the spec on screen. */
export function groupFindings(findings: ReadonlyArray<FindingLike>, specFiles: ReadonlyArray<string>, selected?: string): GroupedFindings {
  const groups = new Map<string, FindingGroup>();
  for (const finding of findings) {
    const id = `${finding.specFile ?? ""}\u0000${finding.key}`;
    const known = groups.get(id);
    if (!known) {
      groups.set(id, { ...(finding.specFile !== undefined ? { spec: finding.specFile } : {}), key: finding.key, kinds: [finding.kind], details: [finding.detail] });
      continue;
    }
    if (!known.kinds.includes(finding.kind)) known.kinds.push(finding.kind);
    if (!known.details.includes(finding.detail)) known.details.push(finding.detail);
  }
  const loaded = new Set(specFiles);
  const here: FindingGroup[] = [];
  const outside: FindingGroup[] = [];
  const counts = new Map<string, number>();
  for (const group of groups.values()) {
    if (group.spec !== undefined && group.spec === selected) here.push(group);
    else if (group.spec !== undefined && loaded.has(group.spec)) counts.set(group.spec, (counts.get(group.spec) ?? 0) + 1);
    else outside.push(group);
  }
  const elsewhere = specFiles.filter((file) => counts.has(file)).map((file) => ({ file, sections: counts.get(file) ?? 0 }));
  return { here, elsewhere, outside };
}

/** How the lens names a section. `loaded` says whether its spec file is still in the list. */
export function sectionTitle(group: Pick<FindingGroup, "spec" | "key">, loaded: boolean): string {
  if (group.spec === undefined) return group.key;
  if (group.key === "@document") return loaded ? "Title, introduction and links" : `${group.spec} (the whole file)`;
  const name = group.key.startsWith("## ") ? group.key.slice(3) : group.key;
  return loaded ? name : `${group.spec}: ${name}`;
}
