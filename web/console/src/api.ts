import type { ChangeSummary } from "../../../src/change-contract.ts";
// The console's only door to the control plane: same-origin fetches to the console server.
// Reads are plain GETs; a local action carries the page token and an explicit confirmation. In
// Hub mode an ended session leaves for sign-in, a request the page makes by itself is marked so,
// and an answer the way to the console gave for it is said in words (hub.ts).

import { asRequest, refusalSaid, signedOut, strayAnswer } from "./hub.ts";

export type Status = "ok" | "warn" | "error" | "info" | "skipped" | "not-installed";

export type Skill = { id: string; name: string; path: string; purpose: string; load_when: string; lines: number; installs: Record<string, string> };
export type DefaultSkill = { id: string; repository: string; license: string; pinned_commit: string; purpose: string; installs: Record<string, string>; not_applicable: string[] };
export type SkillPack = { id: string; repository: string; pinned_commit: string; license: string; purpose: string; included: number; excluded: number; install: Record<string, string> };
export type Toolchain = { id: string; name: string; kind: string; ring: string; version: string; purpose: string; provides: string[]; license: string; traps: number };
export type Workflow = { id: string; name: string; profiles: string[]; bundles: string[]; sequence: string[]; command: string; writes: string; requires: string[]; output: string };
export type Blueprint = {
  id: string;
  name: string;
  summary: string;
  privacy: string;
  stack: Record<string, string>;
  specs: string[];
  skills: string[];
  bundles: string[];
  pipeline: string[];
  command: string;
};
export type Stage = { id: string; title: string; tool: string; detail: string };
export type Phase = { id: string; title: string; command: string; gate: string; output: string; skills: string[] };
export type Harness = { id: string; name: string; command?: string; capabilities: string[]; smoke?: unknown };
export type Provider = { id: string; name: string; env?: string; endpoint_env?: string; clients: string[]; class: string };
export type Bundle = { id: string; name: string; description: string; servers: string[]; high_risk: boolean };
export type Profile = { id: string; name: string; bundles: string[]; workflows: string[]; default_chain?: string; mutation_policy?: string };
export type McpServer = { id: string; name: string; owner: string; transport: string; state: string; capability: string; clients: string[]; notes: string };

export type Catalog = {
  schema_version: number;
  app: { name: string; version: string; tagline: string; safety: string };
  generated_at: string;
  counts: Record<string, number>;
  stages: Stage[];
  phases: Phase[];
  skills: { policy: Record<string, string>; source: string; license: string; first_party: Skill[]; defaults: DefaultSkill[]; packs: SkillPack[] };
  toolchains: Toolchain[];
  workflows: Workflow[];
  blueprints: Blueprint[];
  harnesses: Harness[];
  providers: Provider[];
  bundles: Bundle[];
  profiles: Profile[];
  mcp_servers: McpServer[];
};

export type Repo = { id: string; name: string; display: string; self: boolean; specs: boolean; registry: boolean; x: boolean; lock: boolean; gen: boolean; dot?: import("../../../src/status-contract.ts").RepoDot; dot_label?: string };

export type GraphNode = { id: string; label: string; kind: "initial" | "mode" | "goal" | "rule"; ruleKey?: string };
export type GraphEdge = { id: string; from: string; to: string; label: string; guard?: string; ruleKey: string; hasEffects: boolean; hasSender: boolean };
export type StateGraph = {
  moduleName: string;
  file: string;
  stateType?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  invariants: { name: string; ruleKey: string }[];
  goals: { name: string; kind: "sometimes" | "leadsTo"; ruleKey: string }[];
};
export type Rule = { story: string; heading: string; key: string; prose: string; quintBlocks: { code: string; startLine: number }[]; declarations: { name: string; role: string; signature: string }[]; line: number };
export type Story = { title: string; text: string; line: number; rules: Rule[] };
export type LiterateSpec = { file: string; moduleName: string; owner?: string; title: string; intro: string; stories: Story[]; rules: Rule[]; graph: StateGraph; lines: number };
export type ReviewFinding = { kind: string; specFile?: string; key: string; detail: string };
export type RegistryEntry = { id: string; title: string; kind: string; tool: string; status: string; gate: string; covers: string[]; check: string[] };
export type SpecsPayload = {
  status: string;
  repo: { id: string; name: string; display: string };
  config: { specDir: string; mode: string; source: string; exclude: string[]; owners: Record<string, string> };
  specs: LiterateSpec[];
  issues: { file: string; path: string; message: string; line?: number }[];
  review: { lockPresent: boolean; findings: ReviewFinding[] };
  registry: { present: boolean; entries: RegistryEntry[]; issues: string[] };
};

export type StageOutcome = { stage: string; status: Status; reason: string };
export type StageRun = { kind: string; status: string; repo: string; duration_ms: number; stages: StageOutcome[]; next?: { stage?: string; action: string }; message?: string };
export type LinkOp = { kind: string; path: string; status: string; detail: string; target?: string };
export type LinkResult = { kind: string; status: string; applied: boolean; agents: string[]; skills: string[]; ops: LinkOp[]; read_only?: string };
export type ScaffoldResult = { kind: string; status: string; applied: boolean; target: string; files: string[]; next_steps: string[]; message: string };
export type ToolchainCheck = { id: string; status: Status; detail: string; ring?: string; pinned?: string; minimum?: string; version?: string };
export type PlanRow = { skill: string; harness: string; status: string; action: string };
export type Runtime = { name: string; version: string; node: string; platform: string; started_at: string; desktop: boolean; shell?: "desktop" | "tui" | "none"; hub?: boolean };
export type ActionResult = { kind?: string; status: string; message?: string; data?: unknown };
/** A live check event from /api/console/events. The repository is a scan id, never a path. */
export type CheckEvent = { type: "check.started" | "check.finished"; run: string; repo: string; at: string; source: "cli" | "console"; tab?: string; frozen?: boolean; status?: "ok" | "error" | "stopped"; stages?: StageOutcome[]; next?: { stage?: string; action: string }; duration_ms?: number; advisory_failed?: number };
export type WorktreeState = "main" | "registered" | "unregistered" | "missing" | "orphaned";
/** A worktree by folder name and its path from the repository (null when it lies far away). */
export type WorktreeRow = { name: string; where: string | null; branch: string; head: string; base: string; base_commit: string; agent: string; why: string; created_at: string; state: WorktreeState; current: boolean };
export type WorktreesPayload = { status: string; repo: { id: string; name: string }; registry: { present: boolean; entries: number; ignored?: number; problem?: string }; summary: Record<WorktreeState, number>; worktrees: WorktreeRow[] };

export const TOKEN = document.querySelector<HTMLMetaElement>('meta[name="agent-atlas-token"]')?.content ?? "";

/** This tab's id. It goes with each check the tab starts, so the tab knows its own runs in the live events. */
export const TAB_ID = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function readJson<T>(response: Response): Promise<T> {
  // Only Hub mode answers 401, and its body has no status that would make this throw.
  if (signedOut(response)) throw new ApiError("Sign in required", response.status);
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(strayAnswer(response, text), response.status);
  }
  const record = body as { status?: string; message?: string };
  if (!response.ok && record.status === "error") throw new ApiError(refusalSaid(response.status, record.message || response.statusText), response.status);
  return body as T;
}

export async function get<T>(path: string): Promise<T> {
  const response = await fetch(path, { headers: asRequest({ accept: "application/json" }), cache: "no-store" });
  return readJson<T>(response);
}

export async function recoveryRead<T>(name: string, params: Record<string, string> = {}): Promise<T> {
  const query = new URLSearchParams(params);
  const response = await fetch(`/api/recovery/${name}?${query}`, {
    headers: asRequest({ accept: "application/json", "x-agent-atlas-token": TOKEN }), cache: "no-store",
  });
  return readJson<T>(response);
}

export async function changeEvidence(repo: string, github = false): Promise<ChangeSummary> {
  const query = new URLSearchParams({ repo, ...(github ? { github: "1" } : {}) });
  const response = await fetch(`/api/console/change?${query}`, {
    headers: asRequest({ accept: "application/json", "x-agent-atlas-token": TOKEN }), cache: "no-store",
  });
  return readJson<ChangeSummary>(response);
}

/** A confirmed local action. The server refuses it without the token and `confirm: true`. */
export async function act<T>(name: string, body: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(`/api/action/${name}`, {
    method: "POST",
    headers: asRequest({ "content-type": "application/json", "x-agent-atlas-token": TOKEN }),
    body: JSON.stringify({ ...body, confirm: true }),
  });
  return readJson<T>(response);
}

/** A read-only check's outcome, as /api/check/<kind> answers it. */
export type CheckResult = { kind: string; status: string; data?: unknown; message?: string; exit_code?: number };

/** The server answers 503 when a check found a problem; the body is still the outcome. */
async function runCheck(kind: string): Promise<CheckResult> {
  const response = await fetch(`/api/check/${kind}`, { headers: asRequest({ accept: "application/json" }), cache: "no-store" });
  if (signedOut(response)) throw new ApiError("Sign in required", response.status);
  const text = await response.text();
  let body: CheckResult | undefined;
  try {
    body = JSON.parse(text) as CheckResult;
  } catch {
    body = undefined;
  }
  if (body?.kind === kind && (response.ok || response.status === 503)) return body;
  throw new ApiError(body === undefined ? strayAnswer(response, text) : body?.message || text.slice(0, 200) || response.statusText, response.status);
}

export const api = {
  catalog: () => get<Catalog>("/api/console/catalog"),
  repos: (dots = true) => get<{ status: string; root: string; repos: Repo[] }>(dots ? "/api/console/repos" : "/api/console/repos?dots=0"),
  specs: (repo: string) => get<SpecsPayload>(`/api/console/specs?repo=${encodeURIComponent(repo)}`),
  toolchains: () => get<{ status: string; checks: ToolchainCheck[] }>("/api/console/toolchains"),
  skillsPlan: () => get<{ status: string; rows: PlanRow[] }>("/api/console/skills-plan"),
  runtime: () => get<Runtime & { status: string }>("/api/console/runtime"),
  check: runCheck,
  specCheck: (repo: string) => act<StageRun>("spec-check", { repo, tab: TAB_ID }),
  worktrees: (repo: string) => get<WorktreesPayload>(`/api/console/worktrees?repo=${encodeURIComponent(repo)}`),
  specSource: (repo: string, file: string) => get<{ status: string; file: string; content: string; base: string }>(`/api/console/spec-source?repo=${encodeURIComponent(repo)}&file=${encodeURIComponent(file)}`),
  specNew: (repo: string, name: string) => act<ActionResult & { file?: string }>("spec-new", { repo, name }),
  /** `base` is the hash the text was loaded with; the server refuses the save (409) when the file changed since. */
  specSave: (repo: string, file: string, content: string, base: string) => act<ActionResult & { base?: string }>("spec-save", { repo, file, content, base }),
  specAccept: (repo: string) => act<ActionResult & { stages?: StageOutcome[] }>("spec-accept", { repo }),
  linkPlan: (repo: string, agents: string[], guardrails: boolean) => get<LinkResult>(`/api/console/link-plan?repo=${encodeURIComponent(repo)}&agents=${encodeURIComponent(agents.join(","))}&guardrails=${guardrails ? "1" : "0"}`),
  link: (repo: string, agents: string[], guardrails: boolean) => act<LinkResult>("skills-link", { repo, agents, guardrails }),
  scaffoldPlan: (blueprint: string, name: string) => get<ScaffoldResult>(`/api/console/scaffold-plan?blueprint=${encodeURIComponent(blueprint)}&name=${encodeURIComponent(name)}`),
  scaffold: (blueprint: string, name: string) => act<ScaffoldResult>("scaffold", { blueprint, name }),
  render: () => act<ActionResult>("render"),
  backup: () => act<ActionResult>("backup"),
};
