// The repository status contract: what GET /api/console/status, GET /api/console/setup and
// GET /api/console/replay answer, what `agentctl status --json` and `agentctl setup --json`
// print, and what the web console and the terminal UI draw. src/repo-status.ts derives it.
//
// The words are part of the contract. Every label, detail and title is written once, by the
// server, so the console, the terminal UI and the CLI say the same thing; a client adds only a
// relative time ("2 min ago") and its own key hints. A route is a web console hash route; the
// terminal UI parses the same routes.
//
// No imports: the console bundles this file for the browser and Node runs it as it is.

export const STATUS_VERSION = 1 as const;

/**
 * A repository's headline state. The next step is chosen from it, and the states are tried in
 * this order: running, no-specs, failing (a spec that does not load), never-checked, stale,
 * failing (from the last check), never-checked again (the last check could not typecheck the
 * model), untested, changes-waiting, notes-open, all-green. A repository the console cannot
 * write into (read_only) is never changes-waiting or notes-open: neither can be done there.
 */
export type RepoState =
  | "running"
  | "no-specs"
  | "failing"
  | "never-checked"
  | "stale"
  | "untested"
  | "changes-waiting"
  | "notes-open"
  | "all-green";

// ── the three steps ─────────────────────────────────────────────────────────────────

export type StepId = "write" | "check" | "signoff";
export type StepState = "done" | "current" | "todo" | "error" | "running";
/** One step of the stepper. `label` is "Write", "Check" or "Sign off". */
export type Step = { readonly id: StepId; readonly label: string; readonly state: StepState; readonly detail: string };

// ── rules and stories ───────────────────────────────────────────────────────────────

/**
 * holds: every property the rule declares held on the last check, or the rule only defines
 * the model and the model typechecked. broken: an `always*` property failed on a simulated
 * run. unreached: a `sometimes*` goal was never reached. unchecked: nothing the check runs
 * covers it (prose only, a role the check does not run, a skipped stage, a model that was
 * not typechecked, an invariant no run took a step against, a goal true in the initial
 * state, a run Quint ended without a result, or never checked).
 */
export type RuleOutcome = "holds" | "broken" | "unreached" | "unchecked";

export type RuleStatus = {
  /** The rule's key, as the specs payload has it: "Story: <title> / <heading>". */
  readonly key: string;
  readonly heading: string;
  /** The story's title without "Story: ". */
  readonly story: string;
  readonly line: number;
  readonly outcome: RuleOutcome;
  /** One line on the outcome, as shown under the rule. */
  readonly why: string;
  /** The Quint declaration that broke or was not reached. */
  readonly property?: string;
  /** The seed Quint reported for the run that broke it (broken only): Replay runs it again. */
  readonly seed?: string;
  /** Test files, from the repository root, that cite the rule as `// <spec file>, "<heading>"`; at most 10. */
  readonly cited_by: ReadonlyArray<string>;
};

export type StoryStatus = {
  readonly title: string;
  readonly line: number;
  readonly rules: number;
  /** Every rule of the story is cited by a test. A story with no rule is not tested. */
  readonly tested: boolean;
};

// ── the four counts ─────────────────────────────────────────────────────────────────

/**
 * `label` is the count's main line; `sub` a second, smaller line when there is one, such as
 * "2 broken · 2 by definition" (rules that hold only because the model typechecked).
 */
export type Count = { readonly label: string; readonly sub?: string };

export type Counts = {
  /** `broken` counts broken and unreached rules. */
  readonly rules: Count & { readonly total: number; readonly hold: number; readonly broken: number; readonly unchecked: number };
  readonly stories: Count & { readonly total: number; readonly tested: number };
  /** `accepted` and `unaccepted`, when there are any: frontmatter specs an acceptance covers as they are, and those none does. */
  readonly signoff: Count & { readonly waiting: number; readonly lock: boolean; readonly accepted?: number; readonly unaccepted?: number };
  readonly notes: Count & { readonly open: number; readonly done: number; readonly prototypes: number };
};

// ── problems ────────────────────────────────────────────────────────────────────────

/**
 * issue: a spec that does not load (live, never stale). rule: an `always*` property broke.
 * goal: a `sometimes*` goal was not reached. stage: any other failing check stage. test: a
 * registry check (such as `npm test`) or another registry line failed in the last terminal run.
 */
export type ProblemKind = "issue" | "rule" | "goal" | "stage" | "test";

export type Problem = {
  /** Stable across redraws: "issue:<file>:<line>", "rule:<file>#<key>", "goal:<file>#<key>", "stage:<stage>", "test:<check id>". */
  readonly id: string;
  readonly kind: ProblemKind;
  /** One of `specs[].file`; absent when it belongs to the whole repository or to no listed spec. */
  readonly spec?: string;
  /** The rule key, for kind rule and goal. */
  readonly rule?: string;
  readonly title: string;
  readonly detail: string;
  /** What to do about it, in words an agent can act on. */
  readonly fix: string;
  readonly seed?: string;
  /** The terminal command that shows or fixes it, run inside the repository. */
  readonly command?: string;
  /** Where the console shows it. */
  readonly route: string;
  /** From a check that ran before the specs last changed. */
  readonly stale: boolean;
};

// ── per spec ────────────────────────────────────────────────────────────────────────

export type SpecState = "ok" | "failing" | "attention" | "unchecked";

export type SpecStatus = {
  /** Repository-relative, as the specs payload has it: "spec/notes/index.md". */
  readonly file: string;
  readonly title: string;
  readonly module: string;
  readonly state: SpecState;
  /** One line for lists: "6 of 6 hold · 2 of 2 tested · 9 changes waiting". */
  readonly label: string;
  readonly rules: Counts["rules"];
  readonly stories: Counts["stories"];
  /** Changes of this spec waiting for sign-off (its review findings). */
  readonly waiting: number;
  readonly problems: number;
  readonly route: string;
  readonly rule_status: ReadonlyArray<RuleStatus>;
  readonly story_status: ReadonlyArray<StoryStatus>;
};

// ── the last check ──────────────────────────────────────────────────────────────────

export type StageStatus = "ok" | "warn" | "error" | "skipped";
export type StageLine = { readonly stage: string; readonly title: string; readonly status: StageStatus; readonly reason: string };
/**
 * A registry result recorded by `agentctl spec check` in a terminal: an entry's `spec.<id>`,
 * or any other registry, toolchain or acceptance line that failed. An entry's result names its
 * gate when the run recorded it; `warn` is an advisory entry that failed or did not run.
 */
export type TestLine = { readonly id: string; readonly status: StageStatus; readonly detail: string; readonly command?: string; readonly gate?: "advisory" | "required" };

export type CheckInfo = {
  /** never: nothing on record. stopped: the newest run stopped (or threw) before it finished. */
  readonly state: "never" | "running" | "done" | "stopped";
  /** The specs or the registry changed since the last complete check, or it stopped since. */
  readonly stale: boolean;
  readonly last?: {
    readonly run: string;
    readonly at: string;
    readonly source: "cli" | "console";
    readonly frozen: boolean;
    readonly status: "ok" | "error";
    readonly duration_ms: number;
    /** All ten stages, in pipeline order. */
    readonly stages: ReadonlyArray<StageLine>;
    /**
     * "7 passed · 1 warning · 3 skipped"; for a run without stages (no literate specs), the
     * same counts of its registry checks.
     */
    readonly summary: string;
    /** The skipped stages' titles. */
    readonly skipped: ReadonlyArray<string>;
    /** The pipeline's own next step (nextStep in src/spec-pipeline.ts), for the agent prompt. */
    readonly agent_next?: string;
  };
  readonly running?: { readonly run: string; readonly at: string; readonly source: "cli" | "console" };
  /** The newest terminal run of the whole registry (no --only, --tool or --changed-from). */
  readonly tests?: { readonly at: string; readonly stale: boolean; readonly lines: ReadonlyArray<TestLine> };
};

// ── the next step ───────────────────────────────────────────────────────────────────

export type NextId = "running" | "write" | "fix" | "check" | "test" | "review" | "notes" | "done";
export type NextAction = "run-check" | "new-spec";

export type NextStep = {
  readonly id: NextId;
  /**
   * The primary button's words: "Run check", "Fix 1 problem", "Review 9 changes"; with nothing
   * left to do, "All green" when all ten stages ran and passed, else "No failures" (a skipped
   * stage never counts as passed).
   */
  readonly label: string;
  /** One line under the button. */
  readonly detail: string;
  /** Where the button goes. */
  readonly route: string;
  /** A confirmed action the button starts instead of following the route. */
  readonly action?: NextAction;
  /** The same step in a terminal, run inside the repository. */
  readonly command?: string;
};

// ── the payloads ────────────────────────────────────────────────────────────────────

export type RepoRef = { readonly id: string; readonly name: string; readonly display: string };

/** GET /api/console/status?repo=ID, and `agentctl status --json`. */
export type RepoStatus = {
  readonly status: "ok";
  readonly v: typeof STATUS_VERSION;
  readonly repo: RepoRef;
  /**
   * Set when neither the checkout nor its spec folder takes the console's writes, as with the
   * Hub image's own copy of this store or a repository bound read-only: why, in a line.
   * Sign-off, New spec and saves are refused there.
   */
  readonly read_only?: string;
  readonly generated_at: string;
  readonly state: RepoState;
  readonly steps: readonly [Step, Step, Step];
  readonly counts: Counts;
  readonly next: NextStep;
  readonly check: CheckInfo;
  /** Every problem, most urgent first; at most 50. */
  readonly problems: ReadonlyArray<Problem>;
  readonly specs: ReadonlyArray<SpecStatus>;
  readonly config: { readonly spec_dir: string; readonly mode: string };
};

export type SetupStepId = "tools" | "agents" | "ci";

export type SetupStep = {
  readonly id: SetupStepId;
  /** "Install the verification tools", "Connect your agents", "Add the CI check". */
  readonly label: string;
  readonly optional: boolean;
  /** tools is this machine's; agents and ci are the picked repository's. */
  readonly scope: "machine" | "repository";
  readonly state: "done" | "todo" | "error";
  readonly detail: string;
  /** The command that does the step. */
  readonly command?: string;
  /** The read-only command that shows where it stands. */
  readonly check: string;
  readonly route: string;
};

/** GET /api/console/setup?repo=ID, and `agentctl setup --json`. */
export type SetupStatus = {
  readonly status: "ok";
  readonly v: typeof STATUS_VERSION;
  readonly repo: RepoRef;
  readonly done: number;
  readonly total: number;
  /** "2 of 3". */
  readonly label: string;
  readonly steps: readonly [SetupStep, SetupStep, SetupStep];
  /** When this machine's tools were last probed. */
  readonly probed_at: string;
};

/** The dot beside a repository in the left column. */
export type RepoDot = "none" | "running" | "failing" | "attention" | "green";

/** What GET /api/console/repos adds to each repository: dotOf its status, or none without specs or a registry. */
export type RepoDotFields = { readonly dot: RepoDot; readonly dot_label: string };

export const DOT_LABELS: Readonly<Record<RepoDot, string>> = {
  none: "Not checked",
  running: "Checking",
  failing: "Failing",
  attention: "Needs you",
  green: "No failures",
};

/** The picked repository's dot, from its full status. */
export function dotOf(state: RepoState): RepoDot {
  switch (state) {
    case "running":
      return "running";
    case "failing":
      return "failing";
    case "all-green":
      return "green";
    case "no-specs":
    case "never-checked":
      return "none";
    default:
      return "attention";
  }
}

/** A simulator move, as the simulator's history has it: the event, then its arguments. */
export type Move = [string, ...unknown[]];

/**
 * GET /api/console/replay?repo=ID&spec=MODULE&property=NAME&seed=SEED (needs the page token).
 * `property` is a runnable always* declaration: only a broken rule has a run to replay.
 */
export type ReplayPayload = {
  readonly status: "ok";
  readonly spec: string;
  readonly rule: string;
  readonly property: string;
  readonly seed: string;
  /** The events of the run that broke the property, from the initial state. */
  readonly history: ReadonlyArray<Move>;
  /** The run breaks the property again (false: Quint or the spec changed since). */
  readonly reproduced: boolean;
  readonly message: string;
};

/** Every route's refusal. */
export type StatusError = { readonly status: "error"; readonly message: string };
