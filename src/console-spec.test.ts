// The console is where literate specs are reviewed: `agentctl spec studio` opens it on a
// folder, and reading, checking, saving and sign-off go through it. These checks drive
// that server as a page would.

import "./run-state.test.ts";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TOKEN_HEADER } from "./atlas-web.ts";
import { PAGE_TIME, openPage } from "./console-recovery.test.ts";
import { ROOT, runCommand } from "./core.ts";
import { loadLiterateSpecs, loadXConfig } from "./spec-literate.ts";
import { insideGit, isGitName } from "./repo-paths.ts";
import { configPathProblem } from "./spec-paths.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

export type OpenedConsole = {
  readonly origin: string;
  readonly port: number;
  readonly id: string;
  readonly token: string;
  readonly post: (action: string, body: Record<string, unknown>) => Promise<{ status: number; body: any }>;
  readonly get: (path: string) => Promise<{ status: number; text: string }>;
  readonly stop: () => Promise<void>;
};

/** Run `agentctl spec studio --repo <repo>` (from the store at `root`) and wait for the address it prints. */
export async function openStudio(repo: string, { root = ROOT, env }: { root?: string; env?: NodeJS.ProcessEnv } = {}): Promise<OpenedConsole> {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(root, "src", "cli.ts"), "spec", "studio", "--repo", repo, "--port", "0"], {
    // A workspace root that does not exist, so the run lists no other checkout.
    env: env ?? { ...process.env, CI_ROOT: join(repo, ".no-workspace") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  const stop = async (): Promise<void> => {
    child.kill("SIGTERM");
    await exited;
  };
  try {
    const address = await new Promise<RegExpExecArray>((resolveAddress, reject) => {
      const timer = setTimeout(() => reject(new Error(`spec studio printed no address: ${output}`)), 20_000);
      const read = (chunk: unknown): void => {
        output += String(chunk);
        const match = /http:\/\/127\.0\.0\.1:(\d+)\/#\/spec\?repo=([A-Za-z0-9._-]+)\s/.exec(output);
        if (match) { clearTimeout(timer); resolveAddress(match); }
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`spec studio exited with ${code}: ${output}`)); });
    });
    const port = Number(address[1]);
    const origin = `http://127.0.0.1:${port}`;
    const get = async (path: string): Promise<{ status: number; text: string }> => {
      const response = await fetch(`${origin}${path}`);
      return { status: response.status, text: await response.text() };
    };
    const page = await get("/");
    const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/.exec(page.text)?.[1] ?? "";
    assert(page.status === 200 && page.text.includes("/console/console.js") && token !== "", "spec studio does not serve the console");
    const post = async (action: string, body: Record<string, unknown>): Promise<{ status: number; body: any }> => {
      const response = await fetch(`${origin}/api/action/${action}`, { method: "POST", headers: { "content-type": "application/json", origin, [TOKEN_HEADER]: token }, body: JSON.stringify({ repo: address[2], confirm: true, ...body }) });
      return { status: response.status, body: await response.json() };
    };
    return { origin, port, id: address[2], token, post, get, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Send bytes as they are, in the given pieces, and return what comes back. */
export function sendRaw(port: number, pieces: ReadonlyArray<Buffer | string>, gapMs = 150): Promise<string> {
  return new Promise((resolveReply, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let reply = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("no reply from the console")); }, 10_000);
    socket.on("data", (chunk) => (reply += String(chunk)));
    socket.on("close", () => { clearTimeout(timer); resolveReply(reply); });
    socket.on("error", () => {});
    socket.on("connect", async () => {
      for (const [index, piece] of pieces.entries()) {
        if (index > 0) await new Promise((wake) => setTimeout(wake, gapMs));
        socket.write(piece);
      }
    });
  });
}

/** Text from a repository reaches the page as text: no console source builds HTML from strings. */
function textOnlyPageChecks(): void {
  const sink = /\.(?:inner|outer)HTML\s*\+?=|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|\bsrcdoc\b/u;
  const sources: string[] = [join(ROOT, "web", "app.ts")];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (entry.name.endsWith(".ts")) sources.push(join(dir, entry.name));
    }
  };
  walk(join(ROOT, "web", "console", "src"));
  assert(sources.length > 5, "the console sources were not found");
  for (const file of sources) assert(!sink.test(readFileSync(file, "utf8")), `${file} builds HTML from a string; use text nodes`);
}

function put(root: string, path: string, text: string): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

const PLAIN_SPEC = "# Plain\n\n## Story: Reading\n\n> As a reader, I want a note.\n\n### A note exists\n\n```quint\ntype Note = { size: int }\n```\n";
const PACKAGE = '{\n  "name": "synthetic",\n  "private": true\n}\n';
const GIT_CONFIG = "[core]\n\trepositoryformatversion = 0\n";

/** Saving, creating and signing off write regular files inside the real spec folder, and nothing else. */
async function specWriteChecks(scratch: string): Promise<void> {
  const repo = join(scratch, "writes");
  put(repo, "package.json", PACKAGE);
  put(repo, ".git/config", GIT_CONFIG);
  mkdirSync(join(repo, ".git", "hooks"));
  put(repo, "docs/inner.md", "inner\n");
  put(repo, "spec/plain.md", PLAIN_SPEC);
  chmodSync(join(repo, "spec", "plain.md"), 0o600);
  linkSync(join(repo, "spec", "plain.md"), join(repo, "docs", "plain.before"));
  symlinkSync("../package.json", join(repo, "spec", "notes.md"));
  symlinkSync("../.git/config", join(repo, "spec", "cfg.md"));
  symlinkSync("../docs", join(repo, "spec", "linked"));
  symlinkSync("../.git/hooks", join(repo, "spec", "hooks"));
  symlinkSync("../package.json", join(repo, "spec", "lock.json"));
  put(repo, "spec/.git/inside.md", "inside\n");
  const shut = put(repo, "spec/shut.md", PLAIN_SPEC);
  chmodSync(shut, 0o444);

  const studio = await openStudio(repo);
  try {
    for (const [file, content] of [["spec/notes.md", "overwritten\n"], ["spec/cfg.md", "[core]\n\tfsmonitor = x\n"], ["spec/linked/inner.md", "overwritten\n"], ["spec/.git/inside.md", "overwritten\n"]]) {
      const saved = await studio.post("spec-save", { file, content });
      assert(saved.status === 403, `saving ${file} got ${saved.status}: ${JSON.stringify(saved.body)}`);
    }
    assert(readFileSync(join(repo, "package.json"), "utf8") === PACKAGE, "a save changed package.json");
    assert(readFileSync(join(repo, ".git", "config"), "utf8") === GIT_CONFIG, "a save changed .git/config");
    assert(readFileSync(join(repo, "docs", "inner.md"), "utf8") === "inner\n", "a save went through a linked folder");
    assert(readFileSync(join(repo, "spec", ".git", "inside.md"), "utf8") === "inside\n", "a save went into a .git folder");

    // A file shut against writing is not replaced either, although its folder takes writes.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const source = JSON.parse((await studio.get(`/api/console/spec-source?repo=${studio.id}&file=spec%2Fshut.md`)).text) as { base: string };
      const kept = await studio.post("spec-save", { file: "spec/shut.md", content: "overwritten\n", base: source.base });
      assert(kept.status === 500 && String(kept.body.message).includes("(EACCES)") && readFileSync(shut, "utf8") === PLAIN_SPEC, `a save replaced a read-only file: ${kept.status} ${JSON.stringify(kept.body)}`);
      const key = loadLiterateSpecs(repo).specs.find((spec) => spec.file === "spec/shut.md")!.rules[0].key;
      const rule = JSON.parse((await studio.get(`/api/console/spec-rule?repo=${studio.id}&file=spec%2Fshut.md&rule=${encodeURIComponent(key)}`)).text) as { base: string; content: string };
      const ruled = await studio.post("spec-rule-save", { file: "spec/shut.md", rule: key, base: rule.base, content: `${rule.content}\nMore words.\n` });
      assert(ruled.status === 500 && String(ruled.body.message).includes("(EACCES)") && readFileSync(shut, "utf8") === PLAIN_SPEC, `a rule save replaced a read-only file: ${ruled.status} ${JSON.stringify(ruled.body)}`);
    }

    const created = await studio.post("spec-new", { name: "hooks" });
    assert(created.status !== 200 && !existsSync(join(repo, ".git", "hooks", "index.md")), `a new spec went through a linked folder: ${JSON.stringify(created.body)}`);

    // Sign-off with a spec/lock.json that is a link writes nothing through it.
    const signed = await studio.post("spec-accept", {});
    assert(signed.status !== 200 && readFileSync(join(repo, "package.json"), "utf8") === PACKAGE && lstatSync(join(repo, "spec", "lock.json")).isSymbolicLink(), `sign-off wrote through a linked lock: ${JSON.stringify(signed.body).slice(0, 300)}`);

    // A save that is allowed puts a new file in place, keeps its mode, leaves no temporary
    // file, and keeps text that arrives with a character split across two writes.
    const loaded = JSON.parse((await studio.get(`/api/console/spec-source?repo=${studio.id}&file=spec%2Fplain.md`)).text) as { base: string };
    const body = Buffer.from(JSON.stringify({ repo: studio.id, confirm: true, file: "spec/plain.md", content: `${PLAIN_SPEC}\nA \u2014 B\n`, base: loaded.base }), "utf8");
    const cut = body.indexOf(Buffer.from("\u2014")) + 1;
    const head = ["POST /api/action/spec-save HTTP/1.1", `Host: 127.0.0.1:${studio.port}`, `Origin: ${studio.origin}`, "Content-Type: application/json", `${TOKEN_HEADER}: ${studio.token}`, `Content-Length: ${body.length}`, "Connection: close", "", ""].join("\r\n");
    const reply = await sendRaw(studio.port, [Buffer.concat([Buffer.from(head), body.subarray(0, cut)]), body.subarray(cut)]);
    assert(reply.startsWith("HTTP/1.1 200 "), `a split save got: ${reply.slice(0, 200)}`);
    assert(readFileSync(join(repo, "spec", "plain.md"), "utf8").endsWith("\nA \u2014 B\n"), "a split save changed the text");
    assert(readFileSync(join(repo, "docs", "plain.before"), "utf8") === PLAIN_SPEC, "a save wrote into the file instead of replacing it");
    assert(process.platform === "win32" || (statSync(join(repo, "spec", "plain.md")).mode & 0o777) === 0o600, "a save changed the file's mode");
    assert(readdirSync(join(repo, "spec")).every((name) => !name.endsWith(".tmp")), "a save left a temporary file");
  } finally {
    await studio.stop();
  }
}

/** The rule editor's save holds to the same rule as the source editor's. */
async function ruleWriteChecks(scratch: string): Promise<void> {
  const repo = join(scratch, "rule-writes");
  put(repo, "x.json", JSON.stringify({ spec: { dir: "linked/specs" } }));
  put(repo, "docs/specs/plain.md", PLAIN_SPEC);
  symlinkSync("docs", join(repo, "linked"));
  const key = loadLiterateSpecs(repo).specs[0]?.rules[0]?.key;
  assert(key !== undefined, "the linked spec folder was not read");
  const studio = await openStudio(repo);
  try {
    const read = await studio.get(`/api/console/spec-rule?repo=${studio.id}&file=linked%2Fspecs%2Fplain.md&rule=${encodeURIComponent(key)}`);
    assert(read.status === 200, `the rule was not served: ${read.status} ${read.text.slice(0, 200)}`);
    const rule = JSON.parse(read.text) as { base: string; content: string };
    const saved = await studio.post("spec-rule-save", { file: "linked/specs/plain.md", rule: key, base: rule.base, content: `${rule.content}\nMore words.\n` });
    assert(saved.status === 403 && String(saved.body.message).includes("linked is a symbolic link"), `a rule save went through a linked folder: ${saved.status} ${JSON.stringify(saved.body)}`);
    assert(readFileSync(join(repo, "docs", "specs", "plain.md"), "utf8") === PLAIN_SPEC, "a refused rule save changed the spec");
  } finally {
    await studio.stop();
  }
}

/** What x.json and package.json name is read only from inside the repository. */
async function specPathChecks(scratch: string): Promise<void> {
  const outside = "SYNTHETIC-OUTSIDE-TEXT";
  put(scratch, "outside/private/notes.md", `# Notes\n\n${outside}\n`);
  put(scratch, "outside/src/contract.ts", "//@ ensures result >= 0\nexport function outsideContract(): number { return 1; }\n");
  put(scratch, "outside/src/contract.test.ts", "// Covers spec/outsideCited.md\n");
  const cases: Array<[string, Record<string, unknown>, string, (repo: string) => void]> = [
    ["parent", { spec: { dir: "../outside" } }, "spec.dir", () => {}],
    ["absolute", { spec: { dir: join(scratch, "outside") } }, "spec.dir", () => {}],
    ["linked", { spec: { dir: "vendor/private" } }, "spec.dir", (repo) => symlinkSync("../outside", join(repo, "vendor"))],
    // A default folder that is a link is not walked, and nothing is reported for it.
    ["linked-default", {}, "", (repo) => symlinkSync("../outside", join(repo, "spec"))],
    ["linked-cache", {}, "", (repo) => symlinkSync("../outside", join(repo, ".spec-cache"))],
    ["git", { spec: { dir: ".git" } }, "spec.dir", (repo) => put(repo, ".git/notes.md", `# Notes\n\n${outside}\n`)],
    ["owner", { spec: { owners: { ext: "../outside" } } }, "spec.owners.ext", () => {}],
    ["owner-linked", { spec: { owners: { ext: "pkg" } } }, "", (repo) => { mkdirSync(join(repo, "pkg")); symlinkSync("../../outside/src", join(repo, "pkg", "src")); }],
    ["cache", { cacheDir: "../outside" }, "cacheDir", () => {}],
  ];
  for (const [name, config, field, arrange] of cases) {
    const repo = join(scratch, name);
    put(repo, "x.json", JSON.stringify(config));
    arrange(repo);
    if (name !== "linked-default") put(repo, "spec/plain.md", PLAIN_SPEC);
    const loaded = loadXConfig(repo);
    // One issue per config file, which names each folder it leaves out.
    if (field) assert(loaded.issues.some((issue) => issue.message.includes(`${field} "`)), `${name}: x.json ${field} was not reported: ${JSON.stringify(loaded.issues)}`);
    else assert(loaded.issues.length === 0, `${name}: x.json names nothing to refuse: ${JSON.stringify(loaded.issues)}`);
    const studio = await openStudio(repo);
    try {
      const specs = await studio.get(`/api/console/specs?repo=${studio.id}`);
      assert(specs.status === 200 && !["outside/", "pkg/src/", outside, "outsideContract", "outsideCited"].some((text) => specs.text.includes(text)), `${name}: the console shows something outside the repository: ${specs.text.slice(0, 300)}`);
      for (const file of ["../outside/private/notes.md", "vendor/private/notes.md", "spec/private/notes.md", ".git/notes.md"]) {
        const source = await studio.get(`/api/console/spec-source?repo=${studio.id}&file=${encodeURIComponent(file)}`);
        assert(!source.text.includes(outside), `${name}: spec-source served ${file}`);
      }
      if (field === "spec.dir" || name === "linked-default") {
        const created = await studio.post("spec-new", { name: "extra" });
        assert(created.status !== 200 && !existsSync(join(scratch, "outside", "extra")), `${name}: a new spec was written outside the repository: ${JSON.stringify(created.body)}`);
      }
    } finally {
      await studio.stop();
    }
    const check = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "spec", "check", "--repo", repo, "--json"], { timeoutMs: 60_000 });
    assert(!["pkg/src/", outside, "outsideContract", "outsideCited"].some((text) => `${check.stdout}${check.stderr}`.includes(text)), `${name}: spec check printed text from outside the repository`);
  }
}

/** A config or trace file that is a link out of the repository is not read. */
function specFileLinkChecks(scratch: string): void {
  const away = "QZXV";
  put(scratch, "away/x.json", `${away} is not JSON\n`);
  put(scratch, "away/package.json", JSON.stringify({ specOwners: { [away]: "../elsewhere" } }));
  put(scratch, "away/traces/one.jsonl", `${away} is not JSON\n`);
  const cases: Array<[string, string, (repo: string) => void]> = [
    ["x-file", "x.json resolves outside the repository", (repo) => symlinkSync("../away/x.json", join(repo, "x.json"))],
    ["package-file", "package.json resolves outside the repository", (repo) => symlinkSync("../away/package.json", join(repo, "package.json"))],
    ["traces-folder", "test/traces leads outside the repository", (repo) => { mkdirSync(join(repo, "test")); symlinkSync("../../away/traces", join(repo, "test", "traces")); }],
    ["trace-file", "test/traces/one.jsonl leads outside the repository", (repo) => { mkdirSync(join(repo, "test", "traces"), { recursive: true }); symlinkSync("../../../away/traces/one.jsonl", join(repo, "test", "traces", "one.jsonl")); }],
  ];
  for (const [name, expected, arrange] of cases) {
    const repo = join(scratch, name);
    put(repo, "spec/plain.md", PLAIN_SPEC);
    arrange(repo);
    const check = runCommand(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "spec", "check", "--repo", repo, "--json"], { timeoutMs: 60_000 });
    const printed = `${check.stdout}${check.stderr}`;
    assert(!printed.includes(away), `${name}: spec check printed text from outside the repository: ${printed.slice(0, 600)}`);
    assert(printed.includes(expected), `${name}: spec check did not say "${expected}": ${printed.slice(0, 600)}`);
  }
}

/**
 * A link that leaves the spec folder, or goes through a link in it, is reported the same way
 * whether or not the file it names exists, so the check tells nothing about other folders.
 */
function specLinkTargetChecks(scratch: string): void {
  put(scratch, "beyond/present.txt", "present\n");
  const repo = join(scratch, "spec-links");
  put(repo, "spec/index.md", PLAIN_SPEC.replace("# Plain\n", "# Plain\n\nSee [present](../../beyond/present.txt), [absent](../../beyond/absent.txt), [linked present](./out/present.txt), [linked absent](./out/absent.txt), [notes](./notes.txt) and [missing](./missing.txt).\n"));
  put(repo, "spec/notes.txt", "notes\n");
  symlinkSync("../../beyond", join(repo, "spec", "out"));
  const messages = loadLiterateSpecs(repo).issues.filter((issue) => issue.path === "links").map((issue) => issue.message);
  const expected = [
    'link "../../beyond/present.txt" leaves spec/',
    'link "../../beyond/absent.txt" leaves spec/',
    'broken spec link "./out/present.txt" -> spec/out/present.txt goes through spec/out, a symbolic link, which spec links do not follow',
    'broken spec link "./out/absent.txt" -> spec/out/absent.txt goes through spec/out, a symbolic link, which spec links do not follow',
    'broken spec link "./missing.txt" -> spec/missing.txt does not exist',
  ];
  assert(JSON.stringify(messages) === JSON.stringify(expected), `the spec link check depends on files outside the spec folder: ${JSON.stringify(messages)}`);
}

function pathRuleChecks(scratch: string): void {
  for (const name of [".git", ".GIT", ".Git.", ".git ", "git~1", "GIT~1", ".g\u200cit", ".git::$INDEX_ALLOCATION", "GIT~1::$INDEX_ALLOCATION", ".git. :stream"]) assert(isGitName(name), `${JSON.stringify(name)} names .git`);
  for (const name of [".github", "git", ".gitignore", "x.git", ".github:stream", "notes:.git"]) assert(!isGitName(name), `${JSON.stringify(name)} does not name .git`);
  // The checks that follow links name .git the same way.
  for (const path of [".git::$INDEX_ALLOCATION/hooks", "a/.g\u200cit/config", "GIT~1/HEAD", ".Git./config"]) assert(insideGit(path), `${JSON.stringify(path)} is inside .git`);
  for (const path of [".github/workflows", "docs/notes:.git", "x.git/a"]) assert(!insideGit(path), `${JSON.stringify(path)} is not inside .git`);
  for (const value of ["spec", "docs/spec", ".", "apps/billing"]) assert(configPathProblem(scratch, value) === undefined, `${value} stays inside the repository`);
  for (const value of ["..", "../x", "a/../../x", "/etc", "C:\\temp", ".git/hooks", ".git::$INDEX_ALLOCATION/x"]) assert(configPathProblem(scratch, value) !== undefined, `${value} must be refused`);
}

const INSTALLED_READ_ONLY = "This copy of the store is read-only, so nothing in it can be written or signed off here. Pick another repository, or start one with New app.";

/**
 * An installed build writes nothing into its own folder, however the file system would let it:
 * "self" is read-only there and every spec write is refused, since a write inside the desktop
 * app breaks its signature. A repository of the workspace stays writable.
 */
async function installedStoreChecks(scratch: string): Promise<void> {
  // This code as Homebrew installs it: in its Cellar, with no checkout around it.
  const store = join(scratch, "Cellar", "agent-sync", "0.0.0", "libexec");
  mkdirSync(store, { recursive: true });
  for (const name of ["bin", "blueprints", "integrations", "package.json", "profiles", "repos", "scripts", "skills", "src", "web"]) cpSync(join(ROOT, name), join(store, name), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(store, "node_modules"), "dir");
  put(store, "spec/plain.md", PLAIN_SPEC);
  put(store, "prototype/home.html", "<!doctype html><title>Home</title><h1>Home</h1>\n");
  const workspace = join(scratch, "installed-workspace");
  put(workspace, "app/.git/config", GIT_CONFIG);
  put(workspace, "app/package.json", PACKAGE);
  const home = join(scratch, "installed-home");
  const env = {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"), HOME: home, USERPROFILE: home, CI_ROOT: workspace, CI_AGENT_SYNC_STATE: join(home, "state"),
    CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude"), XDG_CONFIG_HOME: join(home, "config"), HERMES_HOME: join(home, "hermes"),
  };

  const studio = await openStudio(store, { root: store, env });
  try {
    const status = JSON.parse((await studio.get("/api/console/status?repo=self")).text) as { read_only?: string };
    assert(status.read_only === INSTALLED_READ_ONLY, `an installed store is not read-only: ${JSON.stringify(status.read_only)}`);
    const source = JSON.parse((await studio.get("/api/console/spec-source?repo=self&file=spec%2Fplain.md")).text) as { base: string };
    const key = loadLiterateSpecs(store).specs[0].rules[0].key;
    const rule = JSON.parse((await studio.get(`/api/console/spec-rule?repo=self&file=spec%2Fplain.md&rule=${encodeURIComponent(key)}`)).text) as { base: string; content: string };
    for (const [action, body, code] of [
      ["spec-new", { name: "notes" }, 409],
      ["spec-save", { file: "spec/plain.md", content: "overwritten\n", base: source.base }, 403],
      ["spec-accept", {}, 409],
      ["spec-rule-save", { file: "spec/plain.md", rule: key, base: rule.base, content: `${rule.content}\nMore words.\n` }, 403],
      ["prototype-notes", { notes: [], base: "" }, 403],
      ["skills-link", { agents: ["claude"] }, 409],
    ] as const) {
      const refused = await studio.post(action, { repo: "self", ...body });
      assert(refused.status === code && JSON.stringify(refused.body).includes(INSTALLED_READ_ONLY), `${action} in an installed store got ${refused.status}: ${JSON.stringify(refused.body).slice(0, 300)}`);
    }
    assert(readFileSync(join(store, "spec", "plain.md"), "utf8") === PLAIN_SPEC, "a refused save changed the installed store");
    for (const made of ["spec/notes", "spec/lock.json", "prototype/notes.json", ".claude"]) assert(!existsSync(join(store, made)), `a refused write made ${made} in the installed store`);

    const created = await studio.post("spec-new", { repo: "app", name: "notes" });
    assert(created.status === 200 && existsSync(join(workspace, "app", "spec")), `a workspace repository is not writable: ${created.status} ${JSON.stringify(created.body)}`);
  } finally {
    await studio.stop();
  }
}

/** In a read-only repository each editor still opens, and its save button is off and says why. */
async function readOnlyEditorChecks(): Promise<void> {
  const file = "spec/notes/index.md";
  const key = "Story: Keep notes / The notebook has a limit";
  const rule = { story: "Story: Keep notes", heading: "The notebook has a limit", key, prose: "At most a hundred notes.", quintBlocks: [], declarations: [], line: 7 };
  const spec = { file, moduleName: "notes", title: "Notes", intro: "", stories: [{ title: "Story: Keep notes", text: "> As a writer", line: 5, rules: [rule] }], rules: [rule], graph: { moduleName: "notes", file, nodes: [], edges: [], invariants: [], goals: [] }, lines: 9 };
  const fixture = JSON.parse(readFileSync(join(ROOT, "src", "fixtures", "status", "status-demo-notes.json"), "utf8"));
  const note = { id: "n1", prototype: "home", selector: "h1", text: "Home", x: 0.5, y: 0.5, comment: "Larger", status: "open", created_at: PAGE_TIME };
  const answers = (readOnly: string | undefined) => ({
    "/api/console/status": { ...fixture, read_only: readOnly },
    "/api/console/specs": { status: "ok", repo: fixture.repo, config: { specDir: "spec", mode: "typescript", source: "src", exclude: [], owners: {} }, specs: [spec], issues: [], review: { lockPresent: false, findings: [] }, registry: { present: false, entries: [], issues: [] } },
    "/api/console/spec-source": { status: "ok", file, content: "# Notes\n", base: "s1" },
    "/api/console/spec-rule": { status: "ok", file, rule: key, line: 7, base: "r1", content: "### The notebook has a limit\n", eol: "lf" },
    "/api/console/prototypes": { status: "ok", repo: fixture.repo.id, folder: true, prototypes: [{ name: "home", file: "prototype/home.html", bytes: 10, modified: PAGE_TIME }], skipped: 0, notes: [note], base: "n1" },
  });
  const address = (query: string) => `#/spec?repo=${fixture.repo.id}&spec=${encodeURIComponent(file)}&${query}`;

  // The control: where writes are taken, Save spec is offered.
  const writable = await openPage(address("view=source"), answers(undefined));
  assert(writable.button("Save spec") && !writable.button("Save spec")!.disabled, "a writable repository cannot save a spec, so the checks below prove nothing");

  const page = await openPage(address("view=source"), answers(INSTALLED_READ_ONLY));
  const says = () => page.content().textContent.includes(INSTALLED_READ_ONLY);
  assert(page.button("Save spec")?.disabled && says(), `the source editor of a read-only repository: ${page.content().textContent.slice(0, 300)}`);
  await page.go(address("tab=rules"));
  await page.click(page.button("Edit"));
  const area = page.document.querySelector(".rule-source")!;
  assert(page.button("Save rule")?.disabled && page.document.querySelector(".rule-editor")!.textContent.includes(INSTALLED_READ_ONLY), "the rule editor of a read-only repository offers Save rule");
  area.value = "### The notebook has a new limit\n";
  area.dispatch("input");
  area.dispatch("keydown", { key: "Enter", metaKey: true });
  await page.settle();
  assert(!page.document.querySelector(".dialog"), "the keyboard saves a rule of a read-only repository");
  await page.go(address("tab=coverage"));
  await page.click(page.button("Mark done"));
  assert(page.button("Save notes")?.disabled && page.document.querySelector(".proto-save")!.textContent.includes(INSTALLED_READ_ONLY), "the prototype notes of a read-only repository offer Save notes");
  assert(page.requests.every((request) => !request.startsWith("POST ")), `a read-only repository was written: ${page.requests.join(", ")}`);
}

export async function consoleSpecChecks(): Promise<void> {
  textOnlyPageChecks();
  const scratch = mkdtempSync(join(tmpdir(), "agent-sync-console-"));
  try {
    pathRuleChecks(scratch);
    await specWriteChecks(scratch);
    await ruleWriteChecks(scratch);
    await specPathChecks(scratch);
    specFileLinkChecks(scratch);
    specLinkTargetChecks(scratch);
    await installedStoreChecks(scratch);
    await readOnlyEditorChecks();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
