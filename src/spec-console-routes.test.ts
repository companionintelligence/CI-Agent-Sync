// The rule editor, review diff and prototype routes over HTTP, against a console started on
// port 0 with a scratch workspace: what each serves, the sandbox headers on a prototype, that
// the new actions keep the token, confirmation and same-origin guards, that a body decodes whole
// however it arrives, and that an error never shows a path of this machine.

import "./run-state.test.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { PAGE_POLICY, TOKEN_HEADER, publicDetail } from "./atlas-web.ts";
import { hidePaths, listedFolder } from "./console-api.ts";
import { HOME, ROOT, commandPath } from "./core.ts";
import { serializeNotes, type PrototypeNote } from "./prototype-notes.ts";
import { sectionHash, sectionText } from "./spec-sections.ts";
import { ADD_RULE, NOTES_SPEC } from "./spec-rule-edit.test.ts";
import { FLOW_HTML, sampleNote } from "./prototypes.test.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function writeRel(root: string, rel: string, data: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
}

type Answer = { status: number; headers: Record<string, string | string[] | undefined>; text: string };

// node:http, not fetch: a test must be able to send any Origin and read every body to the end.
function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return new Promise((resolveAnswer, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }), ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolveAnswer({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    sent.on("error", reject);
    sent.end(body);
  });
}

/**
 * A POST whose body arrives in two writes, cut at byte `at` (inside a character when `at` is),
 * the way a slow connection can deliver it.
 */
function callSplit(port: number, path: string, headers: Record<string, string>, body: string, at: number): Promise<Answer> {
  const bytes = Buffer.from(body, "utf8");
  return new Promise((resolveAnswer, reject) => {
    const sent = httpRequest({ host: "127.0.0.1", port, method: "POST", path, headers: { ...headers, "content-length": String(bytes.length) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolveAnswer({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    sent.on("error", reject);
    sent.write(bytes.subarray(0, at));
    setTimeout(() => sent.end(bytes.subarray(at)), 50);
  });
}

/** The byte just inside the first "€" of `body` as JSON: a cut there splits the character. */
function insideEuro(body: string): number {
  const at = Buffer.from(body, "utf8").indexOf(Buffer.from("€", "utf8"));
  assert(at >= 0, "the body has no character to split");
  return at + 1;
}

/** Paths in an error the routes did not expect are named, never spelled out. */
function pathHidingChecks(workspace: string): void {
  const saved = process.env.CI_ROOT;
  process.env.CI_ROOT = workspace;
  try {
    const shown = publicDetail(new Error(`EACCES: permission denied, open '${join(workspace, "demo", "spec", "notes.md")}'`));
    assert(shown === `Error: EACCES: permission denied, open '<workspace>${sep}demo${sep}spec${sep}notes.md'`, `a workspace path reached the page: ${shown}`);
    const resolved = publicDetail(new Error(`ENOENT: no such file or directory, open '${join(realpathSync(workspace), "x.md")}'`));
    assert(resolved === `Error: ENOENT: no such file or directory, open '<workspace>${sep}x.md'`, `a resolved workspace path reached the page: ${resolved}`);
    assert(hidePaths(`${join(ROOT, "src", "cli.ts")} failed`) === `<store>${sep}src${sep}cli.ts failed`, "this store's path reached the page");
    assert(hidePaths(`read ${join(HOME, "notes.txt")}: denied`) === `read ~${sep}notes.txt: denied`, "the home folder reached the page");
    assert(hidePaths(`${HOME}x${sep}notes.txt`) === `${HOME}x${sep}notes.txt` && hidePaths("plain text") === "plain text", "a path that only starts like a named folder was renamed");

    // The repository list names folders the same way, and any other folder by its name alone.
    const away = join(sep, "ci-console-example", "workspace");
    assert(listedFolder(away, away) === "<workspace>" && listedFolder(join(away, "demo"), away) === "<workspace>/demo" && listedFolder(join(away, "group", "my notes"), away) === "<workspace>/group/my notes", "the repository list spells out a workspace folder");
    assert(listedFolder(join(`${away}2`, "demo"), away) === "…/demo" && listedFolder(join(sep, "ci-console-example", "opened"), away) === "…/opened", "the repository list spells out a folder outside the workspace");
    assert(listedFolder(join(HOME, "work", "demo"), away) === `~${sep}work${sep}demo`, "the repository list does not show a folder under the home folder from ~");
    const store = listedFolder(ROOT, away);
    assert(store === "<store>" || store.startsWith("~"), `the repository list shows this store as ${store}`);
  } finally {
    if (saved === undefined) delete process.env.CI_ROOT;
    else process.env.CI_ROOT = saved;
  }
}

function startConsole(workspace: string): Promise<{ port: number; stop: () => void }> {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "atlas", "--port", "0"], { cwd: ROOT, env: { ...process.env, CI_ROOT: workspace }, stdio: ["ignore", "pipe", "pipe"] });
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  return new Promise((resolveStart, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      stop();
      reject(new Error(`the console did not start within 10 seconds: ${output}`));
    }, 10_000);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      const match = /http:\/\/127\.0\.0\.1:(\d+)/u.exec(output);
      if (match) {
        clearTimeout(timer);
        resolveStart({ port: Number(match[1]), stop });
      }
    });
    child.stderr.on("data", (chunk) => { output += String(chunk); });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function json(answer: Answer): Record<string, any> {
  try {
    return JSON.parse(answer.text);
  } catch {
    throw new Error(`expected JSON, got ${answer.status}: ${answer.text.slice(0, 200)}`);
  }
}

export async function specConsoleRouteChecks(): Promise<void> {
  // The console never frames a prototype with the console's own origin.
  for (const file of ["web/console/src/views/prototypes.ts", "web/console/console.js"]) {
    const source = readFileSync(join(ROOT, file), "utf8");
    assert(source.includes("allow-scripts") && !source.includes("allow-same-origin"), `${file} does not frame prototypes with sandbox="allow-scripts" alone`);
  }

  const workspace = mkdtempSync(join(tmpdir(), "ci-console-routes-"));
  pathHidingChecks(workspace);
  const demo = join(workspace, "demo");
  writeRel(demo, "spec/notes.md", NOTES_SPEC);
  writeRel(demo, "prototype/flow.html", FLOW_HTML);
  writeRel(demo, "prototype/plain.txt", "not a page\n");
  writeRel(workspace, "secret.html", "<p>TOP SECRET outside the repo</p>\n");
  symlinkSync(join(workspace, "secret.html"), join(demo, "prototype", "escape.html"));
  const git = commandPath("git");
  if (git) spawnSync(git, ["init", "-q", demo], { stdio: "ignore", timeout: 10_000 });
  else mkdirSync(join(demo, ".git"));
  // A second checkout whose prototype folder is a link out of it.
  const linked = join(workspace, "linked");
  mkdirSync(join(linked, ".git"), { recursive: true });
  writeRel(workspace, "elsewhere/flow.html", FLOW_HTML);
  symlinkSync(join(workspace, "elsewhere"), join(linked, "prototype"));

  const server = await startConsole(workspace);
  const { port } = server;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const page = await call(port, "GET", "/");
    const token = /<meta name="agent-atlas-token" content="([A-Za-z0-9_-]{43})" \/>/u.exec(page.text)?.[1] ?? "";
    assert(token !== "", "the console page carries no token");
    // The console loads and frames this server's own pages only, and no page may frame it.
    assert(page.headers["content-security-policy"] === PAGE_POLICY && PAGE_POLICY === "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; frame-src 'self'", `the console page's policy is wrong: ${page.headers["content-security-policy"]}`);
    assert(!/<script(?![^>]*\ssrc=)|<style|\sstyle=|\son[a-z]+=/iu.test(page.text), "the console page has inline script or style that its policy refuses");
    const read = (path: string, headers: Record<string, string> = {}) => call(port, "GET", path, headers);
    const fromPage = { "content-type": "application/json", origin, [TOKEN_HEADER]: token };
    const post = (name: string, body: unknown, headers: Record<string, string> = fromPage) => call(port, "POST", `/api/action/${name}`, headers, typeof body === "string" ? body : JSON.stringify(body));

    // ---- the repository list ----
    // Checkouts by id, each folder shown without an absolute path of this machine.
    const repos = await read("/api/console/repos");
    const strings = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []);
    const spelled = strings(json(repos)).filter((text) => isAbsolute(text) || [workspace, realpathSync(workspace), ROOT].some((path) => text.includes(path)));
    assert(repos.status === 200 && spelled.length === 0, `the repository list shows paths of this machine: ${spelled.join(", ")}`);
    if (!realpathSync(workspace).startsWith(`${HOME}${sep}`)) {
      const rows = json(repos).repos as Array<{ id: string; display: string }>;
      assert(json(repos).root === "<workspace>" && rows.find((row) => row.id === "demo")?.display === "<workspace>/demo", `the repository list does not name the workspace: ${repos.text.slice(0, 400)}`);
    }

    // ---- prototypes ----
    const listed = await read("/api/console/prototypes?repo=demo");
    const list = json(listed);
    assert(listed.status === 200 && list.folder === true && JSON.stringify(list.prototypes.map((item: { name: string }) => item.name)) === JSON.stringify(["flow"]) && list.skipped === 1, `the prototype list is wrong: ${listed.text}`);

    const served = await read("/api/console/prototype?repo=demo&name=flow", { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" });
    const csp = String(served.headers["content-security-policy"] ?? "");
    for (const directive of ["sandbox allow-scripts", "default-src 'none'", "style-src 'unsafe-inline'", "script-src 'unsafe-inline'", "img-src data:"]) {
      assert(csp.split(";").map((part) => part.trim()).includes(directive), `the prototype CSP lacks ${directive}: ${csp}`);
    }
    const directives = csp.split(";").map((part) => part.trim());
    assert(!csp.includes("allow-same-origin") && !csp.includes("connect-src") && directives.filter((part) => !part.startsWith("frame-ancestors ")).every((part) => !/https?:/u.test(part)), `the prototype CSP lets the page out of its sandbox: ${csp}`);
    assert(served.status === 200 && String(served.headers["content-type"]).startsWith("text/html") && served.headers["x-content-type-options"] === "nosniff", "a prototype is not served as nosniff HTML");
    // Only the console's own origin may frame a prototype.
    assert(served.headers["x-frame-options"] === "SAMEORIGIN" && directives.includes(`frame-ancestors 'self' ${origin}`), `the console cannot frame a prototype, or another page can: ${csp}`);
    assert(served.text.includes("<title>Save flow</title>") && served.text.includes('<script data-agent-atlas="comment-mode">') && served.text.includes(JSON.stringify(origin)), "the served prototype lost its content or its comment script");
    assert(!served.text.includes(token) && !served.text.includes("agent-atlas-token"), "a prototype was served with the console's token");

    for (const [name, status] of [["../secret", 400], ["..", 400], ["a/b", 400], ["a%2Fb", 400], ["%2e%2e", 400], ["flow.html", 400], ["", 400], ["escape", 403], ["plain", 404], ["missing", 404]] as const) {
      const answer = await read(`/api/console/prototype?repo=demo&name=${name}`);
      assert(answer.status === status && !answer.text.includes("TOP SECRET") && String(answer.headers["content-security-policy"]).startsWith("sandbox allow-scripts"), `prototype ${name} answered ${answer.status}, not ${status}`);
    }
    for (const [path, status] of [["/api/console/prototype?repo=linked&name=flow", 403], ["/api/console/prototypes?repo=linked", 403], ["/api/console/prototype?repo=..%2Fdemo&name=flow", 404], ["/api/console/prototypes?repo=nothing", 404]] as const) {
      const answer = await read(path);
      assert(answer.status === status, `${path} answered ${answer.status}, not ${status}`);
    }
    assert((await read("/api/console/prototype?repo=demo&name=flow", { "sec-fetch-site": "cross-site" })).status === 403, "another site could load a prototype through the console");
    // A prototype loads in a frame only: as a page of its own it could navigate anywhere.
    const asPage = await read("/api/console/prototype?repo=demo&name=flow", { "sec-fetch-site": "same-origin", "sec-fetch-dest": "document" });
    assert(asPage.status === 403 && !asPage.text.includes("Save flow") && String(asPage.headers["content-security-policy"]).startsWith("sandbox allow-scripts"), `a prototype opened as a page of its own: ${asPage.status}`);
    assert(served.headers["x-dns-prefetch-control"] === "off", "a prototype may prefetch DNS");

    // ---- prototype notes ----
    const note = sampleNote();
    for (const [label, headers, body, status] of [
      ["without the token", { "content-type": "application/json", origin }, { repo: "demo", notes: [note], base: "", confirm: true }, 403],
      ["without confirmation", fromPage, { repo: "demo", notes: [note], base: "" }, 400],
      ["from another origin", { ...fromPage, origin: "http://attacker.test" }, { repo: "demo", notes: [note], base: "", confirm: true }, 403],
      ["as text/plain", { ...fromPage, "content-type": "text/plain" }, { repo: "demo", notes: [note], base: "", confirm: true }, 415],
      ["with an unknown field", fromPage, { repo: "demo", notes: [{ ...note, html: "<b>" }], base: "", confirm: true }, 400],
      ["with too many notes", fromPage, { repo: "demo", notes: Array.from({ length: 501 }, (_, index) => ({ ...note, id: `n${index}` })), base: "", confirm: true }, 400],
      ["over 128 KB as a file", fromPage, { repo: "demo", notes: Array.from({ length: 70 }, (_, index) => ({ ...note, id: `n${index}`, comment: "x".repeat(2_000) })), base: "", confirm: true }, 400],
      ["for a repo outside the workspace", fromPage, { repo: "../demo", notes: [note], base: "", confirm: true }, 404],
    ] as const) {
      const answer = await post("prototype-notes", body, headers);
      assert(answer.status === status, `prototype-notes ${label} answered ${answer.status}, not ${status}: ${answer.text.slice(0, 200)}`);
    }
    // fetch, because it reads an early 413 while the body is still being sent; every body is read.
    const oversized = await fetch(`${origin}/api/action/prototype-notes`, { method: "POST", headers: fromPage, body: JSON.stringify({ repo: "demo", notes: [note], base: "", padding: "x".repeat(300_000), confirm: true }) });
    const oversizedText = await oversized.text();
    assert(oversized.status === 413, `an oversized notes body answered ${oversized.status}: ${oversizedText.slice(0, 200)}`);
    const notesPath = join(demo, "prototype", "notes.json");
    let missing = false;
    try {
      readFileSync(notesPath);
    } catch {
      missing = true;
    }
    assert(missing, "a refused notes save wrote prototype/notes.json");

    const saved = await post("prototype-notes", { repo: "demo", notes: [note], base: "", confirm: true });
    const savedBody = json(saved);
    assert(saved.status === 200 && savedBody.status === "ok" && readFileSync(notesPath, "utf8") === serializeNotes([note]), `notes were not saved: ${saved.text}`);
    const stale = await post("prototype-notes", { repo: "demo", notes: [], base: "", confirm: true });
    assert(stale.status === 409 && readFileSync(notesPath, "utf8") === serializeNotes([note]), "a stale notes save overwrote the file");
    const relisted = json(await read("/api/console/prototypes?repo=demo"));
    assert(relisted.base === savedBody.base && relisted.notes.length === 1 && relisted.notes[0].id === note.id, "the saved notes are not listed with their hash");

    // A body whose characters arrive split across two chunks is decoded whole.
    const euroNotes: PrototypeNote[] = Array.from({ length: 15 }, (_, index) => sampleNote({ id: `e${index}`, comment: "€".repeat(2_000) }));
    const euroBody = JSON.stringify({ repo: "demo", notes: euroNotes, base: relisted.base, confirm: true });
    const euroSaved = await callSplit(port, "/api/action/prototype-notes", fromPage, euroBody, insideEuro(euroBody));
    assert(euroSaved.status === 200 && readFileSync(notesPath, "utf8") === serializeNotes(euroNotes), `notes split across chunks were not saved whole: ${euroSaved.status} ${euroSaved.text.slice(0, 200)}`);

    // Files the server cannot read are refused by their path in the repository.
    if (process.getuid?.() === 0) {
      console.log("skipped: unreadable files over HTTP (running as root, which reads any file)");
    } else {
      writeRel(demo, "prototype/locked.html", FLOW_HTML);
      writeRel(demo, "spec/locked.md", "# Locked\n\nUnreadable.\n");
      const shut = [join(demo, "prototype", "locked.html"), notesPath, join(demo, "spec", "locked.md")];
      for (const path of shut) chmodSync(path, 0o000);
      try {
        const lockedPage = await read("/api/console/prototype?repo=demo&name=locked", { "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" });
        assert(lockedPage.status === 403 && lockedPage.text === "prototype/locked.html cannot be read (EACCES)\n", `an unreadable prototype answered ${lockedPage.status}: ${lockedPage.text}`);
        const lockedList = await read("/api/console/prototypes?repo=demo");
        assert(json(lockedList).issue === "prototype/notes.json cannot be read (EACCES)", `unreadable notes were not reported: ${lockedList.text.slice(0, 300)}`);
        const lockedSave = await post("prototype-notes", { repo: "demo", notes: [note], base: "", confirm: true });
        assert(lockedSave.status === 409 && json(lockedSave).message.startsWith("prototype/notes.json cannot be read (EACCES)"), `notes that could not be read were not protected: ${lockedSave.text}`);
        const specs = await read("/api/console/specs?repo=demo");
        const issue = (json(specs).issues as Array<{ file: string; message: string }>).find((item) => item.file === "spec/locked.md");
        assert(specs.status === 200 && issue?.message.includes(`<workspace>${sep}demo${sep}spec${sep}locked.md`) && !issue.message.includes(basename(workspace)), `an unreadable spec was not reported without its path: ${JSON.stringify(issue)}`);
        for (const answer of [lockedPage, lockedList, lockedSave]) assert(!answer.text.includes(basename(workspace)), `a reply names a path of this machine: ${answer.text.slice(0, 300)}`);
      } finally {
        for (const path of shut) chmodSync(path, 0o644);
        rmSync(join(demo, "spec", "locked.md"));
      }
      assert(readFileSync(notesPath, "utf8") === serializeNotes(euroNotes), "unreadable notes were overwritten");
    }

    // ---- one rule's section ----
    const specPath = join(demo, "spec", "notes.md");
    const ruleQuery = `/api/console/spec-rule?repo=demo&file=${encodeURIComponent("spec/notes.md")}&rule=${encodeURIComponent(ADD_RULE)}`;
    const rule = await read(ruleQuery);
    const ruleBody = json(rule);
    assert(rule.status === 200 && ruleBody.content.startsWith("### Adding a note counts it") && ruleBody.base === sectionHash(sectionText(NOTES_SPEC, ADD_RULE) ?? "") && ruleBody.eol === "lf", `the rule source is wrong: ${rule.text.slice(0, 300)}`);
    for (const path of ["/api/console/spec-rule?repo=demo&file=..%2Fpackage.json&rule=x", `/api/console/spec-rule?repo=demo&file=spec%2Fnotes.md&rule=${encodeURIComponent("Story: Writing notes / Nothing")}`]) {
      assert((await read(path)).status === 404, `${path} did not 404`);
    }
    const edited = ruleBody.content.replace("grows the count by one", "grows the count by exactly one");
    const ruleSave = (extra: Record<string, unknown>) => ({ repo: "demo", file: "spec/notes.md", rule: ADD_RULE, base: ruleBody.base, content: edited, confirm: true, ...extra });
    const before = readFileSync(specPath, "utf8");
    for (const [label, headers, body, status] of [
      ["without the token", { "content-type": "application/json", origin }, ruleSave({}), 403],
      ["with a wrong token", { ...fromPage, [TOKEN_HEADER]: "0".repeat(43) }, ruleSave({}), 403],
      ["without confirmation", fromPage, ruleSave({ confirm: undefined }), 400],
      ["from another origin", { ...fromPage, origin: "http://attacker.test" }, ruleSave({}), 403],
      ["from another site", { "content-type": "application/json", "sec-fetch-site": "cross-site", [TOKEN_HEADER]: token }, ruleSave({}), 403],
      ["for a file outside the specs", fromPage, ruleSave({ file: "../package.json" }), 404],
      ["that would not parse", fromPage, ruleSave({ content: "### Adding a note counts it\n\nNo model any more.\n" }), 400],
      ["that adds a story", fromPage, ruleSave({ content: `${edited}\n## Story: Sneaked in\n` }), 400],
    ] as const) {
      const answer = await post("spec-rule-save", body, headers);
      assert(answer.status === status, `spec-rule-save ${label} answered ${answer.status}, not ${status}: ${answer.text.slice(0, 200)}`);
    }
    const tooLarge = await fetch(`${origin}/api/action/spec-rule-save`, { method: "POST", headers: fromPage, body: JSON.stringify(ruleSave({ content: "x".repeat(300_000) })) });
    const tooLargeText = await tooLarge.text();
    assert(tooLarge.status === 413, `an oversized rule body answered ${tooLarge.status}: ${tooLargeText.slice(0, 200)}`);
    assert(readFileSync(specPath, "utf8") === before, "a refused rule save changed the spec");

    const ruleSaved = await post("spec-rule-save", ruleSave({}));
    const ruleSavedBody = json(ruleSaved);
    const after = readFileSync(specPath, "utf8");
    assert(ruleSaved.status === 200 && after === before.replace("grows the count by one", "grows the count by exactly one"), `a rule save changed more than its section: ${ruleSaved.text}`);
    assert(ruleSavedBody.base === sectionHash(sectionText(after, ADD_RULE) ?? "") && json(await read(ruleQuery)).base === ruleSavedBody.base, "the saved rule's hash differs from the file's");
    const conflict = await post("spec-rule-save", ruleSave({ content: ruleBody.content }));
    assert(conflict.status === 409 && readFileSync(specPath, "utf8") === after, "a save from a stale hash overwrote the rule");

    // A rule whose characters arrive split across two chunks is saved byte for byte.
    const euroRule = edited.replace("Each add grows", `Each add ${"€".repeat(25_000)} grows`);
    const euroRuleBody = JSON.stringify(ruleSave({ base: ruleSavedBody.base, content: euroRule }));
    const euroRuleSaved = await callSplit(port, "/api/action/spec-rule-save", fromPage, euroRuleBody, insideEuro(euroRuleBody));
    const euroAfter = after.replace(sectionText(after, ADD_RULE) ?? "", euroRule);
    assert(euroRuleSaved.status === 200 && readFileSync(specPath).equals(Buffer.from(euroAfter, "utf8")), `a rule split across chunks was not saved whole: ${euroRuleSaved.status} ${euroRuleSaved.text.slice(0, 200)}`);

    // ---- the whole file ----
    // The Source editor loads the file with its hash. A rule saved on its own since makes that
    // text stale, and a save from it would undo the rule: it is refused, and so is a save
    // without a hash.
    const sourceQuery = `/api/console/spec-source?repo=demo&file=${encodeURIComponent("spec/notes.md")}`;
    const source = json(await read(sourceQuery));
    assert(source.content === euroAfter && source.base === createHash("sha256").update(readFileSync(specPath)).digest("hex"), "the spec source is not sent with the hash of its bytes");
    const ruleNow = json(await read(ruleQuery));
    const inline = await post("spec-rule-save", ruleSave({ base: ruleNow.base, content: ruleNow.content.replace("Each add", "Every add") }));
    const withRule = readFileSync(specPath, "utf8");
    assert(inline.status === 200 && withRule.includes("Every add"), `a rule save before the whole-file save failed: ${inline.text.slice(0, 200)}`);
    const staleSave = await post("spec-save", { repo: "demo", file: "spec/notes.md", content: source.content, base: source.base, confirm: true });
    assert(staleSave.status === 409 && readFileSync(specPath, "utf8") === withRule, `a whole-file save from stale text answered ${staleSave.status} or undid a rule saved on its own`);
    for (const base of [undefined, null, 7]) {
      const answer = await post("spec-save", { repo: "demo", file: "spec/notes.md", content: source.content, base, confirm: true });
      assert(answer.status === 400 && readFileSync(specPath, "utf8") === withRule, `a whole-file save with base ${String(base)} answered ${answer.status}`);
    }
    const fresh = json(await read(sourceQuery));
    const wholeSave = await post("spec-save", { repo: "demo", file: "spec/notes.md", content: `${fresh.content}\n`, base: fresh.base, confirm: true });
    const wholeBody = json(wholeSave);
    assert(wholeSave.status === 200 && readFileSync(specPath, "utf8") === `${withRule}\n` && wholeBody.base === json(await read(sourceQuery)).base, `a whole-file save from the current text failed: ${wholeSave.text.slice(0, 200)}`);

    // ---- review diffs ----
    const review = await read("/api/console/review-diff?repo=demo");
    const reviewBody = json(review);
    assert(review.status === 200 && reviewBody.status === "ok" && typeof reviewBody.reason === "string" && reviewBody.reason.includes("no spec/lock.json") && Array.isArray(reviewBody.diffs) && reviewBody.diffs.length > 0, `the review diff payload is wrong: ${review.text.slice(0, 300)}`);
    assert(reviewBody.diffs.every((diff: { removed: number; added: number }) => diff.removed === 0 && diff.added > 0), "an unsigned spec did not show as all added");
    assert((await read("/api/console/review-diff?repo=..%2Fdemo")).status === 404 && (await read("/api/console/review-diff?repo=demo", { "sec-fetch-site": "cross-site" })).status === 403, "review diffs answered for a bad repo or another site");
  } finally {
    server.stop();
    rmSync(workspace, { recursive: true, force: true });
  }
}
