// The console's hash routes: six screens, and where each address of the earlier views goes
// now. Pure (no DOM): main.ts applies a redirect with history.replaceState, so an old
// bookmark opens the right place and adds no history entry. The terminal console follows the
// same table (src/fixtures/status/redirects.json).

export type ScreenId = "home" | "spec" | "setup" | "new" | "backups" | "change";

/** An address read: its screen, its parameters and, for an old one, the address it becomes. */
export type Resolved = { readonly id: ScreenId; readonly params: URLSearchParams; readonly redirect?: string };

type Values = Record<string, string | undefined>;

function isScreen(path: string): path is ScreenId {
  return path === "home" || path === "spec" || path === "setup" || path === "new" || path === "backups" || path === "change";
}

/** The values as a query, in their order; a value that is undefined is left out. */
function search(values: Values): URLSearchParams {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) if (value !== undefined) query.append(name, value);
  return query;
}

/** A screen's address. */
export function href(id: ScreenId, params: Values | URLSearchParams = {}): string {
  const text = (params instanceof URLSearchParams ? params : search(params)).toString();
  return `#/${id}${text ? `?${text}` : ""}`;
}

/** The old Specs view's lenses, as the Spec screen's tabs and views. */
const LENSES = new Map<string, Values>([
  ["stories", { tab: "rules" }],
  ["states", { tab: "rules", try: "1" }],
  ["split", { view: "split" }],
  ["source", { view: "source" }],
  ["review", { view: "review" }],
  ["prototypes", { tab: "coverage" }],
]);

/** Where an address of the earlier views goes now. Anything unknown goes Home. */
function moved(path: string, query: URLSearchParams): [ScreenId, Values] {
  const value = (name: string) => query.get(name) || undefined;
  switch (path) {
    case "pipeline":
      return value("phase") ? ["setup", { section: "workflows", phase: value("phase") }] : ["home", { details: "check" }];
    case "specs": {
      const lens = LENSES.get(query.get("lens") ?? "") ?? {};
      return ["spec", { spec: value("spec"), view: lens.view, tab: lens.tab, proto: value("proto"), rule: value("rule"), try: lens.try }];
    }
    case "blueprints":
      return ["new", {}];
    case "toolchains":
      return ["setup", { section: "tools" }];
    case "skills":
      return ["setup", { section: "skills", skill: value("skill") }];
    case "agents":
      return ["setup", { section: "harnesses" }];
    case "workflows":
    case "operate":
    case "worktrees":
      return ["setup", { section: path }];
    default:
      return ["home", {}];
  }
}

export function resolveHash(hash: string): Resolved {
  const text = hash.replace(/^#\/?/u, "");
  const cut = text.indexOf("?");
  const path = cut < 0 ? text : text.slice(0, cut);
  const query = new URLSearchParams(cut < 0 ? "" : text.slice(cut + 1));
  if (isScreen(path)) return { id: path, params: query };
  const [id, values] = moved(path, query);
  const params = search({ ...values, repo: query.get("repo") ?? undefined });
  return { id, params, redirect: href(id, params) };
}
