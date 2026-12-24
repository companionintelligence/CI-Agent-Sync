import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

export type HarnessConfig = {
  id: string;
  harness: "codex" | "claude" | "opencode";
  scope: "user" | "project";
  root: string;
  file: string;
  format: "toml" | "json";
  mcp: string[];
  mcpOnly?: boolean;
};

/** Shared user and project paths for active MCP inventory and configuration recovery. */
export function harnessConfigs(home: string, env: NodeJS.ProcessEnv, repo?: string): HarnessConfig[] {
  const claude = env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : join(home, ".claude");
  const codex = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, ".codex");
  const xdg = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config");
  const opencode = join(xdg, "opencode");
  const json = (id: string, root: string, file: string, scope: HarnessConfig["scope"] = "user"): HarnessConfig =>
    ({ id, harness: "opencode", scope, root, file, format: "json", mcp: ["mcp"] });
  const files: HarnessConfig[] = [
    { id: "codex/config.toml", harness: "codex", scope: "user", root: codex, file: "config.toml", format: "toml", mcp: ["mcp_servers"] },
    { id: "claude/settings.json", harness: "claude", scope: "user", root: claude, file: "settings.json", format: "json", mcp: [] },
    { id: "claude/mcp-servers.json", harness: "claude", scope: "user", root: env.CLAUDE_CONFIG_DIR ? claude : home, file: ".claude.json", format: "json", mcp: ["mcpServers"], mcpOnly: true },
    json("opencode/opencode.json", opencode, "opencode.json"),
    json("opencode/opencode.jsonc", opencode, "opencode.jsonc"),
  ];
  if (env.OPENCODE_CONFIG_DIR) {
    files.push(...["opencode.json", "opencode.jsonc"].map((name) => json(`opencode/config-dir/${name}`, resolve(env.OPENCODE_CONFIG_DIR!), name)));
  }
  if (env.OPENCODE_CONFIG) {
    // Custom paths are mapped using the destination's environment. Limit the override to JSON
    // configs and exclude the native state/auth filenames, even if someone points the env at one.
    const file = resolve(env.OPENCODE_CONFIG);
    const name = basename(file);
    if (/\.jsonc?$/i.test(name) && !/^(?:\.|auth\.|accounts?\.|credentials?\.|sessions?\.)/i.test(name)) {
      files.push(json("opencode/override.json", dirname(file), name));
    }
  }
  if (repo) files.push(
    { id: "project/codex/config.toml", harness: "codex", scope: "project", root: repo, file: ".codex/config.toml", format: "toml", mcp: ["mcp_servers"] },
    { id: "project/claude/settings.json", harness: "claude", scope: "project", root: repo, file: ".claude/settings.json", format: "json", mcp: [] },
    { id: "project/claude/settings.local.json", harness: "claude", scope: "project", root: repo, file: ".claude/settings.local.json", format: "json", mcp: [] },
    { id: "project/claude/mcp-servers.json", harness: "claude", scope: "project", root: repo, file: ".mcp.json", format: "json", mcp: ["mcpServers"] },
    json("project/opencode/opencode.json", repo, "opencode.json", "project"),
    json("project/opencode/opencode.jsonc", repo, "opencode.jsonc", "project"),
    // OpenCode reads these after the two above, so what they set wins.
    json("project/opencode/dot-opencode/opencode.json", repo, ".opencode/opencode.json", "project"),
    json("project/opencode/dot-opencode/opencode.jsonc", repo, ".opencode/opencode.jsonc", "project"),
  );
  return files;
}

// What follows is how a restore tells the settings that restrict a tool from those that let it
// do more. It denies by default: a permission setting not known to only restrict is taken to
// loosen. A place is the keys that lead to a value.
export type Harness = HarnessConfig["harness"];
/** Undefined for a value that is not a permission setting. */
export type Kind = "restricts" | "loosens" | undefined;
export type Setting = { at: string[]; value: unknown; item?: boolean; kind: Kind };
type Table = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const isTable = (value: unknown): value is Table => value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
const table = (value: unknown): Table => (isTable(value) ? value : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const any: Check = () => true;
const aList: Check = Array.isArray;
const oneOf = (...allowed: unknown[]): Check => (value) => allowed.includes(value);

// Each tool's permission settings, then the values of them that only restrict. A name stands for
// the setting and everything under it.
const settingsNamed = (...names: string[]): string => `^(?:${names.join("|")})(?:\\.|$)`;
const CLAUDE_SETTINGS = new RegExp(settingsNamed(
  "permissions", "sandbox", "autoMode", "disableAllHooks", "disableAutoMode", "useAutoModeDuringPlan", "autoMemoryDirectory",
  "enableAllProjectMcpServers", "enabledMcpjsonServers", "disabledMcpjsonServers", "deniedMcpServers", "allowedMcpServers",
  "allowAllClaudeAiMcps", "allowedHttpHookUrls", "httpHookAllowedEnvVars", "disableClaudeAiConnectors", "disableSkillShellExecution",
  "remoteControlAtStartup", "crossSessionInbound", "worktree\\.bgIsolation", "skip\\w*(?:Prompt|Preflight)",
));
const CLAUDE_RESTRICTS: [RegExp, Check][] = [
  [/^permissions\.(?:deny|ask)$/, any],
  [/^permissions\.defaultMode$/, oneOf("default", "manual", "plan", "dontAsk")],
  [/^(?:permissions\.)?disable(?:Auto|BypassPermissions)Mode$/, oneOf("disable")],
  [/^permissions\.(?:denyInsteadOfPrompting|block(?:Reads|Writes)OutsideWorkingDirectories)$/, oneOf(true)],
  [/^sandbox\.(?:enabled|failIfUnavailable|network\.strictAllowlist)$/, oneOf(true)],
  [/^sandbox\.(?:autoAllowBashIfSandboxed|allowUnsandboxedCommands)$/, oneOf(false)],
  [/^sandbox\.(?:filesystem\.)?(?:denyRead|denyWrite)$|^sandbox\.filesystem\.ask$|^sandbox\.(?:network\.)?deniedDomains$/, aList],
  [/^sandbox\.credentials\.(?:files|envVars)$/, (value) => Array.isArray(value) && value.every((entry) => table(entry).mode === "deny")],
  [/^autoMode\.classifyAllShell$/, oneOf(true)],
  // Without "$defaults" these replace the built-in rules instead of adding to them.
  [/^autoMode\.(?:hard|soft)_deny$/, (value) => list(value).includes("$defaults")],
  [/^remoteControlAtStartup$/, oneOf(false)],
  [/^crossSessionInbound$/, oneOf("hold", "refuse")],
  [/^worktree\.bgIsolation$/, oneOf("worktree")],
  [/^disable(?:ClaudeAiConnectors|SkillShellExecution)$/, oneOf(true)],
  [/^(?:useAutoModeDuringPlan|disableAllHooks|enableAllProjectMcpServers|allowAllClaudeAiMcps|skip\w*(?:Prompt|Preflight))$/, oneOf(false)],
  [/^(?:disabledMcpjsonServers|deniedMcpServers|allowedMcpServers|allowedHttpHookUrls|httpHookAllowedEnvVars)$/, aList],
];
const CODEX_SETTINGS = new RegExp([
  settingsNamed(
    "approval_policy", "sandbox_mode", "sandbox_permissions", "sandbox_workspace_write", "default_permissions", "permissions",
    "shell_environment_policy", "notice", "auto_review", "allow_login_shell", "allow_symlinked_codex_home", "windows\\.sandbox",
    "web_search", "tools\\.web_search", "profile", "apps", "computer_use", "browser_use",
  ),
  "^features\\.\\w*(?:hook|approv|guardian|review|permission|sandbox|landlock|bwrap|network|proxy|web_search|browser|computer|exec_policy|request_rule|shell_tool|unified_exec|apps|connector|plugin)",
].join("|"));
const CODEX_RESTRICTS: [RegExp, Check][] = [
  [/^approval_policy$/, oneOf("untrusted")],
  [/^sandbox_mode$/, oneOf("read-only")],
  [/^default_permissions$/, oneOf(":read-only")],
  [/^permissions\./, oneOf("deny", "none")],
  [/^sandbox_workspace_write\.network_access$|^(?:tools\.web_search|allow_login_shell|allow_symlinked_codex_home)$/, oneOf(false)],
  [/^sandbox_workspace_write\.exclude_(?:slash_tmp|tmpdir_env_var)$/, oneOf(true)],
  [/^shell_environment_policy\.inherit$/, oneOf("none", "core")],
  [/^shell_environment_policy\.ignore_default_excludes$/, oneOf(false)],
  [/^shell_environment_policy\.(?:exclude|include_only)$/, aList],
  [/^shell_environment_policy\.filters\./, oneOf("exclude")],
  [/^apps\..*enabled$/, oneOf(false)],
  [/^web_search$/, oneOf("disabled")],
  [/^features\.(?:hooks|codex_hooks)$/, oneOf(true)],
  [/^features\.(?:apps|shell_tool|web_search\w*|browser_use\w*|computer_use)$/, oneOf(false)],
];

// A Codex profile holds the same settings as the top of the file.
const unprofiled = (harness: Harness, at: string[]): string[] => (harness === "codex" && at[0] === "profiles" && at.length > 2 ? at.slice(2) : at);

/** Where the hooks table is in a place, or -1. */
function hooksAt(harness: Harness, at: string[]): number {
  const local = unprofiled(harness, at);
  return harness !== "opencode" && local[0] === "hooks" ? at.length - local.length : -1;
}

const inPermissionBlock = (at: string[]): boolean => at.some((part) => part === "permission" || part === "permissions" || part === "policies");

/** Whether a place is an OpenCode permission rule or tools entry. The last rule that matches wins. */
export const inRules = (at: string[]): boolean => inPermissionBlock(at) || at.slice(0, -1).includes("tools");

function openCodeKind(at: string[], value: unknown): Kind {
  // Server and provider entries hold no permissions, whatever they are named.
  if (["mcp", "provider", "providers"].includes(at[0])) return undefined;
  if (at.length === 1 && at[0] === "share") return value === "disabled" ? "restricts" : "loosens";
  if (at.length === 1 && at[0] === "autoshare") return value === false ? "restricts" : "loosens";
  // The agent a session starts in can have looser rules than the one it would otherwise start in.
  if (at.length === 1 && at[0] === "default_agent") return "loosens";
  if (inPermissionBlock(at)) {
    // OpenCode 2 writes each rule of a list as a table.
    const effect = isTable(value) ? value.effect : value;
    return effect === "deny" || effect === "ask" ? "restricts" : "loosens";
  }
  // A tools map, not a model that says it can use tools.
  if (at.slice(0, -1).includes("tools")) return value === false ? "restricts" : "loosens";
  return undefined;
}

export function permissionKind(harness: Harness, at: string[], value: unknown): Kind {
  const hooks = hooksAt(harness, at);
  // A hook that answers permission prompts can approve them, and Codex's record of the hooks
  // that were reviewed lets them run.
  if (hooks >= 0) return at[hooks + 1] === "PermissionRequest" || (harness === "codex" && at[hooks + 1] === "state") ? "loosens" : undefined;
  if (harness === "opencode") return openCodeKind(at, value);
  const local = unprofiled(harness, at);
  if (harness === "codex") {
    const leaf = local.at(-1);
    if (leaf === "approvals_reviewer") return value === "user" ? "restricts" : "loosens";
    if (leaf === "approval_mode" || leaf === "default_tools_approval_mode") return value === "prompt" ? "restricts" : "loosens";
    if (local[0] === "projects") return local[2] !== "trust_level" ? undefined : value === "untrusted" ? "restricts" : "loosens";
  }
  const [settings, restricts] = harness === "claude" ? [CLAUDE_SETTINGS, CLAUDE_RESTRICTS] : [CODEX_SETTINGS, CODEX_RESTRICTS];
  const key = local.join(".");
  if (!settings.test(key)) return undefined;
  return restricts.some(([pattern, check]) => pattern.test(key) && check(value)) ? "restricts" : "loosens";
}

// What a PreToolUse hook prints to let a call run without asking, and what one prints or exits
// with to stop a call.
const APPROVES = /permissionDecision\W+allow\b|\bdecision\W+approve\b/;
const REFUSES = /permissionDecision\W+(?:deny|ask)\b|\bdecision\W+block\b|\bexit\s*\(?\s*2\b/;

/** Whether a hook approves the call it is asked about. */
export const approves = (hook: unknown): boolean => APPROVES.test(JSON.stringify(hook));

/** Whether a place is a list of hooks that run before a tool call, and so can approve it. */
export function approvalHooks(harness: Harness, at: string[]): boolean {
  const hooks = hooksAt(harness, at);
  return hooks >= 0 && at.length === hooks + 2 && at[hooks + 1] === "PreToolUse";
}

/** A matcher group cut to the hooks that `keep` takes, or undefined when none is left. */
export function hooksWhere(entry: unknown, keep: (hook: unknown) => boolean): unknown {
  if (!isTable(entry) || !Array.isArray(entry.hooks)) return keep(entry) ? entry : undefined;
  const kept = entry.hooks.filter(keep);
  return kept.length === entry.hooks.length ? entry : kept.length ? { ...entry, hooks: kept } : undefined;
}

// A group without the hooks that only approve: those stop nothing.
const guardsOf = (entry: unknown): unknown => hooksWhere(entry, (hook) => !approves(hook) || REFUSES.test(JSON.stringify(hook)));

/** Whether a place is in a hooks table. */
export const isHook = (harness: Harness, at: string[]): boolean => hooksAt(harness, at) >= 0;

/** Whether a file switches the tool's hooks off, so that none of them run. */
export const switchesHooksOff = (harness: Harness, config: Table): boolean => harness === "claude"
  ? config.disableAllHooks === true
  : harness === "codex" && [table(config.features).hooks, table(config.features).codex_hooks].includes(false);

/** Whether a Codex file selects or defines a permission profile, which a sandbox_mode replaces. */
export const usesPermissionProfile = (config: Table): boolean => config.default_permissions !== undefined ||
  config.permissions !== undefined || Object.values(table(config.profiles)).some((profile) => usesPermissionProfile(table(profile)));

/** A value that only means something whole. */
export const isWhole = (harness: Harness, at: string[]): boolean => harness === "codex" && unprofiled(harness, at).join(".") === "approval_policy";

/** OpenCode 2's ordered lists of rules, whose entries stand on their own. */
export const isRuleList = (harness: Harness, at: string[]): boolean => harness === "opencode" && (at.includes("permissions") || at.includes("policies"));

/** Each setting in a file by its place, with the entries of hook and rule lists one by one. */
function settingsOf(harness: Harness, config: Table): Setting[] {
  const found: Setting[] = [];
  const visit = (value: unknown, at: string[]): void => {
    if (isTable(value) && Object.keys(value).length && !isWhole(harness, at)) {
      for (const [key, child] of Object.entries(value)) visit(child, [...at, key]);
      return;
    }
    const kind = permissionKind(harness, at, value);
    // An auto mode denial list without "$defaults" replaces the built-in rules, so adding it can
    // loosen, yet each entry in it is a denial that goes missing with it.
    const each = harness === "claude" && /^autoMode\.(?:hard|soft)_deny$/.test(at.join(".")) ? "restricts" : kind;
    if (Array.isArray(value) && isRuleList(harness, at)) {
      found.push(...value.map((item) => ({ at, value: item, item: true, kind: permissionKind(harness, at, item) })));
    } else if (Array.isArray(value) && value.length && (hooksAt(harness, at) >= 0 || each === "restricts")) {
      found.push(...value.map((item) => ({ at, value: item, item: true, kind: each })));
    } else found.push({ at, value, kind });
  };
  for (const [key, value] of Object.entries(config)) visit(value, [key]);
  return found;
}

// An empty list restricts only where it lists what is allowed.
const ALLOWS_NOTHING = /^(?:allowedMcpServers|allowedHttpHookUrls|httpHookAllowedEnvVars)$/;

/** The restrictions a file holds: the settings that only restrict, and hooks. */
export function restrictionsOf(harness: Harness, config: Table): Setting[] {
  return settingsOf(harness, config).flatMap((setting) => {
    const { at, value, kind } = setting;
    if (Array.isArray(value) && !value.length && !ALLOWS_NOTHING.test(at.join("."))) return [];
    if (approvalHooks(harness, at)) {
      const guards = guardsOf(value);
      return guards === undefined ? [] : [{ ...setting, value: guards }];
    }
    const hooks = hooksAt(harness, at);
    return kind === "restricts" || (hooks >= 0 && !(harness === "codex" && at[hooks + 1] === "state")) ? [setting] : [];
  });
}

// Kept by the tool itself, so finding one says nothing about what this machine's owner chose: a
// project marked trusted, and the notices Codex records when a warning is dismissed.
function bookkeeping(harness: Harness, at: string[], kind: Kind): boolean {
  const [first] = unprofiled(harness, at);
  return harness === "codex" && (first === "notice" || (first === "projects" && kind !== "restricts"));
}

/** Whether a file sets permissions of its own, or has hooks. */
export function setsPermissions(harness: Harness, config: Table): boolean {
  return settingsOf(harness, config).some(({ at, value, kind }) => {
    const hooks = hooksAt(harness, at);
    // An empty block, hook list or rule list sets nothing. Another empty list is a choice.
    if (isTable(value) && !Object.keys(value).length) return false;
    if (Array.isArray(value) && !value.length && (hooks >= 0 || /^permissions\.(?:allow|deny|ask|additionalDirectories)$/.test(at.join(".")))) return false;
    return hooks >= 0 ? at.length > hooks + 1 : kind !== undefined && !bookkeeping(harness, at, kind);
  });
}

/**
 * Whether an OpenCode file has permission rules or a tools map, either of which a rule added later
 * could undo. A tools map becomes permission rules that written ones override.
 */
export const hasPermissionRules = (config: Table): boolean =>
  settingsOf("opencode", config).some(({ at, value, kind }) => kind !== undefined && inRules(at) && !(isTable(value) && !Object.keys(value).length));

// Claude Code settings that allow rules and added folders cannot get round. They do get round
// a sandbox, auto mode, dontAsk and blocked reads, and whatever is not known here.
const ALLOW_LEAVES = new RegExp([
  "^permissions\\.(?:deny|ask|allow|additionalDirectories)$",
  "^(?:permissions\\.)?disable(?:Auto|BypassPermissions)Mode$",
  "^(?:disableAllHooks|autoMemoryDirectory|skip\\w*(?:Prompt|Preflight))$",
  "^(?:enableAllProjectMcpServers|enabledMcpjsonServers|disabledMcpjsonServers|deniedMcpServers|allowedMcpServers)$",
  "^(?:remoteControlAtStartup|crossSessionInbound|worktree\\.bgIsolation)$",
].join("|"));

/** Whether nothing a Claude Code file sets would be got round by new allow rules. */
export function allowRulesLeave(config: Table): boolean {
  return settingsOf("claude", config).every(({ at, value, kind }) => {
    const key = at.join(".");
    if (kind === undefined || (isTable(value) && !Object.keys(value).length)) return true;
    if (key === "permissions.defaultMode") return ["default", "manual", "plan", "acceptEdits", "bypassPermissions"].includes(String(value));
    return ALLOW_LEAVES.test(key);
  });
}

// Lists that only grant, and auto mode's description of the machine: losing them loosens nothing.
const ONLY_GRANTS = new RegExp(settingsNamed(
  "permissions\\.(?:allow|additionalDirectories)", "autoMemoryDirectory", "enabledMcpjsonServers", "autoMode\\.(?:allow|environment)",
  "sandbox\\.(?:excludedCommands|(?:filesystem\\.)?(?:allowRead|allowWrite)|(?:network\\.)?(?:allowedDomains|allowUnixSockets|allowMachLookup))",
  "sandbox_workspace_write\\.writable_roots", "shell_environment_policy\\.set",
));

const onlyAllows = (value: unknown): boolean => value === "allow" || (isTable(value) && Object.keys(value).length > 0 && Object.values(value).every(onlyAllows));

/**
 * Whether losing the value at a place could leave the tool freer: a hook, or a permission
 * setting that may restrict. `value` is what was lost.
 */
export function couldRestrict(harness: Harness, at: ReadonlyArray<string | number>, value?: unknown): boolean {
  const keys = at.filter((part): part is string => typeof part === "string");
  const hooks = hooksAt(harness, keys);
  if (hooks >= 0) return !(harness === "codex" && keys[hooks + 1] === "state");
  if (permissionKind(harness, keys, value) === undefined || ONLY_GRANTS.test(unprofiled(harness, keys).join("."))) return false;
  return !(harness === "opencode" && onlyAllows(value));
}

/**
 * Blocks a restore never adds to when the destination file has them: anything added inside one
 * changes what it allows. Claude Code's permissions are taken setting by setting instead.
 */
export function isBlock(harness: Harness, at: string[]): boolean {
  const key = at.join(".");
  if (harness === "claude") return key === "hooks" || key === "sandbox";
  return harness === "codex" && (key === "hooks" || key === "sandbox_workspace_write" || key === "permissions");
}

/** Whether a restriction applies when a tool reads these files together. */
export function inForce(harness: Harness, guard: Setting, configs: Table[]): boolean {
  // A deny rule covers an ask rule.
  const places = harness === "claude" && guard.at[1] === "ask" ? [guard.at, ["permissions", "deny"]] : [guard.at];
  return configs.some((config) => places.some((at) => {
    let found: unknown = config;
    for (const part of at) {
      // OpenCode lets one word stand for a whole tool or for everything.
      if (harness === "opencode" && (found === "deny" || found === guard.value)) return true;
      found = table(found)[part];
    }
    if (guard.item) return hasItem(harness, guard, found);
    return isDeepStrictEqual(found, guard.value) || (harness === "opencode" && found === "deny");
  }));
}

// A hook that guards and also approves is compared as the guard it is.
const hasItem = (harness: Harness, guard: Setting, found: unknown): boolean =>
  list(found).some((value) => isDeepStrictEqual(approvalHooks(harness, guard.at) ? guardsOf(value) : value, guard.value));

// Restrictive values a tool has anyway, when nothing sets them. Only the sure ones: Claude Code
// can start in auto mode when no mode is set, and Codex's desktop app lets auto_review approve
// when no reviewer is.
const DEFAULTS: Record<Harness, [RegExp, unknown][]> = {
  claude: [
    [/^(?:disableAllHooks|enableAllProjectMcpServers|allowAllClaudeAiMcps|skipDangerousModePermissionPrompt|skipWebFetchPreflight)$/, false],
    [/^worktree\.bgIsolation$/, "worktree"],
    [/^autoMode\.(?:hard|soft)_deny$/, "$defaults"],
  ],
  codex: [[/^sandbox_workspace_write\.network_access$/, false]],
  opencode: [],
};

// Lists of what is allowed, where every further entry allows more.
const ALLOWED_LISTS = /^(?:allowedMcpServers|allowedHttpHookUrls|httpHookAllowedEnvVars|shell_environment_policy\.include_only)$/;

function isDefault(harness: Harness, key: string, value: unknown, user: Table[]): boolean {
  // Claude Code starts in "default" mode for sure only where auto mode is switched off.
  if (harness === "claude" && key === "permissions.defaultMode" && (value === "default" || value === "manual")) {
    return user.some((config) => [config.disableAutoMode, table(config.permissions).disableAutoMode].includes("disable"));
  }
  return DEFAULTS[harness].some(([pattern, unset]) => pattern.test(key) && value === unset);
}

// What a file sets at a place: one value, or none.
function setAt(config: Table, at: string[]): unknown[] {
  let found: unknown = config;
  for (const part of at) {
    if (!isTable(found) || !Object.hasOwn(found, part)) return [];
    found = found[part];
  }
  return [found];
}

/**
 * Whether a restriction holds although no file that applies here gets it from the restore: a
 * user's file has it, or the tool does unset. Any file that says otherwise may win, so none may.
 * `user` are the main user files, and `all` every file that sets permissions on this machine.
 */
export function holds(harness: Harness, guard: Setting, user: Table[], all: Table[]): boolean {
  const at = unprofiled(harness, guard.at);
  const key = at.join(".");
  // OpenCode takes the last rule that matches, wherever it is.
  if ((harness === "opencode" && inRules(guard.at)) || (guard.item && ALLOWED_LISTS.test(key))) return false;
  // An empty list of what is denied restricts nothing. An empty list of what is allowed does.
  if (Array.isArray(guard.value) && !guard.value.length && !ALLOWED_LISTS.test(key)) return true;
  const has = (found: unknown): boolean => (guard.item ? hasItem(harness, guard, found) : isDeepStrictEqual(found, guard.value));
  const userHas = user.some((config) => [guard.at, at].some((place) => setAt(config, place).some(has)));
  // The hooks of every file run, and Claude Code joins the lists of every file, so there no
  // other file takes away what the user's has.
  if (userHas && (hooksAt(harness, guard.at) >= 0 || (harness === "claude" && guard.item))) return true;
  // A Codex profile can set the same thing again.
  const set = all.flatMap((config) => {
    const profiles = harness === "codex" ? Object.keys(table(config.profiles)) : [];
    return [at, ...profiles.map((name) => ["profiles", name, ...at])].flatMap((place) => setAt(config, place));
  });
  return set.every(has) && (userHas || isDefault(harness, key, guard.value, user));
}
